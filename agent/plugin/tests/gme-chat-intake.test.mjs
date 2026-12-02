import test from 'node:test'
import assert from 'node:assert/strict'
import { createChatIntake, apply } from '../gme-chat-intake/index.mjs'
import { createRootGrants, createRootGrantApi } from '../gme-chat-intake/grants.mjs'

test('chat creates one unconfirmed draft per repeated session request and exposes only owned catalog', async () => {
  const tasks = new Map()
  let created = 0
  const store = {
    listCapabilities() { return [{ id: 'summary-generation', version: '1.0.0', create: true }] },
    createDraft(input) { const task = { id: `draft-${++created}`, revision: 1, state: 'draft', input }; tasks.set(task.id, task); return task },
    get(id) { return tasks.get(id) },
  }
  const catalog = { async listModules() { return [{ path: 'module/base', ready: true }] },
    async listFiles() { return [{ path: 'module/base/src/vers.cpp' }] },
    async scanDefinitions() { return { candidates: [{ key: 'tag', signature: 'int GmeVersion::tag()' }], errors: [] } } }
  const grants = createRootGrants()
  let headCalls = 0
  const intake = createChatIntake({ store, catalog, grants, modelSelection: () => ({ provider: 'local', model: 'gme' }), readHead: () => { headCalls++; return 'a'.repeat(40) } })
  const session = {}
  const input = { sourceRoot: 'D:\\workspace\\GME-shallow', rootGrant: grants.issue('D:\\workspace\\GME-shallow'), capability: 'summary-generation', deliveryMode: 'report', goal: '为 tag 生成摘要' }
  await assert.rejects(() => intake.createDraft(session, { ...input, sourceRoot: 'D:\\workspace\\Other' }), /Select the GME directory/u)
  assert.equal(headCalls, 0)
  const first = await intake.createDraft(session, input)
  assert.equal(first.capability, 'summary-generation')
  assert.equal(first.capabilityVersion, '1.0.0')
  const repeated = await intake.createDraft(session, input)
  assert.equal(created, 1)
  assert.equal(repeated.taskId, first.taskId)
  assert.equal(store.get(first.taskId).state, 'draft')
  assert.equal(store.get(first.taskId).scope, undefined)
  assert.deepEqual((await intake.listCatalog(session, { taskId: first.taskId, kind: 'modules' })).modules.map(item => item.path), ['module/base'])
  await assert.rejects(() => intake.listCatalog({}, { taskId: first.taskId, kind: 'modules' }), /conversation/u)
  assert.equal(typeof intake.confirmScope, 'undefined')
  assert.equal(typeof intake.accept, 'undefined')
})

test('chat plugin registers one removable GME prompt section alongside its discovery and draft tools', () => {
  const names = []
  const sections = new Map()
  const disposers = []
  apply({ effect(fn) { disposers.push(fn()) }, connection: { fetch: { register() {} } },
    systemPrompt: { section(section) {
      assert.equal(sections.has(section.name), false)
      sections.set(section.name, section.text)
      return () => sections.delete(section.name)
    } },
    tools: { register(tool) { names.push(tool.name) } }, gmeTask: {}, gmeSourceCatalog: {},
    agentDefaultModel: { currentSelection() { return { provider: 'local', model: 'gme' } } } })
  assert.deepEqual(names.sort(), ['gme_task_catalog', 'gme_task_create_draft'])
  assert.deepEqual([...sections.keys()], ['gme:project-context'])
  assert.match(sections.get('gme:project-context'), /Geometry Modeling Engine.*GME 任务 → 任务入口/u)
  for (const dispose of disposers.reverse()) dispose?.()
  assert.equal(sections.size, 0)
})

test('directory grant route rejects cross-origin and issues only explicit absolute roots', async () => {
  const api = createRootGrantApi(createRootGrants())
  const cross = await api(new Request('http://127.0.0.1/api/gme-chat-root', { method: 'POST', headers: { origin: 'http://elsewhere' }, body: JSON.stringify({ sourceRoot: 'D:\\GME' }) }))
  assert.equal(cross.status, 403)
  const accepted = await api(new Request('http://127.0.0.1/api/gme-chat-root', { method: 'POST', headers: { origin: 'http://127.0.0.1' }, body: JSON.stringify({ sourceRoot: 'D:\\GME' }) }))
  assert.equal(accepted.status, 200)
  assert.match((await accepted.json()).token, /^[a-f0-9]{48}$/u)
  const relative = await api(new Request('http://127.0.0.1/api/gme-chat-root', { method: 'POST', body: JSON.stringify({ sourceRoot: 'GME' }) }))
  assert.equal(relative.status, 400)
})

test('chat drafts resolve newly installed capability versions without a fixed ID list', async () => {
  const tasks = new Map()
  const store = { listCapabilities() { return [{ id: 'external-review', version: '1.0.0', create: true },
    { id: 'external-review', version: '2.0.0', create: true }] },
    createDraft(input) { const task = { id: 'external-one', state: 'draft', input }; tasks.set(task.id, task); return task },
    get(id) { return tasks.get(id) } }
  const catalog = { async listModules() { return [{ path: 'module/base', ready: true }] } }
  const grants = createRootGrants()
  const intake = createChatIntake({ store, catalog, grants, modelSelection: () => ({ provider: 'gme', model: 'sample' }), readHead: () => 'a'.repeat(40) })
  const sourceRoot = 'D:\\workspace\\GME-shallow', agent = {}
  const input = { sourceRoot, rootGrant: grants.issue(sourceRoot), capability: 'external-review', goal: '检查一个接口' }
  const created = await intake.createDraft(agent, input)
  assert.equal(created.capabilityVersion, '2.0.0')
  assert.equal(tasks.get(created.taskId).input.capabilityVersion, '2.0.0')
  await assert.rejects(() => intake.createDraft(agent, { ...input, capability: 'uninstalled' }), /installed/u)
})
