import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { openTaskStore } from '../gme-task/store.mjs'
import { openEvidence } from '../gme-evidence/archive.mjs'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gme-task-store-'))
  const sourceRoot = join(root, 'source')
  mkdirSync(sourceRoot)
  return { root, sourceRoot, home: join(root, 'home') }
}

function draft(sourceRoot) {
  return { sourceRoot, capability: 'test-generation', capabilityVersion: '1.0.0', promptVersion: '1.0.0', modelRoute: 'fixture', baseSha: 'a'.repeat(40) }
}

test('draft, scope, transitions and events survive restart with monotonic revisions', () => {
  const { sourceRoot, home } = fixture()
  const first = openTaskStore(home)
  const created = first.createDraft(draft(sourceRoot))
  assert.equal(created.state, 'draft')
  assert.equal(created.revision, 1)
  assert.throws(() => first.confirmScope(created.id, 1, { count: 2, interfaces: ['A'] }), /count|interface/i)
  const confirmed = first.confirmScope(created.id, 1, { count: 1, interfaces: ['A'], repositories: ['tests/gme'], testPaths: ['tests/gme/src/a_test.cpp'] })
  assert.equal(confirmed.revision, 2)
  assert.equal(confirmed.scopeRevision, 1)
  assert.equal(confirmed.state, 'scope_confirmed')
  assert.throws(() => first.transition(created.id, 2, 'draft', {}), /transition/i)
  assert.throws(() => first.transition(created.id, 1, 'preflight', {}), /revision/i)
  const preflight = first.transition(created.id, 2, 'preflight', { reason: 'starting' })
  assert.equal(preflight.revision, 3)
  first.close()
  const again = openTaskStore(home)
  assert.equal(again.get(created.id).revision, 3)
  assert.deepEqual(again.get(created.id).scope.interfaces, ['A'])
  assert.deepEqual(again.events(created.id).map(x => x.state), ['draft', 'scope_confirmed', 'preflight'])
  assert.equal(again.list().length, 1)
  again.close()
})

test('independent store connections advance different tasks without lost events', () => {
  const { sourceRoot, home } = fixture()
  const a = openTaskStore(home), b = openTaskStore(home)
  const first = a.createDraft(draft(sourceRoot)), second = b.createDraft(draft(sourceRoot))
  a.confirmScope(first.id, 1, { count: 1, interfaces: ['A'] })
  b.confirmScope(second.id, 1, { count: 1, interfaces: ['B'] })
  assert.equal(a.get(second.id).revision, 2)
  assert.equal(b.events(first.id).length, 2)
  a.close(); b.close()
})

test('draft selections survive restart and reject stale or confirmed edits', () => {
  const { sourceRoot, home } = fixture()
  const store = openTaskStore(home), draftTask = store.createDraft(draft(sourceRoot))
  const chosen = store.saveDraftSelection(draftTask.id, draftTask.revision, { step: 'functions', sourcePaths: ['module/base/src/vers.cpp'], targetKeys: ['module/base/src/vers.cpp::tag'] })
  assert.equal(chosen.revision, 2)
  const reviewed = store.saveDraftSelection(draftTask.id, chosen.revision, { step: 'review', sourcePaths: ['module/base/src/vers.cpp'],
    targetKeys: ['module/base/src/vers.cpp::tag'], testPaths: ['tests/gme/src/base/base_vers_test.cpp'] })
  assert.equal(reviewed.revision, 3)
  assert.throws(() => store.saveDraftSelection(draftTask.id, reviewed.revision, { step: 'review', sourcePaths: [], targetKeys: [], testPaths: ['module/base/src/vers.cpp'] }), /test path/i)
  assert.throws(() => store.saveDraftSelection(draftTask.id, 1, { step: 'files', sourcePaths: [], targetKeys: [] }), /revision/i)
  store.close()
  const reopened = openTaskStore(home)
  assert.deepEqual(reopened.get(draftTask.id).draftSelection.targetKeys, ['module/base/src/vers.cpp::tag'])
  assert.deepEqual(reopened.get(draftTask.id).draftSelection.testPaths, ['tests/gme/src/base/base_vers_test.cpp'])
  const confirmed = reopened.confirmScope(draftTask.id, 3, { count: 1, interfaces: ['tag'] })
  assert.throws(() => reopened.saveDraftSelection(confirmed.id, confirmed.revision, { step: 'files', sourcePaths: [], targetKeys: [] }), /draft/i)
  reopened.close()
})

test('source checkout cannot contain task home', () => {
  const { sourceRoot } = fixture()
  const store = openTaskStore(join(sourceRoot, 'agent-home'))
  assert.throws(() => store.createDraft(draft(sourceRoot)), /home|source/i)
  store.close()
  assert.equal(existsSync(join(sourceRoot, 'agent-home')), false)
})

test('evidence writes atomically and indexes SHA-256 without escaping task directory', () => {
  const { home } = fixture()
  const evidence = openEvidence(home)
  const data = Buffer.from('validation passed')
  const entry = evidence.put('task-one', 'logs/build.txt', data)
  assert.equal(entry.sha256, createHash('sha256').update(data).digest('hex'))
  assert.equal(readFileSync(join(home, 'tasks/task-one/logs/build.txt'), 'utf8'), 'validation passed')
  assert.deepEqual(evidence.manifest('task-one').files.map(x => x.path), ['logs/build.txt'])
  assert.equal(evidence.read('task-one', 'logs/build.txt').toString(), 'validation passed')
  assert.throws(() => evidence.read('task-one', '../outside'), /path/i)
  assert.throws(() => evidence.put('task-one', '../outside', data), /path|relative/i)
  assert.throws(() => evidence.put('task-one', join(home, 'outside'), data), /path|relative/i)
  const report = evidence.report('task-one', { status: 'passed', token: 'safe-data' })
  assert.equal(report.path, 'report.json')
  assert.equal(JSON.parse(readFileSync(join(home, 'tasks/task-one/report.json'), 'utf8')).status, 'passed')
  assert.equal(existsSync(join(home, 'outside')), false)
})

test('evidence rejects a task directory redirected outside the fixed home', () => {
  const { root, home } = fixture()
  const evidence = openEvidence(home)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(home, 'tasks', 'redirected'), 'junction')
  assert.throws(() => evidence.put('redirected', 'report.json', Buffer.from('private')), /task directory|escape|unsafe/i)
  assert.equal(existsSync(join(outside, 'report.json')), false)
})
