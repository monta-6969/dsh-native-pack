/**
 * 「每个对话预设各自的压缩阈值」——本插件的用户偏好存储。
 *
 * 为什么单独一个文件，而不是塞进插件 Config：
 *   - Config 是扁平的固定字段，设置面板只渲染 `meta.volatile` 下的固定键；把
 *     `{ <预设id>: 数值 }` 这种动态对象塞进去，设置面板那一节会变成一堆读不懂的键；
 *   - 写 Config 走 `configEditor`/`settings.update`，**每次都会重启这一行插件**。
 *     拖动阈值滑条一次重启一次，压缩正在进行时看起来像卡住（2026-11 就因此打断过一次压缩）；
 *   - 偏好是「用户数据」不是「插件配置」，放边车文件读写都便宜，改完立即生效，不重启，
 *     也方便用户自己打开看一眼或删掉重置。
 *
 * 位置：profile 目录下 `dsh-native-pack.prefs.json`。应用进程里通常没有
 * `DSH_PROFILE_DIR` 环境变量，所以按「环境变量 → `profileContext.dir` → loader baseDir →
 * `ctx.baseDir` → 系统临时目录」找，并用 profile 根独有的 `cordis.patch.yml` 认定
 * （免得误写进 app.asar 之类的目录）。形状：
 *   { "thresholds": { "standard": 0.24, "cordis": 0.31, "default": 0.27 } }
 * `default` 是没有预设的会话（`presetForSession` 返回 null）用的键。
 *
 * 合并前的旧文件 `compact-panel.prefs.json` 会在新文件还不存在时继续被读取，
 * 所以拖过的阈值不会因为换包而丢；写入一律落到新文件名。
 *
 * 解析顺序（见 `readThreshold` 的调用方）：本预设的值 → 插件 Config 里的默认值 → 内置 0.35。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 边车文件名。 */
const FILE = 'dsh-native-pack.prefs.json'
/** 合并前旧包的文件名：只读兼容，不再写。 */
const LEGACY_FILE = 'compact-panel.prefs.json'
/** 没有预设的会话用这个键。 */
const FALLBACK_KEY = 'default'
/** profile 根独有的补丁文件：用它认定「这确实是 profile 目录」。 */
const PROFILE_MARKER = 'cordis.patch.yml'

/** 普通对象（不是数组、不是 null）。 */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 定位 profile 目录。候选按可信度排序，取第一个**存在且带 profile 标记**的；
 * 都没标记就退回第一个存在的；实在找不到才用系统临时目录。
 * @param ctx - profile 级上下文（可选；拿不到 loader 时就只剩环境变量与临时目录）
 * @returns {string}
 */
export function profileDirectory(ctx) {
  // 显式指定的 profile 目录无条件优先（下载版/测试进程会用它把偏好指到别处）。
  const explicit = process.env.DSH_PROFILE_DIR
  if (typeof explicit === 'string' && explicit !== '') return explicit
  const candidates = []
  const push = (value) => {
    if (typeof value === 'string' && value !== '' && !candidates.includes(value)) candidates.push(value)
  }
  const home = process.env.DSH_HOME
  const profile = process.env.DSH_PROFILE
  if (typeof home === 'string' && home !== '' && typeof profile === 'string' && profile !== '') {
    push(join(home, 'profiles', profile))
  }
  // profileContext 报的就是当前 profile 的事实（`dir` = profile 目录，`home` = DSH_HOME）；
  // 应用进程里通常没有 DSH_PROFILE_DIR，这个服务是唯一可靠来源。
  // Cordis 上下文里没 inject 的服务属性一读就抛（"cannot get property … without inject"），
  // 所以每个候选都单独 try：拿不到就当没有，绝不能把插件挂载带下水。
  const probe = (getter) => {
    try {
      return getter()
    } catch {
      return undefined
    }
  }
  push(probe(() => ctx.get('profileContext')?.dir))
  push(probe(() => ctx.loader?.baseDir))
  push(probe(() => ctx.baseDir))
  for (const candidate of candidates) {
    try {
      if (existsSync(join(candidate, PROFILE_MARKER))) return candidate
    } catch {
      // 路径怪就跳过。
    }
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // 同上。
    }
  }
  return tmpdir()
}

