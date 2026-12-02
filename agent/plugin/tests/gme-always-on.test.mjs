import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { feishuOwner, loadAlwaysOnConfig } from '../gme-always-on/config.mjs'
import { createAlwaysOnEngine } from '../gme-always-on/engine.mjs'
import { createFeishuChannel, feishuMessage, privateMessage } from '../gme-always-on/feishu.mjs'
import { createIntentRouter, createLookupExplanation } from '../gme-always-on/router.mjs'
import { createAlwaysOnStore } from '../gme-always-on/store.mjs'
import { createWorkbenchStatusLookup } from '../gme-always-on/workbench-status.mjs'

const owner = feishuOwner('cli_test', 'tenant_one', 'ou_first')
const secondOwner = feishuOwner('cli_test', 'tenant_one', 'ou_second')
const externalOwner = feishuOwner('cli_test', 'tenant_external', 'ou_external')
const config = { appId: 'cli_test', appSecret: 'fixture-data', owners: new Set([owner, secondOwner]) }
const id = '0e17af3d-7f0e-4bd7-a287-a2c39e13e799'
const path = 'module/base/src/math.cpp'

function sdkFixture() {
  let receiver, stopped = false
  return {
    Domain: { Feishu: 'https://open.feishu.cn' },
    EventDispatcher: class {
      register(value) { receiver = value['im.message.receive_v1']; return this }
    },
    WSClient: class {
      start() {}
      close() { stopped = true }
      getConnectionStatus() { return { state: stopped ? 'idle' : 'connected' } }
    },
    receive: payload => receiver(payload),
  }
}

function payload(text, messageId = 'om_request', extra = {}) {
  return {
    app_id: 'cli_test', tenant_key: 'tenant_one',
    sender: { sender_type: 'user', tenant_key: 'tenant_one', sender_id: { open_id: 'ou_first' } },
    message: { chat_type: 'p2p', message_type: 'text', message_id: messageId, chat_id: 'oc_first',
      content: JSON.stringify({ text }), ...extra },
  }
}

function oneEvent(text, messageId, extra) {
  return privateMessage(payload(text, messageId, extra), config)
}

function mockChannel() {
  const sent = []
  return { sent, connected: () => true, start() {}, close() {}, async send(notice) {
    sent.push(notice)
    return { status: 'sent', messageId: 'om_sent_' + sent.length }
  } }
}

const modelSelection = () => ({ provider: 'fixture', model: 'fixture' })

function toolCall(name, args) {
  return { type: 'block-end', block: { type: 'tool-call', id: 'fixture-call', name, arguments: JSON.stringify(args) } }
}

function mockRouter(infer) {
  return createIntentRouter({ modelSelection, llm: { async *stream(options) {
    const { request } = JSON.parse(options.messages[0].content[0].text)
    yield infer(request)
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  } } })
}

test('private Feishu events are bound to the application, tenant and human identity', () => {
  assert.equal(loadAlwaysOnConfig({}, 'linux'), null)
  assert.equal(loadAlwaysOnConfig({ GME_ALWAYS_ON_ENABLED: '1' }, 'win32'), null)
  assert.deepEqual(oneEvent('请查进度'), { key: 'feishu:cli_test:tenant_one:om_request',
    owner, chatId: 'oc_first', messageId: 'om_request', text: '请查进度', parentId: null })
  assert.equal(privateMessage({ ...payload('hi'), app_id: 'cli_other' }, config), undefined)
  assert.equal(privateMessage({ ...payload('hi'), tenant_key: 'tenant_else' }, config), undefined)
  assert.equal(privateMessage({ ...payload('hi'), sender: { sender_type: 'bot', sender_id: { open_id: 'ou_first' } } }, config), undefined)
  assert.equal(privateMessage({ ...payload('hi'), sender: { sender_type: 'user', sender_id: { open_id: 'ou_unbound' } } }, config), undefined)
  assert.equal(oneEvent('群聊', 'om_group', { chat_type: 'group' }), undefined)
  assert.equal(oneEvent('文件', 'om_file', { message_type: 'file' }), undefined)
})

