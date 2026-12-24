// 客户端半边的冒烟测试：把 client.js 当成浏览器 bundle 真正**执行**一遍。
//
// 为什么需要它：`node --check` 只证明语法过得去；客户端这份代码跑在
// `window.__ModuleLoader__.load({ factory })` 里，写错一个属性名、少一层
// props 传递，`--check` 全都看不见，用户刷新页面才炸。这里用一套极小的
// React/浏览器替身把 factory 与 apply() 跑起来，再把两个槽位组件渲染一次、
// 触发一次悬停与一次点击，证明这条链路真的能跑通。
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url))).replaceAll('\\', '/')

let pass = 0
const failures = []
const check = (name, condition, detail = '') => {
  if (condition) { pass += 1; return }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}

// ---------------------------------------------------------------- 浏览器替身

const listeners = new Map()
const rect = (left, top, width, height) => ({
  left, top, width, height, right: left + width, bottom: top + height,
})

// 发送按钮偶尔会短暂缺席（重渲染那一拍），这里给测试一个开关来模拟。
const env = { buttonPresent: true }

const sendButton = {
  getBoundingClientRect: () => rect(900, 640, 34, 34),
  closest: () => ({ getBoundingClientRect: () => rect(300, 560, 640, 120) })
}

const document = {
  hidden: false,
  body: { nodeType: 1 },
  addEventListener(type, handler, options) {
    if (!listeners.has(type)) listeners.set(type, [])
    listeners.get(type).push({ handler, options })
  },
  removeEventListener(type, handler) {
    const list = listeners.get(type) ?? []
    const index = list.findIndex((entry) => entry.handler === handler)
    if (index !== -1) list.splice(index, 1)
  },
  querySelectorAll(selector) {
    if (selector === '[data-composer-card]') {
      if (!env.buttonPresent) return []
      return [{ querySelectorAll: (inner) => (inner.includes('primary') ? [sendButton] : []) }]
    }
    return []
  }
}

const window = {
  innerWidth: 1440,
  innerHeight: 900,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
  cancelAnimationFrame: (handle) => clearTimeout(handle)
}

const emitPointerMove = (x, y) => {
  for (const { handler } of listeners.get('pointermove') ?? []) handler({ clientX: x, clientY: y, target: null })
}
const capturePointerMove = () => (listeners.get('pointermove') ?? []).some((entry) => entry.options?.capture === true)

// ---------------------------------------------------------------- React 替身

/**
 * 极小 hooks 运行时：状态按调用序号存放，effect 按 deps 是否变化决定要不要重跑，
 * 重跑前先跑上一次的清理函数。足够跑通本插件的组件（它们只用到 useState/useEffect/useRef）。
 */
