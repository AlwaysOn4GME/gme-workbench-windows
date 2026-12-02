import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { combineChannels } from '../gme-always-on/channels.mjs'
import { createAlwaysOnEngine } from '../gme-always-on/engine.mjs'
import { createGitHubChannel, githubComment } from '../gme-always-on/github.mjs'
import { createAlwaysOnStore } from '../gme-always-on/store.mjs'

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const config = {
  appId: 42, installationId: 51, repositoryId: 17, issueNumber: 8, repository: 'Team/Plugin',
  botLogin: 'gme-workbench', actorIds: new Set([31]), privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
}
const epoch = Date.parse('2026-11-23T08:00:00Z')
const iso = ms => new Date(ms).toISOString()
const issue = '/repos/Team/Plugin/issues/8'
const signal = new AbortController().signal
const jobId = 'c6c3615c-d93a-4e81-b753-a21273a4bc29'
const defaultScope = { type: 'clone-detection', module: 'base', paths: ['module/base/src/accumulator.cpp'], goal: '检查克隆' }

function comment(id = 100, body = '@gme-workbench 检查 Base', changes = {}) {
  return { id, created_at: iso(epoch + 1000), updated_at: iso(epoch + 1000), body, user: { type: 'User', id: 31 }, ...changes }
}

async function waitFor(check) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (check()) return
    await setImmediate()
  }
  assert.fail('Expected GitHub polling to settle')
}

function apiFixture(clock, comments) {
  const requests = []
  let tokens = 0
  let post = () => Response.json({ id: 500 }, { status: 201 })
  let read = comments
  return {
    requests, tokens: () => tokens, onPost(fn) { post = fn }, onRead(fn) { read = fn },
    async fetch(address, options) {
      const url = new URL(address)
      assert.equal(url.origin, 'https://api.github.com')
      assert.equal(options.redirect, 'error')
      requests.push([url.pathname, url.search, options.method])
      if (url.pathname === '/app') {
        const [, payload] = options.headers.Authorization.slice(7).split('.')
        assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).iss, '42')
        return Response.json({ id: config.appId, slug: config.botLogin })
      }
      if (url.pathname === '/app/installations/51/access_tokens') {
        assert.deepEqual(JSON.parse(options.body), { repository_ids: [17], permissions: { issues: 'write' } })
        return Response.json({ token: 'fixture-' + ++tokens, expires_at: iso(clock() + 3600_000), permissions: { issues: 'write' } })
      }
      assert.equal(options.headers.Authorization, 'Bearer fixture-' + tokens)
      if (url.pathname === '/repos/Team/Plugin') return Response.json({ id: config.repositoryId })
      if (url.pathname === issue) return Response.json({ number: config.issueNumber, state: 'open' })
      assert.equal(url.pathname, issue + '/comments')
      if (options.method === 'POST') return post(JSON.parse(options.body).body)
      return read(url.searchParams)
    },
  }
}

test('GitHub only accepts a standalone explicit mention in a new authorized user comment', () => {
  assert.deepEqual(githubComment(comment(100, '@GME-WORKBENCH[bot] 这项好了？ #issuecomment-99'), config, epoch), {
    key: 'github:51:17:comment:100', owner: 'github:51:17:31', chatId: 'github:51:17:8',
    messageId: '100', replyTo: '100', parentId: '99', text: '这项好了？ #issuecomment-99',
  })
  for (const text of ['@gme-workbench-extra 摘要', '> @gme-workbench 摘要',
    '\x60@gme-workbench\x60 摘要', '\x60\x60\x60js\n@gme-workbench 摘要\n\x60\x60\x60', '谢谢']) {
    assert.equal(githubComment(comment(100, text), config, epoch), undefined)
  }
  for (const changes of [{ user: { type: 'Bot', id: 31 } }, { user: { type: 'User', id: 30 } },
    { created_at: iso(epoch - 1) }]) {
    assert.equal(githubComment(comment(100, '@gme-workbench 检查 Base', changes), config, epoch), undefined)
  }
})

