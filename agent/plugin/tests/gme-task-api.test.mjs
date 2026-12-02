import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { openTaskStore } from '../gme-task/store.mjs'
import { openEvidence } from '../gme-evidence/archive.mjs'
import { createTaskApi } from '../gme-task/api.mjs'

function fixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gme-task-api-'))
  const sourceRoot = join(root, 'source'); mkdirSync(sourceRoot)
  const store = openTaskStore(join(root, 'home'))
  const evidence = openEvidence(join(root, 'home'))
  const api = createTaskApi({ store, evidence, ...options })
  let route
  api.register({ connection: { fetch: { register(value) { route = value; return () => {} } } } })
  return { sourceRoot, store, route, fetch: (method, body, url = 'http://localhost/api/gme-task', headers = {}) => route.fetch(new Request(url, { method, headers: { origin: 'http://localhost', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })) }
}

const draft = sourceRoot => ({ sourceRoot, capability: 'test-generation', capabilityVersion: '1.0.0', promptVersion: '1.0.0', modelRoute: 'fixture', baseSha: 'a'.repeat(40) })

test('workbench query pages filtered results and reports dependencies across the full history', async t => {
  const f = fixture({ onListCapabilities: () => [{ id: 'test-generation', version: '2.0.0', title: '测试生成' }] })
  t.after(() => f.store.close())
  for (let index = 0; index < 23; index++) {
    const task = f.store.createDraft({ ...draft(f.sourceRoot), goal: `Example ${index}` })
    if (index === 0) f.store.confirmScope(task.id, task.revision, { count: 1, interfaces: ['int GmeVersion::tag()'] })
  }
  const query = async params => (await f.fetch('GET', undefined, 'http://localhost/api/gme-task?view=workbench&' + params)).json()
  const second = await query('page=2&capability=test-generation')
  assert.equal(second.tasks.length, 3)
  assert.equal(second.total, 23)
  assert.equal(second.page, 2)
  assert.deepEqual(second.dependencies, [{ id: 'test-generation', version: '1.0.0', total: 23, open: 23 }])
  const signature = await query('q=GMEVERSION%3A%3Atag&state=scope_confirmed')
  assert.equal(signature.total, 1)
  assert.equal(signature.tasks[0].input.goal, 'Example 0')
  assert.equal((await query('q=%E6%B5%8B%E8%AF%95')).total, 23)
  assert.equal((await query('q=%25')).total, 0)
  assert.equal((await query('page=99')).page, 2)
  assert.equal((await query('state=unknown')).error.code, 'invalid_filter')
  const indexWindow = await query('offset=20&limit=2&capability=test-generation')
  assert.equal(indexWindow.total, 23)
  assert.deepEqual(indexWindow.tasks.map(task => task.id), second.tasks.slice(0, 2).map(task => task.id))
  assert.deepEqual((await query('offset=23&limit=1')).tasks, [])
  assert.equal((await query('offset=-1&limit=2')).error.code, 'invalid_filter')
  assert.equal((await query('offset=0&limit=201')).error.code, 'invalid_filter')
})

test('task API discovers installed capabilities and rejects unavailable draft versions', async () => {
  const capabilities = [{ id: 'example', version: '1.0.0', protocol: 1, title: '示例', panelKey: 'gme-example', create: true }]
  const f = fixture({ onListCapabilities: () => capabilities, onCanCreate: (id, version) => id === 'example' && version === '1.0.0' })
  const listed = await (await f.fetch('GET', undefined, 'http://localhost/api/gme-task?capabilities=1')).json()
  assert.deepEqual(listed.capabilities, capabilities)
  const denied = await f.fetch('POST', { command: 'createDraft', input: draft(f.sourceRoot) })
  assert.equal(denied.status, 400)
  assert.equal(f.store.list().length, 0)
  const created = await (await f.fetch('POST', { command: 'createDraft', input: { ...draft(f.sourceRoot), capability: 'example' } })).json()
  assert.equal(created.task.input.capability, 'example')
  f.store.close()
})

