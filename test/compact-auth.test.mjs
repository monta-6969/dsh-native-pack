// 回归：DSH 0.3.0-rc.4 桌面路径下，压缩面板的五条入口全都被误判成 403 forbidden。
//
// 真实链路（2026-12-17 实测）：
//   dsh-app://app 页面 fetch → Desktop 主进程 forwardWebRequest 注入 dsh-desktop-session cookie、
//   去掉 Origin → WebServer `webserver/authorize`（Connection 监听器）完成来源+凭据准入 →
//   路由 handler 收到 owner Peer → 旧代码在这里又调 connection.admit(request) →
//   admit() 内部读 this.authentication（嵌套服务 connection.authentication），
//   插件上下文没 inject 它，Cordis 抛 `cannot get property "connection.authentication" without inject` →
//   hostRejection 的 catch 返回 403 → 路由写 `{ok:false,message:"forbidden"}`。
//   结果连只读的 compact/state 都 403，面板停在初始值（35%、没有预设、0 次压缩），
//   立即压缩在到达 commands.execute 之前就被拒。
//
// 本文件用「宿主已准入并传入 owner Peer + connection.admit 会抛真实的 inject 错」的假宿主，
// 在旧代码上（会调 admit）应当失败，在新代码上（只信宿主传入的 Peer + 同源环回栅栏）通过。
//
// 第二个回归：0.3.0 settings.describe() 的 ns 是 Loader 的 live id（本机是
// `include:auto-compact`），旧代码只认裸 `auto-compact`，读不到设置面板里的默认阈值 0.27，
// 静默退回 0.35。
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url))).replaceAll('\\', '/')
const dir = mkdtempSync(join(tmpdir(), 'cp-auth-'))
process.env.DSH_PROFILE_DIR = dir

let pass = 0
const failures = []
const check = (name, condition, detail = '') => {
  if (condition) { pass += 1; return }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}

const DEFAULT_FROM_SETTINGS = 0.27
const WINDOW = 1000000
const sessions = {
  's-plain': { id: 's-plain' }, // 没有 preset：screenshot 里的「当前会话没有预设」
}
const agents = {
  's-plain': { status: 'idle', session: sessions['s-plain'] },
}
const executed = []
let settingsRows = [{ ns: 'include:auto-compact', value: { threshold: DEFAULT_FROM_SETTINGS } }]
let admitCalls = 0
let registered = new Map()

const commandService = {
  execute: async (agent, line) => {
    executed.push({ id: agent?.session?.id, line })
    return { result: { kind: 'success', text: 'Compacted 12 items.' } }
  },
}

const ctx = {
  sessionProjections: { register: () => Promise.resolve({ stateOf: () => ({ total: 0, failed: 0, lastAt: 0 }) }) },
  on: () => () => {},
  get(name) {
    if (name === 'agentPresets')
      return { presetForSession: (session) => session?.presetId ?? null, list: async () => [] }
    if (name === 'tokenMeter')
      return { contextPressure: () => ({ pressureTokens: 21300, contextWindow: WINDOW }) }
    if (name === 'configEditor') return { entries: () => [] }
    if (name === 'llm') return { resolveModelInfo: async () => ({ context: { contextWindow: WINDOW } }) }
    if (name === 'settings') return { describe: () => settingsRows }
    if (name === 'commands') return commandService
    if (name === 'agents') return { get: (id) => agents[id] }
    return undefined
  },
  inject(_names, callback) {
    const scoped = {
      webServer: {
        register: (definition) => {
          registered.set(definition.path, definition)
          return () => registered.delete(definition.path)
        },
      },
      agents: { get: (id) => agents[id] },
      commands: commandService,
      tools: { get: () => undefined },
      settings: { describe: () => settingsRows },
      // 0.3.0-rc.4 的真实行为：在没 inject connection.authentication 的插件上下文里调用
      // connection.admit() 会抛这个 Cordis 错；新代码不该再调用它（admitCalls 必须为 0）。
      connection: {
        admit: () => {
          admitCalls += 1
          throw new Error('cannot get property "connection.authentication" without inject')
        },
      },
      on: () => () => {},
    }
    scoped.effect = (factory) => factory()
    callback(scoped)
  },
  effect(factory) {
    const dispose = factory()
    return typeof dispose === 'function' ? dispose : () => {}
  },
}

