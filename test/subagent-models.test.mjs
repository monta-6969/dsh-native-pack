// 「子代理模型」那一节的冒烟测试：把 client.js 真正执行一遍，再把目录页脚与头部标签
// 两个槽位组件按真实 props 渲染，证明：
//   · 每个子代理一行，模型来自子会话自己的 `modelSelection.lastUsed` 投影；
//   · 官方树已经展开过的下级也列出来（按目录顺序、带缩进）；
//   · 还没读过投影的直接子会话触发且只触发一次 `refreshProjections`；
//   · 同一 model id 出现在多个 provider 下时带 provider 前缀；
//   · Host 模型目录只用来换显示名，拿不到就退回 id；
//   · 头部标签只在「当前会话本身是子代理」时出现。
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url))).replaceAll('\\', '/')

let pass = 0
const failures = []
const check = (name, condition, detail = '') => {
  if (condition) { pass += 1; return }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}

// 模型目录的加载是一条 Promise 链，几个 microtask 不够；跨过一个宏任务才能保证它走完。
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

// ---------------------------------------------------------------- React 替身（与 client.test.mjs 同款）

function createReactStub() {
  const runtime = { states: [], index: 0, effects: [], dirty: false, slot: 0 }
  const set = (i, next) => {
    runtime.states[i] = typeof next === 'function' ? next(runtime.states[i]) : next
    runtime.dirty = true
  }
  const React = {
    Fragment: Symbol.for('react.fragment'),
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
    useEffect(fn, deps) { runtime.effects.push({ slot: runtime.slot++, fn, deps }); runtime.index++ },
  }
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  const render = (component, props, passes = 6) => {
    let out
    for (let round = 0; round < passes; round += 1) {
      runtime.index = 0
      runtime.slot = 0
      runtime.dirty = false
      const pending = []
      const previous = runtime.effects
      runtime.effects = []
      out = component(props)
      runtime.effects.forEach((effect, i) => {
        const before = previous.find((entry) => entry.slot === effect.slot)
        pending.push({ effect, before, rerun: before === undefined || !sameDeps(before.deps, effect.deps) })
      })
      for (const { effect, before, rerun } of pending) {
        if (!rerun) continue
        try { before?.cleanup?.() } catch { /* 清理失败不影响测试 */ }
        effect.cleanup = effect.fn() ?? undefined
      }
      if (!runtime.dirty) break
    }
    return out
  }
  return { React, render, runtime }
}

// ---------------------------------------------------------------- 加载 bundle

const react = createReactStub()
let factory = null
globalThis.window = { __ModuleLoader__: { load: ({ factory: loaded }) => { factory = loaded } } }

const loaded = await import(`file:///${PLUGIN}/src/client.js`)
void loaded
check('1.1 bundle 调用 __ModuleLoader__.load', typeof factory === 'function')
if (typeof factory !== 'function') {
  console.log(`\n通过 ${pass} 项，失败 ${failures.length + 1} 项`)
  console.log('  FAIL 1.1 bundle 没有注册 factory')
  process.exit(1)
}

const module = factory((name) => {
  if (name === 'react') return react.React
  if (name === 'react-dom') return { createPortal: (element, container) => ({ $$portal: true, element, container }) }
  if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ $$el: true, type, props: props ?? {}, children: [] }) }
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
    return {
      createSnapshotStore(initial) {
        let state = { ...initial }
        const listeners = new Set()
        const emit = () => { for (const listener of [...listeners]) listener() }
        return {
          getSnapshot: () => state,
          set(next) { state = next; emit() },
          update(fn) { fn(state); emit() },
          subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
        }
      },
    }
  }
  throw new Error(`unexpected require(${name})`)
})

// ---------------------------------------------------------------- 假 Host ctx

const slots = new Map()
const dictionaries = new Map()
const refreshed = []
const remoteListeners = new Map()
const scopeListeners = new Map()
let catalogAnswer = { ok: false, error: { code: 'gateway/internal', message: 'not yet' } }
let catalogCalls = 0
let catalogGate = null
let catalogGateResolve = null
let refreshThrows = false