test('historical task is read-only after its pinned capability is removed', async () => {
  let installed = true
  const f = fixture({ onCanMutate: task => installed && task.input.capabilityVersion === '1.0.0' })
  const created = (await (await f.fetch('POST', { command: 'createDraft', input: draft(f.sourceRoot) })).json()).task
  installed = false
  for (const command of [
    { command: 'saveDraftSelection', id: created.id, expectedRevision: 1, selection: { step: 'files', sourcePaths: [], targetKeys: [] } },
    { command: 'confirmScope', id: created.id, expectedRevision: 1, scope: { interfaces: ['A'], count: 1 } },
    { command: 'cancel', id: created.id, expectedRevision: 1 },
    { command: 'resume', id: created.id, expectedRevision: 1 },
    { command: 'accept', id: created.id, expectedRevision: 1 },
    { command: 'cleanupWorktree', id: created.id, expectedRevision: 1 },
  ]) {
    const response = await f.fetch('POST', command)
    assert.equal(response.status, 409, command.command)
  }
  assert.equal(f.store.get(created.id).revision, 1)
  assert.equal((await (await f.fetch('GET')).json()).tasks.length, 1)
  f.store.close()
})

test('deleting a stopped task retains the record on cleanup failure and can be retried', async t => {
  let failure = true
  const f = fixture({ onCanMutate: () => false, onDelete: () => { if (failure) throw new Error('Cleanup failed') } })
  t.after(() => f.store.close())
  let task = f.store.createDraft(draft(f.sourceRoot))
  const remove = revision => f.fetch('POST', { command: 'deleteFinishedTask', id: task.id, expectedRevision: revision })
  assert.equal((await remove(task.revision)).status, 409)
  task = f.store.transition(task.id, task.revision, 'cancelled')
  assert.equal((await remove(task.revision - 1)).status, 409)
  f.store.operation(task.id, 'fixture', { retained: true })
  assert.equal((await remove(task.revision)).status, 400)
  assert.equal(f.store.get(task.id).state, 'cancelled')
  assert.deepEqual(f.store.get(task.id).cleanup, { state: 'failed', reason: 'Cleanup failed' })
  assert.equal(f.store.getOperation(task.id, 'fixture').retained, true)
  failure = false
  assert.equal((await remove(task.revision)).status, 200)
  assert.equal(f.store.get(task.id), null)
  assert.deepEqual(f.store.events(task.id), [])
  assert.equal(f.store.getOperation(task.id, 'fixture'), null)
  assert.equal((await remove(task.revision)).status, 200)
})

test('restart resumes an explicit cleanup request and preserves unrelated finished tasks', async t => {
  const f = fixture()
  t.after(() => f.store.close())
  function finished() {
    const task = f.store.createDraft(draft(f.sourceRoot))
    return f.store.transition(task.id, task.revision, 'cancelled')
  }
  const requested = finished()
  const retained = finished()
  f.store.recordCleanup(requested.id, requested.revision, { state: 'pending' })
  f.store.close()
  const removed = []
  const api = createTaskApi({ store: f.store, onDelete: task => removed.push(task.id) })
  await api.resumeCleanup()
  assert.deepEqual(removed, [requested.id])
  assert.equal(f.store.get(requested.id), null)
  assert.equal(f.store.get(retained.id).state, 'cancelled')
})

test('an unfinished derived task protects its source report from deletion', async t => {
  let cleanupCalls = 0
  const f = fixture({ onDelete: () => { cleanupCalls++ } })
  t.after(() => f.store.close())
  let source = f.store.createDraft(draft(f.sourceRoot))
  source = f.store.confirmScope(source.id, source.revision, { interfaces: ['pair-1'], count: 1 })
  for (const state of ['preflight', 'running', 'review_ready']) {
    source = f.store.transition(source.id, source.revision, state)
  }
  const derived = f.store.createDerivedDraft(source.id, source.revision, {
    ...source.input, parentTaskId: source.id, capability: 'clone-refactor-task',
  })
  const remove = () => f.fetch('POST', { command: 'deleteFinishedTask', id: source.id, expectedRevision: source.revision })
  assert.equal((await (await remove()).json()).error.code, 'task_in_use')
  assert.equal(cleanupCalls, 0)
  f.store.transition(derived.id, derived.revision, 'cancelled')
  assert.equal((await remove()).status, 200)
  assert.equal(cleanupCalls, 1)
  assert.equal(f.store.get(derived.id).state, 'cancelled')
})