/**
 * @param ctx - 可选，见 `profileDirectory`
 * @returns {string} 边车文件的绝对路径。
 */
export function prefsPath(ctx) {
  return join(profileDirectory(ctx), FILE)
}

/** 阈值定义域：0–1 的比例，且必须大于 0。 */
const validThreshold = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1

/** 自动压缩那一行在设置面板里的裸条目 id（写进 bundle patch 的名字）。 */
const SETTINGS_ROW_ID = 'auto-compact'

/**
 * 在 `settings.describe()` 的结果里找自动压缩那一行。
 *
 * 0.3.0 的 `describe()` 用 Loader 条目的 live id 作为 `ns`；由 bundle/include 引入的行
 * 带分组前缀（本机实测是 `include:auto-compact`），并不等于插件自己写的裸 id。
 * 以前只认 `ns === 'auto-compact'`，于是读不到设置面板里的默认阈值，静默退回 0.35。
 * 顺序：精确裸 id → `include:<id>` → 任意 `:<id>` 后缀；顶层行优先，不被带前缀的同名行抢走。
 *
 * @param {unknown} settings - settings 服务（可缺省；describe 抛错也只当读不到）
 * @param {string} [bareId] - 插件作者写下的裸条目 id
 * @returns {{ ns?: string, value?: Record<string, unknown> } | undefined}
 */
export function findSettingsRow(settings, bareId = SETTINGS_ROW_ID) {
  let rows
  try {
    const listed = settings?.describe?.()
    rows = Array.isArray(listed) ? listed : undefined
  } catch {
    rows = undefined
  }
  if (rows === undefined || typeof bareId !== 'string' || bareId === '') return undefined
  const isRow = (row) =>
    row !== null && typeof row === 'object' && typeof row.ns === 'string'
  return (
    rows.find((row) => isRow(row) && row.ns === bareId) ??
    rows.find((row) => isRow(row) && row.ns === `include:${bareId}`) ??
    rows.find((row) => isRow(row) && row.ns.endsWith(`:${bareId}`))
  )
}

/**
 * @param {unknown} presetId - `agentPresets.presetForSession()` 的结果
 * @returns {string} 用作 `thresholds` 的键
 */
export function presetKeyOf(presetId) {
  return typeof presetId === 'string' && presetId !== '' ? presetId : FALLBACK_KEY
}

/**
 * 这个会话属于哪个预设。取不到服务（早期挂载、preset 服务没装）就当没有预设。
 * @param ctx - profile 级上下文
 * @param session - 目标会话
 * @returns {string | null}
 */
export function presetIdOf(ctx, session) {
  if (session === undefined || session === null) return null
  try {
    const id = ctx?.get?.('agentPresets')?.presetForSession?.(session)
    return typeof id === 'string' && id !== '' ? id : null
  } catch {
    return null
  }
}

/**
 * Parse one prefs body.
 *
 * A syntactically valid JSON file of the wrong shape (`{}`, `{"thresholds":5}`,
 * an array, `null`) is as corrupt as a truncated file: reading it as empty and
 * then writing only the current preset would silently erase every other preset.
 * Returning `undefined` lets the caller distinguish "no usable data" from a
 * legitimately empty `{ "thresholds": {} }`.
 * @param {string} text - raw file body.
 * @returns {{ thresholds: Record<string, number> } | undefined}
 */
function parsePrefs(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const source = parsed.thresholds
  if (source === undefined) return { thresholds: {} }
  if (!isRecord(source)) return undefined
  const thresholds = {}
  for (const [key, value] of Object.entries(source)) {
    if (key !== '' && validThreshold(value)) thresholds[key] = value
  }
  return { thresholds }
}