test('incomplete pagination leaves the cursor unchanged, then restart ingests both pages exactly once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gme-github-cursor-'))
  const database = join(dir, 'events.sqlite')
  const clock = () => epoch
  const first = () => Response.json([comment()], { headers: { Link: '<https://api.github.com/page/2>; rel="next"' } })
  const api = apiFixture(clock, query => query.get('page') === '1' ? first() : new Response('', { status: 429 }))
  let store = createAlwaysOnStore(database, clock)
  let channel = createGitHubChannel({ config, store, fetch: api.fetch, clock })
  try {
    channel.start()
    await waitFor(() => api.requests.filter(([path]) => path === issue + '/comments').length === 2)
    await channel.close()
    assert.equal(store.diagnostics().pendingInbox, 0)
    store.close()
    store = createAlwaysOnStore(database, clock)
    api.onRead(query => query.get('page') === '1' ? first() : Response.json([comment(101)]))
    for (let attempt = 0; attempt < 2; attempt++) {
      channel = createGitHubChannel({ config, store, fetch: api.fetch, clock })
      channel.start()
      await waitFor(() => channel.connected())
      await channel.close()
      assert.equal(store.diagnostics().pendingInbox, 2)
    }
    assert.equal(store.sourceCursor('github:51:17:8', epoch + 9999).cursor, epoch + 1000)
  } finally {
    await channel.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('lost POST reconciliation identifies the App comment and expired installation tokens refresh', async () => {
  let now = epoch
  const clock = () => now
  const store = createAlwaysOnStore(':memory:', clock)
  const posted = []
  const api = apiFixture(clock, () => Response.json(posted))
  api.onPost(body => {
    posted.push(comment(500, body, { user: { type: 'Bot', login: 'gme-workbench[bot]' } }))
    throw new Error('Reply response lost')
  })
  const channel = createGitHubChannel({ config, store, fetch: api.fetch, clock })
  try {
    channel.start()
    await waitFor(() => channel.connected())
    const event = githubComment(comment(), config, epoch)
    const notice = { ...event, text: '克隆检测已完成。', uuid: jobId, firstAttempt: epoch }
    assert.deepEqual(await channel.send(notice, signal), { status: 'retry', uncertain: true, delay: undefined })
    now += 3600_000
    assert.deepEqual(await channel.send({ ...notice, uncertain: true }, signal), { status: 'sent', messageId: '500' })
    assert.equal(api.tokens(), 2)
    assert.equal(posted.length, 1)
    posted.length = 0
    assert.deepEqual(await channel.send({ ...notice, uncertain: true }, signal), { status: 'retry', uncertain: true })
    assert.equal(posted.length, 0)
  } finally {
    await channel.close()
    store.close()
  }
})

test('common engine routes each reply back to its source and scopes GitHub follow-ups to the Issue', async () => {
  const store = createAlwaysOnStore(':memory:')
  const sent = []
  const createChannel = name => ({
    start() {}, close() {}, connected: () => name === 'feishu',
    authorize: e => e.owner.startsWith(name + ':'),
    async send(out) { sent.push([name, out.text]); return { status: 'sent', messageId: String(sent.length + 1000) } },
  })
  const channels = combineChannels(new Map([['github', createChannel('github')], ['feishu', createChannel('feishu')]]))
  let job = { id: jobId, state: 'queued', taskType: 'clone-detection', scope: defaultScope }
  const event = githubComment(comment(), config, epoch)
  const engine = createAlwaysOnEngine({
    store, channel: channels,
    taskService: {
      submit({ owner, requestKey }) { assert.equal(owner, event.owner); assert.equal(requestKey, event.key); return job },
      get(query) { assert.equal(query.owner, event.owner); return job },
    },
    route: input => input.key === event.key ? { kind: 'submit', scope: defaultScope }
      : input.owner.startsWith('github') ? { kind: 'recent', target: 'related' }
      : { kind: 'clarify', question: '请选择文件？' },
  })
  try {
    store.enqueue(event)
    store.enqueue({ key: 'feishu:123', owner: 'feishu:1:2:3', chatId: 'oc_feishu', messageId: 'om_1', text: '摘要' })
    for (let i = 0; i < 2; i++) {
      await engine.processOne()
      await engine.dispatchOne()
    }
    job = { ...job, state: 'succeeded' }
    await engine.recordProgress()
    await engine.dispatchOne()
    store.enqueue(githubComment(comment(103, '@gme-workbench 刚才完成了吗？'), config, epoch))
    await engine.processOne()
    await engine.dispatchOne()
    assert.deepEqual(engine.diagnostics().channels, { github: false, feishu: true })
    assert.deepEqual(sent, [
      ['github', '克隆检测已入队。工作台任务编号 ' + jobId + '。'],
      ['feishu', '请选择文件？'],
      ['github', '克隆检测已完成。工作台任务编号 ' + jobId + '。'],
      ['github', '克隆检测已完成。'],
    ])
  } finally {
    await engine.close()
    store.close()
  }
})
