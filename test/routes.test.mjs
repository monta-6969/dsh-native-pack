// 集成自检：用假 ctx 真正 apply 一次 compact-control.js，再按 HTTP 语义调用它挂上的路由。
// 目的不是替代浏览器，而是把路由层（校验、payload 形状、错误分支）跑一遍。
import { fileURLToPath } from 'node:url'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url))).replaceAll('\\', '/')
const dir = mkdtempSync(join(tmpdir(), 'cp-route-'))
process.env.DSH_PROFILE_DIR = dir
const prefsFile = join(dir, 'dsh-native-pack.prefs.json')
const resetPrefs = () => { if (existsSync(prefsFile)) rmSync(prefsFile) }

let pass = 0
const failures = []
const check = (name, condition, detail = '') => {
  if (condition) { pass += 1; return }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}

// ---- 假宿主 ----
const DEFAULT = 0.27
/** 假的旧 provider 采样：始终停在 178,000，用来证明 state 不读这个滞后值。 */
const STALE_PRESSURE = 178000
/** 当前“下一请求”占用；只有列在这里的会话才有 measure().totalTokens。 */
const measuredTotals = new Map([
  ['s-cordis', 93104],
  ['s-near', 900000],
  ['s-over', 900001],
])
/** 32 个工具不太好造，用一个 36k 字符的工具描述近似：旧代码会额外加 ~10.3k token。 */
const bigTools = [{ name: 't', description: 'x'.repeat(36000) }]
const sessions = {
  cordis: { id: 's-cordis', presetId: 'cordis' },
  plain: { id: 's-plain', presetId: null },
  near: { id: 's-near', presetId: null, surface: { nodes: [1, 2, 3] }, requestHeader: () => ({ tools: bigTools }) },
  over: { id: 's-over', presetId: null, surface: { nodes: [1, 2, 3] }, requestHeader: () => ({ tools: bigTools }) },
}
const agents = {
  's-cordis': { status: 'idle', session: sessions.cordis },
  's-plain': { status: 'idle', session: sessions.plain },
  's-busy': { status: 'running', session: { id: 's-busy', presetId: 'cordis' } },
  's-near': { status: 'idle', session: sessions.near },
  's-over': { status: 'idle', session: sessions.over },
}
const countState = { total: 3, failed: 1, lastAt: 1700000000000 }
const routes = new Map()
/** 记录每条路由声明的宿主 auth 策略（新代码必须显式写 required）。 */
const routeAuth = new Map()
const disposers = []
/** agent/status 的监听器（排队压缩靠它落地）。 */
const statusListeners = []
const executed = []

/** 假的命令服务：「执行」一次就记一笔，方便断言到底压了没有、压的是谁。 */
const commandService = {
  execute: async (agent, line) => {
    executed.push({ id: agent?.session?.id, line })
    await Promise.resolve()
    return { result: { kind: 'success', text: 'Compacted 12 items.' } }
  }
}

const ctx = {
  sessionProjections: { register: () => Promise.resolve({ stateOf: () => countState }) },
  on(name, listener) {
    if (name === 'agent/status') statusListeners.push(listener)
    return () => {}
  },
  get(name) {
    if (name === 'agentPresets')
      return {
        presetForSession: (session) => session?.presetId ?? null,
        list: async () => [{ id: 'cordis', name: '编码' }]
      }
    if (name === 'tokenMeter')
      return {
        // rc.4 的真实 contextPressure() 只给最近一次 provider 采样；刻意与 measure 不同。
        contextPressure: () => ({ pressureTokens: STALE_PRESSURE, contextWindow: 1000000 }),
        measure: (session) => {
          const totalTokens = measuredTotals.get(session?.id)
          return totalTokens === undefined ? undefined : { totalTokens }
        }
      }
    if (name === 'configEditor') return { entries: () => [] }
    if (name === 'llm') return { resolveModelInfo: async () => ({ context: { contextWindow: 1000000 } }) }
    if (name === 'settings') return { describe: () => [{ ns: 'auto-compact', value: { threshold: DEFAULT } }] }
    if (name === 'commands') return commandService
    if (name === 'agents') return { get: (id) => agents[id] }
    return undefined
  },
  inject(_names, callback) {
    const scoped = {
      webServer: {
        register: ({ path, handler, auth }) => {
          routes.set(path, handler)
          routeAuth.set(path, auth)
          return () => { routes.delete(path); routeAuth.delete(path) }
        }
      },
      agents: { get: (id) => agents[id] },
      commands: commandService,
      tools: { get: () => undefined },
      settings: { describe: () => [{ ns: 'auto-compact', value: { threshold: DEFAULT } }] },
      // 0.3.0-rc.4 的真实行为：在没 inject connection.authentication 的插件上下文里
      // 调 connection.admit() 会抛 Cordis 的 inject 错。路由不该再调它。
      connection: { admit: () => { throw new Error('cannot get property "connection.authentication" without inject') } },
      on: () => () => {}
    }
    scoped.effect = (factory) => { disposers.push(factory()) }
    callback(scoped)
  },
  effect(factory) {
    const dispose = factory()
    return typeof dispose === 'function' ? dispose : () => {}
  }
}

