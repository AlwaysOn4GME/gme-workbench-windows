import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

test('worker scans and confirms clone candidate pairs in the task page', async () => {
  let definition, TaskPage
  const calls = [], state = []
  let hook = 0
  const pair = { candidateId: 'pair-one', type: 'Type1', basis: 'exact-tokens', differenceCount: 2,
    differencePreview: [{ kind: 'identifier', left: 'a', right: 'b' }],
    left: { path: 'module/base/src/a.cpp', line: 1, signature: 'int a(int x)', sourceSha: 'a'.repeat(64) },
    right: { path: 'module/base/src/b.cpp', line: 1, signature: 'int b(int x)', sourceSha: 'b'.repeat(64) } }
  const scan = { filesCount: 2, functionsScanned: 2, totalPairs: 1, truncated: false, fingerprint: 'c'.repeat(64),
    skippedLargeFiles: 0, skippedLargeFunctions: 0, skippedShortFunctions: 0, counts: { Type1: 1, Type2: 0 } }
  const React = { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) { const at = hook++; if (!(at in state)) state[at] = initial; return [state[at], value => { state[at] = typeof value === 'function' ? value(state[at]) : value }] }, useEffect() {} }
  const primitives = { Button: 'Button', DisclosureRow: 'DisclosureRow', IconApiOutlineRegular: 'Icon' }
  const document = { head: { append() {} }, createElement: () => ({ dataset: {}, remove() {} }) }
  runInNewContext(readFileSync(resolve(import.meta.dirname, '../gme-legacy-pages/client.js'), 'utf8'),
    { window: { __ModuleLoader__: { load(x) { definition = x } } }, document, URL, URLSearchParams, fetch: async (_url, options) => {
      if (_url.startsWith('/api/gme-source-catalog')) return { json: async () => _url.includes('kind=modules')
        ? { ok: true, modules: [{ path: 'module/base', ready: true }] }
        : { ok: true, files: [{ path: 'module/base/src/a.cpp' }, { path: 'module/base/src/b.cpp' }] } }
      const body = options?.body ? JSON.parse(options.body) : null
      if (body) calls.push(body)
      const value = body?.command === 'createDraft' ? { ok: true, task: { id: 'one', revision: 1, state: 'draft', input: body.input } }
        : body?.command === 'saveDraftSelection' ? { ok: true, task: { id: 'one', revision: body.expectedRevision + 1, state: 'draft', input: { capability: 'clone-detection' }, draftSelection: body.selection } }
          : body?.command === 'proposeScope' ? { ok: true, proposal: { candidates: [pair], scan } }
          : body?.command === 'confirmScope' ? { ok: true, task: { id: 'one', revision: 2, state: 'scope_confirmed', input: { capability: 'clone-detection' }, scope: body.scope } }
            : { ok: true, tasks: [] }
      return { json: async () => value }
    } })
  const plugin = definition.factory(name => name === 'react' ? React : primitives)
  plugin.apply({ effect(fn) { fn() }, locale: { register() {} }, slots: { inject(_name, register) {
    const value = register(); if (value?.options?.key === 'gme-legacy') TaskPage = value.component
  }, register(options, component) { return { options, component } } } })
  const render = () => { hook = 0; return TaskPage({ t: key => key }) }
  const find = (node, predicate) => {
    if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean)
    if (!node || typeof node !== 'object') return null
    if (predicate(node)) return node
    return find(node.props?.children, predicate)
  }
  find(render(), node => node.type === 'Button' && node.props.children.includes('newTask')).props.onClick()
  find(render(), node => node.type === 'input' && !node.props.type).props.onChange({ target: { value: 'C:\\GME' } })
  await find(render(), node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls.find(call => call.command === 'createDraft').input.capability, 'clone-detection')
  await find(render(), node => node.type === 'button' && node.props.children.includes('module/base')).props.onClick()
  const fileChoices = node => node.type === 'input' && node.props.type === 'checkbox'
  find(render(), fileChoices).props.onChange()
  const second = render()
  const files = []
  function collect(node) { if (Array.isArray(node)) return node.forEach(collect); if (!node || typeof node !== 'object') return; if (fileChoices(node)) files.push(node); collect(node.props?.children) }
  collect(second)
  files[1].props.onChange()
  await find(render(), node => node.type === 'Button' && node.props.children.includes('scanSelected')).props.onClick()
  assert.ok(find(render(), node => node.type === 'span' && String(node.props.children[0]).includes('int a')))
  const choice = find(render(), node => node.type === 'input' && node.props.type === 'checkbox')
  assert.ok(choice)
  choice.props.onChange()
  await find(render(), node => node.type === 'Button' && node.props.children.includes('reviewSelection')).props.onClick()
  await find(render(), node => node.type === 'Button' && node.props.children.includes('confirmAndStart')).props.onClick()
  const confirmation = calls.findLast(call => call.command === 'confirmScope')
  assert.equal(confirmation.scope.count, 1)
  assert.equal(confirmation.scope.pairs[0].candidateId, pair.candidateId)
  assert.equal(confirmation.scope.scan.fingerprint, scan.fingerprint)
  assert.deepEqual(Array.from(confirmation.scope.writePaths), [])
})