test('one authenticated exact route creates draft and confirms scope without starting AI', async () => {
  const f = fixture()
  assert.equal(f.route.path, '/api/gme-task')
  assert.deepEqual(f.route.methods, ['GET', 'POST'])
  const created = await (await f.fetch('POST', { command: 'createDraft', input: draft(f.sourceRoot) })).json()
  assert.equal(created.ok, true)
  assert.equal(created.task.state, 'draft')
  const confirmed = await (await f.fetch('POST', { command: 'confirmScope', id: created.task.id, expectedRevision: 1, scope: { interfaces: ['A'], count: 1 } })).json()
  assert.equal(confirmed.task.state, 'scope_confirmed')
  const list = await (await f.fetch('GET')).json()
  assert.equal(list.tasks.length, 1)
  const detail = await (await f.fetch('GET', undefined, `http://localhost/api/gme-task?id=${created.task.id}`)).json()
  assert.equal(detail.events.length, 2)
  f.store.close()
})

test('task API persists draft file and function choices before execution', async () => {
  let started = 0
  const f = fixture({ onConfirm() { started++ } })
  const created = await (await f.fetch('POST', { command: 'createDraft', input: draft(f.sourceRoot) })).json()
  const saved = await (await f.fetch('POST', { command: 'saveDraftSelection', id: created.task.id, expectedRevision: created.task.revision,
    selection: { step: 'functions', sourcePaths: ['module/base/src/vers.cpp'], targetKeys: ['tag-key'] } })).json()
  assert.equal(saved.task.state, 'draft')
  assert.deepEqual(saved.task.draftSelection.targetKeys, ['tag-key'])
  assert.equal(started, 0)
  f.store.close()
})

test('task evidence is served through the authenticated route with manifest checks', async () => {
  const f = fixture()
  const created = await (await f.fetch('POST', { command: 'createDraft', input: draft(f.sourceRoot) })).json()
  const evidence = openEvidence(join(f.sourceRoot, '..', 'home'))
  evidence.put(created.task.id, 'logs/result.txt', Buffer.from('checked'))
  const response = await f.fetch('GET', undefined, `http://localhost/api/gme-task?id=${created.task.id}&file=logs%2Fresult.txt`)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'checked')
  const missing = await f.fetch('GET', undefined, `http://localhost/api/gme-task?id=${created.task.id}&file=..%2Foutside`)
  assert.ok(missing.status >= 400)
  f.store.close()
})

test('draft can request source-based scope recommendations before confirmation', async () => {
  const f = fixture({ onPropose: (_task, input) => ({ interfaces: input.interfaces, count: 1, repositories: ['tests/gme'], testPaths: ['tests/gme/src/kernel/kernel_sample_test.cpp'] }) })
  const created = await (await f.fetch('POST', { command: 'createDraft', input: draft(f.sourceRoot) })).json()
  const response = await f.fetch('POST', { command: 'proposeScope', id: created.task.id, expectedRevision: 1, sourcePaths: ['module/kernel/src/sample.cpp'], interfaces: ['sample'] })
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.proposal.testPaths[0], 'tests/gme/src/kernel/kernel_sample_test.cpp')
  assert.equal(f.store.get(created.task.id).state, 'draft')
  f.store.close()
})