const ctx = {
  locale: {
    register: (ns, dict) => { dictionaries.set(ns, dict); return () => {} },
    bind: (ns) => (key, params) => {
      const template = dictionaries.get(ns)?.zh?.[key] ?? key
      if (params === undefined) return template
      return Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), template)
    },
  },
  slots: {
    inject: (_name, callback) => callback(),
    register: (options, component) => {
      slots.set(`${options.name}#${options.id}`, { options, component })
      return () => slots.delete(`${options.name}#${options.id}`)
    },
  },
  sessions: {
    refreshProjections: async (id) => {
      refreshed.push(id)
      if (refreshThrows) throw new Error('session service gone')
    },
  },
  effect: (factoryOrFn) => { const out = factoryOrFn(); return typeof out === 'function' ? out : () => {} },
  contextMenus: { register: () => () => {}, notify: () => {} },
  uiWorkspace: { openSession: () => {} },
  inject: (names, callback) => {
    if (names.join(',') !== 'remote,remote.models') return
    callback({
      remote: {
        models: {
          // 0.2.3 起模型目录挂在 `models` Remote 命名空间（旧 `session.modelCatalog` 已删）。
          catalog: async () => {
            catalogCalls += 1
            const answer = catalogAnswer
            if (catalogGate !== null) await catalogGate
            return answer
          },
        },
        $on: (event, listener) => {
          remoteListeners.set(event, [...(remoteListeners.get(event) ?? []), listener])
          return () => {}
        },
      },
      on: (event, listener) => { scopeListeners.set(event, listener); return () => {} },
    })
  },
}

module.apply(ctx)
await settle()

const FOOTER = 'conversation.session.panel.section#native-pack-subagent-models'
const HEADER = 'conversation.session.header.actions#native-pack-subagent-model'
const footer = slots.get(FOOTER)
const header = slots.get(HEADER)
check('2.1 注册为会话面板分栏（order 10，紧随「环境」之后）', footer?.options?.order === 10, [...slots.keys()].join(','))
check('2.1b 分栏标题走 locale 词典（label 是 thunk，切换语言后跟着变）',
  typeof footer?.options?.label === 'function' && footer.options.label() === '子代理模型', String(footer?.options?.label))
check('2.2 头部槽位注册在会话头动作带（order 12，紧随官方目录触发器）', header?.options?.order === 12)
check('2.3 两处都走自己的 locale 命名空间', footer?.options?.locale === 'subagent-models' && header?.options?.locale === 'subagent-models')
check('2.4 字典已注册（中英）', dictionaries.get('subagent-models')?.zh?.title === '子代理模型' && dictionaries.get('subagent-models')?.en?.title === 'Subagent models')
check('2.5 一上来就预热一次模型目录', catalogCalls === 1, String(catalogCalls))
check('2.5b 预热失败后状态是 error，不卡在 loading', footer.options.inject().hooks.modelNames.getSnapshot().status === 'error', footer.options.inject().hooks.modelNames.getSnapshot().status)

const footerInject = footer.options.inject()
check('2.6 注入 hooks.modelNames 可观察对象 + refreshChild / loadNames', typeof footerInject.hooks?.modelNames?.getSnapshot === 'function'
  && typeof footerInject.hooks?.modelNames?.subscribe === 'function'
  && typeof footerInject.refreshChild === 'function' && typeof footerInject.loadNames === 'function')

// ---------------------------------------------------------------- 渲染替身

const walk = (node, visit) => {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (node.$$el !== true) return
  visit(node)
  for (const child of node.children) walk(child, visit)
}
const collect = (tree, predicate) => { const found = []; walk(tree, (node) => { if (predicate(node)) found.push(node) }); return found }
const textOf = (node) => {
  if (node === null || node === undefined || node.type === 'style') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.$$el !== true) return ''
  return node.children.map(textOf).join('')
}
const hasClass = (node, name) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(name)

const mountEntry = (entry, props) => {
  const host = react.render(entry.component, props)
  return { component: host.type, props: host.props }
}
const t = ctx.locale.bind('subagent-models')
const useModelNames = (store) => (selector) => selector(store.getSnapshot())

