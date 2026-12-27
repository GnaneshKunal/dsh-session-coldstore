/**
 * Host API tests: config persistence and status normalization for workspace
 * ignores. Uses a temp cold root only and never touches a real session.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import os from 'node:os'
import path from 'node:path'
import { apply, assertMovableStorage } from '../lib/index.js'

let passed = 0
const failures = []

async function test(label, fn) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failures.push(`${label}: ${error.message}`)
  }
}

/**
 * Mirrors Cordis: reading a service off `ctx` throws unless it was injected,
 * and `ctx.get()` returns undefined for a service that is not mounted. A stub
 * that hands services over directly is how the ignored-pins bug passed here.
 */
function fakeContext(services = {}) {
  const cleanups = []
  let handler
  const tools = new Map()
  const child = {
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return { dispose() {} } },
    on: () => () => {},
    agents: { list: () => [] },
    tools: { register: (tool) => { services.onRegister?.(tool); tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    webServer: { register: (definition) => { handler = definition.handler; return () => {} } },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return {} },
    inject: (_deps, fn) => { fn(child); return { dispose() {} } },
    get: (name) => services[name],
  }
  const strict = new Proxy(ctx, {
    get(target, name) {
      if (name in target || typeof name === 'symbol') return target[name]
      throw new Error(`cannot get property "${String(name)}" without inject`)
    },
  })
  return {
    ctx: strict,
    tools,
    handler: () => handler,
    async dispose() {
      for (const cleanup of cleanups.reverse()) await cleanup?.()
    },
  }
}

const READY = {
  agents: { list: () => [] },
  workspaceRegistry: { pinnedSessionIds: [], archivedSessionIds: [] },
  sessionPersistence: { capabilities: () => ({ delete: true }), reserveDeletion: async () => ({ release: async () => {} }), stat: async () => ({}) },
}

