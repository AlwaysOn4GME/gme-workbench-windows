import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

test('workbench shell exposes one task panel and no hardcoded capability choices', () => {
  let definition
  runInNewContext(readFileSync(resolve(import.meta.dirname, '../gme-workbench/shell.js'), 'utf8'), {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    document: { createElement() { return { dataset: {}, remove() {} } }, head: { append() {} } },
  })
  const plugin = definition.factory(name => name === 'react' ? { createElement() {} } : { Button: 'Button' })
  const slots = []
  let pages
  plugin.apply({ provide(name, value) { if (name === 'gmeWorkbenchPages') pages = value }, effect(fn) { fn() },
    slots: { inject(_name, fn) { const x = fn(); slots.push(x) }, register(options, component) { return { options, component } } },
    layout: { selectPanel() {} } })
  assert.ok(pages)
  assert.equal(slots.filter(slot => slot.options?.name === 'main').length, 1)
  assert.equal(slots.find(slot => slot.options?.name === 'main').options.key, 'gme-tasks')
  assert.equal(slots.filter(slot => slot.options?.name === 'conversation.input.activity').length, 0)
})
