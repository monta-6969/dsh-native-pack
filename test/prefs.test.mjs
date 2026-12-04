// 自检：直接跑插件真实模块（prefs.js），覆盖边车文件的读写、边界与损坏恢复。
import { fileURLToPath } from 'node:url'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url))).replaceAll('\\', '/')

let pass = 0
const failures = []
const check = (name, condition, detail = '') => {
  if (condition) { pass += 1; return }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}

// 每个用例一个新目录：DSH_PROFILE_DIR 优先级最高（profileDirectory 第一行就 return）。
const sandbox = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-prefs-'))
  process.env.DSH_PROFILE_DIR = dir
  return dir
}

// 注意：prefs.js 在 import 时就绑定了函数，但路径解析是每次调用现算的，所以改环境变量有效。
const { readPrefs, readThreshold, saveThreshold, clearThreshold, prefsPath, presetKeyOf } = await import(
  `file:///${PLUGIN}/src/compact/prefs.js`
)

// --- 1. 缺文件 ---
{
  const dir = sandbox()
  check('1.1 没有文件时 readPrefs 为空', JSON.stringify(readPrefs({})) === '{"thresholds":{}}')
  check('1.2 没有文件时 readThreshold=undefined', readThreshold({}, 'cordis') === undefined)
  check('1.3 prefsPath 落在 profile 目录', prefsPath({}).startsWith(dir), prefsPath({}))
  rmSync(dir, { recursive: true, force: true })
}

// --- 2. 写入/读回 ---
{
  const dir = sandbox()
  saveThreshold({}, 'cordis', 0.17)
  check('2.1 文件已创建', existsSync(join(dir, 'dsh-native-pack.prefs.json')))
  check('2.2 读回精确', readThreshold({}, 'cordis') === 0.17, String(readThreshold({}, 'cordis')))
  saveThreshold({}, 'ptc', 0.16)
  saveThreshold({}, 'sw-ptc', 0.16)
  const raw = JSON.parse(readFileSync(join(dir, 'dsh-native-pack.prefs.json'), 'utf8'))
  check('2.3 三个预设都在', Object.keys(raw.thresholds).length === 3, JSON.stringify(raw))
  check('2.4 后写不覆盖前写', raw.thresholds.cordis === 0.17)
  clearThreshold({}, 'ptc')
  const raw2 = JSON.parse(readFileSync(join(dir, 'dsh-native-pack.prefs.json'), 'utf8'))
  check('2.5 只删指定预设', raw2.thresholds.ptc === undefined && raw2.thresholds.cordis === 0.17)
  check('2.6 文件是 UTF-8 无 BOM + 结尾换行', readFileSync(join(dir, 'dsh-native-pack.prefs.json'), 'utf8').endsWith('}\n'))
  rmSync(dir, { recursive: true, force: true })
}

// --- 3. 非法值 ---
{
  const dir = sandbox()
  const bad = [0, -0.5, 1.0001, Number.NaN, Number.POSITIVE_INFINITY, '0.3', null, undefined, {}, []]
  let rejected = 0
  for (const value of bad) {
    try { saveThreshold({}, 'x', value) } catch { rejected += 1 }
  }
  check('3.1 非法值全部被拒', rejected === bad.length, `${rejected}/${bad.length}`)
  check('3.2 被拒后没有留下脏文件', !existsSync(join(dir, 'dsh-native-pack.prefs.json')))
  // 边界：prefs 自己允许 1，路由只允许到 0.99
  saveThreshold({}, 'edge', 1)
  check('3.3 prefs 接受 1', readThreshold({}, 'edge') === 1)
  rmSync(dir, { recursive: true, force: true })
}

// --- 4. 损坏的文件 ---
{
  const dir = sandbox()
  const file = join(dir, 'dsh-native-pack.prefs.json')
  writeFileSync(file, '{ "thresholds": { "cordis": 0.2, "ptc": 0.3 }', 'utf8') // 截断
  check('4.1 坏 JSON 读为空', readThreshold({}, 'cordis') === undefined)
  saveThreshold({}, 'sw-ptc', 0.16)
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  check(
    '4.2 【已知】坏 JSON 后再保存，其它预设丢失',
    Object.keys(raw.thresholds).length === 1,
    JSON.stringify(raw)
  )
  writeFileSync(file, '{"thresholds":{"a":"not-a-number","b":0.4,"":0.5}}', 'utf8')
  const clean = readPrefs({})
  check('4.3 非法条目被过滤', JSON.stringify(clean.thresholds) === '{"b":0.4}', JSON.stringify(clean.thresholds))
  writeFileSync(file, '{"thresholds": null}', 'utf8')
  check('4.4 thresholds 不是对象时为空', JSON.stringify(readPrefs({}).thresholds) === '{}')
  writeFileSync(file, 'null', 'utf8')
  check('4.5 顶层 null 时为空', JSON.stringify(readPrefs({}).thresholds) === '{}')
  rmSync(dir, { recursive: true, force: true })
}

