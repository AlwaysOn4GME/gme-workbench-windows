import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCapabilityRegistry } from '../gme-task/runner.mjs'
import { submitTestDraft, runTaskAgent } from '../test-generation/task.mjs'
import { proposeScope } from '../test-generation/scope.mjs'
import { stageDraft, reviewDraft, sha256 } from '../shared/core.mjs'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gme-capability-'))
  mkdirSync(join(root, 'module/kernel/src'), { recursive: true })
  mkdirSync(join(root, 'tests/gme/src/kernel'), { recursive: true })
  writeFileSync(join(root, 'module/kernel/src/sample.cpp'), 'int sample(int x) { return x + 1; }\n')
  writeFileSync(join(root, 'tests/gme/src/kernel/kernel_sample_test.cpp'), 'old\n')
  return root
}

test('test capability recommends a GME test submodule path and pins its version', () => {
  const root = fixture()
  const proposal = proposeScope({ sourcePaths: ['module/kernel/src/sample.cpp'], interfaces: ['sample'] }, root)
  assert.equal(proposal.repositories[0], 'tests/gme')
  assert.equal(proposal.testPaths[0], 'tests/gme/src/kernel/kernel_sample_test.cpp')
  const registry = createCapabilityRegistry()
  registry.registerCapability({ id: 'test-generation', version: '1.0.0', proposeScope, start() {}, resume() {}, requiredChecks: ['gtest'] })
  assert.equal(registry.resolve('test-generation', '1.0.0').version, '1.0.0')
  assert.throws(() => registry.resolve('test-generation', '2.0.0'), /version|missing/i)
})

test('submission validates confirmed path and review hash, then replays without writing twice', async () => {
  const root = fixture(), home = mkdtempSync(join(tmpdir(), 'gme-drafts-'))
  const oldHome = process.env.DSH_HOME; process.env.DSH_HOME = home
  try {
    const relativePath = 'tests/gme/src/kernel/kernel_sample_test.cpp', path = join(root, relativePath)
    const draft = await stageDraft('test-generation', [{ root, path, relativePath, sha: sha256('old\n'), text: 'old\n' }], ['new\n'],
      { sourcePath: 'module/kernel/src/sample.cpp', gtestFilter: 'KernelTest.Sample', addedCases: [{ fullName: 'KernelTest.Sample' }] })
    const review = await reviewDraft(draft.id, 'test-generation', root)
    const task = { id: 'task-one', scopeRevision: 1, scope: { testPaths: [relativePath] } }
    const operations = new Map()
    const store = { getOperation(_id, key) { return operations.get(key) }, operation(_id, key, value) { if (!operations.has(key)) operations.set(key, value); return operations.get(key) } }
    const bad = { ...task, scope: { testPaths: ['tests/gme/src/kernel/other.cpp'] } }
    await assert.rejects(submitTestDraft({ task: bad, worktree: { root }, store, draftId: draft.id, reviewSha: review.reviewSha }), /scope/i)
    await assert.rejects(submitTestDraft({ task, worktree: { root }, store, draftId: draft.id, reviewSha: 'stale' }), /review|stale/i)
    const first = await submitTestDraft({ task, worktree: { root }, store, draftId: draft.id, reviewSha: review.reviewSha })
    assert.equal(first.applied, true)
    assert.equal(first.module, 'KERNEL')
    assert.equal(first.gtestFilter, 'KernelTest.Sample')
    assert.equal(readFileSync(path, 'utf8'), 'new\n')
    const replay = await submitTestDraft({ task, worktree: { root }, store, draftId: draft.id, reviewSha: review.reviewSha })
    assert.equal(replay.replayed, true)
    assert.equal(readFileSync(path, 'utf8'), 'new\n')
  } finally { if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome }
})

