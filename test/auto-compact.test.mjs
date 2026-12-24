// 集成自检：假 ctx + 假事件，验证 auto-compact 的触发判定是否真的按「预设」取阈值。
// 重点是「阈值按预设分开」这条线：同一份日志里 cordis 走 0.17、别的预设走默认 0.27。
import { fileURLToPath } from 'node:url'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url))).replaceAll('\\', '/')
const dir = mkdtempSync(join(tmpdir(), 'cp-auto-'))
process.env.DSH_PROFILE_DIR = dir
const prefsFile = join(dir, 'dsh-native-pack.prefs.json')
const logFile = join(dir, 'auto-compact.log')

let pass = 0
const failures = []
const check = (name, condition, detail = '') => {
  if (condition) { pass += 1; return }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

// ---- 假宿主 ----
const PRESETS = { 's-cordis': 'cordis', 's-ptc': 'ptc', 's-none': null }
const WINDOW = 1000000
/** 当前“下一请求”占用（set 在 pressure），用于 tokenMeter.measure().totalTokens。 */
const pressure = new Map()
/** 最近一次 provider 采样（set 在 sampled），模拟滞后的 contextPressure().pressureTokens。 */
const sampled = new Map()
const agents = {}
const executes = []
const listeners = new Map()

const makeAgent = (id, presetId) => {
  const session = { id, presetId }
  const agent = {
    id,
    status: 'idle',
    session,
    options: { provider: 'p', model: 'm' }
  }
  agents[id] = agent
  return agent
}

const ctx = {
  on(name, fn, options) {
    const list = listeners.get(name) ?? []
    list.push({ fn, options })
    listeners.set(name, list)
  },
  effect(factory, _label) { factory() },
  get(name) {
    if (name === 'tokenMeter')
      return {
        contextPressure: (session) => {
          const used = sampled.get(session.id) ?? pressure.get(session.id)
          return used === undefined ? undefined : { pressureTokens: used, contextWindow: WINDOW }
        },
        measure: (session) => {
          const used = pressure.get(session.id)
          return used === undefined ? undefined : { totalTokens: used }
        }
      }
    if (name === 'settings') return { describe: () => [{ ns: 'auto-compact', value: { threshold: 0.27 } }] }
    if (name === 'agents') return { list: () => Object.values(agents) }
    if (name === 'commands') return { list: () => [{ name: 'compact' }] }
    if (name === 'agentPresets')
      return { presetForSession: (session) => PRESETS[session.id] ?? null }
    if (name === 'goals') return { get: () => undefined }
    return undefined
  },
  commands: {
    execute: async (agent, command) => {
      executes.push({ id: agent.session.id, command, preset: PRESETS[agent.session.id] })
      return { result: { kind: 'success', text: 'Compacted 10 items.' } }
    }
  }
}

const { apply } = await import(`file:///${PLUGIN}/src/compact/auto-compact.js`)
apply(ctx, { threshold: 0.27 })
const fire = (name, ...args) => {
  for (const { fn } of listeners.get(name) ?? []) fn(...args)
}
const turnEnd = (agent) => fire('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'stop' } } })
const idle = (agent) => fire('agent/status', { agent, status: 'idle' })

// 有单独值的预设：cordis = 0.17；ptc 不设，走默认 0.27
writeFileSync(prefsFile, JSON.stringify({ thresholds: { cordis: 0.17 } }), 'utf8')

// ---- 1. cordis 在 20%（高于 0.17，低于 0.27）→ 应触发 ----
{
  const agent = makeAgent('s-cordis', 'cordis')
  pressure.set('s-cordis', 200000)
  turnEnd(agent)
  await idle(agent)
  await tick()
  check('1.1 按预设 0.17 触发', executes.length === 1, `executes=${executes.length}`)
  check('1.2 打的是 /compact', executes[0]?.command === '/compact')
  const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
  check('1.3 日志写明 preset 与阈值', /preset=cordis/.test(log) && /threshold=0\.17/.test(log), log.slice(-300))
}

// ---- 2. ptc 在 20%（低于默认 0.27）→ 不触发 ----
{
  const agent = makeAgent('s-ptc', 'ptc')
  pressure.set('s-ptc', 200000)
  turnEnd(agent)
  await idle(agent)
  await tick()
  check('2.1 默认阈值不触发', executes.filter((e) => e.id === 's-ptc').length === 0)
}

// ---- 3. ptc 涨到 30%（高于默认 0.27）→ 触发 ----
{
  const agent = agents['s-ptc']
  pressure.set('s-ptc', 300000)
  turnEnd(agent)
  await idle(agent)
  await tick()
  check('3.1 超过默认阈值后触发', executes.filter((e) => e.id === 's-ptc').length === 1)
  const log = readFileSync(logFile, 'utf8')
  check('3.2 日志把该会话记成 preset=ptc', /ptc.*threshold=0\.27/.test(log.split('\n').filter((l) => l.includes('s-ptc') && l.includes('attempt')).join('\n')))
}

// ---- 4. 改文件后立刻生效（不重启插件）----
{
  // 改成 0.8（不是 0.9）：摘要预检在 90% 处会主动跳过，这里只验证阈值热更新。
  writeFileSync(prefsFile, JSON.stringify({ thresholds: { cordis: 0.8 } }), 'utf8')
  const agent = makeAgent('s-none', null)
  pressure.set('s-none', 500000)
  turnEnd(agent)
  await idle(agent)
  await tick()
  // 无预设的会话用 default 桶（没设过）→ 0.27，50% 仍应触发，但这不是本用例重点；
  // 重点是 cordis 的 0.17 已被改成 0.8：
  const before = executes.filter((e) => e.id === 's-cordis').length
  pressure.set('s-cordis', 400000) // 40% < 80%
  // 新状态对象：清掉旧锚点靠 compaction/end 之外的方式做不到，所以换一个会话来验证
  const another = makeAgent('s-cordis-2', 'cordis')
  PRESETS['s-cordis-2'] = 'cordis'
  pressure.set('s-cordis-2', 400000)
  turnEnd(another)
  await idle(another)
  await tick()
  check('4.1 文件改动立即生效（40% 低于新的 80%）', executes.filter((e) => e.id === 's-cordis-2').length === 0, `cordis 执行=${before}`)

  const third = makeAgent('s-cordis-3', 'cordis')
  PRESETS['s-cordis-3'] = 'cordis'
  pressure.set('s-cordis-3', 850000) // 85% > 80%，但仍低于 90% 摘要预检上限
  turnEnd(third)
  await idle(third)
  await tick()
  check('4.2 85% 高于新的 80% → 触发', executes.filter((e) => e.id === 's-cordis-3').length === 1)
}

// ---- 5. 运行中回避：status 不是 idle 时不触发 ----
{
  const agent = makeAgent('s-ptc', 'ptc')
  agent.status = 'running'
  pressure.set('s-ptc', 900000)
  turnEnd(agent)
  await idle(agent) // 事件说 idle，但对象上仍是 running
  await tick()
  check('5.1 running 时不压缩', executes.filter((e) => e.id === 's-ptc').length === 1, '应仍为 3.1 的那一次')
}

// ---- 6. 同一压力值不重复尝试 ----
{
  const agent = makeAgent('s-ptc', 'ptc')
  PRESETS['s-ptc'] = 'ptc'
  pressure.set('s-ptc', 700000)
  turnEnd(agent)
  await idle(agent)
  await tick()
  const first = executes.filter((e) => e.id === 's-ptc').length
  check('6.1 70% 触发一次', first >= 1)
  // 命令成功但没有 compaction/end 事件 → outcome='empty'，同压力不再重试
  turnEnd(agent)
  await idle(agent)
  await tick()
  const second = executes.filter((e) => e.id === 's-ptc').length
  check('6.2 同压力不重复', second === first, `${first} → ${second}`)
}

// ---- 7. F2：按“下一次请求”判定，不用滞后的 provider 采样 ----
{
  const agent = makeAgent('s-f2', 'ptc')
  PRESETS['s-f2'] = 'ptc'
  pressure.set('s-f2', 285584)
  sampled.set('s-f2', 285584)
  turnEnd(agent)
  await idle(agent)
  await tick()
  check('7.1 旧采样 28.56% 高于阈值 → 触发', executes.filter((e) => e.id === 's-f2').length === 1)
  // 压缩刚完成：measure 立刻反映压后的 93,104，但 provider 还没上报新 usage，
  // contextPressure().pressureTokens 仍停在压缩前的 285,584（27.24%）。
  pressure.set('s-f2', 93104)
  fire('session/event', agent.session, { type: 'compaction/end', data: {} })
  turnEnd(agent)
  await idle(agent)
  await tick()
  check(
    '7.2 压缩后压力采样仍滞后，但不再按旧高压值触发',
    executes.filter((e) => e.id === 's-f2').length === 1,
    `executes=${executes.filter((e) => e.id === 's-f2').length}`,
  )
  // 新采样回来、下一请求真的又过阈值 → 正常触发。
  pressure.set('s-f2', 300000)
  sampled.set('s-f2', 300000)
  turnEnd(agent)
  await idle(agent)
  await tick()
  check('7.3 新占用真的过阈值后照常触发', executes.filter((e) => e.id === 's-f2').length === 2)
}

// ---- 8. F3：摘要预检不重复计工具定义（measure 已含工具）----
{
  const agent = makeAgent('s-f3-ok', 'ptc')
  PRESETS['s-f3-ok'] = 'ptc'
  agent.session.requestHeader = () => ({ tools: [{ name: 't', description: 'x'.repeat(36000) }] })
  pressure.set('s-f3-ok', 900000) // 恰在 90% 上限；旧代码再加 ~10.3k 工具 token 会误拒
  sampled.set('s-f3-ok', 900000)
  turnEnd(agent)
  await idle(agent)
  await tick()
  check(
    '8.1 恰在 90% 上限（900,000）且工具已含在 measure 内 → 不误拒',
    executes.filter((e) => e.id === 's-f3-ok').length === 1,
    `executes=${executes.filter((e) => e.id === 's-f3-ok').length}`,
  )
}

// ---- 9. F3 对照：真正超过 90% 仍要拒绝并只报一次 ----
{
  const agent = makeAgent('s-f3-over', 'ptc')
  PRESETS['s-f3-over'] = 'ptc'
  agent.session.requestHeader = () => ({ tools: [{ name: 't', description: 'x'.repeat(36000) }] })
  pressure.set('s-f3-over', 900001)
  sampled.set('s-f3-over', 900001)
  turnEnd(agent)
  await idle(agent)
  await tick()
  check('9.1 真正超过 90% → 不执行 /compact', executes.filter((e) => e.id === 's-f3-over').length === 0)
  const log = readFileSync(logFile, 'utf8')
  check(
    '9.2 日志写明摘要输入上限',
    /summary input limit/.test(log.split('\n').filter((line) => line.includes('s-f3-over')).join('\n')),
  )
}

console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`)
for (const failure of failures) console.log(`  FAIL ${failure}`)
rmSync(dir, { recursive: true, force: true })
process.exitCode = failures.length === 0 ? 0 : 1
