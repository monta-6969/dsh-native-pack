/**
 * 「上下文占用」旁边那个压缩面板的 Host 半边（浏览器半边在 `client.js`）。
 *
 * 做四件事：
 *   1. 读/写自动压缩阈值。阈值**按「对话预设」分开**：面板上拖滑条写的是当前会话所在预设的
 *      值，落在 `dsh-native-pack.prefs.json` 边车文件里（见 `compact/prefs.js`），立即生效、不重启插件；
 *      设置面板里那一栏 `auto-compact.Config.threshold` 则是「没单独设过的预设」用的默认值；
 *   2. 报当前会话的上下文占用（读 `tokenMeter.measure(session).totalTokens` 的「下一次请求」
 *      口径，重挂/重启后也能回填，不再自己从会话事件里攒）；
 *   3. 报这个会话压缩过几次（持久投影 `compactPanel.compactions`，含手动 /compact、
 *      官方兜底与 goal 期间的所有成功压缩；工具结果裁剪不算）；
 *   4. 「立即压缩」= 走官方命令 `ctx.commands.execute(agent, '/compact')`，
 *      与用户在输入框里敲 `/compact` 完全同一条路径，不重复实现压缩。
 *
 * 为什么计次用投影而不是每次扫日志：投影是框架驱动的 O(1) 增量折叠，随会话日志
 * replay/checkpoint 一起持久化，重启后仍然正确；同步读日志的 `session.eventAt`
 * 在 2026-09 起已标记弃用（禁止新调用）。
 *
 * 为什么不用 compaction-basic 的 thresholdRatio：那个阈值挂在 preset 自己的行上，
 * profile 层改不到；这里改的是我们自己的触发器阈值，压缩后端仍然是官方的。
 *
 * 浏览器半边的入口挂在这一行上：`dsh-client-modules` 只把 loader 行名**等于裸包名**
 * 的条目当成 `dsh.client` 的来源（子路径行一律不算），所以 bundle patch 里必须有一行写
 * `name: 'dsh-native-pack'`，且全包只能有一行裸名（多行会被判成
 * "resolves from multiple active Loader sources"）。之前的四行全是子路径，
 * client.js 从没进过 `__DSH_BOOT__`，面板一直是 coding-next preset 里那份旧副本。
 *
 * 路由都是 POST；准入交给 0.3.0 WebServer 的 `auth: 'required'`（在 handler 之前经
 * `webserver/authorize` 校验来源与凭据，并把 Peer 传进来），插件再补一道同源环回校验。
 * 失败一律 `{ ok: false, message }`。
 */
import { clearThreshold, findSettingsRow, presetIdOf, readThreshold, saveThreshold } from './compact/prefs.js'

export const name = 'compact-control'

/** 需要的服务：web 服务器（挂路由）、agent 表、命令执行器、工具表（探 bili 的 compress）、
 * 设置、token-meter（占用读数）、session 投影（压缩计次）。 */
export const inject = ['agents', 'commands', 'webServer', 'tools', 'settings', 'tokenMeter', 'sessionProjections']

/** 自动压缩那一行的 entry id（settings 的 ns 就是入口 id）。 */
const SELF = 'auto-compact'
/** 设置里没有值时与 auto-compact.js 保持一致的默认阈值。 */
const DEFAULT_THRESHOLD = 0.35

/**
 * 阈值的可接受区间，**必须**和 client.js 那句 `min: 1` / `max: 99` 对齐。
 *
 * 前端滑条只可能给出 1%–99%（step 1），后端以前卡的是 `(0.01, 1]`：
 * 既挡掉了滑条自己的最左一格（1%），又放过了滑条永远给不出的 (0.99, 1]。
 * 两端各说各的，结果是「能选，但一保存就失败」——而报错里的 0.01 恰好
 * 又在它自己声明的范围里，看着毫无破绽。
 */
const MIN_THRESHOLD = 0.01
const MAX_THRESHOLD = 0.99

/**
 * 保存阈值时的校验，**单独导出**是为了能被直接测到。
 *
 * 报告里那条 bug 之所以躲过去，是因为它藏在路由处理器里、而当时这个包一条测试
 * 都没有——于是「滑条说 1%、后端说不行」这种两端不一致根本没机会被发现。
 * 现在把它拿出来：测试可以直接喂滑条的每一个取值，而不是只能靠读源码断言。
 *
 * @param {unknown} value - 比例，不是百分数
 * @returns {{ ok: true, threshold: number } | { ok: false, message: string }}
 */