const { apply, checkThreshold } = await import(`file:///${PLUGIN}/src/index.js`)
apply(ctx)
check('0.1 五个路由都挂上', routes.size === 5, [...routes.keys()].join(','))

// ---- 假 HTTP ----
const makeRequest = (body, { method = 'POST', origin = 'http://127.0.0.1:54581', host = '127.0.0.1:54581', raw } = {}) => {
  const chunks = raw !== undefined ? [Buffer.from(raw)] : body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    headers: { host, origin, 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    }
  }
}
const makeResponse = () => {
  const out = { status: undefined, body: undefined }
  out.writeHead = (status) => { out.status = status }
  out.end = (payload) => { out.body = payload === undefined ? undefined : JSON.parse(payload) }
  return out
}
const callRoute = async (route, body, options) => {
  const response = makeResponse()
  // 0.3.0 的 handler 第三个参数是 webserver/authorize 选定的 Peer；默认模拟旧宿主（不传）。
  await routes.get(`/api/coding-next/compact/${route}`)(makeRequest(body, options), response, options?.peer)
  return { status: response.status, payload: response.body }
}

// ---- state ----
resetPrefs()
{
  const { payload } = await callRoute('state', { sessionId: 's-cordis' })
  check('1.1 state ok', payload.ok === true)
  check('1.2 无单独值时用默认', payload.threshold === DEFAULT, String(payload.threshold))
  check('1.3 defaultThreshold 上报', payload.defaultThreshold === DEFAULT)
  check('1.4 presetId 上报', payload.presetId === 'cordis', String(payload.presetId))
  check('1.5 presetName 用显示名', payload.presetName === '编码', String(payload.presetName))
  check('1.6 presetThreshold 缺省', payload.presetThreshold === undefined)
  check('1.7 计次来自投影', payload.compactCount === 3 && payload.compactFailed === 1)
  check('1.8 lastCompactAt', payload.lastCompactAt === 1700000000000)
  check(
    '1.9 占用读数用「下一次请求」口径（measure 93,104），不是滞后的采样 178,000',
    payload.usedTokens === 93104 && payload.contextWindow === 1000000,
    `usedTokens=${payload.usedTokens}`,
  )
  check('1.10 idle → compactable', payload.compactable === true && payload.busy === false)
}

// ---- 保存 ----
{
  const { status, payload } = await callRoute('threshold', { sessionId: 's-cordis', threshold: 0.3 })
  check('2.1 保存 ok', status === 200 && payload.ok === true, JSON.stringify(payload))
  check('2.2 回显 0.3', payload.threshold === 0.3)
  check('2.3 回显 presetThreshold', payload.presetThreshold === 0.3)
  check('2.4 回显 presetName', payload.presetName === '编码')
  const file = JSON.parse(readFileSync(prefsFile, 'utf8'))
  check('2.5 落盘键正确', file.thresholds.cordis === 0.3, JSON.stringify(file))
  const after = await callRoute('state', { sessionId: 's-cordis' })
  check('2.6 state 立刻反映新值', after.payload.threshold === 0.3)
  const other = await callRoute('state', { sessionId: 's-plain' })
  check('2.7 别的预设不受影响', other.payload.threshold === DEFAULT, String(other.payload.threshold))
}

// ---- 两个预设各设各的 ----
{
  await callRoute('threshold', { sessionId: 's-cordis', threshold: 0.31 })
  await callRoute('threshold', { sessionId: 's-plain', threshold: 0.12 })
  const file = JSON.parse(readFileSync(prefsFile, 'utf8'))
  check('3.1 cordis 更新', file.thresholds.cordis === 0.31)
  check('3.2 无预设会话单独存 default', file.thresholds.default === 0.12, JSON.stringify(file))
  const plain = await callRoute('state', { sessionId: 's-plain' })
  check('3.3 无预设会话 presetId 缺省', plain.payload.presetId === undefined)
  check('3.4 无预设会话 presetName 缺省', plain.payload.presetName === undefined)
  check('3.5 无预设会话用 default 桶', plain.payload.threshold === 0.12)
  check('3.6 无预设会话 presetThreshold 有值', plain.payload.presetThreshold === 0.12)
}

