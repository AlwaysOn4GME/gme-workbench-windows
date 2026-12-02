import assert from 'node:assert/strict'
import { chmod, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readPrToken } from '../gme-always-on/config.mjs'
import { createPrReader, createPrTracker, defaultPrInterval, defaultPrMinutes, parsePrUrl, sourcePrType, summarizePrChecks } from '../gme-always-on/pr-tracking.mjs'
import { createAlwaysOnStore } from '../gme-always-on/store.mjs'
import { prTrackingRequest } from '../gme-workbench/index.js'

const repo = 'example/test'
const url = 'https://github.com/Example/Test/pull/17'
const head = 'a'.repeat(40)
const secondHead = 'b'.repeat(40)
test('a scan worker polls its fixed PR and terminates after the scan archives and cleans up', async () => {
  let now = 1000
  const clock = () => now
  const store = createAlwaysOnStore(':memory:', clock)
  const id = '11111111-1111-4111-8111-111111111111'
  let completed = false, calls = 0
  const handlers = new Map([['interface-optimization-scan', async (scan, result) => {
    assert.equal(scan, id)
    assert.equal(result.head, head)
    calls++
    return { state: completed ? 'closed' : 'waiting' }
  }]])
  const readers = new Map([[repo, async () => ({ state: completed ? 'passed' : 'waiting', head, checks: [] })]])
  const tracker = createPrTracker({ store, readers, clock, handlers })
  try {
    const job = tracker.register(url, { taskType: 'interface-optimization-scan', taskId: id, head })
    assert.equal(tracker.register(url, { taskType: 'interface-optimization-scan', taskId: id, head }).id, job.id)
    await tracker.tick()
    assert.equal(tracker.list()[0].nextRunAt, now + defaultPrInterval)
    now += defaultPrInterval
    completed = true
    await tracker.tick()
    assert.equal(calls, 2)
    assert.equal(tracker.list()[0].state, 'closed')
    assert.equal(tracker.list()[0].workerId, null)
  } finally { await tracker.close(); store.close() }
})
const config = { repository: repo, repositoryId: 11, tokenFile: 'fixture-token-file', base: 'main', workflows: ['debug.yml'] }
const pr = { number: 17, state: 'open', created_at: '2026-11-24T00:00:00Z',
  base: { ref: 'main', repo: { id: 11 } },
  head: { sha: head, ref: 'topic', repo: { id: 11, owner: { login: 'example' } } },
}
const run = { id: 15, event: 'pull_request', head_sha: head, head_branch: 'topic',
  repository: { id: 11 }, head_repository: { id: 11 },
  pull_requests: [{ number: 17, base: { ref: 'main' } }], created_at: '2026-11-24T00:00:01Z',
  path: '.github/workflows/debug.yml', status: 'completed', conclusion: 'success', run_number: 2, run_attempt: 1,
}

test('only current PR workflows count, and the latest rerun controls the result', () => {
  const check = rows => summarizePrChecks(config.workflows, rows, pr, repo, false)[0]
  assert.equal(check([{ ...run, head_sha: secondHead }]).state, 'pending')
  assert.equal(check([{ ...run, pull_requests: [{ number: 18, base: { ref: 'main' } }] }]).state, 'pending')
  assert.equal(check([{ ...run, pull_requests: [] }]).state, 'pending')
  assert.equal(check([run, { ...run, run_attempt: 2, status: 'in_progress' }]).state, 'pending')
  assert.equal(check([run, { ...run, run_attempt: 2, conclusion: 'failure' }]).state, 'failed')
  assert.equal(check([run]).state, 'passed')
})