// --- 5. 预设键 ---
{
  check('5.1 null → default', presetKeyOf(null) === 'default')
  check('5.2 undefined → default', presetKeyOf(undefined) === 'default')
  check('5.3 空串 → default', presetKeyOf('') === 'default')
  check('5.4 非字符串 → default', presetKeyOf(42) === 'default')
  check('5.5 正常 id 原样', presetKeyOf('cordis') === 'cordis')
  const dir = sandbox()
  saveThreshold({}, null, 0.22)
  saveThreshold({}, 'cordis', 0.17)
  check('5.6 default 与具名预设互不干扰', readThreshold({}, null) === 0.22 && readThreshold({}, 'cordis') === 0.17)
  saveThreshold({}, '预设·中文/带斜杠', 0.3)
  check('5.7 奇怪 id 也能存取', readThreshold({}, '预设·中文/带斜杠') === 0.3)
  rmSync(dir, { recursive: true, force: true })
}

// --- 6. 路由层校验 vs 滑条取值 ---
{
  const { checkThreshold } = await import(`file:///${PLUGIN}/src/index.js`)
  const slider = []
  for (let percent = 1; percent <= 99; percent += 1) slider.push(percent / 100)
  const accepted = slider.filter((value) => checkThreshold(value).ok === true)
  check('6.1 滑条每一格都能存', accepted.length === 99, `accepted=${accepted.length}/99`)
  check('6.2 1% 可存', checkThreshold(0.01).ok === true)
  check('6.3 99% 可存', checkThreshold(0.99).ok === true)
  check('6.4 0% 被拒', checkThreshold(0).ok === false)
  check('6.5 100% 被拒', checkThreshold(1).ok === false)
  check('6.6 0.995 四舍五入到 1.0 后仍被拒（滑条给不出）', checkThreshold(0.995).ok === false)
  check('6.7 字符串被拒', checkThreshold('0.5').ok === false)
  check('6.8 NaN 被拒', checkThreshold(Number.NaN).ok === false)
  // 滑条的边界必须与后端一致
  const clientSource = readFileSync(`${PLUGIN}/src/client.js`, 'utf8')
  check('6.9 滑条 min=1', /min:\s*1\b/.test(clientSource))
  check('6.10 滑条 max=99', /max:\s*99\b/.test(clientSource))
}

// --- 7. 默认值边界（配置里能写 0.35，也能写 1）---
{
  // 客户端把阈值换算成百分比显示：0.995 → 100%，超出滑条 max=99
  const percentOf = (value) => Math.round(value * 100)
  check('7.1 1.0 换算成 100%', percentOf(1) === 100)
  check('7.2 【已知】100% 超出滑条范围', percentOf(1) > 99)
}


// --- 8. 合并前的旧边车文件：只读兼容，写入落到新文件 ---
{
  const dir = sandbox()
  writeFileSync(
    join(dir, 'compact-panel.prefs.json'),
    `${JSON.stringify({ thresholds: { cordis: 0.17 } }, null, 2)}\n`,
    'utf8'
  )
  check('8.1 新文件不存在时继续读旧文件', readThreshold({}, 'cordis') === 0.17)
  saveThreshold({}, 'ptc', 0.21)
  check('8.2 第一次保存写到新文件名', existsSync(join(dir, 'dsh-native-pack.prefs.json')))
  check('8.3 旧值被合并进新文件', readThreshold({}, 'cordis') === 0.17 && readThreshold({}, 'ptc') === 0.21)
  check('8.4 旧文件保持原样', existsSync(join(dir, 'compact-panel.prefs.json')))
  rmSync(dir, { recursive: true, force: true })
}

// --- 9. 形状不对（不是 JSON 语法错）也要留档，不能静默清掉别的预设 ---
{
  const dir = sandbox()
  const file = join(dir, 'dsh-native-pack.prefs.json')
  writeFileSync(file, '{"thresholds":5}\n', 'utf8')
  saveThreshold({}, 'ptc', 0.2)
  const archived = readdirSync(dir).filter((name) => name.startsWith('dsh-native-pack.prefs.json.corrupt-'))
  check('9.1 thresholds 形状不对时留档', archived.length === 1, readdirSync(dir).join(','))
  check('9.2 留档内容是原始坏文件', JSON.parse(readFileSync(join(dir, archived[0]), 'utf8')).thresholds === 5)
  check('9.3 新文件只写本次的键', JSON.stringify(readPrefs({})) === JSON.stringify({ thresholds: { ptc: 0.2 } }))
  rmSync(dir, { recursive: true, force: true })
}
{
  const dir = sandbox()
  writeFileSync(join(dir, 'dsh-native-pack.prefs.json'), 'null\n', 'utf8')
  saveThreshold({}, 'cordis', 0.3)
  check('9.4 根不是对象也算坏文件', readdirSync(dir).some((name) => name.includes('.corrupt-')))
  check('9.5 坏文件之后仍能保存', readThreshold({}, 'cordis') === 0.3)
  rmSync(dir, { recursive: true, force: true })
}
console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`)
for (const failure of failures) console.log(`  FAIL ${failure}`)
process.exitCode = failures.length === 0 ? 0 : 1
