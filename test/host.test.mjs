/**
 * Host API tests: config persistence and status normalization for workspace
 * ignores. Uses a temp cold root only and never touches a real session.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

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

function fakeContext() {
  const cleanups = []
  let handler
  const child = {
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return { dispose() {} } },
    on: () => () => {},
    agents: { list: () => [] },
    webServer: { register: (definition) => { handler = definition.handler; return () => {} } },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return {} },
    inject: (_deps, fn) => { fn(child); return { dispose() {} } },
    workspaceRegistry: { pinnedSessionIds: [] },
  }
  return {
    ctx,
    handler: () => handler,
    async dispose() {
      for (const cleanup of cleanups.reverse()) await cleanup?.()
    },
  }
}

async function fixture() {
  const coldRoot = await mkdtemp(path.join(tmpdir(), 'coldstore-host-'))
  const fake = fakeContext()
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
  return { coldRoot, call, dispose: fake.dispose }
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

if (failures.length) {
  console.error(failures.map((failure) => `FAIL ${failure}`).join('\n'))
  process.exit(1)
}
console.log(`PASS ${passed}`)