export function checkThreshold(value) {
  // 下限**必须**和 client.js 那句 `min: 1` 一致：滑条是 min=1 / max=99 / step=1，
  // 也就是它只会给出 1%–99%，而这里以前写的是 `value <= 0.01` 就拒——
  // 正好把滑条最左边那一格（1% = 0.01）挡在门外：前端让你选，后端说
  // 「阈值必须是 0.01–1 之间的数字」，而 0.01 明明就在这句话的范围里。
  // 报告里的实测就是 1% 被拒、2% 正常。
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_THRESHOLD || value > MAX_THRESHOLD) {
    return { ok: false, message: `阈值必须是 ${MIN_THRESHOLD}–${MAX_THRESHOLD} 之间的数字。` }
  }
  // 取整到百分位：滑条的 step 就是 1%，多出来的小数位只可能是浮点误差。
  return { ok: true, threshold: Math.round(value * 100) / 100 }
}

/** 路由前缀，与 index.js 的提示词页共用。 */
const ROUTES = '/api/coding-next'
/** 最大请求体。 */
const MAX_BODY_BYTES = 8 * 1024

/** 压缩计次的投影 key（带插件前缀，避免和官方 key 撞车）。 */
const COUNT_KEY = 'compactPanel.compactions'

/**
 * 排队中的手动压缩：`sessionId → 入队时间`。
 *
 * 为什么要有这一层：官方 `/compact` 只接受空闲会话，运行中输入它只会拿到一句
 * busy。把发送方式切到「排队」之后，这条命令应该像一条排队消息那样**延迟生效**：
 * 先记下来，等 agent 真正空闲（轮末、goal 下一轮之前）再照常执行一次。
 *
 * 放在模块作用域而不是 `apply` 里：压缩队列属于会话，不属于插件实例。拖动阈值
 * 滑条会重启本行，队列不该跟着丢；行重挂后的挂载扫描会补跑仍然空闲的会话。
 */
const queuedCompactions = new Map()

/**
 * 执行一次官方 `/compact`，返回路由用的 payload。
 *
 * 「立即压缩」「排队到点执行」走同一条路径：命令生命周期的 `command/run` /
 * `command/done` 由宿主写入，压缩本身仍然由官方后端完成，这里不重复实现。
 *
 * @param ctx profile 级上下文（借它取 commands 服务）
 * @param agent 目标 agent；调用方负责确认它此刻空闲
 */
