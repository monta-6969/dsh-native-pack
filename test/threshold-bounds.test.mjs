// 压缩阈值滑条的边界回归：**滑条能给出的每一个值，后端都必须能存**。
//
// 报告的原样复现（2026-12-01）：滑条最低是 1%，后端却拒绝 ≤ 0.01，
// 所以 1% 能选、一保存就失败，2% 正常。两处各说各的：
//   client.js：min: 1, max: 99, step: 1  → 只会给出 1%–99%（即 0.01–0.99）
//   prefs.js ：validThreshold = value > 0 && value <= 1   → 收 (0, 1]
//   compact-control.js：`value <= 0.01` 就拒 → 收 (0.01, 1]
// 中间那一行是错的，而且是**最窄的那个**，正好把滑条最左一格挡在门外。
//
// 这个测试不重写边界值，而是**从 client.js 里把 min/max/step 读出来**，
// 再把滑条可能给出的每一个值喂给真后端的保存逻辑。滑条改了边界，
// 这里会自动跟着改——这才是「两端一致」这件事本身。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { clearThreshold, readThreshold, saveThreshold } from '../src/compact/prefs.js'
import { checkThreshold } from '../src/index.js'

const HERE = import.meta.dirname

/** 每个用例一个独立 profile 目录（prefs.js 认 DSH_PROFILE_DIR）。 */
function withProfile(run) {
  const dir = mkdtempSync(join(tmpdir(), 'compact-panel-prefs-'))
  const previous = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = dir
  try {
    return run(dir)
  } finally {
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * 从 client.js 里读出滑条的 min / max / step。
 *
 * 读真文件而不是在测试里抄一遍：抄的那份永远和真的不一样，到时候守的是
 * 测试自己的常量，滑条改成 min: 5 这边照样绿。
 */
function sliderBounds() {
  const source = readFileSync(join(HERE, '..', 'src', 'client.js'), 'utf8')
  const pick = (key) => {
    const match = source.match(new RegExp(`^\\s*${key}:\\s*(-?[\\d.]+),\\s*$`, 'mu'))
    if (match === null) throw new Error(`client.js 的滑条里找不到 ${key}（改名了？这一条要跟着改）`)
    return Number(match[1])
  }
  // 滑条是 type: 'range' 那一段，min/max/step 三行连着写。
  const at = source.indexOf("type: 'range'")
  assert.ok(at > 0, "client.js 里找不到 type: 'range' 的滑条")
  const block = source.slice(at, at + 400)
  const read = (key) => {
    const match = block.match(new RegExp(`${key}:\\s*(-?[\\d.]+)`))
    if (match === null) throw new Error(`滑条那一段里找不到 ${key}`)
    return Number(match[1])
  }
  return { min: read('min'), max: read('max'), step: read('step'), pick }
}

test('滑条的每一个取值都能存盘（1% 不许被拒）', () => {
  const { min, max, step } = sliderBounds()
  assert.ok(min >= 1 && max <= 100 && step >= 1, `滑条边界不像话：min=${min} max=${max} step=${step}`)

  withProfile(() => {
    const rejected = []
    for (let percent = min; percent <= max; percent += step) {
      const ratio = percent / 100
      try {
        saveThreshold(undefined, 'standard', ratio)
      } catch (error) {
        rejected.push(`${percent}% (${ratio})：${error.message}`)
      }
    }
    assert.deepEqual(rejected, [], `滑条能选、后端存不进去：\n${rejected.join('\n')}`)

    // 最左那一格单独再说一遍：报告里坏的就是它。
    saveThreshold(undefined, 'standard', 0.01)
    assert.equal(readThreshold(undefined, 'standard'), 0.01, '1% 没有被原样存下来')
  })
})

test('区间之外的值仍然要被拒（不是把校验整个删掉）', () => {
  withProfile(() => {
    for (const bad of [0, -0.01, 1.01, Number.NaN, '0.5', null, undefined]) {
      assert.throws(
        () => saveThreshold(undefined, 'standard', bad),
        `不该接受 ${String(bad)}`,
      )
    }
    // prefs 这一层管的是「比例」：(0, 1] 都算合法。压到 1%–99% 是**面板滑条**那一段
    // 的事（compact-control.js 的 MIN_THRESHOLD/MAX_THRESHOLD）。分层要留住：
    // 这个文件被别处直接调用时（比如将来的 CLI），1.0 仍然该能存。
    saveThreshold(undefined, 'standard', 1)
    assert.equal(readThreshold(undefined, 'standard'), 1)
  })
})

test('路由那一段的上限和滑条一致（99% 封顶，别自己另立一套）', () => {
  const source = readFileSync(join(HERE, '..', 'src', 'index.js'), 'utf8')
  const pick = (name) => {
    const match = source.match(new RegExp(`const ${name} = ([\\d.]+)`, 'u'))
    if (match === null) throw new Error(`compact-control.js 里找不到 ${name}`)
    return Number(match[1])
  }
  const { min, max } = sliderBounds()
  assert.equal(Math.round(pick('MIN_THRESHOLD') * 100), min,
    '后端的阈值下限和滑条的 min 对不上：滑条能选、后端存不进去')
  assert.equal(Math.round(pick('MAX_THRESHOLD') * 100), max,
    '后端的阈值上限和滑条的 max 对不上')
  // 那句报错文本要和真边界一致，不然它会自我矛盾（原来写 0.01–1 却拒绝 0.01）。
  assert.match(source, /阈值必须是 \$\{MIN_THRESHOLD\}–\$\{MAX_THRESHOLD\} 之间的数字/u,
    '报错文本又写回字面量了：会跟真边界对不上')
})

test('路由的校验函数：滑条能给出的每一个值都收，别的都不收', () => {
  const { min, max, step } = sliderBounds()
  const accepted = []
  const rejected = []
  for (let percent = min; percent <= max; percent += step) {
    const outcome = checkThreshold(percent / 100)
    if (outcome.ok === true) accepted.push(percent)
    else rejected.push(`${percent}%：${outcome.message}`)
  }
  // 这正是报告里那一条：1% 能选，但（修复前）一保存就被拒。
  assert.deepEqual(rejected, [], `滑条能选、路由不收：\n${rejected.join('\n')}`)
  assert.equal(accepted.length, Math.floor((max - min) / step) + 1, '有些取值没被检查到')

  // 滑条给不出的，一律不收——修复不是把校验删掉。
  for (const bad of [0, -0.5, 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0.35', null, undefined, {}]) {
    assert.equal(checkThreshold(bad).ok, false, `不该接受 ${String(bad)}`)
  }

  // 取整：滑条的 step 是 1%，多出来的小数位只可能是浮点误差。
  assert.equal(checkThreshold(0.234).threshold, 0.23)
  assert.equal(checkThreshold(0.355).threshold, 0.36)
})

test('clearThreshold 之后回到「没单独设过」', () => {
  withProfile(() => {
    saveThreshold(undefined, 'standard', 0.24)
    assert.equal(readThreshold(undefined, 'standard'), 0.24)
    clearThreshold(undefined, 'standard')
    assert.equal(readThreshold(undefined, 'standard'), undefined)
  })
})
