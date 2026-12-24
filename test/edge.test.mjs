// 集成自检 2：刁钻输入下的路由行为（回归：会话没就绪、损坏文件留档、显示名缓存、投影挂掉）。
import { fileURLToPath } from 'node:url'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url))).replaceAll('\\', '/')
const dir = mkdtempSync(join(tmpdir(), 'cp-edge-'))
process.env.DSH_PROFILE_DIR = dir
const prefsFile = join(dir, 'dsh-native-pack.prefs.json')

let pass = 0
const failures = []
const check = (name, condition, detail = '') => {
  if (condition) { pass += 1; return }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}

const DEFAULT = 0.27
const WINDOW = 1000000
const flag = { presetThrows: false, rosterEmpty: false, tokenMeterThrows: false, projectionRejects: false, admit: undefined }
const sessions = {
  's-cordis': { id: 's-cordis', presetId: 'cordis' },
  's-fresh': { id: 's-fresh', presetId: 'cordis' }
}
const agents = {
  's-cordis': { status: 'idle', session: sessions['s-cordis'] },
  's-fresh': { status: 'idle', session: sessions['s-fresh'] },
  's-nosession': { status: 'idle', session: undefined }
}

/** 造一个假宿主，返回它的路由表。 */
const mount = () => {
  const routes = new Map()
  const ctx = {
    sessionProjections: {
      register: () =>
        flag.projectionRejects
          ? Promise.reject(new Error('projection registry unavailable'))
          : Promise.resolve({ stateOf: () => ({ total: 2, failed: 0, lastAt: 0 }) })
    },
    // 排队压缩要挂 agent/status 与 agent/disposed 监听：这里只记录，不让它抛。
    on: () => () => {},
    effect(factory) {
      const dispose = factory()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'agentPresets')
        return {
          presetForSession: (session) => {
            if (flag.presetThrows) throw new Error('preset roster not ready')
            return session?.presetId ?? null
          },
          list: async () => (flag.rosterEmpty ? [] : [{ id: 'cordis', name: '编码' }])
        }
      if (name === 'tokenMeter')
        return {
          contextPressure: () => {
            if (flag.tokenMeterThrows) throw new Error('token meter down')
            return { pressureTokens: 100000, contextWindow: WINDOW }
          }
        }
      if (name === 'configEditor') return { entries: () => [] }
      // runCompactCommand 走外层 ctx.get('commands')；立即压缩的回归需要它可用。
      if (name === 'commands') return { execute: async () => ({ result: { kind: 'success', text: '' } }) }
      return undefined
    },
    inject(_names, callback) {
      const scoped = {
        webServer: { register: ({ path, handler }) => { routes.set(path, handler); return () => routes.delete(path) } },
        agents: { get: (id) => agents[id] },
        commands: { execute: async () => ({ result: { kind: 'success', text: '' } }) },
        tools: { get: () => undefined },
        settings: { describe: () => [{ ns: 'auto-compact', value: { threshold: DEFAULT } }] },
        // 0.3.0 的宿主只提供 admit()。true 时模拟真实 rc.4：从没 inject
        // connection.authentication 的插件上下文调用 admit() 会抛 Cordis 的 inject 错。
        connection: flag.admit === 'throw'
          ? { admit: () => { throw new Error('cannot get property "connection.authentication" without inject') } }
          : flag.admit === 'peer'
            ? { admit: () => ({ peer: {} }) }
            : { requestRejection: () => undefined },
        on: () => () => {}
      }
      scoped.effect = (factory) => factory()
      callback(scoped)
    }
  }
  apply(ctx)
  return routes
}

const makeRequest = (body) => ({
  method: 'POST',
  headers: { host: '127.0.0.1:54581', origin: 'http://127.0.0.1:54581' },
  socket: { remoteAddress: '127.0.0.1' },
  async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) }
})
const makeResponse = () => {
  const out = {}
  out.writeHead = (status) => { out.status = status }
  out.end = (payload) => { out.body = payload === undefined ? undefined : JSON.parse(payload) }
  return out
}

const warn = console.warn
console.warn = () => {}
const { apply } = await import(`file:///${PLUGIN}/src/index.js`)
const routes = mount()
const call = async (route, body, table = routes) => {
  const response = makeResponse()
  await table.get(`/api/coding-next/compact/${route}`)(makeRequest(body), response)
  return { status: response.status, payload: response.body }
}

// ---- 1. agent 在但 session 不见了（归档/切换中）----
{
  const { payload } = await call('state', { sessionId: 's-nosession' })
  check('1.1 ok', payload.ok === true)
  check('1.2 known=false', payload.known === false, String(payload.known))
  check('1.3 阈值退回默认（不读 default 桶）', payload.threshold === DEFAULT, String(payload.threshold))
  check('1.4 不谎报预设', payload.presetId === undefined)
  check('1.5 不可压缩', payload.compactable === false)
  // 存在的会话：known=true
  const alive = await call('state', { sessionId: 's-cordis' })
  check('1.6 正常会话 known=true', alive.payload.known === true)
}

// ---- 2. 会话没就绪时保存被拒（不再写进 default 桶）----
{
  rmSync(prefsFile, { force: true })
  const { payload } = await call('threshold', { sessionId: 's-nosession', threshold: 0.33 })
  check('2.1 明确拒绝', payload.ok === false, JSON.stringify(payload))
  check('2.2 没写出文件', !existsSync(prefsFile))
}

