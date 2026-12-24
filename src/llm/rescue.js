/**
 * provider 缺失兜底：0.3.0 的 profile 配置写入会把手工加的 provider 从
 * `llm-pi-ai.providers` 里剪掉（2026-12 实测：commandcode / llama-local / glm-5.3
 * 整段消失），而会话仍绑着旧 provider，于是每轮 `NO_ADAPTER`，连 `/compact` 的
 * 摘要请求也一起失败。改配置治不了本（下次写入还会剪），所以在插件层回避：
 *
 *   - 在 `llm/stream` waterfall 入口检查 `options.provider` 是否还有适配器；
 *   - 没有就按「显式映射 → 已注册 provider 的模型目录」选一条可用路由，拷贝一份
 *     options 改掉 provider/model 再重新进入 `llm/stream`（原 options 是 deep-frozen，
 *     绝不能原地改；用 Symbol 标记防止二次改写无限递归）；
 *   - provider 在、但适配器自己抛 `NO_ADAPTER`（例如 opencode-go 被禁用）时，
 *     若这是流的第一个 chunk，同样改投兜底路由，把它的 chunk 原样转出去。
 *
 * 为什么不在插件里重新注册 provider：`registerAdapter()` 需要真的 `LlmAdapter`
 * 实例，插件的公开 API 只给路由元数据（listProviders），拿不到别的适配器实例；
 * 硬注册一个代理适配器还会在真 provider 回来时撞 `DUPLICATE_ADAPTER`，连累
 * llm-pi-ai 整行挂载失败。改路由是唯一不破坏注册表的做法。
 *
 * Config（可选，写在 bundle patch 的该行 config 里）：
 *   default:   { provider, model }       所有缺失 provider 的默认去向
 *   fallbacks: { <provider>: { provider, model } }   按缺失 provider 精确映射
 *   defaultModel: string                 最后兜底用的模型名（目录为空时）
 *
 * 选路优先级（越靠前越优先）：
 *   1. **会话当前选中的模型**（`agent.model.current()`，含尚未生效的 pending 选择）——
 *      `/compact` 的摘要请求按官方逻辑会沿用上一次 request/header 的旧 provider，
 *      即使用户已经切到新模型；这里直接用会话的选择，保证回退到「新模型」；
 *   2. `fallbacks[缺失 provider]` → `default` 的显式映射；
 *   3. 已注册 provider 目录里「同名模型」→ 目录首个模型 → `defaultModel`。
 *
 * 不写配置也能工作：自动挑第一个「模型目录非空」的已注册 provider，优先沿用
 * 请求里的模型名（同一模型在多个 provider 之间通常同名），否则用目录里的第一个。
 */

export const name = 'llm-rescue'

/** 需要 llm 服务：路由表与重新分发。 */
export const inject = ['llm']

/** 已改写过一次的路由选项标记（拷贝上才加，原 options 不改）。 */
const RESCUED = Symbol('dsh-native-pack.llm-rescue')

/** 一个 provider 的目录项。 */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 把配置里的一条路由描述归一化。
 * @param {unknown} entry - `{ provider, model }` 或裸 provider 字符串
 * @returns {{ provider: string, model?: string } | undefined}
 */
export function normalizeRoute(entry) {
  if (typeof entry === 'string' && entry !== '') return { provider: entry }
  if (!isRecord(entry)) return undefined
  const provider = entry.provider
  if (typeof provider !== 'string' || provider === '') return undefined
  const model = entry.model
  return typeof model === 'string' && model !== '' ? { provider, model } : { provider }
}

/**
 * 选一条可用路由（纯函数，单测用）。
 *
 * 候选顺序：`fallbacks[缺失 provider]` → `default` → 目录里每个 provider → 已注册
 * provider 全集。对每个候选：显式 model 优先；否则请求模型同名优先；否则目录首个
 * 模型；最后才用 `defaultModel`。绝不选回缺失的 provider 自己。
 *
 * @param {object} input
 * @param {string} input.missing - 缺失的 provider
 * @param {string} [input.model] - 原请求的模型名
 * @param {Set<string>} input.present - 当前已注册的 provider
 * @param {Array<{ provider: string, models: string[] }>} input.catalog - 已缓存的模型目录
 * @param {object} [input.config] - 插件 Config
 * @returns {{ provider: string, model: string } | undefined}
 */