test('tracker leases one run, restores its worker and cleans up after rerun success', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gme-pr-test-'))
  const filename = join(directory, 'events.sqlite')
  t.after(() => rm(directory, { recursive: true, force: true }))
  let now = Date.UTC(2026, 10, 24)
  const clock = () => now
  let release
  let reads = 0
  let result = new Promise(resolve => { release = resolve })
  const readers = new Map([[repo, async () => { reads++; return result }]])
  let store = createAlwaysOnStore(filename, clock)
  let tracker = createPrTracker({ store, readers, clock })
  store.enqueue({ key: 'msg', owner: 'u', chatId: 'c', replyTo: 'm', messageId: 'm', text: 'track' })
  const first = tracker.register(url, { notice: { owner: 'u', chatId: 'c', replyTo: 'm' } })
  assert.equal(tracker.register(url.toLowerCase()).id, first.id)
  const check = tracker.tick()
  assert.equal(tracker.tick(), check)
  assert.equal(reads, 1)
  const failed = { name: 'debug.yml', state: 'failed', id: 15, attempt: 1, conclusion: 'failure', url }
  release({ head, state: 'failed', checks: [failed] })
  await check
  assert.equal(defaultPrInterval, 30 * 60_000)
  assert.equal(tracker.list()[0].nextRunAt, now + defaultPrInterval)
  assert.equal(store.database.prepare('SELECT count(*) AS n FROM ao_outbox').get().n, 1)
  await tracker.close()
  store.close()

  store = createAlwaysOnStore(filename, clock)
  tracker = createPrTracker({ store, readers, clock })
  assert.equal(tracker.list()[0].workerId, first.workerId)
  assert.equal(tracker.tick(), undefined)
  now += defaultPrInterval
  result = { head, state: 'failed', checks: [failed], nextDelay: 60_000 }
  await tracker.tick()
  assert.equal(tracker.list()[0].nextRunAt, now + 60_000)
  assert.equal(store.database.prepare('SELECT count(*) AS n FROM ao_outbox').get().n, 1)

  now += 60_000
  result = { head, state: 'passed', checks: [{ ...failed, attempt: 2, state: 'passed', conclusion: 'success' }] }
  await tracker.tick()
  const finished = tracker.list()[0]
  assert.equal(finished.state, 'passed')
  assert.equal(finished.nextRunAt, null)
  assert.equal(finished.workerId, null)
  assert.equal(finished.cleanupPending, false)
  assert.equal(store.database.prepare('SELECT count(*) AS n FROM ao_outbox').get().n, 2)
  assert.notEqual(tracker.register(url).workerId, first.workerId)
  await tracker.close()
  store.close()
})

test('saved publication receipts register once and rate limits govern the next wake', async () => {
  let now = Date.UTC(2026, 10, 24)
  const store = createAlwaysOnStore(':memory:', () => now)
  const tracker = createPrTracker({ store, clock: () => now, readers: new Map([[repo, async () => {
    throw Object.assign(new Error('limited'), { delay: 75 * 60_000 })
  }]]) })
  let discoveredSince
  tracker.registerReceiptSource('test-generation', async since => {
    discoveredSince = since
    return [{ url: 'https://other.invalid/Test/pull/5' }, { url }, { url: url.toLowerCase() }]
  })
  tracker.registerReceiptSource('summary-generation', async () => [{ url }])
  now += 5000
  await tracker.reconcileReceipts()
  assert.equal(discoveredSince, now - 5000)
  await tracker.tick()
  const row = tracker.list()[0]
  assert.equal(row.taskType, 'test-generation')
  assert.equal(row.nextRunAt, now + 75 * 60_000)
  assert.equal(row.state, 'waiting')
  assert.equal(tracker.cancel(row.id), true)
  await tracker.reconcileReceipts()
  assert.equal(tracker.list().length, 1)
  assert.equal(tracker.list()[0].workerId, null)
  assert.equal(tracker.tick(), undefined)
  await tracker.close()
  store.close()
})

test('source observation reuses an existing PR worker and releasing it preserves ordinary tracking', async () => {
  let now = 1000
  let regularState = 'waiting'
  let reads = 0
  const store = createAlwaysOnStore(':memory:', () => now)
  const tracker = createPrTracker({ store, clock: () => now,
    readers: new Map([[repo, async () => ({ state: regularState, head, checks: [] })]]),
    handlers: new Map([[sourcePrType, async () => { reads++; return { state: 'passed', head } }]]) })
  try {
    const observed = tracker.register(url, { taskType: sourcePrType })
    const manual = tracker.register(url)
    assert.equal(manual.id, observed.id)
    assert.equal(manual.taskType, 'ci')
    assert.equal(tracker.register(url, { taskType: sourcePrType }).id, manual.id)
    await tracker.tick()
    assert.equal(reads, 1)
    tracker.unwatchSource(url)
    assert.equal(tracker.list()[0].finishedAt, null)
    assert.equal(tracker.list()[0].taskType, 'ci')
    now += defaultPrInterval
    regularState = 'passed'
    await tracker.tick()
    assert.equal(reads, 1)
    assert.equal(tracker.list()[0].state, 'passed')
    assert.equal(tracker.list()[0].finishedAt, now)
  } finally {
    await tracker.close()
    store.close()
  }
})

