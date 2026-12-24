/**
 * 全局自动 /compact（profile 级，一行，对所有 preset 生效）。
 *
 * 做什么：会话上下文占用达到阈值（默认 35%，设置面板可改）时，在**轮次结束后的真正空闲点**
 * 替用户敲一次 `/compact`。不做什么：不实现压缩本身。压缩仍然是官方
 * `dsh-compaction-basic`；这里只是把「什么时候敲那条命令」提前，走的是
 * `ctx.commands.execute(agent, '/compact')`，与用户在聊天框里输入一模一样
 * （包括 busy、无可压缩历史等错误文案）。
 *
 * 为什么不用官方自带的阈值：`compaction-basic.thresholdRatio` 是**每个 preset 自己那一行**
 * 的配置。web 层把宿主平面的 compaction 行全 disabled 了，由各 preset 挂自己的实例；
 * profile patch 改不到 preset 内部的子行（按 id 覆盖 = 替换整份 config，等于把官方
 * preset 抄一遍）。所以想「全局」又不抄 preset，只能在 preset 外面加一层触发器。
 *
 * 阈值从哪来（2026-11 起按「对话预设」分开）：
 *   1. `prefs.js` 的边车文件 `dsh-native-pack.prefs.json` 里这个预设单独设过的值
 *      （面板上拖滑条就写这里，立即生效、不重启插件）；
 *   2. 本插件 `Config` 的 `threshold`（设置面板里的默认值，没单独设过的预设用它）；
 *   3. 内置 0.35。
 *
 * 面板改阈值走 /api/coding-next/compact/threshold：默认写边车文件（只影响当前预设），
 * 设置面板里那一栏仍是「没有单独设过的预设」用的默认值。
 *
 * 占用怎么算（2026-12 更正）：分子用 `ctx.tokenMeter.measure(session).totalTokens`，也就是
 * 「下一次请求」的 prompt 成本——锚定最近一次 provider 采样，再叠加采样之后 surface 的增减，
 * 已含工具定义。**不要**用 `contextPressure().pressureTokens`：那是最近一次 provider 采样的旧值，
 * 看不到采样后的新 tool 结果，也看不到刚发生的 compaction（压缩本身不上报 usage）；压缩后它仍
 * 停在压缩前的高位（实测 27.24% vs 下一次请求 8.88%），会被拿来对刚压小的历史再触发一次。
 * 分母仍取 `contextPressure().contextWindow`。**不要**自己从 `session/event` 里攒 window：
 * `request/context` 只在 provider/model/contextWindow 变化时写一次（agent-loop），
 * 插件重挂/应用重启后就再也收不到，旧实现因此会一直缺 window、自动压缩形同虚设。
 *
 * 触发规则（2026-11 改进）：
 *   - `turn/end` 只**判定并挂起**（pending），不动手：此时会话日志还在收尾，且在事件里
 *     追加会撞 append 重入保护；
 *   - `agent/status` 变为 `idle` 时才执行，且用 `prepend` 排到 goal-round-driver 之前：
 *     此刻 agent 是真正的空闲相位，`/compact → compactNow → runMaintenance` 会同步占住它，
 *     goal 驱动随后排的下一轮只能等压缩结束 → **goal 继续时在下一轮开始前压缩**；
 *   - `status === 'running'` 时绝不触发（对话运行中回避），因此也不会打断在跑的轮次；
 *   - 抢不到空闲（别的驱动已经占住）时只跳过，等下一个轮末，不并发、不刷错误；
 *   - 同一压力值只试一次；失败要等压力再涨 5% 才重试；真正压成功则清锚点，
 *     下次到阈值立刻再压（不会像旧实现那样阈值逐次漂移）；
 *   - 外部压缩（手动 /compact、bili、官方 0.8 兜底）出现时清锚点，让下一次重新评估；
 *   - 原始历史大到摘要请求必然溢出时直接跳过（每会话只报一次），不白烧一次 LLM 调用；
 *   - bili 接管压缩时它的 gate 会把 `/compact` 整条命令关掉，这里直接停手，只报一次。
 *
 * 自带一条诊断日志（默认 profile 目录下的 auto-compact.log，取不到时退回系统临时目录），
 * 记录挂载、每次轮末的占用比、触发与失败原因。日志只是取证用；删掉 fs 相关代码即可停用。
 */