// ---- 3. preset 服务抛异常时会不会写错桶 ----
{
  flag.presetThrows = true
  await call('threshold', { sessionId: 's-cordis', threshold: 0.33 })
  flag.presetThrows = false
  const file = existsSync(prefsFile) ? JSON.parse(readFileSync(prefsFile, 'utf8')) : { thresholds: {} }
  // 注意：这里两半（面板与自动压缩）都读同一个桶，所以行为一致、不会「存了但没生效」；
  // 只是作用域退化成全局。用 default 桶是有意的降级，不是错桶。
  check(
    '3.1 服务不可用时降级成全局（两半一致）',
    file.thresholds.default === 0.33 || Object.keys(file.thresholds).length === 0,
    JSON.stringify(file)
  )
  rmSync(prefsFile, { force: true })
}

// ---- 4. 预设显示名：roster 先空后有内容（新实例，缓存是干净的）----
{
  flag.rosterEmpty = true
  const freshRoutes = mount()
  const first = await call('state', { sessionId: 's-fresh' }, freshRoutes)
  check('4.1 拿不到名字时先显示 id', first.payload.presetName === 'cordis', String(first.payload.presetName))
  flag.rosterEmpty = false
  const second = await call('state', { sessionId: 's-fresh' }, freshRoutes)
  check('4.2 roster 就绪后能补上显示名（不再被钉住）', second.payload.presetName === '编码', String(second.payload.presetName))
  const third = await call('state', { sessionId: 's-fresh' }, freshRoutes)
  check('4.3 之后稳定', third.payload.presetName === '编码')
}

// ---- 5. 损坏的 prefs 文件先留档再覆盖 ----
{
  rmSync(prefsFile, { force: true })
  writeFileSync(prefsFile, '{ "thresholds": { "cordis": 0.2, "ptc": 0.3 }', 'utf8') // 截断
  const { payload } = await call('threshold', { sessionId: 's-cordis', threshold: 0.41 })
  const backups = readdirSync(dir).filter((name) => name.includes('corrupt'))
  check('5.1 保存仍然成功', payload.ok === true, JSON.stringify(payload))
  check('5.2 坏文件被留档', backups.length === 1, readdirSync(dir).join(','))
  const backupText = backups.length === 0 ? '' : readFileSync(join(dir, backups[0]), 'utf8')
  check('5.3 留档里还是原来的内容', backupText.includes('0.2') && backupText.includes('ptc'), backupText)
  const file = JSON.parse(readFileSync(prefsFile, 'utf8'))
  check('5.4 新文件干净', JSON.stringify(file.thresholds) === '{"cordis":0.41}', JSON.stringify(file))
}

// ---- 6. tokenMeter 抛异常 ----
{
  flag.tokenMeterThrows = true
  const { payload } = await call('state', { sessionId: 's-cordis' })
  flag.tokenMeterThrows = false
  check('6.1 不影响阈值', payload.ok === true && payload.threshold === 0.41, String(payload.threshold))
  check('6.2 占用读数缺省', payload.usedTokens === undefined)
}

// ---- 7. 投影注册失败 ----
{
  flag.projectionRejects = true
  const deadRoutes = mount()
  flag.projectionRejects = false
  const { payload } = await call('state', { sessionId: 's-cordis' }, deadRoutes)
  check('7.1 仍然能用', payload.ok === true && payload.threshold === 0.41)
  check('7.2 计次退回 0', payload.compactCount === 0, String(payload.compactCount))
}

// ---- 8. prefs 文件被换成目录 ----
{
  rmSync(prefsFile, { force: true })
  mkdirSync(prefsFile)
  const { payload } = await call('threshold', { sessionId: 's-cordis', threshold: 0.4 })
  rmSync(prefsFile, { recursive: true, force: true })
  check('8.1 写不进去时明确报错', payload.ok === false && typeof payload.message === 'string', JSON.stringify(payload))
  check('8.2 报错里带系统原因', /EISDIR|EPERM|EACCES|ENOTDIR/.test(String(payload.message)), String(payload.message))
}

// ---- 9. rc.4：请求已由 WebServer 的 webserver/authorize 准入，handler 不得再调 connection.admit ----
// 回归：旧代码在 handler 里调 connection.admit(request)，从插件上下文读嵌套的
// connection.authentication 时 Cordis 抛 inject 错，被 catch 成 403 forbidden。
{
  flag.admit = 'throw'
  const admittedByHostRoutes = mount()
  const admitted = await call('state', { sessionId: 's-cordis' }, admittedByHostRoutes)
  check('9.1 已被宿主准入的请求不再被二次 admit 误拒', admitted.status === 200 && admitted.payload.ok === true, JSON.stringify(admitted))
  const run = await call('run', { sessionId: 's-cordis' }, admittedByHostRoutes)
  check('9.2 立即压缩也不再被二次 admit 误拒', run.status === 200 && run.payload.ok === true, JSON.stringify(run))
  flag.admit = 'peer'
  const admittingRoutes = mount()
  const peer = await call('state', { sessionId: 's-cordis' }, admittingRoutes)
  check('9.3 旧宿主给出 peer 时照常处理', peer.status === 200 && peer.payload.ok === true, JSON.stringify(peer.payload))
  flag.admit = undefined
}

console.warn = warn
console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`)
for (const failure of failures) console.log(`  FAIL ${failure}`)
rmSync(dir, { recursive: true, force: true })
process.exitCode = failures.length === 0 ? 0 : 1