function createReactStub() {
  const runtime = {
    states: [],
    index: 0,
    effects: [],
    dirty: false,
    slot: 0
  }
  const set = (i, next) => {
    runtime.states[i] = typeof next === 'function' ? next(runtime.states[i]) : next
    runtime.dirty = true
  }
  const React = {
    createElement(type, props, ...children) {
      return { $$el: true, type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) }
    },
    useState(initial) {
      const i = runtime.index++
      if (!(i in runtime.states)) runtime.states[i] = typeof initial === 'function' ? initial() : initial
      return [runtime.states[i], (next) => set(i, next)]
    },
    useRef(initial) {
      const i = runtime.index++
      if (!(i in runtime.states)) runtime.states[i] = { current: initial }
      return runtime.states[i]
    },
    useMemo(factory) { runtime.index++; return factory() },
    useCallback(fn) { runtime.index++; return fn },
    useEffect(fn, deps) {
      runtime.effects.push({ slot: runtime.slot++, fn, deps })
      runtime.index++
    },
    useLayoutEffect(fn, deps) {
      runtime.effects.push({ slot: runtime.slot++, fn, deps })
      runtime.index++
    }
  }
  React.useEffect = React.useEffect.bind(React)

  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))

  /**
   * 渲染若干次直到状态稳定（setState 在 effect 里触发的那种）。
   * @param component 组件函数
   * @param props 组件 props
   * @param passes 最多重渲染几次
   * @returns 最后一次的渲染结果
   */
  const render = (component, props, passes = 6) => {
    let out
    for (let round = 0; round < passes; round += 1) {
      runtime.index = 0
      // effect 的「身份」是它在本次渲染里第几个被调用，所以每轮都要从头数，
      // 否则 deps 比对永远对不上，清理函数就不会跑（监听器、定时器全泄漏）。
      runtime.slot = 0
      runtime.dirty = false
      const pending = []
      const previous = runtime.effects
      runtime.effects = []
      out = component(props)
      for (let i = 0; i < runtime.effects.length; i += 1) {
        const effect = runtime.effects[i]
        const before = previous.find((entry) => entry.slot === effect.slot)
        const rerun = before === undefined || !sameDeps(before.deps, effect.deps)
        pending.push({ effect, before, rerun })
      }
      for (const { effect, before, rerun } of pending) {
        if (!rerun) continue
        try { before?.cleanup?.() } catch { /* 清理失败不影响测试 */ }
        effect.cleanup = effect.fn() ?? undefined
      }
      if (!runtime.dirty) break
    }
    return out
  }
  const unmount = () => {
    for (const effect of runtime.effects) {
      try { effect.cleanup?.() } catch { /* 同上 */ }
    }
    runtime.effects = []
  }
  return { React, render, unmount, runtime }
}

// ---------------------------------------------------------------- 加载 bundle

const react = createReactStub()
let factory = null
globalThis.window = Object.assign(window, {
  __ModuleLoader__: { load: ({ factory: loaded }) => { factory = loaded } }
})
globalThis.document = document
globalThis.requestAnimationFrame = window.requestAnimationFrame
globalThis.cancelAnimationFrame = window.cancelAnimationFrame

const fetched = []
const hostState = { queued: false }
// 导出替身：默认模拟「读不到官方 formatter 的 Host」，返回 501 让客户端走旧契约；
// formatter: true 时模拟新 Host，一次 POST 就完成（F8 的两条路径都测到）。
const exportMock = { formatter: false, attempts: [], markdownReads: 0 }
const fetch = async (url, init) => {
  fetched.push({ url, body: init?.body })
  if (String(url).includes('api/session.export-file')) {
    const payload = JSON.parse(init?.body ?? '{}')
    exportMock.attempts.push(payload)
    const written = { path: 'C:/exports/session-a', media: 0, mediaFailures: 0 }
    if (typeof payload.markdown === 'string' || exportMock.formatter) {
      return { status: 200, ok: true, json: async () => written }
    }
    return {
      status: 501,
      ok: false,
      json: async () => ({
        error: 'the Host cannot format the transcript itself; retry with the markdown transcript',
        code: 'markdown-formatter-unavailable',
      }),
    }
  }
  if (String(url).includes('api/session.markdown')) {
    exportMock.markdownReads += 1
    return { status: 200, ok: true, text: async () => '# Transcript\n' }
  }
  if (url.includes('api/session.convert-mode')) {
    if ((init?.method ?? 'GET') === 'GET') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          defaultId: 'ptc',
          presets: [
            { id: 'ptc', name: 'PTC', description: null, broken: null, isDefault: true },
            { id: 'cordis', name: 'Cordis', description: null, broken: null, isDefault: false },
            { id: 'broken-mode', name: 'Broken', description: null, broken: 'row session/tool-bash never started', isDefault: false },
          ],
        }),
      }
    }
    return {
      status: 200,
      ok: true,
      json: async () => ({
        sessionId: 'session-new',
        agentPreset: 'cordis',
        inheritedEvents: 6,
        modeRecorded: true,
        title: 'grease（Cordis）',
      }),
    }
  }
  if (url.endsWith('/compact/queue')) {
    hostState.queued = true
    return { status: 200, json: async () => ({ ok: true, queued: true, message: '压缩已排队' }) }
  }
  if (url.endsWith('/compact/cancel')) {
    hostState.queued = false
    return { status: 200, json: async () => ({ ok: true, cancelled: true, queued: false }) }
  }
  return { status: 200, json: async () => ({ ok: true, queued: hostState.queued }) }
}
globalThis.fetch = fetch

