import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

function mount({ task, capabilities }) {
  let definition, component, hook = 0
  const state = [], effects = [], panels = [], registrations = []
  const React = { Fragment: 'Fragment', createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) { const at = hook++; if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
      return [state[at], value => { state[at] = typeof value === 'function' ? value(state[at]) : value }] },
    useEffect(fn) { effects.push(fn) } }
  const pages = { selection: () => ({ capability: task.input.capability, version: task.input.capabilityVersion, taskId: task.id }),
    subscribe: () => () => {} }
  const layout = { selectPanel(panel) { panels.push(panel) } }
  runInNewContext(readFileSync(resolve(import.meta.dirname, '../gme-legacy-pages/client.js'), 'utf8'), {
    window: { __ModuleLoader__: { load: value => { definition = value } }, addEventListener() {} },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} } }, URLSearchParams,
    fetch: async url => ({ json: async () => url.includes('capabilities=1')
      ? { ok: true, capabilities }
      : url.includes('gme-source-catalog') ? { ok: true, modules: [] }
        : url.includes('?id=') ? { ok: true, task, events: [], evidence: { files: [] } } : { ok: true, tasks: [task] } }),
  })
  const plugin = definition.factory(name => name === 'react' ? React : { Button: 'Button' })
  plugin.apply({ gmeWorkbenchPages: { register(value) { registrations.push(value); return () => {} } }, effect() {}, locale: { register() {} },
    slots: { inject(_name, fn) { const value = fn(); if (value?.options?.key === 'gme-legacy') component = value.component },
      register(options, value) { return { options, component: value } } } })
  return { state, effects, panels, registrations, render: () => { hook = 0; effects.length = 0; return component({ t: key => key, pages, layout }) } }
}

test('legacy page hands test-generation tasks back to the workbench entry', async () => {
  const task = { id: 'test-task', state: 'draft', revision: 1,
    input: { capability: 'test-generation', capabilityVersion: '1.1.0', sourceRoot: 'D:\\GME' } }
  const { state, effects, panels, registrations, render } = mount({ task,
    capabilities: [{ id: 'test-generation', version: '1.1.0', panelKey: 'gme-test-generation' }] })
  assert.deepEqual(registrations.map(entry => entry.capability).sort(),
    ['clone-detection', 'clone-refactor-task'])
  assert.ok(registrations.every(entry => entry.panelKey === 'gme-legacy'))
  render()
  await effects[1]()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(panels, ['gme-tasks'])
  assert.equal(state[3], 'list')
})

test('legacy summary drafts return to the task history', async () => {
  const task = { id: 'summary-task', state: 'draft', revision: 1,
    input: { capability: 'summary-generation', capabilityVersion: '1.0.0', sourceRoot: 'D:\\GME' } }
  const { state, effects, panels, render } = mount({ task,
    capabilities: [{ id: 'summary-generation', version: '1.0.0', panelKey: 'gme-legacy' }] })
  render()
  await effects[1]()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(panels, ['gme-tasks'])
  assert.equal(state[3], 'list')
})
