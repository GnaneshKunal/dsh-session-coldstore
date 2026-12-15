/**
 * Render harness for the Coldstore Settings page.
 *
 * `node --check` cannot see an unbound identifier — the module only throws
 * when the component actually runs, and a throwing slot entry blanks the page.
 * This executes the real factory against a stubbed React and renders the
 * component for several `/status` shapes, so a missing binding fails here
 * instead of in the browser.
 *
 * `node test/client-render.test.mjs` -> `PASS n` and exit 0.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

// Handlers reach the network through `fetch`; give them a benign stub.
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
const source = readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8')

let passed = 0
const failures = []
let setterCalls = []

async function test(label, fn) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failures.push(`${label}: ${error.message}`)
  }
}

/**
 * Minimal React stub. `useState` seeds its FIRST call with `seed`, because the
 * component's first hook is its `/status` snapshot and effects are inert here.
 */
/** 1-based index of the `useState` call that declares `name`. */
function hookIndex(name) {
  const at = source.indexOf(`const [${name}, set`)
  if (at < 0) return -1
  return (source.slice(0, at).match(/useState\(/g) || []).length + 1
}

function stubReact(seeds) {
  const element = (type, props, ...children) => ({ type, props: props || {}, children })
  let calls = 0
  return {
    createElement: element,
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial }),
    useState: (initial) => {
      calls += 1
      const index = calls
      const seeded = seeds && Object.prototype.hasOwnProperty.call(seeds, calls)
      return [seeded ? seeds[calls] : initial, (next) => {
        setterCalls.push({ index, next })
      }]
    },
  }
}

/** Minimal DOM stub for the plugin's stylesheet-injection effect. */
function stubDocument() {
  return {
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({ dataset: {}, textContent: '', remove: () => {} }),
  }
}

/** Load the factory and return the registered slot entry. */
function loadEntry(seeds) {
  setterCalls = []
  let entry
  const loader = {
    load: ({ factory }) => {
      entry = factory((name) => {
        if (name === 'react') return stubReact(seeds)
        throw new Error(`unexpected require: ${name}`)
      })
    },
  }
  const fn = new Function('window', 'document', 'module', 'exports', source)
  fn({ __ModuleLoader__: loader }, stubDocument(), { exports: {} }, {})
  assert.ok(entry, 'factory did not register')
  return entry
}

/** Mount the plugin and capture the component registered into settings.section. */
function mount(seeds) {
  const entry = loadEntry(seeds)
  let component
  const ctx = {
    effect: (fn) => fn(),
    on: () => () => {},
    locale: {
      register: () => () => {},
      bind: () => (key, vars) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (_options, Component) => {
        component = Component
        return () => {}
      },
    },
  }
  entry.apply(ctx)
  assert.ok(component, 'no component registered into settings.section')
  return component
}

/** Render with seeded hook state, named by the `const [name, set...` in client.js. */
function render(status, batch, extra = {}) {
  const seeds = {}
  if (status !== undefined) seeds[hookIndex('status')] = status
  if (batch !== undefined) seeds[hookIndex('batch')] = batch
  for (const [name, value] of Object.entries(extra)) {
    const index = hookIndex(name)
    assert.ok(index > 0, 'no useState declaration for ' + name)
    seeds[index] = value
  }
  const Component = mount(seeds)
  return Component({ t, close: () => {} })
}

const t = (key, vars) => (vars ? `${key}${JSON.stringify(vars)}` : key)

const shapes = {
  'no status yet': null,
  'dry run with a staged batch': {
    retainDays: 7,
    dryRun: true,
    retainDraft: 7,
    live: { count: 1204, bytes: 537477131 },
    cold: { count: 0, bytes: 0 },
    stars: 0,
    index: { rows: 0 },
    lastSweep: 1793540596000,
    batch: { id: 'b1', createdAt: 1793540880170, count: 683, bytes: 333706751 },
    keepPinned: true,
    keepStarred: true,
    keepUnread: true,
    minIdleMs: 3600000,
  },
  'live mode, empty cold tier': {
    retainDays: 3,
    dryRun: false,
    live: { count: 520, bytes: 200000000 },
    cold: { count: 0, bytes: 0 },
    lastSweep: null,
    batch: null,
    keepPinned: true,
    keepStarred: false,
    keepUnread: true,
    minIdleMs: 0,
  },
  'garbage fields': {
    dryRun: 'nope',
    live: null,
    cold: 'x',
    lastSweep: 'not-a-number',
    batch: {},
    retainDays: null,
    minIdleMs: null,
  },
}