const loaded = await import(`file:///${PLUGIN}/src/client.js`)
void loaded
check('1.1 bundle 调用 __ModuleLoader__.load', typeof factory === 'function')
if (typeof factory !== 'function') {
  console.log(`\n通过 ${pass} 项，失败 ${failures.length + 1} 项`)
  console.log(`  FAIL 1.1 bundle 没有注册 factory`)
  process.exit(1)
}

const module = factory((name) => {
  if (name === 'react') return react.React
  if (name === 'react-dom') return { createPortal: (element, container) => ({ $$portal: true, element, container }) }
  if (name === 'react/jsx-runtime') {
    return { jsx: (type, props) => ({ $$el: true, type, props: props ?? {}, children: [] }) }
  }
  if (name === '@deepseek-ai/dsh-client-ui-primitives/client') {
    return {
      writeClipboard: async () => false,
      Toast: function Toast() { return null },
      IconWarningOutlineRegular: { icon: 'warning' },
      IconFolderOpenRegular: { icon: 'folder' },
      IconContextInjectionOutlineRegular: { icon: 'convert' },
      IconAgentPresetOutlineRegular: { icon: 'mode' },
    }
  }
  if (name === '@deepseek-ai/dsh-client-store') {
    // 与真实 store 同一面：getSnapshot / set / update / subscribe（子代理模型那一节靠 set 换整个目录）。
    return {
      createSnapshotStore(initial) {
        let state = { ...initial }
        const listeners = new Set()
        const emit = () => { for (const listener of [...listeners]) listener() }
        return {
          getSnapshot: () => state,
          set(next) { state = typeof next === 'function' ? next(state) : next; emit() },
          update(fn) { fn(state); emit() },
          subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
        }
      },
    }
  }
  throw new Error(`unexpected require(${name})`)
})
check('1.2 factory 返回 inject/apply', Array.isArray(module?.inject) && typeof module?.apply === 'function')

// ---------------------------------------------------------------- 假 Host ctx

const slots = new Map()
const localeDictionaries = new Map()
const injectRequests = []
const decorated = []
const configSets = []
let commandExecutions = []
let formSnapshot = { status: 'ready', value: { busyEnter: 'steer' }, user: {}, revision: 1, base: {}, writable: true }
const formListeners = new Set()

const form = {
  getSnapshot: () => formSnapshot,
  subscribe(listener) {
    formListeners.add(listener)
    return () => formListeners.delete(listener)
  },
  set: async (field, value) => {
    configSets.push([field, value])
    formSnapshot = { ...formSnapshot, value: { ...formSnapshot.value, [field]: value }, user: { ...formSnapshot.user, [field]: value } }
    for (const listener of [...formListeners]) listener()
    return true
  }
}

const ctx = {
  locale: {
    register: (ns, dict) => { localeDictionaries.set(ns, dict); return () => {} },
    bind: (ns) => (key, params) => {
      const template = localeDictionaries.get(ns)?.zh?.[key] ?? key
      if (params === undefined) return template
      return Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), template)
    }
  },
  slots: {
    inject: (_name, callback) => callback(),
    register: (options, component) => {
      slots.set(options.name + '#' + options.id, { options, component })
      return () => slots.delete(options.name + '#' + options.id)
    }
  },
  effect: (factoryOrFn) => { const out = factoryOrFn(); return typeof out === 'function' ? out : () => {} },
  // The merged bundle also contains the export and mode-transfer menus; they
  // register here but are exercised by their own checks below.
  contextMenus: {
    menus: [],
    notices: [],
    register(contribution) { this.menus.push(contribution); return () => {} },
    notify(text, success) { this.notices.push({ text, success }) },
  },
  sessions: {
    list: {
      getSnapshot: () => ({ byId: { 'session-a': { projectionValues: { agentPreset: 'ptc' } } } }),
    },
    refresh: async () => {},
  },
  uiWorkspace: { opened: [], openSession(id) { this.opened.push(id) } },
  inject: (names, callback) => {
    injectRequests.push(names.join(','))
    const scope = {
      effect: (factoryOrFn, _label) => { const out = factoryOrFn(); return () => { try { out?.() } catch { /* noop */ } } },
      configForms: { get: () => form },
      commandUi: {
        decorate: (definition) => {
          decorated.push(definition)
          return () => {}
        }
      },
      remote: {
        commands: {
          execute: async (sessionId, line, attachments) => {
            commandExecutions.push({ sessionId, line, attachments })
            return { ok: true, value: { result: { kind: 'success' } } }
          }
        }
      }
    }
    callback(scope)
  }
}