test('official long-connection callback completes only after the SQLite insert returns', async () => {
  const sdk = sdkFixture()
  const store = createAlwaysOnStore(':memory:')
  const channel = createFeishuChannel({ sdk, config })
  try {
    channel.start(event => store.enqueue(event))
    await sdk.receive(payload('摘要 ' + path))
    assert.equal(store.nextIngress().text, '摘要 ' + path)
    await sdk.receive(payload('重投内容'))
    assert.equal(store.diagnostics().pendingInbox, 1)
    assert.equal(store.nextIngress().text, '摘要 ' + path)
    store.close()
    await assert.rejects(sdk.receive(payload('未落库', 'om_not_saved')))
  } finally {
    channel.close()
  }
})

test('only mentions of the robot in a configured group from a bound person become task messages', () => {
  const group = 'oc_test_group'
  const groups = new Map([[group, { tenantKey: 'tenant_one' }]])
  const botOpenId = 'ou_robot'
  const settings = { ...config, groups, botOpenId }
  const mention = { key: '@_user_1', id: { open_id: botOpenId } }
  const incoming = payload('@_user_1 查询任务 ' + id, 'om_group', {
    chat_type: 'group', chat_id: group, mentions: [mention],
  })
  assert.deepEqual(feishuMessage(incoming, settings), {
    key: 'feishu:cli_test:tenant_one:om_group', owner, chatId: group,
    messageId: 'om_group', replyTo: 'om_group', parentId: null, text: '查询任务 ' + id,
  })
  assert.equal(privateMessage(incoming, settings), undefined)
  assert.equal(feishuMessage(incoming, config), undefined)
  assert.equal(feishuMessage(incoming, { ...settings, groups: new Map([[group, { tenantKey: 'different_tenant' }]]) }), undefined)
  assert.equal(feishuMessage(incoming, { ...settings, owners: new Set([secondOwner]) }), undefined)
  assert.equal(feishuMessage({ ...incoming, message: { ...incoming.message, mentions: [] } }, settings), undefined)
  assert.equal(feishuMessage({ ...incoming, message: { ...incoming.message,
    mentions: [{ ...mention, id: { open_id: secondOwner } }],
  } }, settings), undefined)
})

test('a group open to all members accepts external tenants while private-chat access remains separate', () => {
  const chatId = 'oc_open_group'
  const botOpenId = 'ou_robot'
  const settings = { ...config, botOpenId, groups: new Map([[chatId, { tenantKey: 'tenant_one', allowAllMembers: true }]]) }
  const incoming = payload('@_user_1 查询任务 ' + id, 'om_external', {
    chat_type: 'group', chat_id: chatId, mentions: [{ key: '@_user_1', id: { open_id: botOpenId } }],
  })
  incoming.sender = { sender_type: 'user', tenant_key: 'tenant_external', sender_id: { open_id: 'ou_external' } }
  const groupEvent = feishuMessage(incoming, settings)
  assert.equal(groupEvent.owner, externalOwner)
  assert.equal(groupEvent.replyTo, 'om_external')
  assert.equal(groupEvent.text, '查询任务 ' + id)
  assert.equal(feishuMessage({ ...incoming, tenant_key: 'tenant_external' }, settings).key, groupEvent.key)
  assert.equal(feishuMessage({ ...incoming, message: { ...incoming.message, chat_type: 'p2p' } }, settings), undefined)
  assert.equal(feishuMessage({ ...incoming, message: { ...incoming.message, chat_id: 'oc_other' } }, settings), undefined)
  assert.equal(feishuMessage({ ...incoming, message: { ...incoming.message, mentions: [] } }, settings), undefined)
  assert.equal(feishuMessage(incoming, { ...settings, groups: new Map([[chatId, { tenantKey: 'tenant_one' }]]) }), undefined)
})

test('group receipt and result retain the triggering message and respect group revocation', async () => {
  const group = 'oc_test_group'
  const event = { ...oneEvent('摘要 ' + path, 'om_group'), owner: externalOwner, chatId: group, replyTo: 'om_group' }
  const store = createAlwaysOnStore(':memory:')
  let allowed = true
  const channel = { ...mockChannel(), allowsGroup: (sender, chat) => allowed && sender === externalOwner && chat === group }
  const job = { id, state: 'queued' }
  const engine = createAlwaysOnEngine({ store, channel, owners: config.owners,
    route: async () => ({ kind: 'submit', scope: {} }), taskService: {
      async submit(request) { assert.equal(request.owner, externalOwner); return job },
      get() { return { ...job, state: 'succeeded' } },
    },
  })
  try {
    store.enqueue(event)
    assert.equal(store.hasChat(externalOwner, group), false)
    assert.equal(store.hasChat(externalOwner, group, 'om_group'), true)
    await engine.processOne()
    await engine.recordProgress()
    await engine.dispatchOne()
    assert.equal(channel.sent[0].replyTo, 'om_group')
    allowed = false
    await engine.dispatchOne()
    assert.equal(channel.sent.length, 1)
    assert.equal(store.database.prepare("SELECT state FROM ao_outbox WHERE key=?").get('result:' + id).state, 'failed')
    store.enqueue({ ...event, key: 'revoked' })
    await engine.processOne()
    assert.equal(store.database.prepare("SELECT error_code FROM ao_inbox WHERE key='revoked'").get().error_code, 'forbidden')
  } finally {
    await engine.close()
    store.close()
  }
})

