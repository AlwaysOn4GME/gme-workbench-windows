import test from 'node:test'
import assert from 'node:assert/strict'
import { createCapabilityRegistry } from '../gme-task/runner.mjs'

test('versioned registry exposes only serializable installed workbench capabilities', () => {
  const registry = createCapabilityRegistry()
  registry.registerCapability({ id: 'example', version: '1.0.0', start() {},
    workbench: { protocol: 1, title: '示例能力', panelKey: 'gme-example', create: true } })
  registry.registerCapability({ id: 'example', version: '0.9.0', start() {},
    workbench: { protocol: 1, title: '示例能力', panelKey: 'gme-example', create: false } })
  registry.registerCapability({ id: 'legacy', version: '1.0.0', start() {} })
  assert.deepEqual(registry.listWorkbench(), [
    { id: 'example', version: '1.0.0', protocol: 1, title: '示例能力', panelKey: 'gme-example', create: true },
    { id: 'example', version: '0.9.0', protocol: 1, title: '示例能力', panelKey: 'gme-example', create: false },
  ])
  assert.equal(registry.canCreate('example', '1.0.0'), true)
  assert.equal(registry.canCreate('example', '0.9.0'), false)
  assert.equal(registry.canCreate('missing', '1.0.0'), false)
})

test('registry rejects duplicate or malformed workbench page declarations', () => {
  const registry = createCapabilityRegistry()
  const valid = { id: 'example', version: '1.0.0', workbench: { protocol: 1, title: '示例', panelKey: 'gme-example', create: true } }
  registry.registerCapability(valid)
  assert.throws(() => registry.registerCapability(valid), /already registered/u)
  assert.throws(() => registry.registerCapability({ id: 'bad', version: '1.0.0', workbench: { ...valid.workbench, protocol: 2 } }), /protocol/u)
  assert.throws(() => registry.registerCapability({ id: 'bad', version: '1.0.0', workbench: { ...valid.workbench, title: '' } }), /title/u)
})

test('capability can unload and reinstall its pinned version', () => {
  const registry = createCapabilityRegistry()
  const capability = { id: 'example', version: '1.0.0', workbench: { protocol: 1, title: '示例', panelKey: 'gme-example', create: true } }
  const dispose = registry.registerCapability(capability)
  assert.equal(registry.has('example', '1.0.0'), true)
  dispose()
  assert.equal(registry.has('example', '1.0.0'), false)
  assert.equal(registry.canCreate('example', '1.0.0'), false)
  assert.equal(registry.listWorkbench().length, 0)
  registry.registerCapability(capability)
  dispose()
  assert.equal(registry.has('example', '1.0.0'), true)
})