module.apply(ctx)

check('2.1 三个压缩槽位都注册了', [
  'conversation.input.right#compact-panel-mode',
  'conversation.input.dock#compact-panel-queue',
  'conversation.composer.dock#compact-panel-context',
].every((key) => slots.has(key)), [...slots.keys()].join(','))
check('2.2 注册了发送方式开关', slots.has('conversation.input.right#compact-panel-mode'))
check('2.3 注册了排队提示条', slots.has('conversation.input.dock#compact-panel-queue'))
check('2.4 注册了上下文计量器', slots.has('conversation.composer.dock#compact-panel-context'))
check('2.5 请求了 configForms', injectRequests.includes('configForms'), injectRequests.join('|'))
check('2.6 请求了 commandUi + remote.commands', injectRequests.includes('commandUi,remote,remote.commands'), injectRequests.join('|'))
check('2.7 装饰了官方 /compact', decorated.length === 1 && decorated[0].name === 'compact', JSON.stringify(decorated.map((d) => d.name)))

// ---------------------------------------------------------------- 渲染替身

const walk = (node, visit) => {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (node.$$portal === true) { walk(node.element, visit); return }
  if (node.$$el !== true) return
  visit(node)
  for (const child of node.children) walk(child, visit)
}

const collect = (tree, predicate) => {
  const found = []
  walk(tree, (node) => { if (predicate(node)) found.push(node) })
  return found
}

const textOf = (node) => {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.$$portal === true) return textOf(node.element)
  if (node.$$el !== true) return ''
  return node.children.map(textOf).join('')
}

const hasClass = (node, name) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(name)

/**
 * 槽位注册的是「把真实组件包一层的箭头函数」，这里把那一层拆开，
 * 好让后面的每次重渲染都直接跑真实组件（hooks 状态才连得上）。
 * @param entry 槽位注册项
 * @param props 入口 props
 */
const mountEntry = (entry, props) => {
  const host = react.render(entry.component, props)
  const children = host?.children ?? []
  return { component: host.type, props: { ...host.props, ...(children.length > 0 ? { children } : {}) } }
}

// 槽位组件真的渲染一次（含 hooks 与 effect）
const modeEntry = slots.get('conversation.input.right#compact-panel-mode')
const modeProps = { sessionId: 's-1', t: ctx.locale.bind('settings.compactPanel') }
const modeView = mountEntry(modeEntry, modeProps)
const renderMode = () => react.render(modeView.component, modeView.props)
let modeTree = renderMode()
check('3.1 组件渲染出样式表', collect(modeTree, (node) => node.type === 'style').length >= 1)
const pill = collect(modeTree, (node) => hasClass(node, 'dcc-mode-pill'))
check('3.2 渲染出发送方式开关', pill.length === 1, JSON.stringify(collect(modeTree, (n) => n.type === 'button').length))
check('3.3 默认是插话', pill[0]?.props?.['data-mode'] === 'steer' && textOf(pill[0]).includes('插话'), textOf(pill[0]))
check('3.4 开关挂在发送按钮右下方（fixed）', collect(modeTree, (node) => hasClass(node, 'dcc-mode-root')).length === 1)

