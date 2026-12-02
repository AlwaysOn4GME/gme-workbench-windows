import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTaskStore } from '../gme-task/store.mjs'
import { createCapabilityRegistry, createTaskCoordinator } from '../gme-task/runner.mjs'
import { createTaskApi } from '../gme-task/api.mjs'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gme-flow-')), sourceRoot = join(root, 'source'), home = join(root, 'home')
  mkdirSync(sourceRoot)
  const store = openTaskStore(home), registry = createCapabilityRegistry()
  const calls = { prepare: [], publish: [], submit: [] }
  registry.registerCapability({ id: 'test-generation', version: '1.0.0',
    start: async task => ({ status: 'submitted', submission: { draftId: `draft-${task.id}`, reviewSha: 'sha' } }),
    resume: async task => ({ status: 'submitted', submission: { draftId: `draft-${task.id}`, reviewSha: 'sha' } }),
    proposeScope() {}, requiredChecks: ['gtest'] })
  const create = () => {
    const task = store.createDraft({ sourceRoot, capability: 'test-generation', capabilityVersion: '1.0.0', promptVersion: '1.0.0', modelRoute: 'fixture', baseSha: 'a'.repeat(40) })
    return store.confirmScope(task.id, 1, { count: 1, interfaces: ['sample'], repositories: ['tests/gme'], testPaths: ['tests/gme/sample_test.cpp'] })
  }
  return { home, store, registry, calls, create }
}

test('confirmed code tasks stop at local review after validation without publishing; two tasks stay isolated', async () => {
  const f = fixture(), first = f.create(), second = f.create()
  const coordinator = createTaskCoordinator({ store: f.store, registry: f.registry, home: f.home,
    worktrees: { async prepareTaskWorktree(input) { f.calls.prepare.push(input); return { root: join(f.home, 'worktrees', input.taskId), buildRoot: join(f.home, 'builds', input.taskId), repositories: [{ path: 'tests/gme', sha: 'b'.repeat(40) }] } } },
    verification: { async preflight() { return { ok: true, missing: [] } }, async verifyTask() { return { status: 'passed', newCases: ['Sample.One'] } } },
    publisher: { async publishDraftPr(task) { f.calls.publish.push(task.id); return [{ repository: 'tests/gme', url: 'https://github.com/example/tests/pull/1' }] } },
    submit: async ({ task }) => { f.calls.submit.push(task.id); return { applied: true } },
  })
  await Promise.all([coordinator.run(first.id), coordinator.run(second.id)])
  assert.equal(f.store.get(first.id).state, 'review_ready')
  assert.equal(f.store.get(second.id).state, 'review_ready')
  assert.notEqual(f.calls.prepare[0].taskId, f.calls.prepare[1].taskId)
  assert.ok(f.calls.prepare.every(call => call.buildDependencies === true))
  assert.equal(f.calls.publish.length, 0)
  assert.equal(f.store.events(first.id).at(-1).state, 'review_ready')
  await coordinator.run(first.id)
  assert.equal(f.calls.publish.length, 0)
  f.store.transition(first.id, f.store.get(first.id).revision, 'accepted', { action: 'accept' })
  assert.equal(f.store.get(first.id).state, 'accepted')
  f.store.close()
})

test('environment block is durable, resumes after repair, and never publishes before passed validation', async () => {
  const f = fixture(), task = f.create()
  let ready = false
  const coordinator = createTaskCoordinator({ store: f.store, registry: f.registry, home: f.home,
    worktrees: { async prepareTaskWorktree(input) { return { root: join(f.home, 'worktrees', input.taskId), buildRoot: join(f.home, 'builds', input.taskId), repositories: [] } } },
    verification: { async preflight() { return ready ? { ok: true, missing: [] } : { ok: false, missing: [{ code: 'acis', remedy: 'Set ACIS_ROOT' }] } }, async verifyTask() { return { status: 'passed', newCases: ['Sample.One'] } } },
    publisher: { async publishDraftPr() { f.calls.publish.push('called'); return [] } },
    submit: async () => ({ applied: true }),
  })
  await coordinator.run(task.id)
  assert.equal(f.store.get(task.id).state, 'waiting_environment')
  assert.equal(f.calls.publish.length, 0)
  ready = true
  await coordinator.run(task.id)
  assert.equal(f.store.get(task.id).state, 'review_ready')
  f.store.close()
})