import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findSettingsRow, presetIdOf, prefsPath, profileDirectory, readThreshold } from './prefs.js'

export const name = 'auto-compact'

/** 需要的服务：命令执行器（打 /compact）、agent 表（按会话拿 agent）、token-meter（读占用）。 */
export const inject = ['commands', 'agents', 'tokenMeter']

/** 触发阈值：没单独设过的预设用 35%；面板/设置面板都能覆盖。 */
const DEFAULT_THRESHOLD = 0.35

/** 诊断日志。轮末占用低于 20% 不记，避免长会话把文件写爆。 */
let LOG_PATH = join(profileDirectory(), 'auto-compact.log')
const LOG_LIMIT_BYTES = 512 * 1024
const LOG_FLOOR = 0.2

/** 失败后的重试门槛：占用要比上次尝试时再高 5% 才重试。 */
const RETRY_GROWTH = 1.05

/** 摘要请求的安全上限（占窗口比例）：超过就跳过，官方 /compact 必然溢出。 */
const SUMMARY_INPUT_LIMIT = 0.9

/** append 重入保护的兜底识别。 */
const REENTRY = /cannot reenter|reenter while/i

/**
 * 一个可编辑字段：数字。根节点整体标了 volatile，设置界面就会把整棵子树收进表单；
 * 子节点**不能**再标 volatile——0.3.0 的 `validateVolatilePlacement()` 明确拒绝
 * 「volatile 套 volatile」（投影阶段直接抛错），所以这里只留 description。
 */
const field = (description) => ({ type: 'number', meta: { description } })

/**
 * 手工构造的 Config 描述符：形状与 schemastery 输出一致（type/dict/meta/toJSON），
 * 另带 `~standard.validate` 供 Loader 解析配置。不引入 schemastery 依赖。
 *
 * 根节点标 `volatile`：设置界面的表单只收 `meta.volatile` 子树，根节点整体标记后
 * 字段才会被收进同一个表单。
 */
export const Config = Object.assign(
  {
    type: 'object',
    // 0.3.0 的 isNativeConfigSchema() 以 `Symbol.for('schemastery') === true` 判定
    // 「原生可配置 schema」；手写的形状再像，少了这个标记就会被归成 unsupported，
    // 设置表单不再投影这个字段，于是「阈值保存不了 / 回退 0.35」。
    [Symbol.for('schemastery')]: true,
    meta: { volatile: true },
    dict: {
      threshold: field(
        '默认阈值：没单独设过阈值的对话预设用它（0–1，默认 0.35）。' +
          '面板上每个预设的单独值存在 profile 目录的 dsh-native-pack.prefs.json，不在这里改。',
      )
    },
    toJSON() {
      const { toJSON, '~standard': _standard, ...rest } = this
      return JSON.parse(JSON.stringify(rest))
    }
  },
  {
    '~standard': {
      version: 1,
      vendor: 'compact-panel',
      validate(value) {
        const source = value === undefined || value === null ? {} : value
        if (typeof source !== 'object' || Array.isArray(source))
          return { issues: [{ message: 'config must be an object' }] }
        const threshold = source.threshold
        if (
          threshold !== undefined &&
          (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1)
        )
          return { issues: [{ message: 'threshold must be a number in (0, 1]' }] }
        return { value: { threshold: threshold ?? DEFAULT_THRESHOLD } }
      }
    }
  }
)