const { apply } = await import(`file:///${PLUGIN}/src/index.js`)
apply(ctx)

const makeRequest = (body, { method = 'POST', origin = 'http://127.0.0.1:62014', host = '127.0.0.1:62014', raw } = {}) => {
  const chunks = raw !== undefined ? [Buffer.from(raw)] : body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    headers: { host, origin, 'content-type': 'application/json', cookie: 'dsh-desktop-session=test' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}
const makeResponse = () => {
  const out = { status: undefined, body: undefined }
  out.writeHead = (status) => { out.status = status }
  out.end = (payload) => { out.body = payload === undefined ? undefined : JSON.parse(payload) }
  return out
}
const OWNER = { principal: { kind: 'owner' } }
const call = async (route, body, { peer = OWNER, ...options } = {}) => {
  const definition = registered.get(`/api/coding-next/compact/${route}`)
  const response = makeResponse()
  await definition.handler(makeRequest(body, options), response, peer)
  return { status: response.status, payload: response.body, definition }
}

// ---- 1. 入口声明与宿主准入（旧代码：auth 缺失 + 调 admit 抛错 → 全部 403） ----
{
  const names = ['state', 'threshold', 'run', 'queue', 'cancel']
  check(
    '1.1 五条路由都显式声明 auth: required（0.3.0 的默认值，写出来防回退）',
    names.every((name) => registered.get(`/api/coding-next/compact/${name}`)?.auth === 'required'),
    JSON.stringify([...registered.entries()].map(([path, def]) => [path, def.auth]))
  )

  const state = await call('state', { sessionId: 's-plain' })
  check('1.2 宿主已准入的 compact/state 不再被二次 admit 误拒', state.status === 200 && state.payload.ok === true, JSON.stringify(state))
  check('1.3 state 没有被错误地写成 forbidden', state.payload?.message !== 'forbidden', JSON.stringify(state.payload))
  check('1.4 connection.admit 一次都没被调用（新代码不再二次准入）', admitCalls === 0, `admitCalls=${admitCalls}`)

  executed.length = 0
  const run = await call('run', { sessionId: 's-plain' })
  check('1.5 立即压缩到达 commands.execute 并成功', run.status === 200 && run.payload.ok === true, JSON.stringify(run))
  check('1.6 立即压缩执行的是 /compact', executed.length === 1 && executed[0].line === '/compact', JSON.stringify(executed))
  check('1.7 run 也没有调用 connection.admit', admitCalls === 0, `admitCalls=${admitCalls}`)
}

// ---- 2. 宿主准入后，本地栅栏仍然生效（不能因为删掉 admit 就变成谁都能写） ----
{
  executed.length = 0
  const nonOwner = await call('state', { sessionId: 's-plain' }, { peer: { principal: { kind: 'limited' } } })
  check('2.1 非 owner Peer → 403', nonOwner.status === 403 && nonOwner.payload?.message === 'forbidden', JSON.stringify(nonOwner))
  const crossOrigin = await call('run', { sessionId: 's-plain' }, { origin: 'http://evil.example' })
  check('2.2 跨源 Origin → 403，且不会执行压缩', crossOrigin.status === 403 && executed.length === 0, JSON.stringify(crossOrigin))
  const foreignHost = await call('state', { sessionId: 's-plain' }, { host: 'evil.example:62014' })
  check('2.3 非回环 Host → 403', foreignHost.status === 403, JSON.stringify(foreignHost))
  const get = await call('state', { sessionId: 's-plain' }, { method: 'GET' })
  check('2.4 GET 仍为 405', get.status === 405, JSON.stringify(get))
}

// ---- 3. 没有 Peer 的旧宿主：退回环回/同源栅栏（不把老用户挡在门外） ----
{
  const legacy = await call('state', { sessionId: 's-plain' }, { peer: undefined })
  check('3.1 旧宿主（peer 未传）在环回同源下照常工作', legacy.status === 200 && legacy.payload.ok === true, JSON.stringify(legacy))
}

// ---- 4. settings.describe() 的 live ns 解析 ----
{
  // 上面的 state 已经是在 settingsRows = [{ ns: 'include:auto-compact', value: { threshold: 0.27 } }] 下跑的。
  const state = await call('state', { sessionId: 's-plain' })
  check('4.1 从 include:auto-compact 读到设置面板默认阈值 0.27', state.payload?.threshold === DEFAULT_FROM_SETTINGS, JSON.stringify(state.payload))
  check('4.2 defaultThreshold 也是 0.27，而不是内置 0.35', state.payload?.defaultThreshold === DEFAULT_FROM_SETTINGS, JSON.stringify(state.payload))

  // 顶层裸 id 仍然优先；别的包的 `foo:auto-compact` / 相似后缀不能被误当成这一行。
  settingsRows = [
    { ns: 'include:auto-compact', value: { threshold: 0.5 } },
    { ns: 'auto-compact', value: { threshold: 0.42 } },
  ]
  const exact = await call('state', { sessionId: 's-plain' })
  check('4.3 顶层裸 id 精确匹配优先于带前缀的同名行', exact.payload?.threshold === 0.42 && exact.payload?.defaultThreshold === 0.42, JSON.stringify(exact.payload))

  settingsRows = [
    { ns: 'group:auto-compact', value: { threshold: 0.31 } },
    { ns: 'include:not-auto-compact', value: { threshold: 0.9 } },
  ]
  const suffix = await call('state', { sessionId: 's-plain' })
  check('4.4 任意 `:<裸id>` 分组前缀可命中，相似 id 不误中', suffix.payload?.threshold === 0.31 && suffix.payload?.defaultThreshold === 0.31, JSON.stringify(suffix.payload))

  // 每个预设仍有自己的单独值覆盖默认值；默认值来自 live-ns 的 settings 行。
  settingsRows = [{ ns: 'include:auto-compact', value: { threshold: 0.27 } }]
  const cordis = { id: 's-cordis', presetId: 'cordis' }
  agents['s-cordis'] = { status: 'idle', session: cordis }
  writeFileSync(join(dir, 'dsh-native-pack.prefs.json'), JSON.stringify({ thresholds: { cordis: 0.17 } }), 'utf8')
  const scoped = await call('state', { sessionId: 's-cordis' })
  check('4.5 预设单独值 0.17 覆盖 live-ns 默认值 0.27', scoped.payload?.threshold === 0.17 && scoped.payload?.defaultThreshold === 0.27, JSON.stringify(scoped.payload))

  // 设置行读不到 / describe 抛错时仍退回内置 0.35，不让面板崩掉。
  settingsRows = []
  const fallback = await call('state', { sessionId: 's-plain' })
  check('4.6 设置行缺失时退回内置 0.35', fallback.payload?.threshold === 0.35 && fallback.payload?.defaultThreshold === 0.35, JSON.stringify(fallback.payload))
}

// ---- 5. findSettingsRow 的纯函数契约 ----
{
  const { findSettingsRow } = await import(`file:///${PLUGIN}/src/compact/prefs.js`)
  if (typeof findSettingsRow !== 'function') {
    // 旧代码没有这个解析函数：五条断言一起失败，而不是在 import 处把整个文件炸掉。
    check('5.1 prefs.js 导出 findSettingsRow', false, 'findSettingsRow is not exported')
    check('5.2 describe 抛错返回 undefined 而不抛出', false, 'no resolver')
    check('5.3 空/非数组 describe 返回 undefined', false, 'no resolver')
    check('5.4 相似 id 不误中', false, 'no resolver')
  } else {
    const rows = [{ ns: 'include:auto-compact', value: { threshold: 0.27 } }]
    check('5.1 include: 前缀命中', findSettingsRow({ describe: () => rows }, 'auto-compact')?.ns === 'include:auto-compact')
    check('5.2 describe 抛错返回 undefined 而不抛出', findSettingsRow({ describe: () => { throw new Error('not ready') } }, 'auto-compact') === undefined)
    check('5.3 空/非数组 describe 返回 undefined', findSettingsRow({ describe: () => undefined }, 'auto-compact') === undefined && findSettingsRow(undefined, 'auto-compact') === undefined)
    check('5.4 相似 id 不误中', findSettingsRow({ describe: () => [{ ns: 'include:auto-compact-extra' }, { ns: 'x:not-auto-compact' }] }, 'auto-compact') === undefined)
  }
}

rmSync(dir, { recursive: true, force: true })
console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`)
for (const failure of failures) console.log(`  FAIL ${failure}`)
process.exitCode = failures.length === 0 ? 0 : 1