test('router accepts only validated calls to the three scoped GME tools', async () => {
  let response
  const route = createIntentRouter({
    modelSelection,
    llm: {
      resolveModelInfo() { return { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } } },
      async *stream(options) {
        assert.deepEqual(options.tools.map(tool => tool.name), ['query_tasks', 'count_tasks', 'submit_task'])
        assert.deepEqual(options.messages.map(item => item.role), ['user'])
        assert.equal(options.reasoningEffort, 'off')
        yield* Array.isArray(response) ? response : [response]
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    },
  })
  const signal = new AbortController().signal
  for (const type of ['summary-generation', 'clone-detection', 'test-generation']) {
    const scope = { type, module: 'base', paths: [path], goal: '检查此文件' }
    response = toolCall('submit_task', { ...scope, owner: 'forged' })
    assert.deepEqual(await route(oneEvent('检查 ' + path), undefined, signal), { kind: 'submit', scope })
  }
  const summary = { type: 'summary-generation', module: 'base', goal: '摘要' }
  for (const paths of [['module/base/src/other.cpp'], ['module/base/src/../src/math.cpp'], ['/tmp/file.cpp']]) {
    response = toolCall('submit_task', { ...summary, paths })
    assert.deepEqual(await route(oneEvent('摘要 ' + path + ' ' + paths[0].replace('other.cpp', 'another.cpp')), undefined, signal), { kind: 'clarify' })
  }
  response = toolCall('submit_task', { ...summary, paths: [] })
  assert.deepEqual(await route(oneEvent('摘要 Base 的 math.cpp'), undefined, signal), { kind: 'clarify' })
  assert.equal((await route(oneEvent('摘要整个 Base'), undefined, signal)).kind, 'submit')
  response = toolCall('query_tasks', { id })
  assert.deepEqual(await route(oneEvent('查询任务 ' + id), undefined, signal), { kind: 'query', id })
  assert.deepEqual(await route(oneEvent('帮我看看任务'), undefined, signal), { kind: 'clarify' })
  response = toolCall('shell', { command: 'pwd' })
  assert.deepEqual(await route(oneEvent('运行命令'), undefined, signal), { kind: 'reject' })
  response = [toolCall('query_tasks', {}), toolCall('submit_task', { ...summary, paths: [] })]
  assert.deepEqual(await route(oneEvent('摘要整个 Base'), undefined, signal), { kind: 'clarify' })
  response = toolCall('submit_task', { ...summary, paths: [path] })
  assert.equal((await route(oneEvent(path), { text: '帮我生成摘要' }, signal)).kind, 'submit')
  response = { type: 'text-delta', text: JSON.stringify({ question: '要为哪个文件生成摘要？' }) }
  assert.deepEqual(await route(oneEvent('帮我生成摘要'), undefined, signal),
    { kind: 'clarify', question: '要为哪个文件生成摘要？' })
})