test('capability validates selected summary scope before draft confirmation', async () => {
  let confirmed = 0
  const f = fixture({ onValidateScope: async (_task, scope) => {
    if (scope.targets?.[0]?.key !== 'module/base/src/a.cpp::1:sample') throw new Error('Unselected summary target')
    confirmed++
    return { ...scope, prLabel: 'summary' }
  } })
  const created = await (await f.fetch('POST', { command: 'createDraft', input: { ...draft(f.sourceRoot), capability: 'summary-generation' } })).json()
  const invalid = await f.fetch('POST', { command: 'confirmScope', id: created.task.id, expectedRevision: 1,
    scope: { mode: 'report', targets: [{ key: 'other' }], interfaces: ['other'], count: 1 } })
  assert.ok(invalid.status >= 400)
  assert.equal(f.store.get(created.task.id).state, 'draft')
  const valid = await (await f.fetch('POST', { command: 'confirmScope', id: created.task.id, expectedRevision: 1,
    scope: { mode: 'report', targets: [{ key: 'module/base/src/a.cpp::1:sample' }], interfaces: ['module/base/src/a.cpp::1:sample'], count: 1 } })).json()
  assert.equal(valid.task.state, 'scope_confirmed')
  assert.equal(valid.task.scope.prLabel, 'summary')
  assert.equal(confirmed, 1)
  f.store.close()
})

test('bad input and cross-origin mutation fail without changing records', async () => {
  const f = fixture()
  const created = await (await f.fetch('POST', { command: 'createDraft', input: draft(f.sourceRoot) })).json()
  const id = created.task.id
  const bad = [
    await f.route.fetch(new Request('http://localhost/api/gme-task', { method: 'POST', headers: { origin: 'http://localhost' }, body: '{' })),
    await f.fetch('POST', { command: 'unknown', id }),
    await f.fetch('POST', { command: 'confirmScope', id, expectedRevision: 9, scope: { interfaces: ['A'], count: 1 } }),
    await f.fetch('POST', { command: 'cancel', id, expectedRevision: 1 }, 'http://localhost/api/gme-task', { origin: 'http://evil.invalid' }),
    await f.route.fetch(new Request('http://localhost/api/gme-task', { method: 'POST', headers: { origin: 'http://localhost' }, body: 'x'.repeat(70_000) })),
    await f.fetch('POST', { command: 'confirmScope', id, expectedRevision: 1, scope: { interfaces: ['A'], count: 1, repositories: ['tests/gme'], sourcePaths: ['module/a.cpp'], testPaths: ['../escape.cpp'] } }),
  ]
  for (const response of bad) assert.ok(response.status >= 400)
  assert.equal(f.store.get(id).revision, 1)
  f.store.close()
})

test('route access relies on DSH connection owner peer gate', () => {
  const f = fixture()
  assert.equal(typeof f.route.fetch, 'function')
  assert.equal(f.route.path, '/api/gme-task')
  // The registered route is dispatched by connection.createSharedFetchHandler,
  // whose existing host tests reject a non-owner peer before route.fetch.
  f.store.close()
})

test('draft intake pins the real source HEAD when the browser cannot know it', async () => {
  const f = fixture()
  execFileSync('git', ['init', f.sourceRoot])
  execFileSync('git', ['-C', f.sourceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'base'])
  const sha = execFileSync('git', ['-C', f.sourceRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const input = draft(f.sourceRoot); input.baseSha = 'pending'
  const result = await (await f.fetch('POST', { command: 'createDraft', input })).json()
  assert.equal(result.task.input.baseSha, sha)
  f.store.close()
})

test('same-origin browser POST survives DSH internal request URL rewriting', async () => {
  const f = fixture()
  const request = new Request('http://dsh.internal/api/gme-task', {
    method: 'POST', headers: { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ command: 'createDraft', input: draft(f.sourceRoot) }),
  })
  const response = await f.route.fetch(request)
  assert.equal(response.status, 201)
  f.store.close()
})

test('new task pins the current model selection instead of a mutable profile alias', async () => {
  const f = fixture({ onModelSelection: () => ({ provider: 'gme', model: 'deepseek-flash' }) })
  const response = await (await f.fetch('POST', { command: 'createDraft', input: { ...draft(f.sourceRoot), modelRoute: 'profile' } })).json()
  assert.equal(response.ok, true)
  assert.deepEqual(JSON.parse(response.task.input.modelRoute), { provider: 'gme', model: 'deepseek-flash' })
  f.store.close()
})