// 悬停 200ms → 面板展开
emitPointerMove(910, 650)
await new Promise((resolve) => setTimeout(resolve, 260))
modeTree = renderMode()
const panel = collect(modeTree, (node) => hasClass(node, 'dcc-mode-panel'))
check('4.1 悬停后出现两档选择器', panel.length === 1, JSON.stringify(panel.length))
const segments = collect(modeTree, (node) => hasClass(node, 'dcc-mode-seg'))
check('4.2 选择器正好两档', segments.length === 2, String(segments.length))
check('4.3 上面是插话、下面是排队', segments[0]?.props?.['data-mode'] === 'steer' && segments[1]?.props?.['data-mode'] === 'queue', segments.map((s) => s.props['data-mode']).join(','))
check('4.4 插话档是选中态', hasClass(segments[0], 'dcc-mode-on'))

// 点「排队」：写进官方设置
segments[1].props.onClick()
check('5.1 写入 busyEnter=queue', configSets.length === 1 && configSets[0][0] === 'busyEnter' && configSets[0][1] === 'queue', JSON.stringify(configSets))
modeTree = renderMode()
const pillAfter = collect(modeTree, (node) => hasClass(node, 'dcc-mode-pill'))[0]
check('5.2 开关翻到排队', pillAfter?.props?.['data-mode'] === 'queue' && textOf(pillAfter).includes('排队'), textOf(pillAfter))
check('5.3 设置页改动也能同步回来', (() => {
  // 用户在设置页选回插话：表单快照变了，开关要跟着变。
  formSnapshot = { ...formSnapshot, value: { ...formSnapshot.value, busyEnter: 'steer' }, user: { ...formSnapshot.user, busyEnter: 'steer' } }
  for (const listener of [...formListeners]) listener()
  const tree = renderMode()
  return collect(tree, (node) => hasClass(node, 'dcc-mode-pill'))[0]?.props?.['data-mode'] === 'steer'
})())

// ---------------------------------------------------------------- /compact 接管

const session = { sessionId: 's-1' }

// 压缩是会话维护动作，插话模式下也由 Host 先判断是否空闲。
await decorated[0].ui.run(session)
check('6.1 插话模式避免先试出一条失败命令', commandExecutions.length === 0, JSON.stringify(commandExecutions))
check('6.2 插话模式只提交一次', fetched.length === 1 && fetched[0].url.endsWith('/api/coding-next/compact/queue'), JSON.stringify(fetched))
fetched.length = 0

// 排队模式：运行中的会话请 Host 记进队列
await form.set('busyEnter', 'queue')
for (const listener of [...formListeners]) listener()
await decorated[0].ui.run(session)
check('7.1 排队模式请求 compact/queue', fetched.length === 1 && fetched[0].url.endsWith('/api/coding-next/compact/queue'), JSON.stringify(fetched))
check('7.2 请求带 sessionId', JSON.parse(fetched[0].body).sessionId === 's-1', fetched[0].body)
check('7.3 不再直接执行命令', commandExecutions.length === 0)

// ---------------------------------------------------------------- 悬停保持（不拼手速）

// 之前的 bug：面板按「未旋转的矩形」判定，而两档按钮是绕左边中点转 ±9° 张开的，
// 右端会甩出矩形十几像素。指针顺着下沿往「排队」那档滑，半路就被判成「离开」，
// 面板当场收走 —— 用户只能跟它拼手速。这里复现那个移动路径。
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const panelCount = (tree) => collect(tree, (node) => hasClass(node, 'dcc-mode-panel')).length

emitPointerMove(910, 650)
await sleep(260)
modeTree = renderMode()
check('8.1 重新悬停能展开', panelCount(modeTree) === 1, String(panelCount(modeTree)))

// (1040, 706)：面板矩形是 944..1050 × 626..688，这一点在矩形下方 —— 但它落在
// 旋转之后「排队」那档的右下角上，是看得见、点得到的地方。
emitPointerMove(1040, 706)
await sleep(1100)
modeTree = renderMode()
await sleep(240)
modeTree = renderMode()
check('8.2 顺着扇形下沿右移不会收起', panelCount(modeTree) === 1, String(panelCount(modeTree)))