async function runCompactCommand(ctx, agent) {
  let commands
  try {
    commands = ctx.get('commands')
  } catch {
    commands = undefined
  }
  if (commands === undefined || typeof commands.execute !== 'function') {
    return { ok: false, message: '命令服务不可用，压缩没有执行。' }
  }
  // 这里的信号只满足命令 API：本插件从不主动中止（压缩属于会话，见 auto-compact 的说明）。
  const abort = new AbortController()
  try {
    const execution = await commands.execute(agent, '/compact', [], abort.signal)
    if (execution === undefined) return { ok: false, message: '当前模式没有 /compact 命令。' }
    const result = execution.result ?? execution
    const kind = result?.kind ?? 'unknown'
    const text = typeof result?.text === 'string' ? result.text : ''
    return { ok: kind === 'success', kind, text, message: text }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 摘要请求的安全上限（占窗口比例）。 */
const SUMMARY_INPUT_LIMIT = 0.9

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'])

/**
 * 非负整数归一化：投影的 stateSchema/viewSchema 只需要 `.parse`（注册表只调用它），
 * 所以这里手写一个最小 schema，不引入 zod 依赖。
 * @param value
 * @returns {number | undefined}
 */
const nonNegativeInt = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined

/** 持久状态的校验/归一化。 */
const countStateSchema = {
  parse(value) {
    const source = value !== null && typeof value === 'object' ? value : {}
    return {
      total: nonNegativeInt(source.total) ?? 0,
      failed: nonNegativeInt(source.failed) ?? 0,
      lastAt: nonNegativeInt(source.lastAt) ?? 0
    }
  }
}

/** 送到浏览器的视图（与状态同形）。 */
const countViewSchema = {
  parse(value) {
    const source = value !== null && typeof value === 'object' ? value : {}
    return {
      total: nonNegativeInt(source.total) ?? 0,
      failed: nonNegativeInt(source.failed) ?? 0,
      lastAt: nonNegativeInt(source.lastAt) ?? 0
    }
  }
}

/**
 * 压缩计次投影：每笔 `compaction/end` 记一次；带 `error` 的算失败不累计成功次数。
 * `lastAt` 只记成功压缩的时间（用于面板 tooltip）。
 */
export const compactionCountDefinition = {
  key: COUNT_KEY,
  stateVersion: 1,
  stateSchema: countStateSchema,
  init: () => ({ total: 0, failed: 0, lastAt: 0 }),
  apply(state, event) {
    // Codex keeps its reduced history on the thread. No DSH history ranges
    // are shadowed, so only the successful command outcome is counted here.
    if (event?.type === 'command/done' && event.data?.kind === 'success'
      && event.data.text?.startsWith('Codex 已压缩当前线程')) {
      return { ...state, total: state.total + 1, lastAt: event.time ?? state.lastAt }
    }
    if (event?.type !== 'compaction/end') return state
    const failed = event.data?.error !== undefined
    if (failed) return { ...state, failed: state.failed + 1 }
    return { total: state.total + 1, failed: state.failed, lastAt: event.time ?? state.lastAt }
  },
  wire: {
    viewSchema: countViewSchema,
    view: (state) => ({ total: state.total, failed: state.failed, lastAt: state.lastAt }),
    summary: false
  }
}

/**
 * 每个会话的上下文占用：`{ usedTokens, contextWindow }`。
 *
 * `usedTokens` 用「下一次请求」的口径：优先 `contextPressure().projectedTokens`（若宿主提供），
 * 否则 `tokenMeter.measure(session).totalTokens`；不再用上一次 provider 采样的
 * `pressureTokens` —— 它看不到采样后的新增消息，也看不到刚发生的压缩，压缩后仍会报旧的高压值。
 * 只有在没有 `measure` 的旧宿主上才退回 `pressureTokens`。
 */
function pressureOf(ctx, session) {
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
    if (Number.isFinite(used) && used >= 0) return { usedTokens: used, contextWindow: window }
  } catch {
    // token-meter 还没就绪：当作没有读数。
  }
  return undefined
}

/**
 * 估算官方 `/compact` 的摘要请求有多大。
 *
 * 摘要请求 = 当前原始 surface（含系统消息与全部历史消息）+ 压缩指令 + 当前工具定义。
 * token-meter 的 `measure().totalTokens` 已包含按官方口径（`ceil(JSON/4)+4`）估算的工具定义，
 * 也是「下一次请求」的口径，所以**不要**再把 `requestHeader().tools` 加一遍：那会把工具定义
 * 算两次，把接近 90% 窗口的合法摘要误拒为「必然溢出」。
 * `toolTokens` 只用于提示文案，单独按官方估算口径展示，不参与 `tokens` 求和。
 * 不读已弃用的 `session.eventAt`。
 *
 * @param ctx profile 级上下文
 * @param session 目标会话
 * @returns {{ messages: number, toolTokens: number, tokens: number }}
 */
function summaryInputEstimate(ctx, session) {
  let totalTokens = 0
  try {
    const measured = ctx.get('tokenMeter')?.measure?.(session)?.totalTokens
    if (Number.isFinite(measured) && measured >= 0) totalTokens = measured
  } catch {
    totalTokens = 0
  }
  let toolTokens = 0
  try {
    const tools = session.requestHeader()?.tools
    if (Array.isArray(tools) && tools.length > 0) {
      // 与 dsh-token-meter/src/estimate.ts 的 estimateToolsTokens 同口径（仅用于展示）。
      toolTokens = Math.ceil(JSON.stringify(tools).length / 4) + 4
    }
  } catch {
    toolTokens = 0
  }
  const messages = session.surface?.nodes?.length ?? 0
  return { messages, toolTokens, tokens: totalTokens }
}

/** 中文数量级，用于提示文案。 */
function shortNumber(value) {
  if (!Number.isFinite(value)) return String(value)
  if (value >= 1e8) return `${Math.round(value / 1e6) / 100} 亿`
  if (value >= 1e4) return `${Math.round(value / 100) / 100} 万`
  return String(Math.round(value))
}

/**
 * 摘要请求实际会路由到的 provider/model：优先最近一次真实请求的 header，
 * 否则退回 agent 自己的 options（与 `dsh-compaction-basic` 的取法一致）。
 * @param agent
 * @returns {{ provider: string, model: string } | undefined}
 */
function targetOf(agent) {
  const config = agent.session?.requestHeader?.()?.config
  if (typeof config?.provider === 'string' && config.provider !== '' && typeof config.model === 'string' && config.model !== '') {
    return { provider: config.provider, model: config.model }
  }
  const provider = agent.options?.provider
  const model = agent.options?.model
  if (typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '') return { provider, model }
  return undefined
}

/**
 * 目标模型的上下文窗口：先用 token-meter 投影里的值，没有就向 llm 服务问。
 * @param ctx profile 级上下文
 * @param agent
 * @returns {Promise<number | undefined>}
 */
async function windowOf(ctx, agent) {
  const measured = pressureOf(ctx, agent.session)?.contextWindow
  if (measured !== undefined) return measured
  const target = targetOf(agent)
  if (target === undefined) return undefined
  try {
    const info = await ctx.get('llm')?.resolveModelInfo?.(target.provider, target.model)
    const window = info?.context?.contextWindow
    if (Number.isInteger(window) && window > 0) return window
  } catch {}
  return undefined
}


/** @param {string} authority @returns {string | undefined} */
function hostnameOf(authority) {
  const value = String(authority ?? '').trim()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end === -1 ? undefined : value.slice(1, end)
  }
  const colon = value.indexOf(':')
  return (colon === -1 ? value : value.slice(0, colon)).toLowerCase()
}

