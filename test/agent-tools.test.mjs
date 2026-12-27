/** Agent tools: workspace confinement, paging and input checks. */
import assert from 'node:assert/strict'
import ColdIndex from '../lib/index-engine.js'
import { createAgentTools } from '../lib/agent-tools.js'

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

const index = await new ColdIndex({ indexPath: ':memory:' }).open()
const entries = {}
async function seed(id, cwd, text) {
  entries[id] = { id, cwd, title: `Title ${id}`, lastPromptAt: Date.UTC(2026, 0, 2) }
  await index.add(entries[id], text)
}
await seed('session-mine', '/work/a', `the zebra migration ${'x'.repeat(13_000)} tail`)
await seed('session-other', '/work/b', 'the zebra secret')
await seed('session-child', '/work/a/sub', 'the zebra subdirectory')

const engine = { index, manifest: { entries }, textOf: async (id) => (await index.get(id)).doc }
const [search, read] = createAgentTools(() => engine)
const from = (cwd) => ({ agent: { session: { header: { cwd } } } })

await test('search returns only the exact workspace of the caller', async () => {
  const text = await search.execute({ query: 'zebra' }, from('/work/a'))
  assert.match(text, /session-mine/)
  assert.doesNotMatch(text, /session-other|session-child|secret/)
  assert.match(text, /^1 of 1 /, 'the total must not reveal other workspaces')
})

await test('search ignores an attempt to widen the scope', async () => {
  const text = await search.execute({ query: 'zebra', cwd: '/work/b' }, from('/work/a'))
  assert.doesNotMatch(text, /session-other/)
})

await test('read treats a foreign session like a missing one', async () => {
  const foreign = await read.execute({ session_id: 'session-other' }, from('/work/a')).catch((e) => e.message)
  const missing = await read.execute({ session_id: 'session-nope' }, from('/work/a')).catch((e) => e.message)
  assert.equal(foreign.replace('session-other', 'X'), missing.replace('session-nope', 'X'))
})

await test('read pages through a long session', async () => {
  const first = await read.execute({ session_id: 'session-mine' }, from('/work/a'))
  const next = Number(/Continue with offset (\d+)/.exec(first)[1])
  const second = await read.execute({ session_id: 'mine', offset: next }, from('/work/a'))
  assert.match(second, /tail$/)
  assert.doesNotMatch(second, /Continue with offset/)
})

await test('a caller without a working directory is refused', async () => {
  await assert.rejects(search.execute({ query: 'zebra' }, {}), /working directory/)
  await assert.rejects(read.execute({ session_id: 'session-mine' }, from('')), /working directory/)
})

await test('bad input is rejected', async () => {
  await assert.rejects(search.execute({ query: ' "* ' }, from('/work/a')), /at least one word/)
  await assert.rejects(search.execute({ query: 'zebra', limit: 0 }, from('/work/a')), /whole number/)
  await assert.rejects(read.execute({ session_id: 'session-mine', offset: -1 }, from('/work/a')), /whole number/)
})

await index.close()
if (failures.length) {
  console.error(failures.map((failure) => `FAIL ${failure}`).join('\n'))
  process.exit(1)
}
console.log(`PASS ${passed}`)