test('a committed task is re-associated after restart, without rerouting or creating a duplicate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gme-always-on-'))
  const db = join(dir, 'events.sqlite')
  let now = 1
  let store = createAlwaysOnStore(db, () => now)
  const channel = mockChannel()
  let routed = 0
  let job, actualSubmissions = 0
  const scope = { type: 'summary-generation', module: 'base', paths: [path], goal: '计算摘要' }
  const event = oneEvent('计算摘要 ' + path)
  const taskService = {
    async submit(request) {
      assert.equal(request.owner, owner)
      assert.equal(request.requestKey, event.key)
      assert.deepEqual(request.scope, scope)
      if (job) return { ...job, reused: true }
      actualSubmissions++
      job = { id, state: 'queued' }
      throw new Error('test crash after the queue transaction but before local storage')
    },
    get(query) {
      assert.deepEqual(query, { id, owner })
      return job
    },
  }
  const start = () => createAlwaysOnEngine({ store, channel, taskService, owners: config.owners,
    route() { routed++; return { kind: 'submit', scope } } })
  try {
    assert.equal(store.enqueue(event), true)
    let engine = start()
    await engine.processOne()
    assert.equal(store.diagnostics().pendingInbox, 1)
    store.close()
    store = createAlwaysOnStore(db, () => now)
    now += 2000
    assert.equal(store.enqueue(event), false)
    engine = start()
    job.state = 'running'
    await engine.processOne()
    await engine.dispatchOne()
    assert.equal(channel.sent[0].chatId, event.chatId)
    assert.match(channel.sent[0].text, new RegExp(id))
    assert.equal(actualSubmissions, 1)
    assert.equal(routed, 1)
    job.state = 'succeeded'
    await engine.recordProgress()
    await engine.recordProgress()
    await engine.dispatchOne()
    await engine.dispatchOne()
    assert.equal(channel.sent.length, 2)
    assert.match(channel.sent[1].text, /已完成/u)
    assert.equal(store.diagnostics().pendingOutbox, 0)
    const row = store.database.prepare('SELECT payload, decision, job_id FROM ao_inbox WHERE key=?').get(event.key)
    assert.deepEqual({ ...row }, { payload: null, decision: null, job_id: id })
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a reply can use a clarification only from the same owner and private chat', async () => {
  const store = createAlwaysOnStore(':memory:')
  const channel = mockChannel()
  const seen = []
  const engine = createAlwaysOnEngine({ store, channel, taskService: {}, owners: config.owners,
    route(event, context) { seen.push(context?.text); return { kind: 'clarify' } } })
  try {
    store.enqueue(oneEvent('帮我做摘要'))
    await engine.processOne()
    await engine.dispatchOne()
    const incorrect = oneEvent(path, 'om_wrong_chat', { chat_id: 'oc_wrong', parent_id: 'om_sent_1' })
    const otherPerson = { ...oneEvent(path, 'om_wrong_person', { parent_id: 'om_sent_1' }), owner: secondOwner }
    const valid = oneEvent(path, 'om_correct', { parent_id: 'om_sent_1' })
    for (const event of [incorrect, otherPerson, valid]) {
      store.enqueue(event)
      await engine.processOne()
    }
    assert.deepEqual(seen, [undefined, undefined, undefined, '帮我做摘要'])
  } finally { store.close() }
})

test('status results use the authenticated owner and never include report links or error text', async () => {
  const store = createAlwaysOnStore(':memory:')
  const channel = mockChannel()
  const engine = createAlwaysOnEngine({ store, channel, owners: config.owners, route: () => ({ kind: 'query', id }), taskService: {
    get(request) {
      assert.equal(request.owner, owner)
      return { id, state: 'failed', error: 'credential marker', link: 'http://internal/' }
    },
  } })
  try {
    store.enqueue(oneEvent('任务 ' + id))
    await engine.processOne()
    await engine.dispatchOne()
    assert.match(channel.sent[0].text, /执行失败/u)
    assert.doesNotMatch(channel.sent[0].text, /credential|http:/u)
  } finally { store.close() }
})