// ---- reset ----
{
  const { payload } = await callRoute('threshold', { sessionId: 's-cordis', reset: true })
  check('4.1 reset ok', payload.ok === true && payload.reset === true)
  check('4.2 reset 回到默认', payload.threshold === DEFAULT, String(payload.threshold))
  check('4.3 reset 回显 presetThreshold 空', payload.presetThreshold === undefined)
  const file = JSON.parse(readFileSync(prefsFile, 'utf8'))
  check('4.4 只删该预设', file.thresholds.cordis === undefined && file.thresholds.default === 0.12, JSON.stringify(file))
  const again = await callRoute('threshold', { sessionId: 's-cordis', reset: true })
  check('4.5 重复 reset 也成功', again.payload.ok === true)
}

// ---- 错误分支 ----
{
  const gone = await callRoute('threshold', { sessionId: 's-nope', threshold: 0.3 })
  check('5.1 未知会话拒绝', gone.payload.ok === false && typeof gone.payload.message === 'string')
  const busy = await callRoute('threshold', { sessionId: 's-busy', threshold: 0.3 })
  check('5.2 运行中的会话照样能存（只是不许压缩）', busy.payload.ok === true)
  const zero = await callRoute('threshold', { sessionId: 's-cordis', threshold: 0 })
  check('5.3 0 被拒', zero.payload.ok === false)
  const hundred = await callRoute('threshold', { sessionId: 's-cordis', threshold: 1 })
  check('5.4 1 被拒', hundred.payload.ok === false)
  const text = await callRoute('threshold', { sessionId: 's-cordis', threshold: '0.3' })
  check('5.5 字符串被拒', text.payload.ok === false)
  const noBody = await callRoute('threshold', {})
  check('5.6 空 body 不炸', noBody.payload.ok === false)
  const badJson = await callRoute('threshold', undefined, { raw: '{not json' })
  check('5.7 坏 JSON → 400', badJson.status === 400 && badJson.payload.ok === false)
  const get = await callRoute('state', undefined, { method: 'GET' })
  check('5.8 GET → 405', get.status === 405)
  const foreignOrigin = await callRoute('state', { sessionId: 's-cordis' }, { origin: 'http://evil.example' })
  check('5.9 跨源 Origin → 403', foreignOrigin.status === 403)
  const foreignHost = await callRoute('state', { sessionId: 's-cordis' }, { host: 'evil.example:54581' })
  check('5.10 非回环 Host → 403', foreignHost.status === 403)
  const nonOwner = await callRoute('state', { sessionId: 's-cordis' }, { peer: { principal: { kind: 'limited' } } })
  check('5.11 非 owner Peer → 403', nonOwner.status === 403, JSON.stringify(nonOwner))
  const owner = await callRoute('state', { sessionId: 's-cordis' }, { peer: { principal: { kind: 'owner' } } })
  check('5.12 已由宿主准入的 owner Peer 正常放行', owner.status === 200 && owner.payload.ok === true, JSON.stringify(owner.payload))
  check(
    '5.13 每个入口都声明宿主 auth: required',
    routeAuth.size === 5 && [...routeAuth.values()].every((value) => value === 'required'),
    JSON.stringify([...routeAuth.entries()])
  )
}

// ---- 归档会话 ----
{
  const archived = await callRoute('state', { sessionId: 's-gone' })
  check('6.1 归档会话仍回 ok', archived.payload.ok === true, JSON.stringify(archived.payload))
  check('6.2 归档会话阈值退默认', archived.payload.threshold === DEFAULT)
  check('6.3 归档会话不可压缩', archived.payload.compactable === false)
  check('6.4 归档会话 presetId 缺省', archived.payload.presetId === undefined)
}

// ---- run ----
{
  const { payload } = await callRoute('run', { sessionId: 's-busy' })
  check('7.1 运行中拒绝压缩', payload.ok === false && payload.kind === 'busy')
  const missing = await callRoute('run', { sessionId: 's-nope' })
  check('7.2 未知会话拒绝', missing.payload.ok === false)
}

// ---- 排队压缩：运行中入队，空闲点执行 ----
{
  agents['s-busy'].status = 'running'
  const first = await callRoute('queue', { sessionId: 's-busy' })
  check('9.1 运行中入队', first.payload.ok === true && first.payload.queued === true, JSON.stringify(first.payload))
  check('9.2 入队时不执行', executed.length === 0, JSON.stringify(executed))
  const state = await callRoute('state', { sessionId: 's-busy' })
  check('9.3 state 报告排队中', state.payload.queued === true)
  const again = await callRoute('queue', { sessionId: 's-busy' })
  check('9.4 重复入队不叠加', again.payload.ok === true && again.payload.already === true, JSON.stringify(again.payload))
  const other = await callRoute('state', { sessionId: 's-cordis' })
  check('9.5 别的会话不受影响', other.payload.queued === false)
}

