// llm-rescue：provider 缺失时选兜底路由的纯函数单测（不挂载插件）。
import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, chooseRoute, normalizeRoute } from '../src/llm/rescue.js'

test('normalizeRoute 接受字符串与 {provider, model}', () => {
  assert.deepEqual(normalizeRoute('dsh-opencode-go'), { provider: 'dsh-opencode-go' })
  assert.deepEqual(normalizeRoute({ provider: 'p', model: 'm' }), { provider: 'p', model: 'm' })
  assert.deepEqual(normalizeRoute({ provider: 'p', model: '' }), { provider: 'p' })
  assert.equal(normalizeRoute({}), undefined)
  assert.equal(normalizeRoute(null), undefined)
})

test('显式 fallbacks 优先于自动挑选', () => {
  const route = chooseRoute({
    missing: 'commandcode',
    model: 'deepseek/deepseek-v4.1-flash',
    present: new Set(['zhipu-glm', 'dsh-opencode-go']),
    catalog: [
      { provider: 'zhipu-glm', models: ['glm-5.4'] },
      { provider: 'dsh-opencode-go', models: ['deepseek-v4.1-flash'] }
    ],
    config: { fallbacks: { commandcode: { provider: 'zhipu-glm', model: 'glm-5.4' } } }
  })
  assert.deepEqual(route, { provider: 'zhipu-glm', model: 'glm-5.4' })
})