test('the Base pilot can advance only while the configured commit has all required checks green', async () => {
  const store = createAlwaysOnStore(':memory:')
  let now = 0
  let result = { head: secondHead, state: 'passed', checks: [] }
  const tracker = createPrTracker({ store, clock: () => now, readers: new Map([[repo, async () => result]]),
    basePilots: new Map([[repo, { number: 17, head }]]) })
  const pilot = tracker.register(url, { minutes: 1 })
  assert.equal(pilot.taskType, 'base-ci-pilot')
  assert.equal(pilot.expectedHead, head)
  await tracker.tick()
  assert.equal(tracker.list()[0].state, 'revision_changed')
  now += 60_000
  result = { head, state: 'passed', checks: [{ name: 'release.yml', state: 'passed' }] }
  await tracker.tick()
  assert.deepEqual(tracker.list()[0].result, { state: 'ci_passed', commit: head })
  assert.equal(tracker.list()[0].workerId, pilot.workerId)
  now += 60_000
  result = { head, state: 'waiting', checks: [{ name: 'release.yml', state: 'pending' }] }
  await tracker.tick()
  assert.equal(tracker.list()[0].result, null)
  assert.equal(tracker.list()[0].state, 'waiting')
  await tracker.close()
  store.close()
})

test('an optimization PR with green CI stays open until the performance handler accepts its evidence', async () => {
  const store = createAlwaysOnStore(':memory:')
  let now = 0
  let verdict = 'above_limit'
  let status = 'passed'
  let observed = head
  const taskId = '12345678-1234-4321-8765-123456789012'
  const handlers = new Map([['interface-optimization', async (id, ci) => {
    assert.equal(id, taskId)
    if (ci.state === 'revision_changed') {
      assert.equal(ci.expectedHead, head)
      assert.equal(ci.head, secondHead)
      return { state: 'pr_changed' }
    }
    assert.equal(ci.head, head)
    return { state: verdict, watchOpen: status !== 'merged' }
  }]])
  const tracker = createPrTracker({ store, clock: () => now, handlers,
    readers: new Map([[repo, async () => ({ head: observed, state: status, checks: [] })]]) })
  const generic = tracker.register(url, { minutes: 1 })
  const optimization = tracker.register(url, { taskType: 'interface-optimization', taskId, head })
  assert.equal(optimization.id, generic.id)
  await tracker.tick()
  assert.equal(tracker.list()[0].state, 'waiting_for_result')
  assert.equal(tracker.list()[0].result.state, 'above_limit')
  verdict = 'optimized'
  now += 60_000
  await tracker.tick()
  assert.equal(tracker.list()[0].state, 'passed')
  assert.equal(tracker.list()[0].result.state, 'optimized')
  assert.equal(tracker.register(url, { taskType: 'interface-optimization', taskId, head }).id, optimization.id)
  assert.equal(tracker.list()[0].nextRunAt, now + 60_000)
  observed = secondHead
  now += 60_000
  await tracker.tick()
  assert.equal(tracker.list()[0].result.state, 'pr_changed')
  observed = head
  verdict = 'waiting_ci'
  status = 'waiting'
  now += 60_000
  await tracker.tick()
  assert.equal(tracker.list()[0].result.state, 'waiting_ci')
  status = 'merged'
  now += 60_000
  await tracker.tick()
  assert.equal(tracker.list()[0].state, 'waiting_for_result')
  verdict = 'optimized'
  now += 60_000
  await tracker.tick()
  assert.equal(tracker.list()[0].state, 'merged')
  assert.equal(tracker.list()[0].workerId, null)
  await tracker.close()
  store.close()
})

