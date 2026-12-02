import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

function mount(task, evidence, files) {
  let definition, component, hook = 0
  const state = [], effects = []
  const React = { Fragment: 'Fragment', createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) { const at = hook++; if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
      return [state[at], value => { state[at] = typeof value === 'function' ? value(state[at]) : value }] },
    useEffect(fn) { effects.push(fn) } }
  async function fetchValue(url) {
    const parsed = new URL(url, 'http://localhost')
    const file = parsed.searchParams.get('file')
    if (file) return { ok: true, text: async () => files[file] || '', json: async () => ({}) }
    if (parsed.searchParams.has('capabilities')) return { ok: true,
      json: async () => ({ ok: true, capabilities: [{ id: 'test-generation', version: '1.1.0', panelKey: 'gme-test-generation' }] }) }
    if (parsed.searchParams.has('id')) return { ok: true, json: async () => ({ ok: true, task, events: [], evidence }) }
    return { ok: true, json: async () => ({ ok: true, tasks: [task] }) }
  }
  runInNewContext(readFileSync(resolve(import.meta.dirname, '../test-generation/client.js'), 'utf8'), {
    window: { __ModuleLoader__: { load: value => { definition = value } }, addEventListener() {} },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} } },
    URLSearchParams, fetch: fetchValue, setInterval: () => 0, clearInterval() {}, setTimeout: () => 0,
  })
  const plugin = definition.factory(name => name === 'react' ? React : { Button: 'Button' })
  const registrations = []
  plugin.apply({ gmeWorkbenchPages: { register(value) { registrations.push(value); return () => {} } }, effect() {}, locale: { register() {} },
    slots: { inject(_name, fn) { const value = fn(); if (value?.options?.key === 'gme-test-generation') component = value.component },
      register(options, value) { return { options, component: value } } } })
  const pages = { selection: () => ({ capability: 'test-generation', version: '1.1.0', taskId: task.id }), subscribe: () => () => {} }
  const layout = { selectPanel() {} }
  const render = () => { hook = 0; effects.length = 0; return component({ t: key => key, pages, layout }) }
  async function settle() {
    let tree = render()
    for (let i = 0; i < 8; i++) {
      const pending = effects.splice(0).map(fn => { try { return fn() } catch { return undefined } })
      await Promise.all(pending)
      await new Promise(resolve => setImmediate(resolve))
      tree = render()
    }
    return tree
  }
  return { registrations, settle }
}

const all = (node, predicate) => !node || typeof node !== 'object' ? [] : Array.isArray(node)
  ? node.flatMap(child => all(child, predicate)) : [...(predicate(node) ? [node] : []), ...all(node.props?.children, predicate)]
const nodes = (tree, attribute) => all(tree, node => node.props?.[attribute] !== undefined)

function baseTask(id, state, detail) {
  return { id, state, revision: 3,
    input: { capability: 'test-generation', capabilityVersion: '1.1.0', sourceRoot: '/gme/source' },
    scope: { targets: [{ key: 'foo', signature: 'int foo(int)', path: 'module/m/foo.cpp', line: 10 },
      { key: 'bar', signature: 'int bar()', path: 'module/m/bar.cpp', line: 20 }],
    testPaths: ['tests/gme/m/foo_test.cpp'], count: 2 },
    detail }
}
const diff = [
  'diff --git a/tests/gme/m/foo_test.cpp b/tests/gme/m/foo_test.cpp',
  '--- a/tests/gme/m/foo_test.cpp',
  '+++ b/tests/gme/m/foo_test.cpp',
  '@@ -1,1 +1,3 @@',
  ' old',
  '+TEST(FooTest, Adds) {}',
  '+TEST(FooTest, HandlesNull) {}',
].join('\n')
const evidence = paths => ({ files: paths.map((path, index) => ({ path, bytes: 10 + index, updatedAt: `t${index}` })) })

test('test-generation detail shows stages, new cases, filter, logs and per-file diff', async () => {
  const task = baseTask('test-ok', 'review_ready', { validation: { status: 'passed',
    newCases: ['FooTest.Adds', 'FooTest.HandlesNull'] }, noGap: false })
  const files = {
    'diff.patch': diff,
    'validation/configure.stdout.txt': 'configure ok',
    'validation/configure.stderr.txt': '',
    'validation/build.stdout.txt': 'build ok',
    'validation/build.stderr.txt': '',
    'validation/gtest.stdout.txt': 'gtest ok',
    'validation/gtest.stderr.txt': '',
  }
  const { registrations, settle } = mount(task, evidence(Object.keys(files)), files)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].capability, 'test-generation')
  assert.deepEqual([...registrations[0].supportedVersions], ['1.1.0'])
  assert.equal(registrations[0].panelKey, 'gme-test-generation')
  const tree = await settle()
  assert.equal(nodes(tree, 'data-gme-test-panel').length, 1)
  assert.match(JSON.stringify(tree), /2 countInterfaces · 1 countFiles/u)
  assert.deepEqual(nodes(tree, 'data-gme-test-stage').map(node => node.props['data-state']),
    ['done', 'done', 'done', 'done', 'done', 'done', 'current'])
  assert.equal(nodes(tree, 'data-gme-test-case').length, 2)
  assert.match(JSON.stringify(tree), /FooTest\.Adds:FooTest\.HandlesNull/u)
  assert.equal(nodes(tree, 'data-gme-test-log').length, 6)
  assert.match(JSON.stringify(tree), /configure ok/u)
  assert.match(JSON.stringify(tree), /gtest ok/u)
  assert.deepEqual(nodes(tree, 'data-gme-test-diff-file').map(node => node.props['data-gme-test-diff-file']),
    ['tests/gme/m/foo_test.cpp'])
  assert.match(JSON.stringify(tree), /\+2/u)
  assert.equal(nodes(tree, 'data-gme-test-failure').length, 0)
})

test('test-generation failure highlights the failed build, excerpt and resume action', async () => {
  const task = baseTask('test-fail', 'needs_attention', { validation: { status: 'code-failed',
    newCases: [] }, code: 'validation' })
  const files = {
    'diff.patch': diff,
    'validation/configure.stdout.txt': 'configure ok',
    'validation/configure.stderr.txt': '',
    'validation/build.stdout.txt': 'building',
    'validation/build.stderr.txt': 'error: boom\nsee build log',
  }
  const { settle } = mount(task, evidence(Object.keys(files)), files)
  const tree = await settle()
  const stages = Object.fromEntries(nodes(tree, 'data-gme-test-stage').map(node => [node.props['data-gme-test-stage'], node.props['data-state']]))
  assert.equal(stages.build, 'failed')
  assert.equal(stages.configure, 'done')
  assert.equal(stages.gtest, 'pending')
  assert.equal(nodes(tree, 'data-gme-test-failure').length, 1)
  assert.match(JSON.stringify(tree), /error: boom/u)
  const problemLog = nodes(tree, 'data-gme-test-log').find(node => node.props['data-gme-test-log'] === 'build'
    && node.props['data-stream'] === 'stderr')
  assert.equal(problemLog?.props?.open, true)
  assert.ok(all(tree, node => node.type === 'Button' && node.props?.children?.includes('testResume')).length === 1)
  assert.equal(all(tree, node => node.type === 'Button' && node.props?.children?.includes('accept')).length, 0)
})