// ---------------------------------------------------------------- 一棵样例子代理树
//
//   s-root
//   ├─ agent-1   deepseek-v4.1-flash · max（opencode-go）
//   ├─ agent-2   deepseek-v4.1-flash · max（opencode-go）→ 与 agent-1 同路由
//   ├─ nested    flash-fast · max（commandcode），自己还有下级：
//   │    └─ grand  gemini-4-hydrogen · high（antigravity）
//   ├─ ext       外部执行（无本地会话）
//   └─ idle-child 还没读过投影 → 应触发一次 refresh
const selection = (provider, model, reasoningEffort) => ({ provider, model, reasoningEffort })
const projections = {
  's-root': { state: 'ready', error: null, values: { subagentCatalog: [
    { id: 'agent-1', createdAt: 1, mode: 'continuable', label: 'Research fingerprint browsers', name: 'agent-1' },
    { id: 'agent-2', createdAt: 2, mode: 'continuable', label: 'Research TZ and locale spoofing', name: 'agent-2' },
    { id: 'nested', createdAt: 3, mode: 'continuable', label: 'Write DNS tests', name: 'dns-tester' },
    { id: 'ext', createdAt: 4, mode: 'external', label: 'Codex one-shot', name: 'codex' },
    { id: 'idle-child', createdAt: 5, mode: 'continuable', label: 'Fresh child', name: 'agent-3' },
  ] } },
  'agent-1': { state: 'ready', error: null, values: { modelSelection: { lastUsed: selection('dsh-opencode-go', 'deepseek-v4.1-flash', 'max'), next: null } } },
  'agent-2': { state: 'ready', error: null, values: { modelSelection: { lastUsed: selection('dsh-opencode-go', 'deepseek-v4.1-flash', 'max'), next: null } } },
  nested: {
    state: 'ready', error: null,
    values: {
      modelSelection: { lastUsed: selection('commandcode', 'deepseek/deepseek-v4.1-flash-fast', 'max'), next: null },
      subagentCatalog: [{ id: 'grand', createdAt: 9, mode: 'continuable', label: 'Review', name: 'grand' }],
    },
  },
  grand: { state: 'ready', error: null, values: { modelSelection: { lastUsed: selection('antigravity-acp', 'gemini-4-hydrogen', 'high'), next: null } } },
}
const byId = { 'agent-1': { running: true }, 'agent-2': { running: false }, nested: { running: false }, grand: { running: true }, ext: { running: false }, 'idle-child': { running: false } }
const statuses = new Map([['agent-1', { running: true }], ['grand', { running: true }]])

const listState = { projectionsBySession: projections, byId }
const renderFooter = (over = {}) => {
  const entry = slots.get(FOOTER)
  const view = mountEntry(entry, {
    sessionId: 's-root', t,
    useSessions: (selector) => selector(listState),
    useSessionStatus: (selector) => selector(statuses),
    useModelNames: useModelNames(footerInject.hooks.modelNames),
    refreshChild: footerInject.refreshChild,
    loadNames: footerInject.loadNames,
    ...over,
  })
  return react.render(view.component, view.props)
}