test('the model can look up the latest own task or a quoted receipt without a job number', async () => {
  const store = createAlwaysOnStore(':memory:')
  const channel = mockChannel()
  const latestId = '183b3e38-bd1e-4b21-b468-c87f5af2dc3e'
  const oldJob = { id, taskType: 'summary-generation', state: 'succeeded', scope: { paths: [path] } }
  const latest = { id: latestId, taskType: 'clone-detection', state: 'running', scope: { module: 'base' } }
  const jobs = new Map([[id, oldJob], [latestId, latest]])
  const lookups = []
  const route = mockRouter(request => toolCall('query_tasks', { target: request.includes('这个任务') ? 'related' : 'latest' }))
  const engine = createAlwaysOnEngine({ store, channel, route, owners: config.owners, taskService: {
    get(request) { lookups.push(request); return jobs.get(request.id) },
  } })
  try {
    for (const [event, job] of [
      [oneEvent('生成摘要 ' + path, 'om_first_job'), oldJob],
      [oneEvent('克隆检测 Base', 'om_second_job'), latest],
      [oneEvent('另一会话', 'om_outside', { chat_id: 'oc_other' }), { id: 'other-chat-task' }],
      [{ ...oneEvent('另一人', 'om_outside_owner'), owner: secondOwner }, { id: 'other-owner-task' }],
    ]) {
      store.enqueue(event)
      store.finishIngress(store.nextIngress(), { job, notice: '收到任务。' })
      await engine.dispatchOne()
    }

    const recent = oneEvent('帮我查一下任务进度', 'om_recent')
    const quote = oneEvent('这个任务跑完了吗？', 'om_quote', { parent_id: 'om_sent_1' })
    const unauthorized = { ...oneEvent('这个任务跑完了吗？', 'om_other_quote', { parent_id: 'om_sent_1' }), owner: secondOwner }
    const empty = oneEvent('任务进度', 'om_empty', { chat_id: 'oc_empty' })
    for (const event of [recent, quote, unauthorized, empty]) {
      store.enqueue(event)
      await engine.processOne()
      await engine.dispatchOne()
    }
    assert.deepEqual(lookups, [{ owner, id: latestId }, { owner, id }])
    assert.equal(channel.sent[4].text, '克隆检测（Base）执行中。')
    assert.equal(channel.sent[5].text, `摘要生成（${path}）已完成。`)
    assert.match(channel.sent[6].text, /没有关联到你可查询的 GME 任务/u)
    assert.equal(channel.sent[7].text, '你在当前会话还没有提交过 GME 任务。')
    assert.equal(store.database.prepare('SELECT query_job_id FROM ao_inbox WHERE key=?').get(recent.key).query_job_id, latestId)
  } finally {
    await engine.close()
    store.close()
  }
})

test('the workbench status list merges automatic and native plugin tasks before filtering', async () => {
  const scope = { module: 'base', paths: ['module/base/src/first.cpp', 'module/base/src/accumulator.cpp'] }
  const pending = { id: 'dsh-auto', taskType: 'test-generation', scope, state: 'queued', updated: 10, taskId: 'test-native' }
  const lookup = createWorkbenchStatusLookup({
    automatic: { listWorkbench: () => [pending], view: () => undefined },
    native: {
      list: () => [{ id: 'web-clone', input: { capability: 'clone-detection' },
        scope: { sourcePaths: ['module/base/src/find.cpp'] }, state: 'running', updatedAt: '2026-01-01T00:00:00Z' }],
      listWorkbenchIndexes: () => new Map([
        ['summary-generation', () => ({ tasks: [{ id: 'private-summary', title: 'accumulator.cpp', state: 'succeeded' }] })],
        ['test-generation', () => ({ tasks: [{ id: 'test-native', title: 'Duplicate', state: 'running' }] })],
      ]),
    },
  })
  const signal = new AbortController().signal
  const all = await lookup({}, signal)
  assert.match(all.notice, /找到 3 项/u)
  assert.match(all.notice, /克隆检测（find\.cpp） · 执行中/u)
  assert.match(all.notice, /摘要生成（accumulator\.cpp） · 已完成/u)
  assert.equal((await lookup({ filters: { taskType: 'summary-generation', keyword: 'module/base/src/accumulator.cpp' } }, signal)).queriedJobId, 'private-summary')
  assert.equal((await lookup({ filters: { taskType: 'test-generation', keyword: 'accumulator.cpp' } }, signal)).queriedJobId, pending.id)
  assert.equal((await lookup({ filters: { state: 'running' } }, signal)).notice.includes('摘要生成'), false)
  assert.equal((await lookup({ id: 'private-summary' }, signal)).queriedJobId, 'private-summary')
})

