import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

function navigation() {
  let definition
  const selected = []
  runInNewContext(readFileSync(resolve(import.meta.dirname, '../gme-workbench/shell.js'), 'utf8'), {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    document: { createElement() { return { dataset: {}, remove() {} } }, head: { append() {} } },
    Event: class {},
  })
  const plugin = definition.factory(name => name === 'react' ? { createElement() {} }
    : { Button: 'Button', DisclosureRow: 'DisclosureRow', IconApiOutlineRegular: 'Icon' })
  let pages
  plugin.apply({ effect(fn) { fn() }, provide(name, value) { if (name === 'gmeWorkbenchPages') pages = value },
    layout: { selectPanel(key) { selected.push(key) } }, locale: { register() {} },
    slots: { inject() {} } })
  return { pages, selected }
}

test('independent capability page registers navigation and unloads without losing task history', () => {
  const { pages, selected } = navigation()
  assert.ok(pages)
  const manifest = { id: 'sample', version: '1.0.0', panelKey: 'gme-sample', create: true }
  assert.equal(pages.available(manifest), false)
  const dispose = pages.register({ capability: 'sample', supportedVersions: ['1.0.0'], panelKey: 'gme-sample' })
  assert.equal(pages.available(manifest), true)
  assert.equal(pages.open({ capability: 'sample', version: '1.0.0', taskId: 'task-one' }), true)
  assert.deepEqual(selected, ['gme-sample'])
  assert.equal(pages.selection().taskId, 'task-one')
  assert.throws(() => pages.register({ capability: 'sample', supportedVersions: ['1.0.0'], panelKey: 'gme-other' }), /already registered/u)
  dispose()
  assert.equal(pages.available(manifest), false)
  assert.equal(pages.open({ capability: 'sample', version: '1.0.0', taskId: 'task-one' }), false)
})

test('standalone plugin entries route to their panel and disappear on unload', () => {
  const { pages, selected } = navigation()
  let updates = 0
  const unsubscribe = pages.subscribeRegistrations(() => { updates++ })
  const shortcut = { id: 'sample', title: 'Sample', panelKey: 'gme-sample' }
  const dispose = pages.registerEntry(shortcut)
  assert.equal(pages.registeredEntries()[0].title, 'Sample')
  assert.ok(pages.openEntry('sample'))
  assert.deepEqual(selected, ['gme-sample'])
  assert.equal(pages.selection(), null)
  assert.throws(() => pages.registerEntry(shortcut), /already registered/u)
  dispose()
  assert.equal(pages.registeredEntries().length, 0)
  assert.equal(pages.openEntry('sample'), false)
  unsubscribe()
  assert.equal(updates, 2)
})

test('plugin task navigation selects a specific task and resets on a new launch', async () => {
  const { pages, selected } = navigation()
  const changes = []
  const unsubscribe = pages.subscribeEntrySelection(() => changes.push(pages.entrySelection()))
  const records = { tasks: [{ id: 'task-a', title: 'Candidate test', state: 'running' }] }
  const release = pages.registerEntry({ id: 'workflow', title: 'Workflow', panelKey: 'gme-workflow',
    capability: 'sample', listTasks: async () => records })
  const [entry] = pages.registeredEntries()
  assert.equal(entry.capability, 'sample')
  assert.equal(await entry.listTasks({}), records)
  assert.equal(pages.openEntry('workflow', 'task-a'), true)
  assert.equal(changes.at(-1).taskId, 'task-a')
  assert.equal(pages.selection(), null)
  assert.equal(pages.openEntry('workflow'), true)
  assert.equal(changes.at(-1).taskId, null)
  assert.deepEqual(selected, ['gme-workflow', 'gme-workflow'])
  release()
  assert.equal(changes.at(-1), null)
  assert.equal(pages.openEntry('workflow', 'task-a'), false)
  unsubscribe()
})
