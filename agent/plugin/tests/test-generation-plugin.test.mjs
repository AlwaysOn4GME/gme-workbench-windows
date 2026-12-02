import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { apply, inject, name } from '../test-generation/index.mjs'

test('test-generation plugin registers model tools and the versioned workbench capability', () => {
  const tools = new Map()
  let capability
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool) } },
    workingDirectory: {},
    approval: {},
    agents: {},
    gmeSourceCatalog: { async scanDefinitions() { return { candidates: [], errors: [] } } },
    gmeTask: { registerCapability(value) { capability = value; return () => {} } },
  }
  apply(ctx, { workflowHome: fileURLToPath(new URL('./legacy-fixture', import.meta.url)) })
  assert.equal(name, 'agent-test-generation')
  assert.deepEqual([...inject].sort(), ['agents', 'approval', 'gmeSourceCatalog', 'gmeTask', 'tools', 'workingDirectory'])
  assert.deepEqual([...tools.keys()].sort(), ['test_apply', 'test_inspect', 'test_review', 'test_stage', 'test_suggest'])
  assert.equal(capability.id, 'test-generation')
  assert.equal(capability.version, '1.1.0')
  assert.equal(capability.workbench.panelKey, 'gme-test-generation')
  assert.equal(capability.workbench.create, true)
})
