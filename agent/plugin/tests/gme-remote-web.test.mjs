import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

function boot(hash = '') {
  const panels = new Set(['gme-tasks', 'reports'])
  const selected = []
  const hooks = new Map()
  const effects = []
  const window = { location: { hash }, addEventListener(name, fn) { hooks.set(name, fn) },
    removeEventListener(name) { hooks.delete(name) } }
  const doc = { createElement: () => ({ remove() {} }), head: { append() {} } }
  let pages
  window.__ModuleLoader__ = { load(module) {
    module.factory(() => ({ createElement() {} })).apply({
      layout: { selectPanel(id) { if (!panels.has(id)) throw new Error('Missing panel'); selected.push(id) } },
      effect(fn) { effects.push(fn()) },
      slots: { inject(_name, fn) { fn() }, register({ name, key }) { if (name === 'main') panels.add(key) } },
      provide(_name, value) { pages = value },
    })
  } }
  runInNewContext(readFileSync(new URL('../gme-remote-web/client.js', import.meta.url), 'utf8'),
    { window, document: doc, queueMicrotask })
  return { pages, selected, go(hash) { window.location.hash = hash; hooks.get('hashchange')?.() },
    dispose() { effects.forEach(fn => fn?.()) } }
}

const page = { id: 'clone-reports', title: 'Clone reports', description: 'View results', panelKey: 'reports' }

test('a registered page restores a bookmark and disappears when its provider releases it', async () => {
  const { pages, selected, dispose } = boot('#gme=clone-reports')
  const unregister = pages.register(page)
  await Promise.resolve()
  assert.deepEqual(selected, ['reports'])
  assert.equal(pages.href(page.id), '#gme=clone-reports')
  assert.equal(pages.snapshot().entries.length, 1)
  unregister()
  await Promise.resolve()
  assert.equal(selected.at(-1), 'gme-remote-directory')
  assert.equal(pages.snapshot().unavailable, true)
  assert.equal(pages.snapshot().entries.length, 0)
  dispose()
})

test('the clean URL leaves the default panel in place, while explicit GME links still work', async () => {
  const { pages, selected, go, dispose } = boot()
  await Promise.resolve()
  assert.deepEqual(selected, [])
  pages.register(page)
  await Promise.resolve()
  assert.deepEqual(selected, [])
  assert.throws(() => pages.register(page), /already registered/u)
  assert.throws(() => pages.register({ ...page, id: '../other' }), /Invalid/u)
  go('#gme=not-installed')
  await Promise.resolve()
  assert.equal(pages.snapshot().unavailable, true)
  go('#gme=directory')
  await Promise.resolve()
  assert.equal(pages.snapshot().unavailable, false)
  const count = selected.length
  go('#different-feature')
  await Promise.resolve()
  assert.equal(selected.length, count)
  dispose()
})
