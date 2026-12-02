import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createGateway } from '../gme-summary/lib/gateway.mjs'
import { registerTools } from '../gme-summary/lib/tools.mjs'

const TOKEN = 'test-gateway-token'
const TOOL_NAMES = ['summary_inspect', 'summary_generate', 'summary_status', 'summary_stop', 'summary_preview', 'summary_apply']

async function clientSlots(relative) {
  let definition
  const slots = []
  const entries = []
  const React = { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }) }
  const primitives = {
    Button: 'Button', Input: 'Input', DisclosureRow: 'DisclosureRow', IconApiOutlineRegular: 'Icon',
  }
  const document = { head: { append() {} }, createElement: () => ({ dataset: {}, remove() {} }) }
  runInNewContext(await readFile(resolve(import.meta.dirname, relative), 'utf8'), {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    document,
  })
  const plugin = definition.factory(name => name === 'react' ? React : primitives)
  plugin.apply({
    effect(fn) { fn() },
    locale: { register() {}, bind: () => key => key },
    gmeWorkbenchPages: { registerEntry(entry) { entries.push(entry); return () => {} } },
    slots: {
      inject(_name, register) {
        const entries = register()
        if (entries && typeof entries[Symbol.iterator] === 'function') slots.push(...entries)
        else slots.push(entries)
      },
      register(options, component) { return { options, component } },
    },
  })
  return { slots, entries }
}

async function gateway(t, stream) {
  const seen = []
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'provider-a', name: 'Provider A' }],
      listModels: async () => [{ id: 'model-a', name: 'Model A' }],
      stream: async function* (options) {
        seen.push(options)
        yield* stream
      },
    },
  }
  const handler = createGateway({ ctx, config: { token: TOKEN } })
  const server = createServer((req, res) => void handler.handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { url: `http://127.0.0.1:${server.address().port}/gme-summary/llm`, seen }
}

function completionBody(overrides = {}) {
  return {
    model: 'model-a',
    messages: [
      { role: 'system', content: '系统规则' },
      { role: 'user', content: [{ type: 'text', text: '生成函数摘要' }] },
    ],
    temperature: 0.2,
    max_tokens: 256,
    ...overrides,
  }
}

test('gateway rejects requests without the sidecar bearer token', async t => {
  const { url } = await gateway(t, [])
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(completionBody()),
  })
  assert.equal(response.status, 401)
})

test('gateway maps one completion onto ctx.llm and returns OpenAI usage', async t => {
  const { url, seen } = await gateway(t, [
    { type: 'text-delta', text: '函数' },
    { type: 'text-delta', text: '摘要' },
    { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(completionBody()),
  })
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.choices[0].message.content, '函数摘要')
  assert.equal(payload.choices[0].finish_reason, 'stop')
  assert.deepEqual(payload.usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 })
  const [options] = seen
  assert.equal(options.provider, 'provider-a')
  assert.equal(options.model, 'model-a')
  assert.equal(options.system, '系统规则')
  assert.equal(options.purpose, 'gme-summary')
  assert.equal(options.temperature, 0.2)
  assert.equal(options.maxTokens, 256)
  assert.deepEqual(options.messages, [{ role: 'user', content: [{ type: 'text', text: '生成函数摘要' }] }])
})

test('gateway streams deltas and the final usage as SSE', async t => {
  const { url } = await gateway(t, [
    { type: 'reasoning-delta', text: '思考' },
    { type: 'text-delta', text: '结果' },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(completionBody({ stream: true })),
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /"reasoning_content":"思考"/u)
  assert.match(text, /"content":"结果"/u)
  assert.match(text, /"finish_reason":"length"/u)
  assert.match(text, /"total_tokens":2/u)
  assert.match(text, /data: \[DONE\]/u)
})

test('gateway lists models across providers', async t => {
  const { url } = await gateway(t, [])
  const response = await fetch(`${url}/v1/models`, { headers: { authorization: `Bearer ${TOKEN}` } })
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.deepEqual(payload.data.map(item => [item.id, item.owned_by]), [['model-a', 'provider-a']])
})

test('summary tools register and require a DSH Session', async () => {
  const registry = new Map()
  const ctx = { tools: { register(tool) { registry.set(tool.name, tool) } } }
  registerTools(ctx, { sidecar: {}, config: {}, defaultModel: '' })
  assert.deepEqual([...registry.keys()].sort(), [
    'summary_apply', 'summary_generate', 'summary_inspect', 'summary_preview', 'summary_status', 'summary_stop',
  ])
  const signal = new AbortController().signal
  await assert.rejects(registry.get('summary_generate').execute({ path: 'sample.cpp', modes: ['function'] }, { signal }), /DSH Session/u)
  await assert.rejects(registry.get('summary_apply').execute({ job_id: 'a'.repeat(32), candidate_sha256: 'b'.repeat(64) }, { signal }), /DSH Session/u)
})

test('summary plugin owns its page and entry while the workbench hosts the task shell', async () => {
  const { slots: summary, entries } = await clientSlots('../gme-summary/client.js')
  const pages = summary.filter(slot => slot.options.name === 'main')
  assert.equal(pages.length, 1)
  assert.equal(pages[0].options.key, 'gme-summary')
  assert.equal(summary.filter(slot => slot.options.name === 'sidebar.panellist').length, 0)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].panelKey, 'gme-summary')
  assert.equal(entries[0].capability, 'summary-generation')
  assert.equal(typeof entries[0].listTasks, 'function')
  const rows = summary.filter(slot => slot.options.name === 'tool.call.toolview')
  assert.deepEqual(rows.map(slot => slot.options.key).sort(), TOOL_NAMES.slice().sort())

  const { slots: workbench } = await clientSlots('../gme-workbench/shell.js')
  assert.deepEqual(workbench.filter(slot => slot.options.name === 'main').map(slot => slot.options.key), ['gme-tasks'])
  assert.deepEqual(workbench.filter(slot => slot.options.name === 'sidebar.panellist').map(slot => slot.options.id), ['gme-tasks'])
  assert.equal(workbench.some(slot => slot.options.key === 'gme-summary'), false)
})