export function chooseRoute({ missing, model, present, catalog, config }) {
  const lookup = new Map()
  for (const entry of catalog ?? []) {
    if (isRecord(entry) && typeof entry.provider === 'string' && Array.isArray(entry.models)) {
      lookup.set(entry.provider, entry.models.filter((item) => typeof item === 'string' && item !== ''))
    }
  }
  const presentSet = present ?? new Set()
  const fallbacks = isRecord(config?.fallbacks) ? config.fallbacks : {}
  const explicit = [normalizeRoute(fallbacks[missing]), normalizeRoute(config?.default)].filter(
    (entry) => entry !== undefined && presentSet.has(entry.provider) && entry.provider !== missing
  )
  // 候选顺序：显式映射 → 目录里有的 provider → 其余已注册 provider（同名模型也在这里找）。
  const ordered = [...explicit]
  for (const provider of [...lookup.keys(), ...presentSet]) {
    if (provider === missing || !presentSet.has(provider)) continue
    if (!ordered.some((entry) => entry.provider === provider)) ordered.push({ provider })
  }

  // 请求里的模型名可能带 provider 前缀（`deepseek/deepseek-v4.1-flash`），
  // 同名匹配时两种写法都算。
  const requested = new Set()
  if (typeof model === 'string' && model !== '') {
    requested.add(model)
    const slash = model.lastIndexOf('/')
    if (slash >= 0 && slash < model.length - 1) requested.add(model.slice(slash + 1))
  }

  // 第一轮：显式 model，或「请求的模型名在这个 provider 目录里也有一份」。
  for (const candidate of ordered) {
    if (candidate.model !== undefined) return { provider: candidate.provider, model: candidate.model }
    const models = lookup.get(candidate.provider) ?? []
    const same = models.find((item) => requested.has(item))
    if (same !== undefined) return { provider: candidate.provider, model: same }
  }
  // 第二轮：目录首个模型，最后才用 defaultModel。
  for (const candidate of ordered) {
    const first = (lookup.get(candidate.provider) ?? [])[0]
    if (typeof first === 'string' && first !== '') return { provider: candidate.provider, model: first }
    if (typeof config?.defaultModel === 'string' && config.defaultModel !== '') {
      return { provider: candidate.provider, model: config.defaultModel }
    }
  }
  return undefined
}

/**
 * 挂载兜底。
 * @param ctx - profile 级上下文（llm/stream 是所有会话共用的 waterfall）
 * @param config - 行配置，见文件头
 */