// ---- 到点执行：agent 空闲那一拍 ----
{
  agents['s-busy'].status = 'idle'
  for (const listener of statusListeners) listener({ agent: agents['s-busy'], status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('10.1 空闲点执行了一次', executed.length === 1 && executed[0].id === 's-busy', JSON.stringify(executed))
  check('10.2 执行的是官方 /compact', executed[0]?.line === '/compact', String(executed[0]?.line))
  const state = await callRoute('state', { sessionId: 's-busy' })
  check('10.3 执行后队列清空', state.payload.queued === false)
  for (const listener of statusListeners) listener({ agent: agents['s-busy'], status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('10.4 不会重复执行', executed.length === 1, JSON.stringify(executed))
}

// ---- 空闲时排队 = 立刻开始（不多等一轮）----
{
  const { payload } = await callRoute('queue', { sessionId: 's-cordis' })
  check('11.1 空闲时排队直接开跑', payload.ok === true && payload.ranNow === true, JSON.stringify(payload))
  check('11.2 ranNow 不显示排队', payload.queued !== true)
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('11.3 确实执行了', executed.some((entry) => entry.id === 's-cordis'), JSON.stringify(executed))
  const state = await callRoute('state', { sessionId: 's-cordis' })
  check('11.4 不留排队状态', state.payload.queued === false)
}

// ---- 取消排队 ----
{
  agents['s-busy'].status = 'running'
  await callRoute('queue', { sessionId: 's-busy' })
  const cancelled = await callRoute('cancel', { sessionId: 's-busy' })
  check('12.1 取消成功', cancelled.payload.ok === true && cancelled.payload.cancelled === true, JSON.stringify(cancelled.payload))
  const state = await callRoute('state', { sessionId: 's-busy' })
  check('12.2 队列里没了', state.payload.queued === false)
  agents['s-busy'].status = 'idle'
  const before = executed.length
  for (const listener of statusListeners) listener({ agent: agents['s-busy'], status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('12.3 取消后到点也不执行', executed.length === before, JSON.stringify(executed))
  const noop = await callRoute('cancel', { sessionId: 's-busy' })
  check('12.4 重复取消不报错', noop.payload.ok === true && noop.payload.cancelled === false)
}

// ---- 排队接口的错误分支 ----
{
  const missing = await callRoute('queue', { sessionId: 's-nope' })
  check('13.1 未知会话拒绝入队', missing.payload.ok === false, JSON.stringify(missing.payload))
  const noBody = await callRoute('queue', {})
  check('13.2 空 body 不炸', noBody.payload.ok === false)
}

// ---- 空闲队列：先确认 /compact 真的存在 ----
{
  const before = executed.length
  commandService.list = () => [{ name: 'threshold' }]
  const missing = await callRoute('queue', { sessionId: 's-cordis' })
  check('14.1 缺 /compact 时明确失败', missing.payload.ok === false && missing.payload.kind === 'missing', JSON.stringify(missing.payload))
  check('14.2 没有假装开始压缩', !String(missing.payload.message).includes('已开始'), String(missing.payload.message))
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('14.3 缺命令时确实没执行', executed.length === before, JSON.stringify(executed))
  commandService.list = () => [{ name: 'compact' }]
  const started = await callRoute('queue', { sessionId: 's-cordis' })
  check('14.4 命令在时才开始', started.payload.ok === true && started.payload.ranNow === true, JSON.stringify(started.payload))
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('14.5 真的执行了一次', executed.length === before + 1, JSON.stringify(executed))
  delete commandService.list
}
// ---- F3：摘要预检不要把工具定义算两遍（tokens 已是含工具的 measure().totalTokens）----
{
  const near = await callRoute('run', { sessionId: 's-near' })
  check(
    '15.1 恰在 90% 上限（900,000）且工具已含在 measure 内 → 不误拒为 too-large',
    near.payload.ok === true,
    JSON.stringify(near.payload),
  )
  const over = await callRoute('run', { sessionId: 's-over' })
  check(
    '15.2 真正超过 90%（900,001）→ 仍拒绝为 too-large',
    over.payload.ok === false && over.payload.kind === 'too-large',
    JSON.stringify(over.payload),
  )
  check(
    '15.3 拒绝文案保留工具定义说明（仅展示，不参与 tokens 求和）',
    /其中工具定义约/.test(over.payload.message ?? ''),
    String(over.payload.message),
  )
}

// ---- 卸载 ----
{
  check('8.1 卸载函数已注册', disposers.length === 1)
  disposers[0]()
  check('8.2 卸载后路由清空', routes.size === 0, [...routes.keys()].join(','))
}

console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`)
for (const failure of failures) console.log(`  FAIL ${failure}`)
rmSync(dir, { recursive: true, force: true })
process.exitCode = failures.length === 0 ? 0 : 1