/**
 * 第二道栅栏：只收环回来源、环回 Host、同源 Origin 的请求。
 *
 * 第一道（来源 + 登录态校验）由 0.3.0 WebServer 在 handler 之前完成：路由声明
 * `auth: 'required'` 后，`webserver/authorize` 会做 Host/Origin 校验与凭据验证，
 * 并把通过认证的 Peer 作为 handler 的第三个参数传进来。
 *
 * **不要在 handler 里再调用 `connection.admit(request)`。** 插件上下文里的
 * `connection` 是 Cordis 的上下文代理，`admit()` 内部会读 `this.authentication`
 * （嵌套服务 `connection.authentication`）；本插件没有、也不该为了二次准入去 inject 它。
 * 从 handler 调用时 Cordis 会抛 `cannot get property "connection.authentication" without inject`，
 * 被旧代码的 catch 统一当成 403，于是所有路由（连 `compact/state`）在 rc.4 上都被误拒。
 * 只有没有拿到 Peer 的旧宿主才退回这道环回校验。
 *
 * @param {import('node:http').IncomingMessage} request
 * @returns {boolean}
 */
function isTrusted(request) {
  if (!LOOPBACK_HOSTS.has(String(request.socket?.remoteAddress))) return false
  const host = request.headers.host
  if (typeof host !== 'string' || !LOOPBACK_HOSTS.has(String(hostnameOf(host)))) return false
  const origin = request.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  return true
}

