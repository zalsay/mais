import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const code = await readFile(new URL('./client.js', import.meta.url), 'utf8')
const sessionId = 'session-11111111-1111-4111-8111-111111111111'
const route = '/mais-dsh/fixture-alpha-route/'
const ready = { phase: 'ready', byId: { [sessionId]: {} } }

function fixture(pathname, fetchImpl = async () => ({ ok: true, json: async () => ({ sessionId }) })) {
  let wrapped, render, state = null, cleanup, snapshot = { phase: 'pending', byId: {} }, serviceSnapshot = 'en'
  const opened = [], requests = [], registrations = []
  const app = { window: {
    location: { pathname }, __ModuleLoader__: { load: value => { wrapped = value } },
    fetch: (...args) => { requests.push(args); return fetchImpl(...args) },
  }, AbortController, AbortSignal }
  vm.runInNewContext(code, app)
  const plugin = wrapped.factory(id => {
    assert.equal(id, 'react')
    return {
      useState: () => [state, value => { state = value }],
      useEffect: apply => { cleanup ??= apply() },
      useSyncExternalStore: (_subscribe, value) => value(),
      createElement: (tag, props, child) => ({ tag, props, child }),
    }
  })
  plugin.apply({
    sessions: { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } },
    uiWorkspace: { openSession: id => opened.push(id) },
    locale: { bind: () => key => key, register: () => () => {}, getSnapshot: () => serviceSnapshot, subscribe: () => () => {} },
    effect: effect => effect(),
    slots: {
      inject: (_slot, callback) => callback(),
      register: (options, component) => { registrations.push(options); render = component; return () => {} },
    },
  })
  return { opened, requests, registrations, setSnapshot: next => { snapshot = next }, render: (wide = true) => render?.({ wide }), dispose: () => cleanup?.() }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

test('ignores an ordinary DSH Web path and does not request Mais metadata', () => {
  const harness = fixture('/dsh/')
  assert.equal(harness.render(), undefined)
  assert.deepEqual(harness.requests, [])
})

test('renders a branded action and opens the existing session only after native catalog membership', async () => {
  const harness = fixture(route)
  assert.equal(harness.registrations[0].name, 'sidebar.footer.action')
  assert.equal(harness.render().props.disabled, true)
  await tick()
  const [url, request] = harness.requests[0]
  assert.equal(url, '/api/mais-bot/native-web/session?routeId=fixture-alpha-route')
  assert.equal(request.credentials, 'same-origin')
  assert.equal(request.redirect, 'error')
  harness.render().props.onClick()
  assert.deepEqual(harness.opened, [])
  harness.setSnapshot(ready)
  const action = harness.render(false)
  assert.equal(action.child, 'M')
  assert.equal(action.props.disabled, false)
  assert.deepEqual(harness.opened, [])
  action.props.onClick()
  assert.deepEqual(harness.opened, [sessionId])
  harness.setSnapshot({ phase: 'ready', byId: {} })
  action.props.onClick()
  assert.deepEqual(harness.opened, [sessionId])
  harness.dispose()
})

test('fails closed on authorization errors and cancels the request when unmounted', async () => {
  const denied = fixture(route, async () => ({ ok: false }))
  denied.setSnapshot(ready)
  denied.render()
  await tick()
  assert.equal(denied.render().props.disabled, true)
  denied.dispose()
  assert.equal(denied.requests[0][1].signal.aborted, true)
  assert.deepEqual(denied.opened, [])
})