test('different natural-language queries use the same executed-task count and exclude unstarted work', async () => {
  const signal = new AbortController().signal
  const requests = []
  const route = mockRouter(request => {
    requests.push(request)
    return toolCall('count_tasks', { taskType: 'summary-generation', state: 'executed' })
  })
  const lookup = createWorkbenchStatusLookup({
    automatic: {
      listWorkbench: () => [{ id: 'ag-summary', taskId: 'running-summary', taskType: 'summary-generation', state: 'running' },
        { id: 'ag-queued', taskType: 'summary-generation', state: 'queued' }],
    },
    native: {
      list: () => [],
      listWorkbenchIndexes: () => new Map([
        ['summary-generation', () => ({ tasks: [
          { id: 'running-summary', state: 'running' }, { id: 'manual-summary', state: 'succeeded' },
          { id: 'draft-summary', state: 'draft' },
        ] })],
        ['test-generation', () => ({ tasks: [{ id: 'manual-test', state: 'succeeded' }] })],
      ]),
    },
  })
  const questions = ['摘要生成目前为止有多少任务执行过？', '帮我数一下跑过的代码摘要', '已实际进入执行的摘要单一共有几项']
  for (const question of questions) {
    const count = await route(oneEvent(question), undefined, signal)
    assert.equal((await lookup(count, signal)).notice, '摘要生成累计执行过 2 项任务。')
  }
  assert.deepEqual(requests, questions)
  assert.equal((await lookup({ filters: { taskType: 'summary-generation' }, count: true }, signal)).notice, '摘要生成有 4 项任务。')
})

test('a failed plugin index is reported as a partial count, and model commentary may only select grounded explanations', async () => {
  const lookup = createWorkbenchStatusLookup({ automatic: { listWorkbench: () => [] }, native: {
    list: () => [],
    listWorkbenchIndexes: () => new Map([['summary-generation', () => { throw new Error('private failure detail') }]]),
  } })
  const signal = new AbortController().signal
  const event = oneEvent('之前有多少摘要跑过')
  const result = await lookup({ filters: { taskType: 'summary-generation', state: 'executed' }, count: true }, signal)
  assert.match(result.notice, /在可读取的记录中，摘要生成累计执行过 0 项任务。\n暂时无法读取摘要生成/u)
  assert.doesNotMatch(result.notice, /测试生成|private failure detail/u)
  let output = '1'
  const explain = createLookupExplanation({ modelSelection, llm: { async *stream(options) {
    assert.deepEqual(options.tools, [])
    yield { type: 'text-delta', text: output }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } } })
  assert.match(await explain(event, result, signal), /草稿和排队任务不计入/u)
  output = '实际有 99 项'
  assert.equal(await explain(event, result, signal), result.notice)
})

test('router timeout puts a single failure reply in the outbox and does not attempt submission', async () => {
  const store = createAlwaysOnStore(':memory:')
  const channel = mockChannel()
  let attempts = 0
  const route = createIntentRouter({ modelSelection, timeout: 5, llm: { async *stream({ signal }) {
    attempts++
    const timer = setTimeout(() => {}, 1000)
    try { await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) }
    finally { clearTimeout(timer) }
  } } })
  const engine = createAlwaysOnEngine({ store, channel, route, owners: config.owners, taskService: {
    submit() { assert.fail('A timed-out router must not submit') },
  } })
  try {
    store.enqueue(oneEvent('摘要生成目前为止有多少任务执行过？'))
    await engine.processOne()
    await engine.processOne()
    await engine.dispatchOne()
    assert.equal(attempts, 1)
    assert.equal(store.diagnostics().pendingInbox, 0)
    assert.equal(channel.sent.length, 1)
    assert.match(channel.sent[0].text, /本次请求未提交，可以重试/u)
  } finally {
    await engine.close()
    store.close()
  }
})

test('global status queries are scoped to a configured group and can quote another member’s receipt', async () => {
  const store = createAlwaysOnStore(':memory:')
  const group = 'oc_global_query'
  const channel = { ...mockChannel(), allowsGroup: () => true, canQueryWorkbench: (_, chatId) => chatId === group }
  const lookup = []
  const engine = createAlwaysOnEngine({ store, channel, owners: config.owners,
    route: mockRouter(request => toolCall('query_tasks', { target: request.includes('这个任务') ? 'related' : 'list' })),
    taskService: {}, workbenchLookup(query) { lookup.push(query); return { notice: '工作台状态。' } },
  })
  try {
    const submitted = { ...oneEvent('生成摘要', 'om_original'), chatId: group, replyTo: 'om_original' }
    store.enqueue(submitted)
    store.finishIngress(store.nextIngress(), { job: { id, state: 'queued' }, notice: '已提交。' })
    await engine.dispatchOne()
    const quote = { ...oneEvent('这个任务跑完了吗？', 'om_quote', { parent_id: 'om_sent_1' }),
      owner: externalOwner, chatId: group, replyTo: 'om_quote' }
    const privateQuery = oneEvent('有哪些任务', 'om_private_query')
    const other = { ...oneEvent('查一下工作台的任务', 'om_other'), chatId: 'oc_other_group', replyTo: 'om_other' }
    for (const event of [quote, privateQuery, other]) {
      store.enqueue(event)
      await engine.processOne()
      await engine.dispatchOne()
    }
    assert.deepEqual(lookup.map(query => query.id), [id])
    assert.equal(channel.sent[1].text, '工作台状态。')
    assert.equal(channel.sent[2].text, '你在当前会话没有符合条件的任务。')
    assert.equal(channel.sent[3].text, '你在当前会话没有符合条件的任务。')
  } finally {
    await engine.close()
    store.close()
  }
})