emitPointerMove(200, 200)
await sleep(110)
modeTree = renderMode()
// 50ms 宽限：指针一离开，这一拍就该判定收起了（面板先留着跑完退出动画）。
const closing = collect(modeTree, (node) => hasClass(node, 'dcc-mode-panel'))[0]
check('8.3 移开后 50ms 就收起', closing?.props?.['data-open'] === 'false', String(closing?.props?.['data-open']))

await sleep(240)
modeTree = renderMode()
check('8.4 退出动画走完后面板摘掉', panelCount(modeTree) === 0, String(panelCount(modeTree)))

check('8.5 pointermove 挂在捕获阶段', capturePointerMove())

// 发送按钮会短暂缺席（重渲染、发完清空草稿那一拍）。一次没量到就把面板整个拆掉
// 太脆了：应该等到连续几次都量不到才收。
emitPointerMove(910, 650)
await sleep(260)
modeTree = renderMode()
check('8.6 收起后能再次展开', panelCount(modeTree) === 1, String(panelCount(modeTree)))
// 轮询是 240ms 一次，连续 3 次（≈720ms）才认按钮真的没了。这里只等 380ms：
// 至少漏掉一次测量、最多两次，足够证明「一次量不到不会把面板拆掉」。
env.buttonPresent = false
await sleep(380)
modeTree = renderMode()
check('8.7 按钮短暂量不到时面板不塌', collect(modeTree, (node) => hasClass(node, 'dcc-mode-pill')).length === 1)
env.buttonPresent = true

// ---------------------------------------------------------------- 排队提示条

// 提示条：排队中显示，可取消
const strip = slots.get('conversation.input.dock#compact-panel-queue')
const stripProps = { sessionId: 's-1', t: ctx.locale.bind('settings.compactPanel') }
const stripView = mountEntry(strip, stripProps)
const renderStrip = () => react.render(stripView.component, stripView.props)
let stripTree = renderStrip()
await new Promise((resolve) => setTimeout(resolve, 20))
stripTree = renderStrip()
if (collect(stripTree, (node) => hasClass(node, 'dcc-queue')).length === 0) {
  console.log('DEBUG failures:', failures)
  console.log('DEBUG strip tree:', collect(stripTree, (node) => node.$$el === true).map((n) => String(n.type)).join(' | '))
  console.log('DEBUG fetched:', fetched.map((f) => f.url))
}
const queueBar = collect(stripTree, (node) => hasClass(node, 'dcc-queue'))
check('9.1 排队中显示提示条', queueBar.length === 1, JSON.stringify(collect(stripTree, (n) => n.type)))
check('9.2 提示条带取消按钮', collect(stripTree, (node) => node.type === 'button' && textOf(node).includes('取消排队')).length === 1)
const cancelButton = collect(stripTree, (node) => node.type === 'button' && textOf(node).includes('取消排队'))[0]
await cancelButton.props.onClick()
check('9.3 取消请求打到 compact/cancel', fetched.some((entry) => entry.url.endsWith('/compact/cancel')), JSON.stringify(fetched.map((f) => f.url)))
stripTree = react.render(strip.component, stripProps)
check('9.4 取消后提示条消失', collect(stripTree, (node) => hasClass(node, 'dcc-queue')).length === 0)

// ---------------------------------------------------------------- 合并后的另外两处菜单

const menuOf = (id) => ctx.contextMenus.menus.find((entry) => entry.id === id)

