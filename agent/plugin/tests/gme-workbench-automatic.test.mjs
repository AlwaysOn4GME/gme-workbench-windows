import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { apply, readAutomaticTask } from '../gme-workbench/index.js'

const id = 'c0671737-bb88-46fb-ae36-99076a535591'
const native = '7ad2062b-2f13-4201-9fd6-29721881e90d'
const baseSha = 'a'.repeat(40)
const url = 'http://localhost/api/gme-automatic-task'
const request = (query = '', method = 'GET') => new Request(`${url}${query}`, { method })

test('the exact automatic task route reports availability without requiring Feishu', async () => {
  const dependencies = new Map()
  let route
  apply({ connection: { fetch: { register(value) { if (value.path === '/api/gme-automatic-task') route = value } } }, effect(setup) { setup() },
    inject([key], setup) { dependencies.set(key, setup) },
  })
  assert.equal(route.path, '/api/gme-automatic-task')
  assert.deepEqual(route.methods, ['GET'])
  assert.equal(route.requestBody, 'buffered')
  assert.deepEqual(await (await route.fetch(request())).json(), { ok: true, available: false })

  let dispose
  dependencies.get('gmeAutomatic')({ gmeAutomatic: { view: () => undefined }, effect(setup) { dispose = setup() } })
  assert.deepEqual(await (await route.fetch(request())).json(), { ok: true, available: true })
  assert.equal((await route.fetch(request(`?id=${id}`))).status, 404)
  dispose()
  assert.deepEqual(await (await route.fetch(request())).json(), { ok: true, available: false })
})

test('automatic task lookup validates the identifier and exposes only the selected task', async () => {
  let lookups = 0
  let state = 'queued'
  const automatic = { view(key) {
    lookups++
    assert.equal(key, id)
    return { id, baseSha, state, taskType: 'summary-generation', owner: 'owner-secret', requestKey: 'event-secret',
      error: 'private diagnostic', scope: { module: 'base', paths: ['module/base/src/gme_math.cpp'], goal: 'private message' },
      ...(state === 'succeeded' ? { taskId: native, link: `/gme-summary/workflow/?task=${native}` } : {}),
    }
  } }
  assert.equal(readAutomaticTask(request(`?id=${id}`, 'POST'), automatic).status, 405)
  for (const query of ['?id=any', '?id=', '?owner=wrong', `?id=${id}&id=${id}`]) {
    assert.equal(readAutomaticTask(request(query), automatic).status, 400)
  }
  assert.equal(lookups, 0)

  let response = readAutomaticTask(request(`?id=${id.toUpperCase()}`), automatic)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual((await response.json()).task, { id, baseSha, taskType: 'summary-generation', state, module: 'base', fileCount: 1 })
  state = 'succeeded'
  response = readAutomaticTask(request(`?id=${id}`), automatic)
  assert.deepEqual((await response.json()).task, { id, baseSha, taskType: 'summary-generation', state, module: 'base', fileCount: 1,
    taskId: native, link: `/gme-summary/workflow/?task=${native}` })
})

test('automatic task lookup preserves terminal states but only allows known native result links', async () => {
  const row = { id, baseSha, taskType: 'clone-detection', state: 'interrupted', taskId: native, link: '//external.example/redirect' }
  const automatic = { view: () => row }
  const query = request(`?id=${id}`)
  let result = await readAutomaticTask(query, automatic).json()
  assert.deepEqual(result.task, { id, baseSha, taskType: 'clone-detection', state: 'interrupted', taskId: native })
  row.state = 'timed_out'
  row.link = `/api/gme-task?id=${native}&file=private.txt`
  result = await readAutomaticTask(query, automatic).json()
  assert.equal(result.task.link, undefined)
  assert.equal(result.task.state, 'timed_out')
  row.state = 'deleted'
  row.link = `/api/gme-task?id=${native}&file=clone-report.md`
  result = await readAutomaticTask(query, automatic).json()
  assert.deepEqual(result.task, { id, baseSha, taskType: 'clone-detection', state: 'deleted' })
})