export function apply(ctx, config) {
  /** 模型目录缓存：`llm/stream` 监听器必须同步返回迭代器，不能在里面 await。 */
  let catalog = []
  /** 已经告警过的缺失 provider，避免每轮刷同一条。 */
  const warned = new Set()

  const presentProviders = () => {
    try {
      return new Set((ctx.llm.listProviders() ?? []).map((entry) => entry?.id).filter((id) => typeof id === 'string'))
    } catch {
      return new Set()
    }
  }

  const warnOnce = (provider, target) => {
    if (warned.has(provider)) return
    warned.add(provider)
    try {
      ctx.logger?.warn?.(
        `[llm-rescue] provider "${provider}" 没有注册适配器（多半是 0.3.0 配置写入把它的定义剪掉了）；` +
          `后续请求自动改投 ${target.provider}/${target.model}。要恢复原 provider，请把它的定义放回 patch 覆盖层。`,
      )
    } catch {
      // 日志失败不影响请求。
    }
  }

  const rewrite = (options, target) => {
    const copy = { ...options, provider: target.provider, model: target.model }
    // 会话当前选择的 reasoningEffort 也要一并生效；未指定时交回新适配器的默认值，
    // 不能把旧 provider 的 effort 残留带过去。`chooseRoute` 的返回值本来就没有
    // reasoningEffort 键（只有 selectedRoute 会显式带上），所以不能只在 target
    // 有该键时才处理：落到 fallbacks/default/同名模型等兜底路由时，旧 effort 必须
    // 一律清掉，否则目标模型不支持该档位时会被 UNSUPPORTED_REASONING_EFFORT 拒绝。
    if (typeof target.reasoningEffort === 'string' && target.reasoningEffort !== '') {
      copy.reasoningEffort = target.reasoningEffort
    } else {
      delete copy.reasoningEffort
    }
    Object.defineProperty(copy, RESCUED, { value: true, enumerable: false })
    return copy
  }

  /**
   * 会话当前选中的路由。`/compact` 的摘要请求仍按旧 request/header 走，而用户
   * 可能已经选了新 provider/model；`agent.model.current()` 返回的正是 pending
   * 选择。只接受「已注册且模型目录认得」或目录尚未加载时的新选择，避免把请求
   * 改投到另一个同样不可用的路由。
   */
  const selectedRoute = (options, present) => {
    const sessionId = options?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    let selection
    try {
      selection = ctx.get('agents')?.get?.(sessionId)?.model?.current?.()
    } catch {
      return undefined
    }
    if (!isRecord(selection)) return undefined
    const provider = selection.provider
    const model = selection.model
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return undefined
    if (!present.has(provider) || provider === options.provider) return undefined
    const known = catalog.find((entry) => entry.provider === provider)
    if (known !== undefined && known.models.length > 0 && !known.models.includes(model)) return undefined
    // 即使新选择没有 reasoningEffort，也显式带上 undefined，让 rewrite 删掉旧值。
    return {
      provider,
      model,
      reasoningEffort:
        typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
          ? selection.reasoningEffort
          : undefined
    }
  }

  const rescue = (options, exclude) => {
    const present = presentProviders()
    const preferred = selectedRoute(options, present)
    if (preferred !== undefined && preferred.provider !== exclude) return preferred
    const target = chooseRoute({
      missing: options?.provider,
      model: options?.model,
      present,
      catalog,
      config
    })
    if (target === undefined || target.provider === exclude) return undefined
    return target
  }

  /**
   * provider 已注册、但适配器抛 NO_ADAPTER 时，若错误是流的第一个 chunk，
   * 改投兜底路由；否则原样透传。只处理第一个 chunk，避免重放已消费的输出。
   */
  const guarded = (options, stream) =>
    (async function* forward() {
      let first = true
      for await (const chunk of stream) {
        const failure = chunk?.type === 'finish' ? chunk.reason?.failure : undefined
        if (first && chunk?.type === 'finish' && failure?.code === 'NO_ADAPTER') {
          const target = rescue(options, options.provider)
          if (target === undefined) {
            yield chunk
            return
          }
          warnOnce(options.provider, target)
          yield* ctx.llm.stream(rewrite(options, target))
          return
        }
        first = false
        yield chunk
      }
    })()

  // 目录刷新：重挂、provider 增删、模型目录变化都重新缓存；首次异步拉一遍。
  ctx.effect(() => {
    let disposed = false
    const refresh = async () => {
      const entries = []
      let providers = []
      try {
        providers = ctx.llm.listProviders() ?? []
      } catch {
        providers = []
      }
      for (const entry of providers) {
        const id = entry?.id
        if (typeof id !== 'string' || id === '') continue
        let models = []
        try {
          models = (await ctx.llm.listModels(id)) ?? []
        } catch {
          models = []
        }
        const ids = models.map((item) => item?.id).filter((id) => typeof id === 'string' && id !== '')
        entries.push({ provider: id, models: ids })
      }
      if (!disposed) catalog = entries
    }
    void refresh()
    const off = ctx.on('llm/adapters-updated', () => {
      void refresh()
    })
    const offModels = ctx.on('llm/models-updated', () => {
      void refresh()
    })
    return () => {
      disposed = true
      off?.()
      offModels?.()
    }
  }, 'llm-rescue: catalog')

  ctx.on('llm/stream', (options, next) => {
    if (options === undefined || options === null) return next()
    if (options[RESCUED] === true) return next()
    let present = false
    try {
      present = (ctx.llm.listProviders() ?? []).some((entry) => entry?.id === options.provider)
    } catch {
      present = false
    }
    if (!present) {
      const target = rescue(options, undefined)
      if (target !== undefined) {
        warnOnce(options.provider, target)
        const rewritten = rewrite(options, target)
        // 兜底目标自己也可能「在注册表里但适配器抛 NO_ADAPTER」，同样走首块兜底。
        return guarded(rewritten, ctx.llm.stream(rewritten))
      }
      // 没有任何可用路由：照常走下一环，让框架报它自己的 NO_ADAPTER（可读且不吞错）。
      return next()
    }
    return guarded(options, next())
  })
}