test('自动模式：沿用同名模型，否则取目录首个', () => {
  const catalog = [
    { provider: 'zhipu-glm', models: ['glm-5.4'] },
    { provider: 'dsh-opencode-go', models: ['deepseek-v4.1-flash'] }
  ]
  const sameName = chooseRoute({
    missing: 'commandcode',
    model: 'deepseek-v4.1-flash',
    present: new Set(['zhipu-glm', 'dsh-opencode-go']),
    catalog
  })
  assert.deepEqual(sameName, { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' })

  const first = chooseRoute({
    missing: 'commandcode',
    model: 'unknown-model',
    present: new Set(['zhipu-glm', 'dsh-opencode-go']),
    catalog
  })
  assert.deepEqual(first, { provider: 'zhipu-glm', model: 'glm-5.4' })

  // 请求里的模型带 provider 前缀（commandcode 就是这么写）时，按最后一段同名匹配。
  const prefixed = chooseRoute({
    missing: 'commandcode',
    model: 'deepseek/deepseek-v4.1-flash',
    present: new Set(['zhipu-glm', 'dsh-opencode-go']),
    catalog
  })
  assert.deepEqual(prefixed, { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' })
})

/** 最小 ctx：模拟 0.3.0 的 waterfall 与 llm 服务，供 apply() 集成测试。 */
function harness({ providers, models = {}, agents, respond }) {
  const handlers = []
  const warnings = []
  const llm = {
    listProviders: () => providers.map((id) => ({ id })),
    listModels: async (id) => (models[id] ?? []).map((model) => ({ id: model })),
    stream(options) {
      let index = 0
      const next = () => {
        if (index >= handlers.length) return respond(options)
        const handler = handlers[index++]
        return handler(options, next)
      }
      return next()
    },
  }
  const ctx = {
    logger: { warn: (message) => warnings.push(message) },
    effect: (fn) => {
      const dispose = fn()
      return dispose
    },
    on: (event, handler) => {
      if (event === 'llm/stream') handlers.push(handler)
      return () => {}
    },
    get: (service) => (service === 'agents' ? agents : undefined),
    llm,
  }
  return { ctx, warnings, calls: [] }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const collect = async (stream) => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('apply：缺失 provider 时优先改投会话当前选中的新模型（/compact 摘要请求）', async () => {
  const seen = []
  const agents = {
    get: (id) =>
      id === 's1'
        ? { model: { current: () => ({ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }) } }
        : undefined,
  }
  const h = harness({
    providers: ['zhipu-glm', 'dsh-opencode-go', 'deepseek-account'],
    models: {
      'zhipu-glm': ['glm-5.4'],
      'dsh-opencode-go': ['deepseek-v4.1-flash'],
      'deepseek-account': ['deepseek-flash'],
    },
    agents,
    respond: async function* (options) {
      seen.push(options)
      yield { type: 'text-delta', text: 'ok' }
    },
  })
  apply(h.ctx, {})
  await tick()

  // 旧会话的 request/header 仍是 commandcode，且模型名与 opencode-go 的目录名并不完全同名
  // （`deepseek/deepseek-v4.1-flash-fast` vs `deepseek-v4.1-flash`）。必须用会话选择，
  // 不能靠同名兜底。
  const options = {
    provider: 'commandcode',
    model: 'deepseek/deepseek-v4.1-flash-fast',
    reasoningEffort: 'max',
    sessionId: 's1',
    messages: [],
  }
  const chunks = await collect(h.ctx.llm.stream(options))

  assert.equal(seen.length, 1)
  assert.equal(seen[0].provider, 'dsh-opencode-go')
  assert.equal(seen[0].model, 'deepseek-v4.1-flash')
  assert.equal(seen[0].reasoningEffort, 'max')
  assert.equal(options.provider, 'commandcode', '原 options 不能被原地修改')
  assert.deepEqual(chunks, [{ type: 'text-delta', text: 'ok' }])
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /commandcode/)
  assert.match(h.warnings[0], /dsh-opencode-go\/deepseek-v4\.1-flash/)
})

test('apply：新选择没写 reasoningEffort 时清掉旧 effort，不残留旧 provider 的设置', async () => {
  const seen = []
  const agents = {
    get: () => ({ model: { current: () => ({ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }) } }),
  }
  const h = harness({
    providers: ['dsh-opencode-go'],
    models: { 'dsh-opencode-go': ['deepseek-v4.1-flash'] },
    agents,
    respond: async function* (options) {
      seen.push(options)
      yield { type: 'text-delta', text: 'ok' }
    },
  })
  apply(h.ctx, {})
  await tick()
  await collect(
    h.ctx.llm.stream({
      provider: 'commandcode',
      model: 'deepseek/deepseek-v4.1-flash-fast',
      reasoningEffort: 'max',
      sessionId: 's1',
    }),
  )
  assert.equal(seen[0].provider, 'dsh-opencode-go')
  assert.equal('reasoningEffort' in seen[0], false)
})

test('apply：缺失 provider 落到显式 fallback 时不残留旧 reasoningEffort', async () => {
  const seen = []
  const h = harness({
    providers: ['zhipu-glm'],
    models: { 'zhipu-glm': ['glm-5.4'] },
    agents: { get: () => undefined },
    respond: async function* (options) {
      seen.push(options)
      yield { type: 'text-delta', text: 'ok' }
    },
  })
  apply(h.ctx, { fallbacks: { commandcode: { provider: 'zhipu-glm', model: 'glm-5.4' } } })
  await tick()
  await collect(
    h.ctx.llm.stream({
      provider: 'commandcode',
      model: 'deepseek/deepseek-v4.1-flash',
      reasoningEffort: 'max',
      sessionId: 's-unknown',
      messages: [],
    }),
  )
  assert.equal(seen.length, 1)
  assert.equal(seen[0].provider, 'zhipu-glm')
  assert.equal(seen[0].model, 'glm-5.4')
  // chooseRoute 的结果没有 reasoningEffort 键：旧 provider 的 'max' 不能带过去，
  // 否则目标模型不认这个档位时 resolveCallWithInfo 会抛 UNSUPPORTED_REASONING_EFFORT。
  assert.equal('reasoningEffort' in seen[0], false)
})

test('apply：首块 NO_ADAPTER 改投兜底时清掉旧 reasoningEffort', async () => {
  const seen = []
  const h = harness({
    providers: ['dsh-opencode-go', 'deepseek-account'],
    models: {
      'dsh-opencode-go': ['deepseek-v4.1-flash'],
      'deepseek-account': ['deepseek-account-model'],
    },
    agents: { get: () => undefined },
    respond: async function* (options) {
      seen.push(options)
      if (options.provider === 'dsh-opencode-go') {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: 'disabled' } } }
        return
      }
      yield { type: 'text-delta', text: 'fallback' }
    },
  })
  apply(h.ctx, {})
  await tick()
  const chunks = await collect(
    h.ctx.llm.stream({
      provider: 'dsh-opencode-go',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'max',
      sessionId: 's1',
    }),
  )
  assert.deepEqual(seen.map((options) => options.provider), ['dsh-opencode-go', 'deepseek-account'])
  assert.equal(seen[0].reasoningEffort, 'max', '原请求（第一次尝试）不被原地修改')
  assert.equal(seen[1].model, 'deepseek-account-model')
  assert.equal('reasoningEffort' in seen[1], false, '兜底请求不携带旧 provider 的 effort')
  assert.deepEqual(chunks, [{ type: 'text-delta', text: 'fallback' }])
})

test('apply：没有会话选择时退回同名模型；模型目录尚未加载也能工作', async () => {
  const seen = []
  const h = harness({
    providers: ['zhipu-glm', 'dsh-opencode-go'],
    models: {
      'zhipu-glm': ['glm-5.4'],
      'dsh-opencode-go': ['deepseek-v4.1-flash'],
    },
    respond: async function* (options) {
      seen.push(options)
      yield { type: 'text-delta', text: 'ok' }
    },
  })
  apply(h.ctx, {})
  await tick()
  await collect(
    h.ctx.llm.stream({
      provider: 'commandcode',
      model: 'deepseek-v4.1-flash',
      sessionId: 'unknown',
    }),
  )
  assert.equal(seen[0].provider, 'dsh-opencode-go')
  assert.equal(seen[0].model, 'deepseek-v4.1-flash')
})

test('apply：provider 已注册但首块抛 NO_ADAPTER 时改投兜底并转发其输出', async () => {
  const seen = []
  const h = harness({
    providers: ['dsh-opencode-go', 'deepseek-account'],
    models: {
      'dsh-opencode-go': ['deepseek-v4.1-flash'],
      'deepseek-account': ['deepseek-v4.1-flash'],
    },
    agents: { get: () => undefined },
    respond: async function* (options) {
      seen.push(options.provider)
      if (options.provider === 'dsh-opencode-go') {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: 'disabled' } } }
        return
      }
      yield { type: 'text-delta', text: 'fallback' }
    },
  })
  apply(h.ctx, {})
  await tick()
  const chunks = await collect(
    h.ctx.llm.stream({
      provider: 'dsh-opencode-go',
      model: 'deepseek-v4.1-flash',
      sessionId: 's1',
    }),
  )
  assert.deepEqual(seen, ['dsh-opencode-go', 'deepseek-account'])
  assert.deepEqual(chunks, [{ type: 'text-delta', text: 'fallback' }])
})