test('delivery reuses UUIDs and holds an uncertain send after the provider deduplication window', () => {
  const root = mkdtempSync(join(tmpdir(), 'gme-always-on-'))
  const path = join(root, 'events.sqlite')
  let now = 1
  let store = createAlwaysOnStore(path, () => now)
  try {
    store.enqueueNotice({ key: 'delivery', owner, chatId: 'oc_first', text: 'result' })
    const original = store.claimNotice()
    store.finishNotice(original, { status: 'retry', uncertain: true })
    now += 3000
    assert.equal(store.claimNotice().uuid, original.uuid)
    store.close()
    now += 3600000
    store = createAlwaysOnStore(path, () => now)
    assert.equal(store.claimNotice(), undefined)
    assert.equal(store.diagnostics().failedOutbox, 1)
    assert.equal(store.database.prepare("SELECT state FROM ao_outbox WHERE key='delivery'").get().state, 'unknown')
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Feishu send requests preserve the original chat and UUID and classify send failures', async () => {
  const result = (body, status = 200, headers) => new Response(JSON.stringify(body), { status, headers })
  const outcomes = [
    result({ code: 0, tenant_access_token: 'fixture-token', expire: 7200 }),
    result({ code: 0, data: { message_id: 'om_delivered' } }),
    result({}, 429, { 'Retry-After': '10' }),
    result({}, 503),
    result({}, 403),
  ]
  const requests = []
  const channel = createFeishuChannel({ sdk: sdkFixture(), config, async fetch(url, init) {
    requests.push({ url, init })
    return outcomes.shift()
  } })
  try {
    const notice = { chatId: 'oc_first', uuid: 'fixture-uuid', text: 'GME 执行完成。' }
    const signal = new AbortController().signal
    assert.deepEqual(await channel.send(notice, signal), { status: 'sent', messageId: 'om_delivered' })
    assert.deepEqual(JSON.parse(requests[1].init.body), {
      receive_id: notice.chatId, msg_type: 'text', content: JSON.stringify({ text: notice.text }), uuid: notice.uuid,
    })
    assert.equal(requests[1].init.redirect, 'error')
    assert.deepEqual(await channel.send(notice, signal), { status: 'retry', delay: 10000, uncertain: false })
    assert.deepEqual(await channel.send(notice, signal), { status: 'retry', delay: 0, uncertain: true })
    assert.deepEqual(await channel.send(notice, signal), { status: 'rejected' })
  } finally { channel.close() }
})

test('authorized group delivery replies to the original Feishu message', async () => {
  const group = 'oc_approved'
  const settings = { ...config, groups: new Map([[group, { tenantKey: 'tenant_one', allowAllMembers: true }]]), botOpenId: 'ou_bot' }
  const requests = []
  const channel = createFeishuChannel({ sdk: sdkFixture(), config: settings, async fetch(url, init) {
    requests.push({ url, init })
    if (requests.length === 1) return Response.json({ code: 0, tenant_access_token: 'fixture', expire: 7200 })
    return Response.json({ code: 0, data: { message_id: 'om_delivered' } })
  } })
  try {
    const notice = { owner: externalOwner, chatId: group, replyTo: 'om_original', text: '回复', uuid: 'fixture-uuid' }
    const signal = new AbortController().signal
    assert.equal((await channel.send({ ...notice, chatId: 'oc_unapproved' }, signal)).status, 'rejected')
    assert.equal(requests.length, 0)
    assert.equal((await channel.send(notice, signal)).status, 'sent')
    assert.equal(requests[1].url, 'https://open.feishu.cn/open-apis/im/v1/messages/om_original/reply')
    assert.deepEqual(JSON.parse(requests[1].init.body), {
      msg_type: 'text', content: JSON.stringify({ text: notice.text }), uuid: notice.uuid,
    })
  } finally { channel.close() }
})