let tree = renderFooter()
const rows = collect(tree, (node) => hasClass(node, 'dnm-row'))
const rowById = Object.fromEntries(rows.map((row) => [row.props['data-child'], row]))
check('3.1 六个后代各一行（含官方已展开的下级与外部条目）', rows.length === 6, String(rows.length))
check('3.2 第一行是 agent-1，模型带推理强度', textOf(rowById['agent-1']).includes('agent-1') && textOf(rowById['agent-1']).includes('deepseek-v4.1-flash · max'), textOf(rowById['agent-1']))
check('3.3 描述与名字不同时整行 title 带描述与完整路由', rowById['agent-1'].props.title === 'Research fingerprint browsers — dsh-opencode-go/deepseek-v4.1-flash', String(rowById['agent-1'].props.title))
check('3.4 下级按目录顺序排在后面并缩进一级', String(rowById.grand?.props['data-depth']) === '1' && rowById.grand?.props.style.paddingLeft === '25px' && rows.indexOf(rowById.grand) === 3, JSON.stringify(rows.map((r) => [r.props['data-child'], r.props['data-depth']])))
check('3.5 下级显示它自己的模型', textOf(rowById.grand).includes('gemini-4-hydrogen · high'), textOf(rowById.grand))
check('3.6 外部条目标为外部执行', textOf(rowById.ext).includes('外部执行') && rowById.ext.props['data-state'] === 'external', textOf(rowById.ext))
check('3.7 还没读过投影的子代理显示未读取并变淡', textOf(rowById['idle-child']).includes('未读取') && collect(rowById['idle-child'], (n) => hasClass(n, 'dnm-model'))[0]?.props['data-dim'] === 'true', textOf(rowById['idle-child']))
check('3.8 运行中的子代理点亮点', collect(rowById['agent-1'], (n) => hasClass(n, 'dnm-dot'))[0]?.props['data-running'] === 'true' && collect(rowById['agent-2'], (n) => hasClass(n, 'dnm-dot'))[0]?.props['data-running'] === undefined)
check('3.9 摘要按路由去重计数', textOf(collect(tree, (n) => hasClass(n, 'dnm-summary'))[0]) === '6 个子代理 · 3 种模型', textOf(collect(tree, (n) => hasClass(n, 'dnm-summary'))[0]))
check('3.10 样式表随组件渲染', collect(tree, (node) => node.type === 'style').length >= 1)
check('3.11 只对「直接子会话且未读取」的那一个触发 refresh', refreshed.length === 1 && refreshed[0] === 'idle-child', JSON.stringify(refreshed))

// 再渲染一次：idle-child 已进入 loading，不再重复触发
projections['idle-child'] = { state: 'loading', error: null, values: {} }
tree = renderFooter()
check('3.12 读取中显示读取中…且不重复触发 refresh', textOf(collect(tree, (n) => hasClass(n, 'dnm-row')).find((r) => r.props['data-child'] === 'idle-child')).includes('读取中…') && refreshed.length === 1, JSON.stringify(refreshed))

// 读完了但没发过请求
projections['idle-child'] = { state: 'ready', error: null, values: { modelSelection: { lastUsed: null, next: null } } }
tree = renderFooter()
check('3.13 读完了但尚未发起请求', textOf(collect(tree, (n) => hasClass(n, 'dnm-row')).find((r) => r.props['data-child'] === 'idle-child')).includes('尚未发起请求'))

// 读完了、没发过请求，但已经排好了待用路由：显示「将使用 …」，与该行的 title 一致
projections['idle-child'] = { state: 'ready', error: null, values: { modelSelection: { lastUsed: null, next: selection('zhipu-glm', 'glm-5.4', 'max') } } }
tree = renderFooter()
const plannedRow = collect(tree, (n) => hasClass(n, 'dnm-row')).find((r) => r.props['data-child'] === 'idle-child')
check('3.13b 有待用路由时显示将使用的模型并变淡', textOf(plannedRow).includes('glm-5.4 · max') && collect(plannedRow, (n) => hasClass(n, 'dnm-model'))[0]?.props['data-dim'] === 'true', textOf(plannedRow))
check('3.13c title 说明这是待用路由', plannedRow.props.title === 'Fresh child — 将使用 zhipu-glm/glm-5.4', String(plannedRow.props.title))
check('3.13d 待用路由也算进摘要的模型种类', textOf(collect(tree, (n) => hasClass(n, 'dnm-summary'))[0]) === '6 个子代理 · 4 种模型', textOf(collect(tree, (n) => hasClass(n, 'dnm-summary'))[0]))

// 读失败
projections['idle-child'] = { state: 'error', error: { code: 'x' }, values: {} }
tree = renderFooter()
check('3.14 读失败如实显示', textOf(collect(tree, (n) => hasClass(n, 'dnm-row')).find((r) => r.props['data-child'] === 'idle-child')).includes('读取失败'))
delete projections['idle-child']