test('apply：NO_ADAPTER 不是首块时原样透传，不重放已输出的内容', async () => {
  const seen = []
  const h = harness({
    providers: ['dsh-opencode-go', 'deepseek-account'],
    models: {
      'dsh-opencode-go': ['deepseek-v4.1-flash'],
      'deepseek-account': ['deepseek-v4.1-flash'],
    },
    respond: async function* (options) {
      seen.push(options.provider)
      yield { type: 'text-delta', text: 'partial' }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: 'late' } } }
    },
  })
  apply(h.ctx, {})
  await tick()
  const chunks = await collect(
    h.ctx.llm.stream({
      provider: 'dsh-opencode-go',
      model: 'deepseek-v4.1-flash',
      sessionId: 's1',
    }),
  )
  assert.deepEqual(seen, ['dsh-opencode-go'])
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0].text, 'partial')
  assert.equal(chunks[1].reason.failure.code, 'NO_ADAPTER')
})

test('绝不选回缺失的 provider，也不选不在注册表里的', () => {
  const route = chooseRoute({
    missing: 'commandcode',
    model: 'x',
    present: new Set(['commandcode']),
    catalog: [{ provider: 'commandcode', models: ['x'] }]
  })
  assert.equal(route, undefined)

  const withDefault = chooseRoute({
    missing: 'commandcode',
    model: 'x',
    present: new Set(['dsh-opencode-go']),
    catalog: [],
    config: { default: { provider: 'gone', model: 'y' }, defaultModel: 'fallback-model' }
  })
  assert.deepEqual(withDefault, { provider: 'dsh-opencode-go', model: 'fallback-model' })
})