async function fixture(services = READY) {
  const coldRoot = await mkdtemp(path.join(tmpdir(), 'coldstore-host-'))
  const fake = fakeContext(services)
  apply(fake.ctx, { coldRoot, dryRun: true, indexCold: false, sweepOnBoot: false, sweepIntervalMinutes: 0 })
  const handler = fake.handler()
  assert.ok(handler, 'host route did not register')

  async function call(method, route, body) {
    const raw = body === undefined ? '' : JSON.stringify(body)
    const req = {
      method,
      url: '/session-coldstore/api' + route,
      async *[Symbol.asyncIterator]() { if (raw) yield Buffer.from(raw) },
    }
    let status
    let payload
    const res = {
      writeHead(value) { status = value },
      end(value) { payload = JSON.parse(value) },
    }
    await handler(req, res)
    return { status, body: payload }
  }

  let status
  for (let attempt = 0; attempt < 100; attempt += 1) {
    status = await call('GET', '/status')
    if (status.status === 200) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(status?.status, 200, 'host did not finish booting')
  return { coldRoot, call, tools: fake.tools, dispose: fake.dispose }
}

await test('/config stores normalized workspace ignores and /status returns them', async () => {
  const f = await fixture()
  try {
    assert.deepEqual((await f.call('GET', '/status')).body.ignoredWorkspaces, [])
    const saved = await f.call('POST', '/config', { ignoredWorkspaces: [f.coldRoot + '/', '~/project', ''] })
    assert.equal(saved.status, 200)
    const expected = [f.coldRoot, path.join(os.homedir(), 'project')]
    const disk = JSON.parse(await readFile(path.join(f.coldRoot, 'config.json'), 'utf8'))
    assert.deepEqual(disk.ignoredWorkspaces, expected)
    assert.deepEqual((await f.call('GET', '/status')).body.ignoredWorkspaces, expected)
  } finally {
    await f.dispose()
  }
})

await test('/config rejects relative or non-array workspaces without changing stored values', async () => {
  const f = await fixture()
  try {
    const accepted = await f.call('POST', '/config', { ignoredWorkspaces: ['/tmp/keep-this'] })
    assert.equal(accepted.status, 200)
    assert.equal((await f.call('POST', '/config', { ignoredWorkspaces: ['relative/path'] })).status, 400)
    assert.equal((await f.call('POST', '/config', { ignoredWorkspaces: 'not-an-array' })).status, 400)
    assert.deepEqual((await f.call('GET', '/status')).body.ignoredWorkspaces, ['/tmp/keep-this'])
  } finally {
    await f.dispose()
  }
})

await test('/config merges workspace ignores with existing policy fields', async () => {
  const f = await fixture()
  try {
    assert.equal((await f.call('POST', '/config', { ignoredWorkspaces: ['/tmp/one'] })).status, 200)
    assert.equal((await f.call('POST', '/config', { dryRun: false })).status, 200)
    const status = (await f.call('GET', '/status')).body
    assert.equal(status.dryRun, false)
    assert.deepEqual(status.ignoredWorkspaces, ['/tmp/one'])
  } finally {
    await f.dispose()
  }
})

await test('/status normalizes workspace ignores written by hand to config.json', async () => {
  const f = await fixture()
  try {
    await writeFile(path.join(f.coldRoot, 'config.json'), JSON.stringify({ ignoredWorkspaces: ['/tmp/a/', '/tmp/a'] }))
    assert.deepEqual((await f.call('GET', '/status')).body.ignoredWorkspaces, ['/tmp/a'])
  } finally {
    await f.dispose()
  }
})

await test('a sweep refuses when pins, live agents or storage cannot be read', async () => {
  for (const [missing, message] of [
    ['workspaceRegistry', /pinned sessions cannot be read/],
    ['agents', /live sessions cannot be read/],
    ['sessionPersistence', /storage is not ready/],
  ]) {
    const f = await fixture({ ...READY, [missing]: undefined })
    try {
      const staged = await f.call('POST', '/sweep')
      assert.equal(staged.status, 500, missing)
      assert.match(staged.body.error, message)
    } finally {
      await f.dispose()
    }
  }
})

await test('an unreadable pin list only matters while pins are protected', async () => {
  const f = await fixture({ ...READY, workspaceRegistry: undefined })
  try {
    await f.call('POST', '/config', { keepPinned: false })
    assert.equal((await f.call('GET', '/plan?days=100000')).status, 200)
  } finally {
    await f.dispose()
  }
})

await test('storage that is not JSONL directories is refused', async () => {
  assert.throws(() => assertMovableStorage({ capabilities: () => ({ delete: false }) }), /not supported/)
  assert.doesNotThrow(() => assertMovableStorage({ capabilities: () => ({ delete: true }) }))
  const root = await mkdtemp(path.join(tmpdir(), 'coldstore-storage-'))
  assert.doesNotThrow(() => assertMovableStorage({}, root))
  await mkdir(path.join(root, '.segments'))
  await writeFile(path.join(root, '.segments', 'sessions.sqlite'), '')
  assert.throws(() => assertMovableStorage({}, root), /not supported/)
})

await test('a refused tool registration leaves the plugin usable', async () => {
  const f = await fixture({ ...READY, onRegister: (tool) => { if (tool.name === 'coldstore_read') throw new Error('name taken') } })
  try {
    assert.equal((await f.call('POST', '/config', { agentSearch: true })).status, 200)
    assert.equal((await f.call('GET', '/status')).status, 200)
    assert.equal(f.tools.size, 0, 'a partial registration must be undone')
    assert.equal((await f.call('POST', '/config', { agentSearch: false })).status, 200)
  } finally {
    await f.dispose()
  }
})

await test('agent tools exist only while agentSearch is on', async () => {
  const f = await fixture()
  try {
    assert.equal(f.tools.size, 0)
    await f.call('POST', '/config', { agentSearch: true })
    assert.deepEqual([...f.tools.keys()], ['coldstore_search', 'coldstore_read'])
    await f.call('POST', '/config', { agentSearch: false })
    assert.equal(f.tools.size, 0)
  } finally {
    await f.dispose()
  }
})

if (failures.length) {
  console.error(failures.map((failure) => `FAIL ${failure}`).join('\n'))
  process.exit(1)
}
console.log(`PASS ${passed}`)