const brief = (error) => {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

const log = (line) => {
  try {
    const stat = statSync(LOG_PATH, { throwIfNoEntry: false })
    if (stat !== undefined && stat.size > LOG_LIMIT_BYTES) writeFileSync(LOG_PATH, '')
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // 日志失败不影响压缩。
  }
}

/** bili（billion-context）是否接管了压缩：它的 gate 会把官方 /compact 整条关掉。 */
const biliActive = () => globalThis.__BILI_DSH_COMPACTION_VERDICT__ === 'active'

/**
 * @param ctx - profile 级上下文（所有 agent 的祖先，收得到它们的会话事件）
 * @param config - 行配置；只认 `threshold`（0–1 的比例），是「没单独设过的预设」用的默认值
 */
export function apply(ctx, config) {
  LOG_PATH = join(profileDirectory(ctx), 'auto-compact.log')

  /** 行配置 / 设置面板里的默认阈值；取不到就退回内置值。 */
  const defaultThreshold = () => {
    // 0.3.0 的 settings.describe() 用 Loader 的 live id 作 ns（bundle 引入时是
    // `include:auto-compact`），所以按 findSettingsRow 的前缀兼容规则找，别只认裸 id。
    try {
      const value = findSettingsRow(ctx.get('settings'), 'auto-compact')?.value?.threshold
      if (Number.isFinite(value) && value > 0 && value <= 1) return value
    } catch {
      // settings 还没就绪 / 当前上下文拿不到它：用行配置。
    }
    return Number.isFinite(config?.threshold) && config?.threshold > 0 && config?.threshold <= 1
      ? config.threshold
      : DEFAULT_THRESHOLD
  }

  /** 这个会话所属的预设 id（没有预设时为 null）。 */
  const presetOf = (session) => presetIdOf(ctx, session)

  /**
   * 每次判阈值时现取，改动立即生效、不依赖插件重启：
   * 本预设单独设过的值 → 默认值（设置面板）→ 内置 0.35。
   * 边车文件读失败一律当没设过（prefs.js 里已兜住），绝不让偏好问题停掉压缩。
   * @param session - 目标会话；省略时只算默认值（挂载日志用）
   */
  const thresholdOf = (session) => {
    if (session !== undefined) {
      const perPreset = readThreshold(ctx, presetOf(session))
      if (perPreset !== undefined) return perPreset
    }
    return defaultThreshold()
  }

  /** 每会话的判定与节流状态。 */
  const sessions = new Map()
  /** 已经报过「这个会话没有 /compact」的集合。 */
  const unmatched = new Set()
  /** 已经报过「bili 接管了压缩」的集合。 */
  const biliNotice = new Set()
  /** 传给 /compact 的信号：只是命令 API 需要，本插件从不主动中止它（见下面的 teardown 注释）。 */
  const abort = new AbortController()

  // 注意：这里**不**在 teardown 里 abort。拖动阈值滑条会写设置、重启本插件，
  // 而一次 /compact 要跑几十秒；以前在 teardown 里 abort，等于用户一拖滑条就把
  // 正在跑的压缩打断，会话里留下一条「compact · This operation was aborted」。
  // 压缩属于会话，不属于插件实例：插件卸载后它应该继续跑完。
  ctx.effect(
    () => () => {
      sessions.clear()
      unmatched.clear()
      biliNotice.clear()
    },
    'auto-compact: teardown',
  )

  const stateOf = (id) => {
    let state = sessions.get(id)
    if (state === undefined) {
      state = {
        pending: false,
        busy: false,
        attemptedAt: -1,
        outcome: null,
        sawCompaction: false,
        warnedTooLarge: false
      }
      sessions.set(id, state)
    }
    return state
  }

  /**
   * 当前/下一次请求的占用：用 `tokenMeter.measure(session).totalTokens`（下一个请求的 prompt
   * 成本；锚定最近一次 provider 采样并叠加其后的 surface 差额，已含工具定义）。
   *
   * 不要用 `contextPressure().pressureTokens`：那是「上一次 provider 采样」的 prompt 大小，
   * 看不到采样后的新 tool 结果，也看不到刚发生的 compaction（压缩本身不上报 usage）。
   * 实测压缩刚结束时它仍停在 285584（27.24%），而下一请求只需 93104（8.88%）；拿旧值判定
   * 会在外部压缩清掉锚点后再对刚压小的历史触发一次。若宿主将来在 `contextPressure()` 里
   * 提供 `projectedTokens`，优先用它；否则用 `measure()`；两者都拿不到才退回旧的 `pressureTokens`
   * （仅兼容没有 `measure` 的旧宿主）。分母仍取 `contextPressure().contextWindow`。
   * @param session
   * @returns {{ pressure: number, window: number, ratio: number } | undefined}
   */
  const measureOf = (session) => {
    try {
      const meter = ctx.get('tokenMeter')
      const pressure = meter?.contextPressure?.(session)
      const window = pressure?.contextWindow
      if (!Number.isInteger(window) || window <= 0) return undefined
      let used = pressure?.projectedTokens
      if (!Number.isFinite(used)) {
        try {
          const measured = meter?.measure?.(session)?.totalTokens
          if (Number.isFinite(measured)) used = measured
        } catch {
          // measure 不可用：退回旧口径（见上）。
        }
      }
      if (!Number.isFinite(used)) used = pressure?.pressureTokens
      if (!Number.isFinite(used) || used <= 0) return undefined
      return { pressure: used, window, ratio: used / window }
    } catch {
      return undefined
    }
  }

  /** 同一压力值只试一次；失败要等压力再涨 5% 才重试。 */
  const shouldRetry = (state, pressure) => {
    if (state.attemptedAt < 0) return true
    const floor = state.outcome === 'error' ? state.attemptedAt * RETRY_GROWTH : state.attemptedAt
    return pressure > floor
  }

  /** goal 现状只用于日志/解释，不改变触发逻辑（抢占由 prepend + runMaintenance 保证）。 */
  const goalLabel = (agent) => {
    try {
      const goal = ctx.get('goals')?.get?.(agent)
      if (goal === undefined || goal === null) return 'goal=none'
      if (goal.phase === 'active' && goal.activation === 'armed') {
        return `goal=armed round=${(goal.roundsStarted ?? 0) + 1}`
      }
      return `goal=${goal.phase}/${goal.activation}`
    } catch {
      return 'goal=?'
    }
  }

  /**
   * 估算官方 /compact 的摘要请求是否必然溢出：`measure().totalTokens` 已经包含按官方口径
   * （`ceil(JSON/4)+4`）估算的工具定义，超过窗口 90% 才跳过。**不要**再把
   * `requestHeader().tools` 额外加一遍：那会把工具定义算两次，在 128k 窗口上把误拒带拉宽约
   * 8 个百分点，在 1M 窗口上也会误拒本可装下的摘要（实测 32 工具 / 35,806 字节 = 8,956 token 已含，
   * 旧代码又加了 10,231）。
   * 只在高占用时调用（measure 是 O(surface)，token-meter 有增量缓存）。
   * @returns {{ tokens: number, limit: number } | undefined}
   */
  const summaryOverflow = (session, window) => {
    let tokens = 0
    try {
      const measured = ctx.get('tokenMeter')?.measure?.(session)?.totalTokens
      if (Number.isFinite(measured)) tokens = measured
    } catch {
      return undefined
    }
    const limit = Math.floor(window * SUMMARY_INPUT_LIMIT)
    return tokens > limit ? { tokens, limit } : undefined
  }

  /**
   * 真正执行一次 /compact。只在 agent 处于真正空闲相位时调用；
   * `runMaintenance` 会在这个同步时刻占住空闲，后续唤醒的输入（包括 goal 下一轮）排队等待。
   */
  const attempt = async (agent, state) => {
    // Codex decides automatic compaction using its live thread, not the
    // full unpruned DSH transcript. Manual /compact remains available.
    if (agent?.model?.current?.()?.provider === 'codex-local') return
    if (state.busy) return
    if (agent?.status !== 'idle') return
    const session = agent.session
    if (session === undefined) return
    const measure = measureOf(session)
    if (measure === undefined) return
    const threshold = thresholdOf(session)
    if (measure.ratio < threshold) return
    if (!shouldRetry(state, measure.pressure)) return

    if (biliActive()) {
      if (!biliNotice.has(session.id)) {
        biliNotice.add(session.id)
        log(`skipped ${session.id}: compaction is owned by bili (use the compress tool); ratio=${measure.ratio.toFixed(3)}`)
      }
      return
    }

    const overflow = summaryOverflow(session, measure.window)
    if (overflow !== undefined) {
      state.attemptedAt = measure.pressure
      state.outcome = 'error'
      if (!state.warnedTooLarge) {
        state.warnedTooLarge = true
        log(
          `skipped ${session.id}: raw history ~${overflow.tokens} tokens > summary input limit ${overflow.limit}; ` +
            `official /compact would overflow. Use the panel's manual compact once the history is shorter, or fork.`
        )
      }
      return
    }

    state.attemptedAt = measure.pressure
    state.outcome = null
    state.sawCompaction = false
    state.busy = true
    const goal = goalLabel(agent)
    log(
      `attempt ${session.id} ratio=${measure.ratio.toFixed(3)} (${measure.pressure}/${measure.window}) ` +
        `threshold=${threshold} preset=${presetOf(session) ?? '-'} ${goal}`,
    )
    try {
      const execution = await ctx.commands.execute(agent, '/compact', [], abort.signal)
      if (execution === undefined) {
        if (!unmatched.has(session.id)) {
          unmatched.add(session.id)
          log(`no /compact for ${session.id} (preset without command-compact); ratio=${measure.ratio.toFixed(3)}`)
        }
        state.outcome = 'error'
        return
      }
      const result = execution.result ?? execution
      const kind = result?.kind ?? 'unknown'
      const text = typeof result?.text === 'string' ? result.text : ''
      log(`result ${session.id} -> ${kind}${text === '' ? '' : `: ${text}`}`)
      if (kind === 'success') {
        if (state.sawCompaction) {
          // 真正压掉了东西：清锚点，下次到阈值立刻再压。
          state.attemptedAt = -1
          state.outcome = 'ok'
        } else {
          // 命令成功但没有压缩事件（无可压缩历史）：同一压力值不再重试。
          state.outcome = 'empty'
        }
      } else {
        state.outcome = 'error'
      }
    } catch (error) {
      const message = brief(error)
      if (REENTRY.test(message)) {
        // 兜底：万一撞上 append 重入，隔一拍再试一次（本触发点正常情况下不会遇到）。
        state.attemptedAt = -1
        const timer = setTimeout(() => {
          if (agent.status === 'idle') void attempt(agent, state)
        }, 0)
        timer.unref?.()
        log(`retry ${session.id}: ${message}`)
      } else {
        state.outcome = 'error'
        log(`compact failed for ${session.id}: ${message}`)
      }
    } finally {
      state.busy = false
    }
  }

  ctx.on('session/event', (session, event) => {
    if (session === undefined || event === undefined) return
    if (event.type !== 'turn/end' && event.type !== 'compaction/end') return
    const state = stateOf(session.id)
    switch (event.type) {
      case 'compaction/end': {
        if (event.data?.error === undefined) {
          if (state.busy) {
            // 本次尝试确实压掉了东西。
            state.sawCompaction = true
          } else {
            // 别人压的（手动 /compact、bili、官方兜底）：清锚点，下次重新评估。
            state.attemptedAt = -1
            state.outcome = null
          }
        }
        return
      }
      case 'turn/end': {
        const measure = measureOf(session)
        if (measure === undefined) return
        const threshold = thresholdOf(session)
        if (measure.ratio >= LOG_FLOOR) {
          const aborted = event.data?.reason?.kind === 'aborted' ? ' aborted' : ''
          log(
            `turn/end ${session.id} ratio=${measure.ratio.toFixed(3)} (${measure.pressure}/${measure.window})` +
              ` threshold=${threshold} preset=${presetOf(session) ?? '-'}${aborted}`,
          )
        }
        if (measure.ratio < threshold) return
        if (!shouldRetry(state, measure.pressure)) return
        // 只挂起，等真正的空闲点（此时会话日志还在收尾，追加会撞重入保护）。
        state.pending = true
        return
      }
      default:
        return
    }
  })

  // prepend：排在 goal-round-driver 之前占住空闲相位，使 goal 的下一轮排在压缩之后。
  ctx.on(
    'agent/status',
    ({ agent, status }) => {
      if (agent === undefined || status !== 'idle') return
      const session = agent.session
      if (session === undefined) return
      const state = stateOf(session.id)
      if (!state.pending) return
      state.pending = false
      void attempt(agent, state)
    },
    { prepend: true },
  )

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.session !== undefined) sessions.delete(agent.session.id)
  })

  // 自检：/compact 是否真的注册上了。挂载瞬间兄弟条目可能还没 apply，所以延后 5 秒看一眼。
  ctx.effect(() => {
    const healthTimer = setTimeout(() => {
      try {
        const roster = ctx.get('agents')?.list?.() ?? []
        // 启动早期一个 agent 都还没有时，命令目录当然是空的；把它记成
        // `/compact MISSING (0 commands)` 只会制造一条看起来像故障的日志。
        if (roster.length === 0) {
          log('health: deferred (no live agents yet)')
          return
        }
        const names = (ctx.get('commands')?.list(roster[0]) ?? []).map((command) => command.name)
        log(`health: /compact ${names.includes('compact') ? 'present' : 'MISSING'} (${names.length} commands)`)
      } catch (error) {
        log(`health probe failed: ${brief(error)}`)
      }
    }, 5000)
    healthTimer.unref?.()
    return () => clearTimeout(healthTimer)
  }, 'auto-compact: health probe')

  log(`mounted: default=${defaultThreshold()} codex-local=native prefs=${prefsPath(ctx)} log=${LOG_PATH}`)

}
