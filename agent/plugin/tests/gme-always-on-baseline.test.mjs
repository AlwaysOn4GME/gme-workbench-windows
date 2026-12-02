import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { baselineReport, confirmedBaseline, createBaselineMonitor } from '../gme-always-on/baseline.mjs'

const initial = 'a'.repeat(40), next = 'b'.repeat(40), incomplete = 'c'.repeat(40), afterFailure = 'd'.repeat(40)
const scope = ['module/base/src']
const fn = (name, line = 1) => ({ path: 'module/base/src/sample.cpp', signature: `int ${name}( int x )`, line })
const pair = (name, line) => ({ left: fn('one', line), right: fn(name, line) })
const report = (sha, taskId, pairs, truncated = false) => ({ baseSha: sha, taskId, pairs, scanPaths: scope,
  scan: { truncated, totalPairs: pairs.length, skippedLargeFiles: 0, skippedLargeFunctions: 0 } })

test('baseline gating requires committed live activation and the exact running package and SHA', t => {
  const root = mkdtempSync(join(tmpdir(), 'gme-baseline-activation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'GME-remote-workbench', '.state')
  const release = join(state, 'rollouts', 'test'), previous = join(state, 'rollouts', 'previous')
  const plugin = join(release, 'plugins', 'gme-always-on')
  const sourceRoot = join(root, 'gme-auto', 'baselines', initial)
  for (const path of [plugin, sourceRoot, previous]) mkdirSync(path, { recursive: true })
  const committed = join(state, 'active-gme-plugin-release')
  writeFileSync(join(root, 'gme-auto', 'live-release'), release)
  writeFileSync(join(release, 'smoke-verified'), initial)
  writeFileSync(committed, previous)
  assert.equal(confirmedBaseline(root, { sha: initial, sourceRoot }, plugin), undefined)
  writeFileSync(committed, release)
  assert.equal(confirmedBaseline(root, { sha: initial, sourceRoot }, plugin), initial)
  assert.equal(confirmedBaseline(root, { sha: next, sourceRoot }, plugin), undefined)
  assert.equal(confirmedBaseline(root, { sha: initial, sourceRoot: previous }, plugin), undefined)
})

test('baseline comparison ignores line moves and the order of each candidate pair', () => {
  const before = baselineReport(report(initial, 'id', [pair('two', 1)]), initial, 'id', [])
  const after = baselineReport(report(next, 'id', [{ left: fn('two', 12), right: fn('one', 9) }]), next, 'id', [])
  assert.deepEqual(after, before)
  assert.throws(() => baselineReport(report(next, 'id', [], true), next, 'id', []), /Incomplete/u)
  assert.throws(() => baselineReport(report(next, 'id', []), next, 'id', ['module/base/src/other.cpp']), /scope/u)
})

test('baseline monitor recovers a lost submit response and retains complete comparisons across failures', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const jobs = new Map(), artifacts = new Map(), notices = new Map()
  let active = initial, submitted = 0, loseResponse = true
  const rule = { ruleId: 'base', recipients: [{ owner: 'feishu:maintainer', chatId: 'chat' }] }
  const inputs = {
    db, rule, activeRevision: () => active,
    tasks: {
      async submit({ expectedBaseSha: sha, requestKey, scope: input }) {
        assert.equal(input.type, 'clone-detection')
        assert.equal(requestKey, 'baseline:base:' + sha)
        if (!jobs.has(sha)) {
          submitted += 1
          jobs.set(sha, { id: sha, state: 'queued' })
        }
        if (loseResponse) {
          loseResponse = false
          throw Object.assign(new Error('Lost reply'), { code: 'unavailable' })
        }
        return jobs.get(sha)
      },
      get: ({ id }) => jobs.get(id),
    },
    evidence: { read: id => Buffer.from(JSON.stringify(artifacts.get(id))) },
    enqueueNotice: note => notices.set(note.key, note.text),
  }
  let monitor = createBaselineMonitor(inputs)
  await monitor.tick()
  monitor = createBaselineMonitor(inputs)
  await monitor.tick()
  assert.equal(submitted, 1)
  const settle = async (sha, items, truncated = false) => {
    jobs.get(sha).state = 'succeeded'
    jobs.get(sha).taskId = sha
    artifacts.set(sha, report(sha, sha, items, truncated))
    await monitor.tick()
  }
  await settle(initial, [pair('two')])
  assert.equal(notices.size, 0)
  active = next
  await monitor.tick()
  await settle(next, [pair('two', 3), pair('three')])
  assert.match(notices.get(`baseline:base:${next}:chat`), /1 对新增/u)
  active = incomplete
  await monitor.tick()
  await settle(incomplete, [pair('two')], true)
  assert.match(notices.get(`baseline:base:${incomplete}:chat`), /无法用于比较/u)
  active = initial
  await monitor.tick()
  assert.equal(submitted, 3)
  active = afterFailure
  await monitor.tick()
  await settle(afterFailure, [pair('two'), pair('three')])
  assert.equal(submitted, 4)
  assert.equal(notices.size, 2)
})