function writeJson(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  response.end(JSON.stringify(body))
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(Buffer.from(chunk))
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

/** @param {{ usedTokens?: number, contextWindow?: number }} measure */
function ratioOf(measure) {
  if (measure?.usedTokens === undefined || measure?.contextWindow === undefined) return undefined
  return measure.usedTokens / measure.contextWindow
}

/**
 * bili（billion-context）是否接管了压缩。它的 gate 在 `internal/config` 钩子里按这个全局
 * 标记把所有 preset 的 `/compact` 与 compaction-basic 行置 disabled，标记由它的 native 半边
 * 在 mode !== 'off' 时同步写入，与代理是否可达无关。
 */
function biliActive() {
  return globalThis.__BILI_DSH_COMPACTION_VERDICT__ === 'active'
}

/** bili 的 compress 工具是否已注册（代理不可达时它连工具都取不到）。 */
function hasCompressTool(tools) {
  if (tools === undefined || typeof tools.get !== 'function') return false
  try {
    return tools.get('compress') !== undefined
  } catch {
    return false
  }
}

/**
 * settings 里 auto-compact 那一行；没有这一行说明自动压缩插件没挂上。
 * 0.3.0 的 `describe()` 用 Loader 的 live id 作 `ns`（bundle 引入时是 `include:auto-compact`），
 * 所以不能只按裸 id 精确匹配（见 `findSettingsRow`）。
 */
function thresholdRow(settings) {
  return findSettingsRow(settings, SELF)
}

/** 默认阈值（没给某个预设单独设过时用它）：设置面板里的值，缺省时退回 0.35。 */
function thresholdOf(settings) {
  const value = thresholdRow(settings)?.value?.threshold
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : DEFAULT_THRESHOLD
}

/**
 * @param ctx - profile 级上下文
 */
export function apply(ctx) {
  // 排队压缩的落地点：agent 真正空闲的那一拍执行，并**排到 goal-round-driver 之前**
  // （prepend）。原理与 auto-compact 抢空闲相同：此刻同步占住空闲相位，
  // goal 想排的下一轮只能等压缩结束 —— 也就是「下一轮开始前先压缩」。
  ctx.on(
    'agent/status',
    ({ agent, status }) => {
      if (status !== 'idle' || agent === undefined) return
      const id = agent.session?.id
      if (typeof id !== 'string' || !queuedCompactions.has(id)) return
      const entry = queuedCompactions.get(id)
      queuedCompactions.delete(id)
      void runCompactCommand(ctx, agent).then((payload) => {
        if (payload.ok === true) return
        // 抢空闲失败（goal 驱动或别的压缩先占住了）：放回队里等下一次空闲，
        // 但只给三次机会 —— 一直抢不到也不能变成无限重试。
        const retryable = /not idle|active compaction|\bbusy\b/i.test(`${payload.kind ?? ''} ${payload.text ?? ''} ${payload.message ?? ''}`)
        const tries = (entry?.tries ?? 1) + 1
        if (retryable && tries <= 3) {
          queuedCompactions.set(id, { at: Date.now(), tries })
          return
        }
        try {
          ctx.logger?.warn?.(`[compact-panel] queued /compact for ${id} did not succeed: ${payload.message}`)
        } catch {
          // 日志不是功能。
        }
      })
    },
    { prepend: true },
  )

  ctx.on('agent/disposed', ({ agent }) => {
    const id = agent?.session?.id
    if (typeof id === 'string') queuedCompactions.delete(id)
  })

  // 行重挂（拖阈值滑条就会触发）会重建上面的监听：重挂前排在队里的会话收不到新的
  // idle 事件了，所以在挂载后补看一眼 —— 已经空闲的直接补跑，还在跑的等下一次空闲。
  ctx.effect(() => {
    const sweep = setTimeout(() => {
      let agents
      try {
        agents = ctx.get('agents')
      } catch {
        agents = undefined
      }
      if (agents === undefined || typeof agents.get !== 'function') return
      for (const id of [...queuedCompactions.keys()]) {
        let agent
        try {
          agent = agents.get(id)
        } catch {
          agent = undefined
        }
        if (agent === undefined || agent.status !== 'idle') continue
        queuedCompactions.delete(id)
        void runCompactCommand(ctx, agent).then((payload) => {
          if (payload.ok !== true) {
            ctx.logger?.warn?.(`[compact-panel] queued /compact for ${id} did not succeed: ${payload.message}`)
          }
        })
      }
    }, 3000)
    sweep.unref?.()
    // A plugin reload (dragging the threshold slider) used to leave this timer
    // behind; every reload added one more sweep over a Map that outlives the
    // plugin instance.
    return () => clearTimeout(sweep)
  }, 'compact-control: queue sweep')

  // 压缩计次投影：注册在插件自己的 fiber 上，卸载即释放；历史会话在首次读取时整份折叠。
  const countHandle = Promise.resolve(ctx.sessionProjections.register(compactionCountDefinition)).then(
    (handle) => handle,
    (error) => {
      console.warn(`[compact-panel] compaction count projection unavailable: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    },
  )

  /** 读一个会话的压缩计数；投影不可用时返回 undefined（路由回 0）。 */
  const countOf = async (session) => {
    if (session === undefined) return undefined
    const handle = await countHandle
    if (handle === undefined) return undefined
    try {
      return handle.stateOf(session)
    } catch {
      return undefined
    }
  }

  ctx.inject(['webServer', 'agents', 'commands', 'tools', 'settings', 'tokenMeter'], (scoped) => {
    const webServer = scoped.webServer
    const agents = scoped.agents
    const commands = scoped.commands
    const tools = scoped.tools
    const settings = scoped.settings
    if (webServer === undefined || agents === undefined || commands === undefined) return

    const agentOf = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      return agents.get(sessionId)
    }

    /**
     * 执行前的共同预检：官方 /compact 会把整段原始历史一次性塞进摘要请求，
     * 超过窗口必然溢出、拿不到摘要 —— 与其白烧一次 LLM 调用，不如先拒绝。
     * 「立即压缩」与「排队」共用这一条判定，避免两条入口给出不同的结论。
     * @param agent 目标 agent（调用方已确认存在且空闲）
     * @returns 拒绝用的 payload；undefined 表示可以执行
     */
    const precheck = async (agent) => {
      if (agent.model?.current?.()?.provider === 'codex-local') return undefined
      const contextWindow = await windowOf(ctx, agent)
      if (contextWindow === undefined) return undefined
      let estimate
      try {
        estimate = summaryInputEstimate(ctx, agent.session)
      } catch {
        estimate = undefined
      }
      if (estimate === undefined || estimate.tokens <= contextWindow * SUMMARY_INPUT_LIMIT) return undefined
      const message =
        `这个会话的原始历史约 ${shortNumber(estimate.tokens)} token（${estimate.messages} 条消息，` +
        `其中工具定义约 ${shortNumber(estimate.toolTokens)} token），模型窗口只有 ${shortNumber(contextWindow)} token。` +
        `官方 /compact 要把整段历史一次性放进一次摘要请求，所以必然溢出、拿不到摘要。` +
        `可以继续用这个会话（外层压缩已经把实际请求压到很小），或者从某条消息分支出一个更短的新会话。`
      return { ok: false, kind: 'too-large', text: message, message }
    }

    /**
     * 阈值的作用域：这个会话属于哪个预设、它单独设过多少、实际生效多少。
     * 已归档/正在切换的会话拿不到 session，此时只有默认值可用。
     */
    const thresholdScopeOf = (session) => {
      // 会话拿不到（已归档、正在切换、刚重启还没挂上 agent）时**不要**读 prefs：
      // `presetIdOf` 对「没有会话」也回 null，而那个 `default` 桶是「确实没有预设的会话」
      // 共用的。照着读会把别的会话调过的值显示成这个会话的阈值，改完还会存进那个桶。
      if (session === undefined) return { presetId: null, override: undefined, threshold: thresholdOf(settings) }
      const presetId = presetIdOf(ctx, session)
      const override = readThreshold(ctx, presetId)
      return { presetId, override, threshold: override ?? thresholdOf(settings) }
    }

    /** 预设显示名的缓存：面板每 3 秒轮询一次，没必要每次都去问一遍 roster。 */
    const presetNames = new Map()

    /** 预设的显示名（`agentPresets.list()` 里那一项），取不到就退回 id。 */
    const presetNameOf = async (presetId) => {
      if (presetId === null || presetId === undefined) return undefined
      const cached = presetNames.get(presetId)
      if (cached !== undefined) return cached
      let name = presetId
      let roster
      try {
        roster = await ctx.get('agentPresets')?.list?.()
        const found = (roster ?? []).find((entry) => entry?.id === presetId)
        if (typeof found?.name === 'string' && found.name !== '') name = found.name
      } catch {
        // 服务没就绪：先用 id 显示，下次轮询再试（不写缓存）。
        return presetId
      }
      // roster 里没有名字时退回 preset 声明行：那一行的 id/name 写在 options 里
      // （0.3.0 的 `configEditor.entries()` 返回 loader 的 Entry，不再是 `entry.config`）。
      if (name === presetId) {
        try {
          const entries = ctx.get('configEditor')?.entries?.() ?? []
          const declared = entries.find((entry) => (entry?.options?.id ?? entry?.config?.id) === presetId)
          const declaredName = declared?.options?.name ?? declared?.config?.name
          if (typeof declaredName === 'string' && declaredName !== '') name = declaredName
        } catch {
          // 没有 configEditor：显示 id 也不影响功能。
        }
      }
      // 启动早期 roster 还是空数组（还没加载完）时，把这个 id 缓存下来就等于**永久**钉住：
      // 面板每 3 秒轮询，但从此再也不问 roster。只有 roster 已经答话（非空）、或者确实
      // 拿到了显示名，才认为这次结果可信。空 roster 是最多每 3 秒问一次，代价可忽略。
      if (name !== presetId || (Array.isArray(roster) && roster.length > 0)) presetNames.set(presetId, name)
      return name
    }

    const handlers = {
      async state(body) {
        const sessionId = body?.sessionId
        const agent = agentOf(sessionId)
        const session = agent?.session
        // 会话还没就绪：面板据此禁用滑条、不谎报「这个会话没有预设」。
        const known = session !== undefined
        const measure = session === undefined ? undefined : pressureOf(ctx, session)
        const count = await countOf(session)
        const scope = thresholdScopeOf(session)
        // 会话正在跑一轮时官方 /compact 会直接拒绝（"agent is not idle"），
        // 面板据此把「立即压缩」变灰，而不是让用户点了才吃一句英文报错。
        const busy = agent !== undefined && agent.status !== 'idle'
        return {
          ok: true,
          known,
          threshold: scope.threshold,
          // 阈值按预设分开存：面板要说清这一格属于谁、别的预设用多少。
          defaultThreshold: thresholdOf(settings),
          presetId: scope.presetId ?? undefined,
          presetName: await presetNameOf(scope.presetId),
          presetThreshold: scope.override,
          usedTokens: measure?.usedTokens,
          contextWindow: measure?.contextWindow,
          ratio: ratioOf(measure),
          compactable: agent !== undefined && known && !busy,
          busy,
          // 这个会话是否已经排了一条「到点再压」的压缩命令（面板/输入条据此显示排队中）。
          queued: session === undefined ? false : queuedCompactions.has(session.id),
          // bili 的 gate 一挂上就把所有 preset 的 /compact 与 compaction-basic 关掉，
          // 压缩入口只剩它自己的 compress 工具（profile 作用域注册，这里查得到）。
          owner: biliActive() ? 'bili' : 'dsh',
          compressAvailable: hasCompressTool(tools),
          // 这个会话累计成功压缩次数（含手动 /compact），以及失败次数与最近一次成功时间。
          compactCount: count?.total ?? 0,
          compactFailed: count?.failed ?? 0,
          lastCompactAt: count?.lastAt === undefined || count.lastAt === 0 ? undefined : count.lastAt,
        }
      },
      async threshold(body) {
        const agent = agentOf(body?.sessionId)
        const session = agent?.session
        // 连 session 都拿不到时绝不能往下走：`presetIdOf(undefined)` 也回 null，
        // 会把这次的值写进「没有预设」共用的 default 桶，看着保存成功、实际谁也没改。
        if (agent === undefined || session === undefined) {
          return { ok: false, message: '拿不到这个会话（可能已归档或正在切换），阈值没有保存。' }
        }
        const presetId = presetIdOf(ctx, session)
        const defaultThreshold = thresholdOf(settings)
        const presetName = await presetNameOf(presetId)
        // reset：删掉这个预设的单独值，回到默认阈值。
        if (body?.reset === true) {
          try {
            clearThreshold(ctx, presetId)
          } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) }
          }
          return {
            ok: true,
            reset: true,
            threshold: defaultThreshold,
            defaultThreshold,
            presetId: presetId ?? undefined,
            presetName,
            presetThreshold: undefined,
          }
        }
        const value = body?.threshold
        const checked = checkThreshold(value)
        if (checked.ok !== true) return checked
        const rounded = checked.threshold
        try {
          saveThreshold(ctx, presetId, rounded)
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
        return {
          ok: true,
          threshold: rounded,
          defaultThreshold,
          presetId: presetId ?? undefined,
          presetName,
          presetThreshold: rounded,
          rounded,
        }
      },
      async run(body) {
        if (biliActive()) {
          return { ok: false, message: '压缩已由 bili 接管，请直接调用 compress 工具；官方 /compact 已被它的 gate 关掉。' }
        }
        const agent = agentOf(body?.sessionId)
        if (agent === undefined) return { ok: false, message: '这个会话当前没有可用的 agent（可能已归档或正在切换）。' }
        // 官方 /compact 要求 agent 空闲；这里先挡一次，客户端拿到的 busy 快照可能已经过期。
        if (agent.status !== 'idle') {
          return { ok: false, kind: 'busy', message: '会话正在运行，空闲后才能压缩。' }
        }
        // 排队里已经有这件事了：precheck 通过后直接替用户跑掉，不然会压两次。
        // precheck 失败时不能先删队列：那等于「压缩没发生，排队状态却被吞了」。
        const id = agent.session?.id
        const pre = await precheck(agent)
        if (pre !== undefined) return pre
        if (typeof id === 'string') queuedCompactions.delete(id)
        return runCompactCommand(ctx, agent)
      },
      /**
       * 排队压缩：空闲就立刻跑掉（用户不会想为了「排队」白等一轮），
       * 运行中才记下来，等 agent 真正空闲时执行一次。
       */
      async queue(body) {
        if (biliActive()) {
          return { ok: false, message: '压缩已由 bili 接管，请直接调用 compress 工具；官方 /compact 已被它的 gate 关掉。' }
        }
        const agent = agentOf(body?.sessionId)
        if (agent === undefined) return { ok: false, message: '这个会话当前没有可用的 agent（可能已归档或正在切换）。' }
        const id = agent.session?.id
        if (typeof id !== 'string' || id === '') {
          return { ok: false, message: '这个会话当前没有可用的 agent（可能已归档或正在切换）。' }
        }
        // 重复入队没有意义（也只该报一次「已在排队」）。
        if (queuedCompactions.has(id)) {
          return { ok: true, queued: true, already: true, message: '压缩已经在排队了，本轮结束后执行。' }
        }
        const pre = await precheck(agent)
        if (pre !== undefined) return pre
        if (agent.status === 'idle') {
          // 空闲就顺手跑掉，但**不等**它：一次压缩要几十秒，没必要让这个 HTTP
          // 请求一直挂着，面板的占用圆环与计次会自己更新。
          //
          // 但「已开始压缩」必须是一句真话：宿主没挂 /compact（或列表里没有它）时
          // execute 只会返回 undefined，用户却会看到成功提示，排队的压缩就这么
          // 静默消失。先问命令目录，确认存在再启动。
          const compactRegistered = (() => {
            try {
              const names = commands.list?.(agent)
              if (!Array.isArray(names)) return true
              return names.some((entry) => entry?.name === 'compact')
            } catch {
              return true
            }
          })()
          if (!compactRegistered) {
            return { ok: false, kind: 'missing', message: '当前模式没有 /compact 命令，压缩没有执行。' }
          }
          void runCompactCommand(ctx, agent).then((payload) => {
            // 后台失败（例如刚好被别的驱动占住）至少要留下一条日志；
            // 路由已经回过 200，不能在 HTTP 里改写结果。
            if (payload.ok !== true) {
              ctx.logger?.warn?.(`[compact-panel] immediate /compact for ${id} did not succeed: ${payload.message}`)
            }
          })
          return { ok: true, queued: false, ranNow: true, message: '已开始压缩。' }
        }
        queuedCompactions.set(id, { at: Date.now(), tries: 0 })
        return { ok: true, queued: true, message: '压缩已排队，本轮结束后自动执行。' }
      },
      /** 取消排队；没排队也算成功（幂等，重复点不报错）。 */
      async cancel(body) {
        const agent = agentOf(body?.sessionId)
        const id = agent?.session?.id
        if (typeof id !== 'string' || id === '') return { ok: false, message: '拿不到这个会话。' }
        const cancelled = queuedCompactions.delete(id)
        return { ok: true, cancelled, queued: false }
      },
    }

    const route = (path, handler) =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTES}/compact/${path}`,
        // 0.3.0 的 WebRoute.auth 默认就是 required，这里显式写出来：本插件的入口只该在
        // WebServer 已完成来源+凭据准入、并把 owner Peer 传进来之后才运行。
        auth: 'required',
        handler: async (request, response, peer) => {
          // 宿主已经认证过这个请求（webserver/authorize -> connection.admit），别再自己
          // 调 connection.admit(request)：那会从本插件上下文读嵌套的 connection.authentication，
          // 因未 inject 而抛错，被误判成 403 forbidden（见 isTrusted 上方说明）。
          // 有 Peer 时必须属于 owner；没有 Peer 只可能是尚未做路由认证的旧宿主，退回环回校验。
          if (peer !== undefined && peer?.principal?.kind !== 'owner') {
            writeJson(response, 403, { ok: false, message: 'forbidden' })
            return
          }
          if (!isTrusted(request)) {
            writeJson(response, 403, { ok: false, message: 'forbidden' })
            return
          }
          if (request.method !== 'POST') {
            writeJson(response, 405, { ok: false, message: 'method not allowed' })
            return
          }
          const body = await readBody(request)
          if (body === undefined) {
            writeJson(response, 400, { ok: false, message: '请求体不是合法 JSON。' })
            return
          }
          try {
            writeJson(response, 200, await handler(body))
          } catch (error) {
            writeJson(response, 200, { ok: false, message: error instanceof Error ? error.message : String(error) })
          }
        },
      })

    scoped.effect(() => {
      const disposers = [
        route('state', handlers.state),
        route('threshold', handlers.threshold),
        route('run', handlers.run),
        // 排队：发送方式为「排队」时，`/compact` 不再当场吃 busy，而是记下来等空闲点。
        route('queue', handlers.queue),
        route('cancel', handlers.cancel),
      ]
      return () => {
        for (const dispose of disposers) dispose?.()
      }
    }, 'compact-control: routes')
  })
}