test('terminal cleanup is retried and cancellation ignores a late worker result', async () => {
  const store = createAlwaysOnStore(':memory:')
  let release
  let aborted = false
  const result = new Promise(resolve => { release = resolve })
  const tracker = createPrTracker({ store, readers: new Map([[repo, async (_number, signal) => {
    signal.addEventListener('abort', () => { aborted = true })
    return result
  }]]) })
  const row = tracker.register(url)
  store.database.exec('CREATE TRIGGER fail_pr_cleanup BEFORE UPDATE OF worker_id ON ao_pr_tracking ' +
    "WHEN NEW.worker_id IS NULL BEGIN SELECT RAISE(ABORT, 'fixture'); END")
  const checking = tracker.tick()
  assert.equal(tracker.cancel(row.id), true)
  release({ head, state: 'passed', checks: [] })
  await checking
  assert.equal(aborted, true)
  assert.equal(tracker.list()[0].state, 'cancelled')
  assert.equal(tracker.list()[0].cleanupPending, true)
  assert.equal(tracker.list()[0].nextRunAt, null)
  store.database.exec('DROP TRIGGER fail_pr_cleanup')
  assert.equal(tracker.tick(), undefined)
  assert.equal(tracker.list()[0].cleanupPending, false)
  assert.equal(tracker.list()[0].workerId, null)
  await tracker.close()
  store.close()
})

test('personal token requests only read the configured repository, with a final head recheck', async () => {
  let prReads = 0
  let tokenReads = 0
  const token = 'github_pat_test_fixture'
  const read = createPrReader(config, async (address, options) => {
    const target = new URL(address)
    const path = target.pathname
    assert.equal(target.origin, 'https://api.github.com')
    assert.ok(path.startsWith('/repos/example/test/'))
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
    assert.equal(options.body, undefined)
    if (path.endsWith('/actions/runs')) return Response.json({ workflow_runs: [run] })
    assert.ok(path.endsWith('/pulls/17'))
    return Response.json(++prReads === 1 ? pr : { ...pr, head: { ...pr.head, sha: secondHead } })
  }, Date.now, path => {
    assert.equal(path, config.tokenFile)
    tokenReads++
    return token
  })
  assert.deepEqual(await read(17, new AbortController().signal), { head: secondHead, state: 'waiting', checks: [], nextDelay: 60_000 })
  assert.equal(tokenReads, 1)
})

test('Release evidence is scoped to the current attempt independently of the CI verdict', async () => {
  const signal = new AbortController().signal
  let outage = false
  let artifacts = [{ name: 'gme-release-ci-v1-15-1', expired: false, size_in_bytes: 8 }]
  let workflow = { ...run, run_attempt: 2, conclusion: 'failure' }
  const reader = createPrReader({ ...config, evidenceWorkflow: 'debug.yml' }, async url => {
    const { pathname } = new URL(url)
    if (pathname.endsWith('/pulls/17')) return Response.json(pr)
    if (pathname.endsWith('/actions/runs')) return Response.json({ workflow_runs: [workflow] })
    assert.ok(pathname.endsWith('/actions/runs/15/artifacts'))
    return outage ? new Response('', { status: 503 }) : Response.json({ artifacts })
  }, Date.now, () => 'github_pat_fixture')
  let result = await reader(17, signal)
  assert.equal(result.state, 'failed')
  assert.equal(result.checks[0].evidence, 'missing')
  workflow = { ...workflow, conclusion: 'success' }
  outage = true
  result = await reader(17, signal)
  assert.equal(result.state, 'passed')
  assert.equal(result.checks[0].evidence, 'unavailable')
  outage = false
  artifacts = [...artifacts, { name: 'gme-release-ci-v1-15-2', expired: false, size_in_bytes: 8 }]
  assert.equal((await reader(17, signal)).checks[0].evidence, 'available')
})