test('task agent sees only scoped test tools and missing submission needs attention', async () => {
  const root = fixture(), seen = { tools: [] }
  const agent = { session: { id: 'gme-task-one' }, followup(message) { seen.message = message }, async whenIdle() {} }
  const ctx = { agents: { async create(options) {
    seen.options = options
    await options.setup({ tools: { restrict(filter) { seen.filter = filter }, register(tool) { seen.tools.push(tool.name) } } }, agent)
    return { agent }
  } } }
  const task = { id: 'one', state: 'preflight', revision: 3, scopeRevision: 1, input: { capability: 'test-generation', capabilityVersion: '1.0.0', modelRoute: JSON.stringify({ provider: 'gme', model: 'deepseek-flash' }) }, scope: { interfaces: ['sample'], testPaths: ['tests/gme/src/kernel/kernel_sample_test.cpp'] } }
  const result = await runTaskAgent({ task, worktree: { root }, ctx })
  assert.equal(result.status, 'needs_attention')
  assert.equal(seen.options.meta.cwd, root)
  assert.deepEqual(seen.options.agentOptions, { provider: 'gme', model: 'deepseek-flash' })
  assert.deepEqual(seen.filter.allow, ['test_inspect', 'test_suggest', 'test_stage', 'test_review'])
  assert.deepEqual(seen.tools, ['gme_task_submit'])
  assert.match(JSON.stringify(seen.message), /sample/u)
})

test('new versioned test task reaches the agent with confirmed target signature', async () => {
  const root = fixture(), prompts = []
  const agent = { followup(message) { prompts.push(message) }, async whenIdle() {} }
  const ctx = { agents: { async create(options) {
    options.setup({ tools: { restrict() {}, register() {} } }, agent)
    return { agent }
  } } }
  const task = { id: 'new-test', input: { capability: 'test-generation', capabilityVersion: '1.1.0',
    modelRoute: JSON.stringify({ provider: 'gme', model: 'deepseek-flash' }) },
    scope: { targets: [{ key: 'source::tag', signature: 'int GmeVersion::tag()' }], interfaces: ['source::tag'],
      sourcePaths: ['module/kernel/src/sample.cpp'], testPaths: ['tests/gme/src/kernel/kernel_sample_test.cpp'] } }
  const result = await runTaskAgent({ task, worktree: { root }, ctx })
  assert.equal(result.status, 'needs_attention')
  assert.match(JSON.stringify(prompts[0]), /int GmeVersion::tag\(\)/u)
})

test('draft with no added GoogleTest cases reports no gap without applying code', async () => {
  const root = fixture(), home = mkdtempSync(join(tmpdir(), 'gme-no-gap-'))
  const oldHome = process.env.DSH_HOME; process.env.DSH_HOME = home
  try {
    const relativePath = 'tests/gme/src/kernel/kernel_sample_test.cpp', path = join(root, relativePath)
    const draft = await stageDraft('test-generation', [{ root, path, relativePath, sha: sha256('old\n'), text: 'old\n' }], ['changed\n'],
      { sourcePath: 'module/kernel/src/sample.cpp', gtestFilter: 'Existing.One', addedCases: [] })
    const review = await reviewDraft(draft.id, 'test-generation', root)
    const result = await submitTestDraft({ task: { id: 'no-gap', scopeRevision: 1, scope: { testPaths: [relativePath] } }, worktree: { root },
      store: { operation() { throw new Error('No write operation expected') } }, draftId: draft.id, reviewSha: review.reviewSha })
    assert.equal(result.noGap, true)
    assert.equal(readFileSync(path, 'utf8'), 'old\n')
  } finally { if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome }
})

test('resumed idle task Session receives a new instruction to submit a reviewed draft', async () => {
  const root = fixture(), prompts = []
  const agent = { session: { id: 'gme-task-one' }, followup(message) { prompts.push(message) }, async whenIdle() {} }
  const ctx = { agents: { async resume(options) {
    await options.setup({ tools: { restrict() {}, register() {} } }, agent)
    return { agent }
  } } }
  const task = { id: 'one', input: { capability: 'test-generation', capabilityVersion: '1.0.0',
    modelRoute: JSON.stringify({ provider: 'gme', model: 'deepseek-flash' }) },
    scope: { interfaces: ['sample'], sourcePaths: ['module/kernel/src/sample.cpp'], testPaths: ['tests/gme/src/kernel/kernel_sample_test.cpp'] } }
  await runTaskAgent({ task, worktree: { root }, ctx, resume: true })
  assert.equal(prompts.length, 1)
  assert.match(JSON.stringify(prompts[0]), /gme_task_submit/u)
})