for (const [label, status] of Object.entries(shapes)) {
  await test(`renders without throwing: ${label}`, () => {
    const tree = render(status)
    assert.ok(tree, 'component returned nothing')
    const serialized = JSON.stringify(tree, (key, value) => (typeof value === 'function' ? '[fn]' : value))
    assert.ok(serialized.length > 100, 'render produced no markup')
  })
}

await test('the dry-run banner uses the server flag, not the draft', () => {
  const dry = render({ dryRun: true })
  assert.ok(JSON.stringify(dry).includes('dryRunOn'), 'dry-run banner missing when the server is in dry run')
  const live = render({ dryRun: false })
  assert.ok(!JSON.stringify(live).includes('cs_banner'), 'banner must not render in live mode')
})

await test('a staged batch renders a Commit control', () => {
  const tree = render(
    {
      dryRun: false,
      batch: { id: 'b2', createdAt: 1793540880170, count: 12, bytes: 1024 },
      live: { count: 10, bytes: 1 },
      cold: { count: 2, bytes: 2 },
    },
    { id: 'b2', createdAt: 1793540880170, candidates: [{ id: 's1' }], exempt: [], totals: { count: 12, bytes: 1024 } },
  )
  const json = JSON.stringify(tree, (key, value) => (typeof value === 'function' ? '[fn]' : value))
  assert.ok(json.includes('actionCommit'), 'Commit button missing from the staged bar')
  assert.ok(json.includes('cs_batch'), 'staged batch bar missing')
})

await test('the ignored-workspaces setting renders', () => {
  const tree = render({ ignoredWorkspaces: ['/tmp/ignored-workspace'] })
  const json = JSON.stringify(tree)
  assert.ok(json.includes('ignoredWorkspaces'), 'ignored-workspaces label missing')
  assert.ok(json.includes('cs_workspaceField'), 'ignored-workspaces field missing')
})

await test('the cold-session list shows five rows and offers Load more', () => {
  const all = Array.from({ length: 8 }, (_, index) => ({ id: `cold-${index}`, title: `Cold ${index}` }))
  const tree = render({ dryRun: true, cold: { count: 8, bytes: 800 } }, undefined, {
    items: all.slice(0, 5),
    total: all.length,
    offset: 5,
  })
  const rows = collectNodes(tree, (node) => node.type && node.type.name === 'SessionRow')
  assert.deepEqual(rows.map((row) => row.props.item.id), all.slice(0, 5).map((item) => item.id))
  const more = collectNodes(tree, (node) => node.type === 'button' && node.children.includes('loadMore'))
  assert.equal(more.length, 1, 'the cold-session list must offer one Load more button')
})

