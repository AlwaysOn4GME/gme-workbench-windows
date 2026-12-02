import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

test('compatibility plugin registers its task page without owning the sidebar', () => {
  let definition
  const slots = []
  const browser = { __ModuleLoader__: { load(x) { definition = x } } }
  const React = { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), useState: initial => [initial, () => {}], useEffect() {} }
  const primitives = { Button: 'Button', DisclosureRow: 'DisclosureRow', IconApiOutlineRegular: 'Icon' }
  const document = { head: { append() {} }, createElement: () => ({ dataset: {}, remove() {} }) }
  runInNewContext(readFileSync(resolve(import.meta.dirname, '../gme-legacy-pages/client.js'), 'utf8'), { window: browser, document, fetch: async () => ({ json: async () => ({ ok: true, tasks: [] }) }) })
  const plugin = definition.factory(name => name === 'react' ? React : primitives)
  plugin.apply({ effect(fn) { fn() }, locale: { register() {} }, slots: { inject(_name, register) { const entries = register(); if (entries?.[Symbol.iterator]) slots.push(...entries); else slots.push(entries) }, register(options, component) { return { options, component } } } })
  assert.ok(slots.some(x => x.options.name === 'main' && x.options.key === 'gme-legacy'))
  assert.equal(slots.some(x => x.options.name === 'sidebar.panellist'), false)
  const page = slots.find(x => x.options.name === 'main').component({ t: key => key })
  assert.ok(page.props.children[0].props.children[1].props.children.includes('newTask'))
  const source = readFileSync(resolve(import.meta.dirname, '../gme-legacy-pages/client.js'), 'utf8')
  for (const state of ['draft', 'scope_confirmed', 'waiting_environment', 'needs_attention', 'draft_pr']) assert.match(source, new RegExp(state))
})