test('retry after an AI attempt resumes its persisted Session', async () => {
  const f = fixture(), task = f.create()
  let starts = 0, resumes = 0
  const registry = createCapabilityRegistry()
  registry.registerCapability({ id: 'test-generation', version: '1.0.0', proposeScope() {}, requiredChecks: ['gtest'],
    async start() { starts++; return { status: 'needs_attention', reason: 'missing submission' } },
    async resume() { resumes++; return { status: 'submitted', submission: { draftId: 'd', reviewSha: 's' } } } })
  const coordinator = createTaskCoordinator({ store: f.store, registry, home: f.home,
    worktrees: { async prepareTaskWorktree(input) { return { root: join(f.home, 'worktrees', input.taskId), buildRoot: join(f.home, 'builds', input.taskId) } } },
    verification: { async preflight() { return { ok: true } }, async verifyTask() { return { status: 'passed' } } },
    publisher: { async publishDraftPr() { return [] } }, submit: async () => ({ applied: true }),
  })
  await coordinator.run(task.id)
  assert.equal(f.store.get(task.id).state, 'needs_attention')
  await coordinator.run(task.id)
  assert.equal(starts, 1); assert.equal(resumes, 1)
  f.store.close()
})

for (const phase of ['execution', 'verification']) {
  test(`cancelling during ${phase} stops the phase and discards its late completion`, async t => {
    const f = fixture(), task = f.create()
    t.after(() => f.store.close())
    const registry = createCapabilityRegistry()
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const records = []
    let finalized = 0
    registry.registerCapability({ id: 'test-generation', version: '1.0.0',
      async start(_task, _worktree, signal) {
        if (phase === 'execution') {
          started.resolve(signal)
          await release.promise
        }
        return { status: 'submitted', submission: { draftId: 'late', reviewSha: 'sha' } }
      },
      async finalize() { finalized++; return { kind: 'code_draft', applied: true } },
    })
    const coordinator = createTaskCoordinator({ store: f.store, registry, home: f.home,
      worktrees: { async prepareTaskWorktree() { return { root: f.home, buildRoot: f.home } } },
      verification: { async preflight() { return { ok: true } }, async verifyTask(_task, _worktree, _build, signal) {
        started.resolve(signal)
        await release.promise
        return { status: 'passed' }
      } },
      evidence: { report(...args) { records.push(args) } },
    })
    const api = createTaskApi({ store: f.store, onCancel: record => coordinator.cancel(record.id) })
    const execution = coordinator.run(task.id)
    const signal = await started.promise
    const response = await api.fetch(new Request('http://localhost/api/gme-task', { method: 'POST',
      body: JSON.stringify({ command: 'cancel', id: task.id, expectedRevision: f.store.get(task.id).revision }),
    }))
    release.resolve()
    const result = await execution
    assert.equal(response.status, 200)
    assert.equal(result.state, 'cancelled')
    assert.equal(signal?.aborted, true)
    assert.equal(finalized, phase === 'execution' ? 0 : 1)
    assert.equal(f.store.getOperation(task.id, 'validation:1'), null)
    if (phase === 'execution') assert.equal(f.store.getOperation(task.id, 'agent:1'), null)
    assert.deepEqual(records, [])
    assert.equal((await coordinator.run(task.id)).state, 'cancelled')
  })
}

test('no-gap report remains review ready after restart and never publishes', async () => {
  const f = fixture(), task = f.create()
  const coordinator = createTaskCoordinator({ store: f.store, registry: f.registry, home: f.home,
    worktrees: { async prepareTaskWorktree(input) { return { root: join(f.home, 'worktrees', input.taskId), buildRoot: join(f.home, 'builds', input.taskId) } } },
    verification: { async preflight() { return { ok: true } }, async verifyTask() { throw new Error('No code to verify') } },
    publisher: { async publishDraftPr() { throw new Error('No PR expected') } }, submit: async () => ({ noGap: true, applied: false }),
  })
  await coordinator.run(task.id)
  assert.equal(f.store.get(task.id).state, 'review_ready')
  await coordinator.run(task.id)
  assert.equal(f.store.get(task.id).state, 'review_ready')
  f.store.close()
})

test('unexpected validation error becomes a visible attention state and never publishes', async () => {
  const f = fixture(), task = f.create()
  const coordinator = createTaskCoordinator({ store: f.store, registry: f.registry, home: f.home,
    worktrees: { async prepareTaskWorktree(input) { return { root: join(f.home, 'worktrees', input.taskId), buildRoot: join(f.home, 'builds', input.taskId) } } },
    verification: { async preflight() { return { ok: true } }, async verifyTask() { throw new Error('Broken CMake output') } },
    publisher: { async publishDraftPr() { f.calls.publish.push('called'); return [] } }, submit: async () => ({ applied: true }),
  })
  await coordinator.run(task.id)
  assert.equal(f.store.get(task.id).state, 'needs_attention')
  assert.match(f.store.get(task.id).detail.reason, /CMake/u)
  assert.equal(f.calls.publish.length, 0)
  f.store.close()
})