// 跨模式续接：头部与左侧会话行各一行，子菜单列出全部模式。
const transferHeader = menuOf('session-preset-transfer.convert.sessionHeader')
check('10.1 续接菜单注册在会话头（order 320）', transferHeader?.order === 320, ctx.contextMenus.menus.map((m) => m.id).join(','))
check('10.2 续接菜单也注册在侧边会话行（order 460）', menuOf('session-preset-transfer.convert.session')?.order === 460)
if (transferHeader) {
  const rows = await transferHeader.resolve({ sessionId: 'session-a' })
  check('10.3 菜单行是转换对话模式', rows.length === 1 && rows[0].label === '转换对话模式', JSON.stringify(rows))
  const children = rows[0].children
  check('10.4 子菜单列出全部模式', children.length === 3, JSON.stringify(children.map((c) => c.label)))
  check('10.5 当前模式标重新载入', children.find((c) => c.id === 'mode:ptc')?.label.includes('（当前 · 重新载入）'), JSON.stringify(children.map((c) => c.label)))
  check('10.6 坏模式不可点', children.find((c) => c.id === 'mode:broken-mode')?.disabled === true)
  const before = ctx.contextMenus.notices.length
  const target = children.find((c) => c.id === 'mode:cordis')
  if (target === undefined) console.log('DEBUG children:', JSON.stringify(children))
  await target?.run()
  const posts = fetched.filter((entry) => String(entry.url).includes('api/session.convert-mode') && entry.body !== undefined)
  check('10.7 点击后发出转换请求', posts.length === 1 && JSON.parse(posts[0].body).agentPreset === 'cordis', JSON.stringify(posts))
  check('10.8 打开新会话', ctx.uiWorkspace.opened.includes('session-new'), JSON.stringify(ctx.uiWorkspace.opened))
  check('10.9 成功提示', ctx.contextMenus.notices.length === before + 1 && ctx.contextMenus.notices.at(-1).success === true, JSON.stringify(ctx.contextMenus.notices.at(-1)))
}

// 导出：同一行出现在两个菜单族，图标走共享的 contextMenu.icon 槽位。
const exportHeader = menuOf('session-path-export.export.sessionHeader')
const exportRow = menuOf('session-path-export.export.session')
check('11.1 导出菜单注册在会话头（300）与会话行（470）', exportHeader?.order === 300 && exportRow?.order === 470)
if (exportHeader) {
  const rows = await exportHeader.resolve({ sessionId: 'session-a' })
  check('11.2 导出行标签', rows.length === 1 && rows[0].label === '导出为目录并复制路径', JSON.stringify(rows))
  check('11.3 导出行用注册的图标键', rows[0].icon?.key === 'session-path-export.folder')

  // 新 Host：先只 POST sessionId，由 Host 用同一份快照生成 markdown 与图片引用。
  // 这里让替身先报「formatter 不可用」(501)，验证旧 Host 回退路径。
  const beforeFallback = exportMock.attempts.length
  const readsBeforeFallback = exportMock.markdownReads
  await rows[0].run()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const fallbackAttempts = exportMock.attempts.slice(beforeFallback)
  check('11.4 新客户端先只发 sessionId（不带 markdown）', fallbackAttempts.length === 2
    && fallbackAttempts[0].sessionId === 'session-a'
    && fallbackAttempts[0].markdown === undefined, JSON.stringify(fallbackAttempts))
  check('11.5 Host 报 markdown-formatter-unavailable 时回退旧契约：读官方 markdown 再连带重发',
    fallbackAttempts.length === 2
      && fallbackAttempts[1].markdown === '# Transcript\n'
      && exportMock.markdownReads === readsBeforeFallback + 1, JSON.stringify(fallbackAttempts))

  // 新 Host：formatter 可用时一次 POST 完成，不再读浏览器 markdown。
  exportMock.formatter = true
  const beforeHostFormatted = exportMock.attempts.length
  const readsBeforeHostFormatted = exportMock.markdownReads
  await rows[0].run()
  await new Promise((resolve) => setTimeout(resolve, 30))
  check('11.6 Host 能自行生成时一次 POST 完成，不再读取浏览器 markdown',
    exportMock.attempts.length === beforeHostFormatted + 1
      && exportMock.attempts.at(-1).sessionId === 'session-a'
      && exportMock.attempts.at(-1).markdown === undefined
      && exportMock.markdownReads === readsBeforeHostFormatted,
    JSON.stringify({ attempts: exportMock.attempts.slice(beforeHostFormatted), reads: exportMock.markdownReads }))
}
react.unmount()

console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`)
for (const failure of failures) console.log(`  FAIL ${failure}`)
process.exit(failures.length === 0 ? 0 : 1)