/**
 * 读整份偏好。文件不存在、不是 JSON、**形状不对**，一律当空
 * （绝不能因为偏好读失败而停掉压缩）。
 *
 * 新文件不存在时兼容读取合并前的 `compact-panel.prefs.json`，让用户已经调过的
 * 阈值跟着包一起搬过来。
 * @param ctx - 可选，见 `profileDirectory`
 * @returns {{ thresholds: Record<string, number> }}
 */
export function readPrefs(ctx) {
  const dir = profileDirectory(ctx)
  for (const file of [FILE, LEGACY_FILE]) {
    let text
    try {
      text = readFileSync(join(dir, file), 'utf8')
    } catch {
      continue
    }
    const parsed = parsePrefs(text)
    if (parsed !== undefined) return parsed
    // 第一个文件坏了就别再回退旧文件：宁可当空，也不要读出一份过期副本。
    return { thresholds: {} }
  }
  return { thresholds: {} }
}

/**
 * 这个预设单独设过的阈值；没设过返回 undefined（调用方退回默认值）。
 * @param ctx - 可选，见 `profileDirectory`
 * @param {unknown} presetId
 * @returns {number | undefined}
 */
export function readThreshold(ctx, presetId) {
  return readPrefs(ctx).thresholds[presetKeyOf(presetId)]
}

/**
 * 写入一个预设的阈值。先写临时文件再 rename，避免半个 JSON 留在盘上。
 * @param ctx - 可选，见 `profileDirectory`
 * @param {unknown} presetId
 * @param {number} value - 0–1 的比例
 * @returns {{ thresholds: Record<string, number> }}
 */
export function saveThreshold(ctx, presetId, value) {
  if (!validThreshold(value)) throw new Error('threshold must be a number in (0, 1]')
  const key = presetKeyOf(presetId)
  const thresholds = { ...readPrefs(ctx).thresholds, [key]: value }
  writePrefs(ctx, thresholds)
  return { thresholds }
}

/**
 * 删掉一个预设的阈值（回到默认值）。
 * @param ctx - 可选，见 `profileDirectory`
 * @param {unknown} presetId
 * @returns {{ thresholds: Record<string, number> }}
 */
export function clearThreshold(ctx, presetId) {
  const key = presetKeyOf(presetId)
  const thresholds = { ...readPrefs(ctx).thresholds }
  delete thresholds[key]
  writePrefs(ctx, thresholds)
  return { thresholds }
}

/**
 * 文件在、但**解析不了或形状不对**时先改名留档，再让写入继续。
 *
 * 不做这一步的后果：`readPrefs` 把坏文件当成「空的」，紧接着的写入只剩这次的键，
 * 别的预设的值被**静默**吞掉——用户看到的是「保存成功」，代价是其它预设全回到默认。
 * 留档名字带时间戳，用户想找回还能找到。
 * @param ctx - 可选，见 `profileDirectory`
 */
function quarantineCorrupt(ctx) {
  const target = prefsPath(ctx)
  let text
  try {
    text = readFileSync(target, 'utf8')
  } catch {
    return // 不存在或读不出来：留给后面的写入自己报错，别在这里吞掉。
  }
  if (parsePrefs(text) !== undefined) return
  try {
    renameSync(target, `${target}.corrupt-${Date.now()}`)
  } catch {
    // 改名失败也不能阻止用户保存阈值。
  }
}

/**
 * @param ctx - 可选，见 `profileDirectory`
 * @param {Record<string, number>} thresholds
 */
function writePrefs(ctx, thresholds) {
  const target = prefsPath(ctx)
  quarantineCorrupt(ctx)
  mkdirSync(profileDirectory(ctx), { recursive: true })
  // 唯一临时名：两次保存撞在同一个 tick 里时（滑条 + 重置）不会互相覆盖。
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ thresholds }, null, 2)}\n`, 'utf8')
  try {
    renameSync(temporary, target)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // 临时文件残留不影响读取（名字不匹配 FILE）。
    }
    throw error
  }
}
