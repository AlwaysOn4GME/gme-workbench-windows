import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createAutomaticQueue, normalizeScope, registerAutomaticTools, taskTimeLimit } from '../gme-chat-intake/automatic.mjs'
import { registerWorktreeTools } from '../test-generation/runtime/worktree-tools.mjs'

test('automatic requests deduplicate per conversation and the durable queue runs a single job', () => {
  const parent = mkdtempSync(join(tmpdir(), 'gme-auto-'))
  try {
    const path = join(parent, 'queue.sqlite')
    let db = new DatabaseSync(path)
    let queue = createAutomaticQueue(db)
    const input = { scope: { type: 'test-generation', module: 'base', goal: 'smoke' }, baseSha: '0'.repeat(40) }
    const first = queue.submit('s1', input)
    assert.equal(queue.submit('s1', { ...input, baseSha: '1'.repeat(40) }).job.id, first.job.id)
    const second = queue.submit('s2', input).job
    assert.notEqual(second.id, first.job.id)
    assert.equal(queue.claim().id, first.job.id)
    assert.equal(queue.claim(), undefined)
    queue.progress(first.job, { taskId: 'native-id' })
    db.close()
    db = new DatabaseSync(path)
    queue = createAutomaticQueue(db)
    queue.interrupt()
    assert.equal(queue.get(first.job.id).state, 'interrupted')
    assert.equal(queue.get(first.job.id).result.taskId, 'native-id')
    assert.equal(queue.claim().id, second.id)
    queue.finish(second, 'succeeded', { link: '/example' })
    assert.equal(queue.get(second.id).state, 'succeeded')
    db.close()
    assert.equal(taskTimeLimit, 3_600_000)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('Host source receipts survive restart, different source commits and result cleanup', () => {
  const parent = mkdtempSync(join(tmpdir(), 'gme-auto-receipts-'))
  let db
  try {
    const path = join(parent, 'queue.sqlite')
    db = new DatabaseSync(path)
    let queue = createAutomaticQueue(db, { clock: () => 10 })
    const input = { scope: { type: 'clone-detection', module: 'base', goal: 'private intent' }, baseSha: 'a'.repeat(40) }
    const owner = 'feishu:app:tenant:person'
    const key = 'feishu:app:tenant:message'
    const first = queue.submitRequest(owner, key, input)
    const next = queue.submitRequest(owner, key + '-next', input)
    assert.equal(first.reused, false)
    assert.notEqual(next.job.id, first.job.id)
    assert.equal(queue.getForOwner('another person', first.job.id), undefined)
    assert.throws(() => queue.submitRequest('another person', key, input), { code: 'forbidden' })
    assert.equal(queue.view(first.job.id).state, 'queued')
    assert.equal(queue.claim().id, first.job.id)
    queue.progress(first.job, { taskId: 'native-id' })
    db.close()
    db = new DatabaseSync(path)
    queue = createAutomaticQueue(db, { clock: () => 20 })
    const current = { ...input, baseSha: 'b'.repeat(40) }
    queue.interrupt()
    assert.equal(queue.findRequest(owner, key).state, 'interrupted')
    assert.equal(queue.findRequest(owner, key).result.taskId, 'native-id')
    assert.equal(queue.submitRequest(owner, key, current).job.input.baseSha, input.baseSha)
    queue.forget(first.job.id)
    const replay = queue.submitRequest(owner, key, current)
    assert.equal(replay.reused, true)
    assert.equal(replay.job.id, first.job.id)
    assert.equal(replay.job.state, 'deleted')
    assert.equal(replay.job.updated, 20)
    assert.deepEqual(replay.job.input, { baseSha: input.baseSha, scope: { type: 'clone-detection' } })
    assert.equal(queue.getForOwner(owner, first.job.id).state, 'deleted')
    assert.equal(queue.get(first.job.id), undefined)
    assert.equal(queue.claim().id, next.job.id)
  } finally {
    db?.close()
    rmSync(parent, { recursive: true, force: true })
  }
})

test('Host task insertion is rolled back when its receipt cannot be persisted', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const queue = createAutomaticQueue(db)
    db.exec("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON automatic_requests BEGIN SELECT RAISE(ABORT,'receipt failed'); END;")
    const input = { scope: { type: 'summary-generation' }, baseSha: '0'.repeat(40) }
    assert.throws(() => queue.submitRequest('owner', 'request', input), /receipt failed/u)
    assert.equal(queue.claim(), undefined)
    assert.equal(queue.findRequest('owner', 'request'), undefined)
    db.exec('DROP TRIGGER fail_receipt')
    assert.equal(queue.submitRequest('owner', 'request', input).job.state, 'queued')
  } finally {
    db.close()
  }
})

test('Host submit and chat share the pause marker while accepted Host receipts stay queryable', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'gme-auto-host-')))
  const source = join(directory, 'source')
  const pause = join(directory, 'submissions-paused')
  const tools = new Map()
  let service
  let dispose
  try {
    mkdirSync(source)
    const git = (...args) => execFileSync('git', ['-C', source, ...args], { stdio: 'ignore' })
    git('init')
    git('-c', 'user.name=Automatic Test', '-c', 'user.email=automatic@example.test', 'commit', '--allow-empty', '-m', 'first')
    const run = async () => ({ verified: true })
    dispose = registerAutomaticTools({
      gmeTask: { resolveAutomatic: () => ({ run }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'internal', model: 'example' }) },
      provide(name, value) {
        assert.equal(name, 'gmeAutomatic')
        service = value
      },
      tools: { register(tool) { tools.set(tool.name, tool) } },
    }, { directory, source: realpathSync(source), allowedModules: new Set(['base']) }, async () => {})
    const scope = { type: 'test-generation', module: 'base', goal: 'private intent' }
    const expectedBaseSha = service.baseline().sha
    const request = { owner: 'owner', requestKey: 'source:1', scope, expectedBaseSha }
    const accepted = await service.submit(request)
    assert.equal(accepted.baseSha, expectedBaseSha)
    assert.equal(accepted.reused, false)
    assert.equal(service.get({ owner: 'different owner', id: accepted.id }), undefined)
    assert.equal(service.get({ owner: 'owner', id: accepted.id }).id, accepted.id)
    assert.equal(service.view(accepted.id).scope.goal, undefined)
    assert.equal(service.view(accepted.id).owner, undefined)
    git('-c', 'user.name=Automatic Test', '-c', 'user.email=automatic@example.test', 'commit', '--allow-empty', '-m', 'new SHA')
    await assert.rejects(service.submit({ ...request, requestKey: 'source:2' }), { code: 'stale_baseline' })
    writeFileSync(pause, '')
    assert.equal((await service.submit(request)).id, accepted.id)
    await assert.rejects(service.submit({ ...request, requestKey: 'source:3' }), { code: 'unavailable' })
    const chat = tools.get('gme_task_submit_auto')
    const exec = { agent: { session: { id: 'chat' } }, signal: AbortSignal.timeout(1_000) }
    await assert.rejects(chat.execute(scope, exec), { code: 'unavailable' })
    unlinkSync(pause)
    const firstChat = JSON.parse(await chat.execute(scope, exec))
    assert.notEqual(firstChat.id, accepted.id)
    assert.equal(JSON.parse(await chat.execute(scope, exec)).id, firstChat.id)
  } finally {
    await dispose?.()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('automatic scopes limit capabilities and tracked source locations before submission', () => {
  const parent = mkdtempSync(join(tmpdir(), 'gme-auto-source-'))
  try {
    const options = { type: 'summary-generation', goal: 'summary' }
    const allowed = new Set(['base'])
    const path = 'module/base/src/source.cpp'
    mkdirSync(join(parent, 'module/base/src'), { recursive: true })
    writeFileSync(join(parent, path), '')
    assert.deepEqual(normalizeScope(parent, allowed, { ...options, paths: [path, path] }).paths, [path])
    assert.throws(() => normalizeScope(parent, allowed, { ...options, paths: ['module/base/src/../source.cpp'] }), /超出/u)
    assert.throws(() => normalizeScope(parent, allowed, { ...options, paths: ['module/other/src/source.cpp'] }), /超出/u)
    assert.throws(() => normalizeScope(parent, allowed, { ...options, type: 'clone-refactor', paths: [path] }), /任务类型/u)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('automatic test writes preserve BOM and CRLF when appending and reject escaped source', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gme-auto-write-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = 'tests/gme/src/base/test.cpp'
  const absolute = join(root, path)
  mkdirSync(join(root, 'tests/gme/src/base'), { recursive: true })
  const original = '\uFEFF#include <gtest/gtest.h>\r\n'
  writeFileSync(absolute, original)
  const tools = new Map()
  registerWorktreeTools({
    tools: { restrict() {}, register(tool) { tools.set(tool.name, tool) } },
  }, {}, {}, root, 'workspace-write', { module: 'base' })
  const write = tools.get('gme_write').execute
  await assert.rejects(write({ path, content: '\\ufeffone\\r\\ntwo\\r\\n' }), /字面量换行/u)
  assert.equal(readFileSync(absolute, 'utf8'), original)
  await assert.rejects(write({ path: '.gme-agent/probes/code.cpp', content: 'valid\n', append: true }), /只能|仅可/u)
  await write({ path, content: 'TEST(Fixture, NewCase) {\n}\n', append: true })
  assert.equal(readFileSync(absolute, 'utf8'), original + '\r\nTEST(Fixture, NewCase) {\r\n}\r\n')
})