await test('Load more requests the next five cold sessions', async () => {
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url) => {
    requests.push(url)
    return { ok: true, status: 200, json: async () => ({ items: [{ id: 'cold-5' }], total: 8 }) }
  }
  try {
    const first = Array.from({ length: 5 }, (_, index) => ({ id: `cold-${index}`, title: `Cold ${index}` }))
    const tree = render({ dryRun: true, cold: { count: 8, bytes: 800 } }, undefined, {
      items: first,
      total: 8,
      offset: 5,
    })
    const more = collectNodes(tree, (node) => node.type === 'button' && node.children.includes('loadMore'))[0]
    more.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(requests.length, 1)
    const url = new URL(requests[0], 'http://localhost')
    assert.equal(url.pathname, '/session-coldstore/api/search')
    assert.equal(url.searchParams.get('limit'), '5')
    assert.equal(url.searchParams.get('offset'), '5')
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test('each plan preview group shows five rows and can reveal five more', () => {
  const plan = {
    busy: false,
    error: '',
    candidates: Array.from({ length: 7 }, (_, index) => ({ id: `candidate-${index}`, title: `Candidate ${index}` })),
    exempt: Array.from({ length: 8 }, (_, index) => ({ id: `exempt-${index}`, title: `Exempt ${index}`, reason: 'starred' })),
    totals: { count: 7, bytes: 700 },
  }
  const tree = render({ dryRun: true }, undefined, { plan })
  const rows = collectNodes(tree, (node) => node.type && node.type.name === 'PlanRow')
  assert.deepEqual(rows.filter((row) => row.props.onStar).map((row) => row.props.item.id),
    plan.candidates.slice(0, 5).map((item) => item.id))
  assert.deepEqual(rows.filter((row) => !row.props.onStar).map((row) => row.props.item.id),
    plan.exempt.slice(0, 5).map((item) => item.id))

  const candidateMore = collectNodes(tree, (node) => node.type === 'button' && node.props['aria-label'] === 'loadMore: planCandidates')
  const exemptMore = collectNodes(tree, (node) => node.type === 'button' && node.props['aria-label'] === 'loadMore: planExempt')
  assert.equal(candidateMore.length, 1)
  assert.equal(exemptMore.length, 1)
  const counts = collectNodes(tree, (node) => node.props && node.props.className === 'cs_groupCount')
    .map((node) => node.children.join(''))
  assert.deepEqual(counts, ['planShowing{"shown":5,"total":7}', 'planShowing{"shown":5,"total":8}'])

  candidateMore[0].props.onClick()
  const change = setterCalls.find((call) => call.index === hookIndex('planCandidateLimit'))
  assert.ok(change, 'candidate Load more did not update the candidate limit')
  assert.equal(change.next(5), 10)
})

await test('a plan group with a larger limit renders all rows without another Load more', () => {
  const plan = {
    busy: false,
    error: '',
    candidates: Array.from({ length: 7 }, (_, index) => ({ id: `candidate-${index}` })),
    exempt: Array.from({ length: 8 }, (_, index) => ({ id: `exempt-${index}`, reason: 'starred' })),
    totals: { count: 7, bytes: 700 },
  }
  const tree = render({ dryRun: true }, undefined, { plan, planCandidateLimit: 10 })
  const rows = collectNodes(tree, (node) => node.type && node.type.name === 'PlanRow')
  assert.equal(rows.filter((row) => row.props.onStar).length, 7)
  assert.equal(collectNodes(tree, (node) => node.type === 'button' && node.props['aria-label'] === 'loadMore: planCandidates').length, 0)
  assert.equal(collectNodes(tree, (node) => node.type === 'button' && node.props['aria-label'] === 'loadMore: planExempt').length, 1)
})

/** Collect every handler prop anywhere in a rendered tree. */
function collectHandlers(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectHandlers(child, out)
    return out
  }
  if (node.props) {
    for (const key of ['onChange', 'onClick', 'onStar', 'onRestore', 'onDelete', 'onPreview']) {
      if (typeof node.props[key] === 'function') out.push([key, node.props[key]])
    }
  }
  if (node.children) collectHandlers(node.children, out)
  return out
}

/** Collect rendered virtual nodes that match a predicate. */
function collectNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.children) collectNodes(node.children, predicate, out)
  if (node.props) {
    for (const value of Object.values(node.props)) {
      if (value && typeof value === 'object') collectNodes(value, predicate, out)
    }
  }
  return out
}

const interactive = render(
  {
    dryRun: false,
    retainDays: 7,
    keepPinned: true,
    keepStarred: true,
    keepUnread: true,
    ignoredWorkspaces: ['/tmp/ignored-workspace'],
    notifyOnSweep: true,
    minIdleMs: 3600000,
    live: { count: 10, bytes: 1 },
    cold: { count: 2, bytes: 2 },
    batch: { id: 'b9', createdAt: Date.now(), count: 5, bytes: 500 },
  },
  { id: 'b9', createdAt: Date.now(), candidates: [{ id: 's1' }], exempt: [], totals: { count: 5, bytes: 500 } },
)

await test('every interactive handler runs without throwing', async () => {
  const handlers = collectHandlers(interactive)
  assert.ok(handlers.length >= 5, `expected several handlers, found ${handlers.length}`)
  const broken = []
  for (const [kind, fn] of handlers) {
    try {
      await fn({ target: { value: '7' } })
    } catch (error) {
      broken.push(`${kind}: ${error.message}`)
    }
  }
  assert.deepEqual(broken, [], `handlers threw: ${broken.join('; ')}`)
})

if (failures.length) {
  console.error(`FAIL ${failures.length}`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`PASS ${passed}`)