test('missing pinned capability stops before allocating a worktree', async () => {
  const f = fixture(), task = f.create()
  const registry = createCapabilityRegistry()
  const coordinator = createTaskCoordinator({ store: f.store, registry, home: f.home,
    worktrees: { async prepareTaskWorktree() { f.calls.prepare.push('called') } }, verification: {}, publisher: {} })
  await coordinator.run(task.id)
  assert.equal(f.store.get(task.id).state, 'needs_attention')
  assert.match(f.store.get(task.id).detail.reason, /Missing pinned capability/u)
  assert.equal(f.calls.prepare.length, 0)
  f.store.close()
})

test('capability report reaches review without code validation or PR and survives retry', async () => {
  const f = fixture(), draft = f.store.createDraft({ sourceRoot: join(f.home, '..', 'source'), capability: 'summary-generation', capabilityVersion: '1.0.0', promptVersion: '1.0.0', modelRoute: 'fixture', baseSha: 'a'.repeat(40) })
  const task = f.store.confirmScope(draft.id, draft.revision, { count: 1, interfaces: ['module/base/src/a.cpp::1:sample'], repositories: ['module/base'], sourcePaths: ['module/base/src/a.cpp'], writePaths: [] })
  let finalized = 0, verified = 0, published = 0
  f.registry.registerCapability({ id: 'summary-generation', version: '1.0.0', writePaths: () => [],
    async preflight() { return { ok: true } },
    async start() { return { status: 'submitted', submission: { kind: 'report', text: '摘要' } } },
    async resume() { throw new Error('report must not rerun') },
    async finalize() { finalized++; return { kind: 'report', file: 'summary.md' } },
  })
  const coordinator = createTaskCoordinator({ store: f.store, registry: f.registry, home: f.home,
    worktrees: { async prepareTaskWorktree() { return { root: join(f.home, 'worktrees', task.id), buildRoot: join(f.home, 'builds', task.id) } } },
    verification: { async preflight() { throw new Error('test preflight must not run') }, async verifyTask() { verified++ } },
    publisher: { async publishDraftPr() { published++ } },
  })
  await coordinator.run(task.id)
  await coordinator.run(task.id)
  assert.equal(f.store.get(task.id).state, 'review_ready')
  assert.equal(finalized, 1)
  assert.equal(verified, 0)
  assert.equal(published, 0)
  f.store.close()
})

test('capability code draft uses its own finalizer, verifier and confirmed write paths', async () => {
  const f = fixture(), draft = f.store.createDraft({ sourceRoot: join(f.home, '..', 'source'), capability: 'summary-generation', capabilityVersion: '1.0.0', promptVersion: '1.0.0', modelRoute: 'fixture', baseSha: 'a'.repeat(40) })
  const path = 'module/base/src/a.cpp'
  const task = f.store.confirmScope(draft.id, draft.revision, { count: 1, interfaces: ['sample'], repositories: ['module/base'], sourcePaths: [path], writePaths: [path] })
  let inspected, published = 0
  f.registry.registerCapability({ id: 'summary-generation', version: '1.0.0', writePaths: x => x.scope.writePaths,
    async preflight() { return { ok: true } },
    async start() { return { status: 'submitted', sessionId: 'summary-session', submission: { kind: 'code_draft', draftId: 'd', reviewSha: 's' } } },
    async finalize() { return { kind: 'code_draft', applied: true, files: [path] } },
    async verify() { return { status: 'passed', commands: [] } },
  })
  const coordinator = createTaskCoordinator({ store: f.store, registry: f.registry, home: f.home,
    worktrees: { async prepareTaskWorktree() { return { root: join(f.home, 'worktrees', task.id), buildRoot: join(f.home, 'builds', task.id) } },
      async inspectTaskWorktree(value) { inspected = value.confirmedPaths; return { ok: true } } },
    verification: { async preflight() { throw new Error('wrong preflight') }, async verifyTask() { throw new Error('wrong verifier') } },
    publisher: { async publishDraftPr() { published++; return [{ repository: 'module/base', url: 'https://example.test/pr/1' }] } },
  })
  await coordinator.run(task.id)
  assert.deepEqual(inspected, undefined)
  assert.equal(f.store.get(task.id).state, 'review_ready')
  assert.equal(published, 0)
  f.store.close()
})