// 同一 model id 出现在两个 provider 下：带 provider 前缀，其它行不受影响
projections['agent-2'] = { state: 'ready', error: null, values: { modelSelection: { lastUsed: selection('other-relay', 'deepseek-v4.1-flash', 'max'), next: null } } }
tree = renderFooter()
rows.length = 0
rows.push(...collect(tree, (n) => hasClass(n, 'dnm-row')))
const byId2 = Object.fromEntries(rows.map((row) => [row.props['data-child'], row]))
check('3.15 同 id 多 provider 时两行都带 provider 前缀', textOf(byId2['agent-1']).includes('dsh-opencode-go/deepseek-v4.1-flash · max') && textOf(byId2['agent-2']).includes('other-relay/deepseek-v4.1-flash · max'), `${textOf(byId2['agent-1'])} | ${textOf(byId2['agent-2'])}`)
check('3.16 其它行仍只显示模型', textOf(byId2.grand).includes('gemini-4-hydrogen · high') && !textOf(byId2.grand).includes('antigravity-acp/'), textOf(byId2.grand))
check('3.17 摘要把同 id 不同路由算作不同模型', textOf(collect(tree, (n) => hasClass(n, 'dnm-summary'))[0]) === '6 个子代理 · 4 种模型', textOf(collect(tree, (n) => hasClass(n, 'dnm-summary'))[0]))
projections['agent-2'] = { state: 'ready', error: null, values: { modelSelection: { lastUsed: selection('dsh-opencode-go', 'deepseek-v4.1-flash', 'max'), next: null } } }

// ---------------------------------------------------------------- 模型目录只换显示名