test('credential failures are redacted and the next check can use a rotated token', async () => {
  let now = Date.now()
  let status = 401
  let rateLimited = false
  let token = 'github_pat_expired_fixture'
  const read = createPrReader(config, async (_url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
    if (status === 200) return Response.json({ ...pr, state: 'closed', merged: true })
    return new Response('secret ' + token, { status, headers: rateLimited ? { 'retry-after': '2700' } : {} })
  }, () => now, () => token)
  const store = createAlwaysOnStore(':memory:', () => now)
  const tracker = createPrTracker({ store, clock: () => now, readers: new Map([[repo, read]]) })
  const first = tracker.register(url)
  await tracker.tick()
  let row = tracker.list()[0]
  assert.match(row.error, /过期或被撤销/u)
  assert.ok(!JSON.stringify(row).includes(token))
  assert.equal(row.nextRunAt, now + defaultPrInterval)

  now = row.nextRunAt
  status = 403
  await tracker.tick()
  row = tracker.list()[0]
  assert.match(row.error, /仓库权限和组织批准状态/u)
  assert.equal(row.nextRunAt, now + defaultPrInterval)

  now = row.nextRunAt
  rateLimited = true
  await tracker.tick()
  row = tracker.list()[0]
  assert.match(row.error, /限流/u)
  assert.equal(row.nextRunAt, now + 2_700_000)
  assert.equal(row.workerId, first.workerId)

  now = row.nextRunAt
  token = 'github_pat_rotated_fixture'
  status = 200
  await tracker.tick()
  row = tracker.list()[0]
  assert.equal(row.state, 'merged')
  assert.equal(row.workerId, null)
  assert.equal(row.error, null)
  await tracker.close()
  store.close()
})

test('PR tracking uses the configured gh login and reports only a safe error if login fails', async () => {
  const gh = { executable: '/workspace/bin/gh', configDir: '/workspace/gh-config' }
  let logins = 0
  let requests = 0
  const read = createPrReader({ ...config, gh }, async (address, options) => {
    requests++
    assert.equal(address, 'https://api.github.com/repos/example/test/pulls/17')
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.Authorization, 'Bearer gho_fixture')
    return Response.json({ ...pr, state: 'closed', merged: true })
  }, Date.now, () => assert.fail('gh must not fall back to the PAT file'), async (command, args, options) => {
    assert.equal(command, gh.executable)
    assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
    assert.equal(options.env.GH_CONFIG_DIR, gh.configDir)
    assert.equal(options.env.GH_TOKEN, undefined)
    assert.equal(options.env.GITHUB_TOKEN, undefined)
    if (++logins === 2) throw new Error('gh stderr contained gho_fixture')
    return { stdout: 'gho_fixture\n' }
  })
  const { signal } = new AbortController()
  assert.deepEqual(await read(17, signal), { head, state: 'merged' })
  await assert.rejects(read(17, signal), { message: 'GitHub CLI 登录不可用。请检查服务账号的 gh 登录配置。' })
  assert.equal(logins, 2)
  assert.equal(requests, 1)
})

test('token file requires a private regular file and a fine-grained token', { skip: process.platform !== 'linux' }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'gme-pr-credential-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'token')
  await writeFile(file, 'github_pat_fixture\n', { mode: 0o600 })
  assert.equal(readPrToken(file), 'github_pat_fixture')
  const link = join(directory, 'link')
  await symlink(file, link)
  assert.throws(() => readPrToken(link), /普通文件/u)
  await chmod(file, 0o644)
  assert.throws(() => readPrToken(file), /普通文件/u)
  await chmod(file, 0o600)
  await writeFile(file, 'ghp_fixture')
  assert.throws(() => readPrToken(file), /细粒度/u)
})

test('workbench registration and cancellation validate inputs and origin', async () => {
  const id = '90f5f217-d662-40a5-9a5b-6a12485de863'
  const tracker = { available: () => true, defaultIntervalMinutes: defaultPrMinutes, list: () => [],
    register(value, { minutes }) { assert.equal(minutes, 10); return parsePrUrl(value) },
    cancel(value) { return value === id },
  }
  const request = (body, origin = 'http://localhost') => new Request('http://localhost/api/gme-pr-tracking',
    { method: 'POST', headers: { origin }, body: JSON.stringify(body) })
  const status = await prTrackingRequest(new Request('http://localhost/api/gme-pr-tracking'), tracker)
  assert.equal((await status.json()).defaultIntervalMinutes, 30)
  const registered = await prTrackingRequest(request({ action: 'track', url, minutes: 10 }), tracker)
  assert.equal((await registered.json()).task.repository, repo)
  assert.equal((await prTrackingRequest(request({ action: 'track', url, minutes: 10 }, 'https://foreign.invalid'), tracker)).status, 403)
  assert.equal((await prTrackingRequest(request({ action: 'track', url: 'https://other.invalid/pull/17', minutes: 10 }), tracker)).status, 400)
  assert.equal((await prTrackingRequest(request({ action: 'cancel', id }), tracker)).status, 200)
})