test('Feishu diagnostics are limited to connection, counts and timestamps', async () => {
  const automatic = { view: () => ({ id, baseSha, taskType: 'test-generation', state: 'running', taskId: native,
    link: `/gme-test-agent/?task=${native}` }) }
  const alwaysOn = { diagnostics: () => ({ connected: false, pendingInbox: 2, pendingOutbox: 0,
    failedOutbox: 1, oldestPendingAt: 1234, lastEventAt: 1500, lastProgressAt: 2500, appSecret: 'secret',
    lastMessage: 'private message', error: 'network internal details' }) }
  const result = await readAutomaticTask(request(`?id=${id}`), automatic, alwaysOn).json()
  assert.equal(result.task.link, `/gme-test-agent/?task=${native}`)
  assert.deepEqual(result.diagnostics, { connected: false, pendingInbox: 2, pendingOutbox: 0,
    failedOutbox: 1, oldestPendingAt: 1234, lastEventAt: 1500, lastProgressAt: 2500 })
  const healthFailure = { diagnostics() { throw new Error('secret diagnostic') } }
  const available = await readAutomaticTask(request(`?id=${id}`), automatic, healthFailure).json()
  assert.equal(available.task.id, id)
  assert.equal(available.diagnostics, undefined)
})

function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.props.children) {
    const found = find(child, predicate)
    if (found) return found
  }
}

test('workbench looks up queued jobs and later opens the native task behind the same ID', async () => {
  let loadPlugin, slot, pages, hooks = [], cursor = 0, attachedEffects = []
  const selected = [], requests = [], timers = new Map()
  const row = { id, taskType: 'summary-generation', state: 'queued', baseSha }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      return [hooks[index], value => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value }]
    },
    useEffect(setup, deps) {
      const index = cursor++
      const previous = hooks[index]
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        attachedEffects.push(() => {
          previous?.cleanup?.()
          hooks[index] = { deps, cleanup: setup() }
        })
      }
    },
    useSyncExternalStore: (_subscribe, read) => read(),
    useMemo: factory => factory(),
  }
  runInNewContext(await readFile(new URL('../gme-workbench/shell.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load(value) { loadPlugin = value } } },
    document: { createElement() { return { dataset: {}, remove() {} } }, head: { append() {} } },
    AbortController,
    fetch(path) {
      requests.push(path)
      return Promise.resolve(readAutomaticTask(new Request(`http://localhost${path}`), { view: () => row }))
    },
    setTimeout(callback) { const key = Symbol(); timers.set(key, callback); return key },
    clearTimeout: key => timers.delete(key),
  })
  loadPlugin.factory(name => name === 'react' ? React : { Button: 'Button' }).apply({
    provide(_name, value) { pages = value }, effect(setup) { setup() },
    slots: { inject(name, register) { if (name === 'main') slot = register() }, register(options, component) { return { options, component } } },
    layout: { selectPanel(key) { selected.push(key) } },
  })
  pages.registerEntry({ id: 'gme-summary', capability: 'summary-generation', panelKey: 'gme-summary', title: '摘要生成', listTasks() {} })
  const surface = slot.component(slot.options.inject())
  const lookup = find(surface, item => item.type?.name === 'AutomaticTaskLookup')
  assert.ok(lookup)
  hooks = []; attachedEffects = []
  function render() {
    cursor = 0
    const node = lookup.type(lookup.props)
    for (const effect of attachedEffects.splice(0)) effect()
    return node
  }
  const flush = () => new Promise(resolve => setImmediate(resolve))
  render().props.onToggle({ currentTarget: { open: true } })
  render()
  await flush()
  find(render(), node => node.type === 'input').props.onChange({ target: { value: id } })
  find(render(), node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  render()
  await flush()

  assert.equal(requests.at(-1), `/api/gme-automatic-task?id=${id}`)
  assert.ok(find(render(), node => node.type === 'p' && node.props.children.includes(' · 排队中')))
  assert.equal(find(render(), node => node.props.children.includes('打开插件任务')), undefined)

  Object.assign(row, { state: 'succeeded', taskId: native, link: `/gme-summary/workflow/?task=${native}` })
  const [[timer, update]] = timers
  timers.delete(timer)
  await update()
  find(render(), node => node.props.children.includes('打开插件任务')).props.onClick()
  assert.deepEqual(selected, ['gme-summary'])
  assert.equal(pages.entrySelection().taskId, native)
})