// 上面每次重新挂载都对失败的目录重试了一次，最后一次还在路上；等它落地
await settle()
check('4.1 重试失败照样回到 error，期间照常显示 id', footerInject.hooks.modelNames.getSnapshot().status === 'error', footerInject.hooks.modelNames.getSnapshot().status)
catalogAnswer = { ok: true, value: { default: null, routableProviders: [], failures: [], groups: [
  { id: 'dsh-opencode-go', name: 'OpenCode Go', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', reasoning: { efforts: [{ id: 'max', name: '最大' }], defaultEffort: 'max' } }] },
  { id: 'commandcode', name: 'CommandCode', models: [{ id: 'deepseek/deepseek-v4.1-flash-fast', name: 'DeepSeek V4.1 Flash Fast', reasoning: { efforts: [{ id: 'max', name: '最大' }] } }] },
] } }
// 上面每次重新挂载都对失败的目录重试过一次；这里只看这一次调用本身
const callsBefore = catalogCalls
await footerInject.loadNames()
check('4.2 加载后目录就绪（loadNames 可以被等待）', footerInject.hooks.modelNames.getSnapshot().status === 'ready' && catalogCalls === callsBefore + 1, `${footerInject.hooks.modelNames.getSnapshot().status} ${catalogCalls - callsBefore}`)
tree = renderFooter()
const named = Object.fromEntries(collect(tree, (n) => hasClass(n, 'dnm-row')).map((row) => [row.props['data-child'], row]))
check('4.3 显示名与强度名都换成目录里的', textOf(named['agent-1']).includes('DeepSeek V4.1 Flash · 最大') && textOf(named.nested).includes('DeepSeek V4.1 Flash Fast · 最大'), `${textOf(named['agent-1'])} | ${textOf(named.nested)}`)
check('4.4 目录里没有的模型退回 id', textOf(named.grand).includes('gemini-4-hydrogen · high'), textOf(named.grand))

projections['agent-2'] = { state: 'ready', error: null, values: { modelSelection: { lastUsed: selection('other-relay', 'deepseek-v4.1-flash', 'max'), next: null } } }
tree = renderFooter()
const prefixed = Object.fromEntries(collect(tree, (n) => hasClass(n, 'dnm-row')).map((row) => [row.props['data-child'], row]))
check('4.5 带前缀时用 provider 的显示名', textOf(prefixed['agent-1']).includes('OpenCode Go/DeepSeek V4.1 Flash · 最大'), textOf(prefixed['agent-1']))
projections['agent-2'] = { state: 'ready', error: null, values: { modelSelection: { lastUsed: selection('dsh-opencode-go', 'deepseek-v4.1-flash', 'max'), next: null } } }

// 目录加载失败不致命
footerInject.hooks.modelNames.set({ status: 'idle', models: {}, providers: {} })
catalogAnswer = { ok: false, error: { code: 'gateway/internal', message: 'boom' } }
await footerInject.loadNames()
check('4.6 目录失败回到 error 且不抛', footerInject.hooks.modelNames.getSnapshot().status === 'error')

// ---------------------------------------------------------------- 目录失效与 Host 换代

const WATCHED = ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated', 'credentials/record-updated', 'credentials/reference-updated']
check('4.7a 官方选择器盯着的五类 Host 事件都订阅了', WATCHED.every((event) => remoteListeners.has(event)), JSON.stringify([...remoteListeners.keys()]))
check('4.7b connection/reset 也挂了监听', typeof scopeListeners.get('connection/reset') === 'function')
catalogAnswer = { ok: true, value: { default: null, routableProviders: [], failures: [], groups: [
  { id: 'dsh-opencode-go', name: 'OpenCode Go', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', reasoning: { efforts: [{ id: 'max', name: '最大' }] } }] },
] } }
await footerInject.loadNames()
check('4.7c 从失败中恢复', footerInject.hooks.modelNames.getSnapshot().status === 'ready')
for (const listener of remoteListeners.get('llm/models-updated')) listener()
const afterInvalidate = footerInject.hooks.modelNames.getSnapshot()
check('4.7d 模型更新后：状态回到 idle，但屏幕上的显示名留着', afterInvalidate.status === 'idle' && Object.keys(afterInvalidate.models).length === 1 && afterInvalidate.providers['dsh-opencode-go'] === 'OpenCode Go', JSON.stringify(afterInvalidate))
let before = catalogCalls
await footerInject.loadNames()
check('4.7e 下一次挂载重新读目录', footerInject.hooks.modelNames.getSnapshot().status === 'ready' && catalogCalls === before + 1, `${footerInject.hooks.modelNames.getSnapshot().status} ${catalogCalls - before}`)

// 读到一半时 Host 模型变了：旧那一次的结果作废，不能把过期目录标成 ready
catalogGate = new Promise((resolve) => { catalogGateResolve = resolve })
footerInject.hooks.modelNames.set({ ...footerInject.hooks.modelNames.getSnapshot(), status: 'idle' })
const staleLoad = footerInject.loadNames()
check('4.8a 读到一半状态是 loading', footerInject.hooks.modelNames.getSnapshot().status === 'loading')
for (const listener of remoteListeners.get('llm/adapters-updated')) listener()
check('4.8b 失效立即生效', footerInject.hooks.modelNames.getSnapshot().status === 'idle')
catalogGateResolve()
await staleLoad
check('4.8c 过期的那次落地不覆盖：仍是 idle，等下次挂载再读', footerInject.hooks.modelNames.getSnapshot().status === 'idle', footerInject.hooks.modelNames.getSnapshot().status)
catalogGate = null
await footerInject.loadNames()
check('4.8d 之后正常读到 ready', footerInject.hooks.modelNames.getSnapshot().status === 'ready')

before = catalogCalls
scopeListeners.get('connection/reset')()
check('4.9a 重连：显示名立刻清空（上一代 Host 的名字不一定还成立）', Object.keys(footerInject.hooks.modelNames.getSnapshot().models).length === 0)
await settle()
check('4.9b 重连后自己重读一遍并回到 ready', catalogCalls === before + 1 && footerInject.hooks.modelNames.getSnapshot().status === 'ready', `${catalogCalls - before} ${footerInject.hooks.modelNames.getSnapshot().status}`)

// ---------------------------------------------------------------- 边界

check('5.1 目录为空时整节不渲染', renderFooter({ useSessions: (selector) => selector({ projectionsBySession: { 's-root': { state: 'ready', error: null, values: { subagentCatalog: [] } } }, byId: {} }) }) === null)
check('5.2 没有 sessions hook 也不炸', renderFooter({ useSessions: undefined }) === null)
refreshThrows = true
refreshed.length = 0
tree = renderFooter({ useSessions: (selector) => selector({ projectionsBySession: { 's-root': { state: 'ready', error: null, values: { subagentCatalog: [{ id: 'x', createdAt: 1, mode: 'continuable', label: 'X', name: 'x' }] } } }, byId: {} }) })
await Promise.resolve()
check('5.3 refreshProjections 抛错被吞掉，页面照常', refreshed.length === 1 && collect(tree, (n) => hasClass(n, 'dnm-row')).length === 1)
refreshThrows = false

// ---------------------------------------------------------------- 头部标签

const headerInject = header.options.inject()
const renderPill = ({ session, origin, projection }, over = {}) => {
  const view = mountEntry(header, {
    sessionId: 'agent-1', t,
    useSession: (selector) => selector(session),
    useSessions: (selector) => selector({ byId: { 'agent-1': { origin } }, projectionsBySession: {} }),
    useProjection: (key) => (key === 'modelSelection' ? projection : undefined),
    useModelNames: useModelNames(headerInject.hooks.modelNames),
    loadNames: headerInject.loadNames,
    ...over,
  })
  return react.render(view.component, view.props)
}
// 4.x 结束时目录里是 opencode 的名字；模拟一次「模型清单变了」，让它重读成 zhipu 的
catalogAnswer = { ok: true, value: { default: null, routableProviders: [], failures: [], groups: [
  { id: 'zhipu-glm', name: 'Zhipu GLM', models: [{ id: 'glm-5.4', name: 'GLM 5.4', reasoning: { efforts: [{ id: 'max', name: '最大' }] } }] },
] } }
for (const listener of remoteListeners.get('llm/models-updated')) listener()
await headerInject.loadNames()
check('6.0 目录换成 zhipu 的就绪', headerInject.hooks.modelNames.getSnapshot().status === 'ready' && headerInject.hooks.modelNames.getSnapshot().models['zhipu-glm\u0000glm-5.4']?.name === 'GLM 5.4', JSON.stringify(headerInject.hooks.modelNames.getSnapshot()))

const subagent = { subagent: { address: { parentSessionId: 's-root', childSessionId: 'agent-1', mode: 'continuable' } } }
let pill = renderPill({ session: subagent, origin: 'subagent', projection: { lastUsed: selection('zhipu-glm', 'glm-5.4', 'max'), next: null } })
const pillNode = collect(pill, (n) => hasClass(n, 'dnm-current'))[0]
check('6.1 子代理会话头部出现模型标签', pillNode !== undefined && textOf(pillNode) === 'GLM 5.4 · 最大', textOf(pill))
check('6.1b 样式表与标签是兄弟，不嵌在标签里', collect(pill, (n) => n.type === 'style').length === 1 && collect(pillNode, (n) => n.type === 'style').length === 0)
check('6.2 标签 title 写明完整路由，data 属性带 provider/model', pillNode?.props?.title === '这个子代理最近一次请求使用的模型：zhipu-glm/glm-5.4' && pillNode?.props['data-provider'] === 'zhipu-glm' && pillNode?.props['data-model'] === 'glm-5.4', JSON.stringify(pillNode?.props))
check('6.3 根会话不渲染标签', renderPill({ session: { subagent: null }, origin: undefined, projection: { lastUsed: selection('zhipu-glm', 'glm-5.4', 'max'), next: null } }) === null)
pill = renderPill({ session: { subagent: null }, origin: 'subagent', projection: { lastUsed: null, next: selection('zhipu-glm', 'glm-5.4') } })
const pendingPill = collect(pill, (n) => hasClass(n, 'dnm-current'))[0]
check('6.4 列表里标记为子代理但还没发请求：显示将使用的模型', pendingPill !== undefined && textOf(pendingPill) === 'GLM 5.4' && pendingPill.props['data-pending'] === 'true' && pendingPill.props.title.startsWith('这个子代理还没有发过请求'), JSON.stringify(pendingPill?.props))
check('6.5 既没发过请求也没有待用模型时不渲染', renderPill({ session: subagent, origin: 'subagent', projection: { lastUsed: null, next: null } }) === null)
check('6.6 没有 useSession hook 时按根会话处理：不渲染', renderPill({ session: subagent, origin: undefined, projection: { lastUsed: selection('zhipu-glm', 'glm-5.4', 'max'), next: null } }, { useSession: undefined }) === null)
check('6.7 useProjection 没就绪时不渲染', renderPill({ session: subagent, origin: 'subagent', projection: undefined }, { useProjection: undefined }) === null)

console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`)
for (const failure of failures) console.log(`  FAIL ${failure}`)
process.exit(failures.length === 0 ? 0 : 1)
