// auto-compact 的 Config 必须是 0.3.0 认的「原生 schema」，且不能犯 volatile 嵌套。
// 回归点：2026-12 升级后 isNativeConfigSchema() 把手写 Config 判成 unsupported，
// 设置页不再投影 threshold；补 Symbol 后又踩到 validateVolatilePlacement() 的
// 「volatile 套 volatile」硬错误。
import test from 'node:test'
import assert from 'node:assert/strict'

import { Config } from '../src/compact/auto-compact.js'

/** 照抄 dsh-app-boot/src/config-schema/projector.ts:124-141 的规则。 */
function assertVolatilePlacement(node, blocked = false) {
  if (node?.meta?.volatile && blocked) {
    throw new Error('volatile fields require a fixed object path without an enclosing volatile field')
  }
  const nested = blocked || node?.meta?.volatile === true
  for (const child of Object.values(node?.dict ?? {})) assertVolatilePlacement(child, nested)
}

test('Config 满足 0.3.0 isNativeConfigSchema 的三个条件', () => {
  assert.equal(Reflect.get(Config, Symbol.for('schemastery')), true)
  assert.equal(typeof Reflect.get(Config, 'type'), 'string')
  assert.equal(typeof Reflect.get(Config, 'meta'), 'object')
})

test('Config 通过 0.3.0 的 volatile 位置校验（根 volatile、子节点不 volatile）', () => {
  assert.doesNotThrow(() => assertVolatilePlacement(Config))
  assert.equal(Config.meta.volatile, true)
  for (const [key, child] of Object.entries(Config.dict)) {
    assert.equal(child.meta?.volatile, undefined, `${key} 不能标 volatile`)
  }
  assert.deepEqual(Object.keys(Config.dict), ['threshold'])
})

test('Config 的 toJSON 不泄漏 Symbol / ~standard', () => {
  const json = Config.toJSON()
  assert.equal(json.type, 'object')
  assert.equal(json.dict.threshold.type, 'number')
  assert.equal(JSON.stringify(json).includes('schemastery'), false)
})
