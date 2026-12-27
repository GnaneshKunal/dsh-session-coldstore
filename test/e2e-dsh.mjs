/**
 * End-to-end check against an installed DSH: real Cordis, JSONL persistence and
 * tool registry. Runs in a temp home and never touches a real session.
 *
 *   node test/e2e-dsh.mjs /path/to/node_modules/@deepseek-ai
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [scope, mode] = process.argv.slice(2)
if (!scope) throw new Error('usage: node test/e2e-dsh.mjs /path/to/node_modules/@deepseek-ai')

if (!mode) {
  // os.homedir() is read when lib/manifest.js loads, so the home must differ first.
  const home = await mkdtemp(path.join(tmpdir(), 'coldstore-e2e-'))
  const child = spawn(process.execPath, [process.argv[1], path.resolve(scope), 'run'], {
    stdio: 'inherit',
    env: { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: path.join(home, '.dsh') },
  })
  const [code] = await once(child, 'exit')
  process.exit(code ?? 1)
}

assert.ok(path.basename(homedir()).startsWith('coldstore-e2e-'), 'refusing to run in a real home')
const load = (name) => import(pathToFileURL(path.join(scope, name, 'lib/index.js')).href)
const { Context, Service } = await load('cordis')
const jsonl = await load('dsh-session-persistence-jsonl')
const root = path.join(homedir(), '.dsh', 'sessions')

const app = new Context()
await app.plugin(jsonl, { root })
const persistence = () => app.get('sessionPersistence')

if (mode === 'hold') {
  for (const id of process.argv.slice(4)) await persistence().open(id, 'write')
  process.send('held')
  setInterval(() => {}, 1000)
} else {
  const { apply, name } = await import('../lib/index.js')
  const { default: ToolsService, ToolsService: NamedTools } = await load('dsh-tools')

  const DAY = 86_400_000
  const old = Date.now() - 30 * DAY
  const session = async (label, id = `session-${label}`) => {
    const handle = await persistence().create({ version: 4, id, createdAt: old, cwd: '/work/a', isSeeded: false })
    await handle.append([{ type: 'session/title', seq: 0, time: old, data: { title: `Title ${label}`, messageSeqs: [], source: { kind: 'user' } } }])
    await handle.close()
    const cache = path.join(homedir(), '.dsh/storages/session_projcache/sessions')
    await mkdir(cache, { recursive: true })
    await writeFile(path.join(cache, `session-${label}.json`), JSON.stringify({ record: {
      identity: { createdAt: old, cwd: '/work/a' },
      rows: { title: { val: `Title ${label}` }, workingDirectory: { val: '/work/a' }, sessionListMetadata: { val: { lastPromptAt: old } } },
    } }))
    return id
  }
  const [idle, pinned, held] = [await session('idle'), await session('pinned'), await session('held')]
  // DSH also creates ids without the prefix; the lock must reach those too.
  const bare = await session('bare', 'bare')
  const opened = await session('opened')
  const live = []

  const provide = (key, value) => app.plugin({
    name: key,
    apply(ctx) { new (class extends Service { constructor() { super(ctx, key); Object.assign(this, value) } })() },
  })
  let handler
  await provide('agents', { list: () => live })
  await provide('workspaceRegistry', { pinnedSessionIds: [pinned], archivedSessionIds: [] })
  await provide('webServer', { register: (definition) => { handler = definition.handler; return () => {} } })
  await provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 })
  await app.plugin(ToolsService ?? NamedTools)
  const native = await load('dsh-tool-registry-native')
  await app.plugin(native.default ?? native)
  await app.plugin({ name, apply }, { dryRun: false, sweepOnBoot: false, sweepIntervalMinutes: 0, agentSearch: true })

  const call = async (method, route, body) => {
    let status
    let payload
    await handler({
      method,
      url: `/session-coldstore/api${route}`,
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)) },
    }, { writeHead: (value) => { status = value }, end: (value) => { payload = JSON.parse(value) } })
    return { status, body: payload }
  }
  while ((await call('GET', '/status')).status !== 200) await new Promise((resolve) => setTimeout(resolve, 20))

  const holder = spawn(process.execPath, [process.argv[1], scope, 'hold', held, bare], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  try {
    await Promise.race([
      once(holder, 'message'),
      once(holder, 'exit').then(() => { throw new Error('the lock-holding process died') }),
    ])
    const staged = await call('POST', '/sweep')
    assert.equal(staged.status, 200, JSON.stringify(staged.body))
    assert.deepEqual(staged.body.exempt.map((e) => [e.id, e.reason]), [[pinned, 'pinned']])
    // Opened after staging, with no write handle yet: only liveness can tell.
    live.push({ id: opened })
    const committed = await call('POST', '/commit', { batchId: staged.body.id })
    assert.deepEqual(committed.body.moved?.map((e) => e.id), [idle], JSON.stringify(committed.body))
    assert.deepEqual(Object.fromEntries(committed.body.skipped.map((e) => [e.id, e.reason])), {
      [held]: 'locked', 'session-bare': 'locked', [opened]: 'live',
    })
  } finally {
    holder.kill()
  }
  console.log('ok pinned kept, locked skipped, idle frozen')

  const ids = async () => (await persistence().list()).map((s) => (s.meta ?? s.header).id).sort()
  assert.deepEqual(await ids(), [bare, held, opened, pinned].sort())
  assert.equal(await persistence().stat(idle), undefined)
  assert.ok(existsSync(path.join(homedir(), '.dsh/coldstore/sessions', idle)))

  const tool = app.get('tools').get('coldstore_search')
  assert.ok(tool, 'the real registry must accept the tool')
  const exec = (cwd) => ({ agent: { session: { header: { cwd } } } })
  assert.match(await tool.execute({ query: 'idle' }, exec('/work/a')), new RegExp(idle))
  assert.match(await tool.execute({ query: 'idle' }, exec('/work/b')), /No cold session/)
  console.log('ok agent search works and stays in its workspace')

  assert.deepEqual((await call('POST', '/restore', { ids: [idle] })).body, { restored: [idle], failed: [] })
  assert.deepEqual(await ids(), [bare, held, idle, opened, pinned].sort())
  const reopened = await persistence().open(idle, 'write')
  await reopened.close()
  console.log('ok restored session reopens for writing')
  console.log('PASS 3')
  process.exit(0)
}
