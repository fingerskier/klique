import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  existsSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import Database from 'libsql'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { open, parseGitRemote, rootName } from '../graph.js'
import { infer } from '../infer.js'
import { scan, watch, writer } from '../watch.js'
import { sync } from '../sync.js'
import { install, uninstall } from '../install.js'
import { serveUi } from '../ui.js'

delete process.env.TURSO_DATABASE_URL
function setup(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'klique-'))
  const base = join(tmp, 'repo')
  const a = open(join(tmp, 'a')),
    b = open(join(tmp, 'b'))
  mkdirSync(base)
  a.add(base)
  const root = a.status().roots[0]
  const put = (name, data) => {
    mkdirSync(join(base, name, '..'), { recursive: true })
    writeFileSync(join(base, name), data)
  }
  t.after(() => {
    a.db.close()
    b.db.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  return {
    a,
    b,
    base,
    put,
    root,
    url: 'file:' + join(tmp, 'hub.db'),
    id: 'file:' + root.id + '/',
  }
}

test('hidden, ignored, binary and generated files, links, incremental edges and deletes', async (t) => {
  const { a, base, put, root, id } = setup(t)
  put('.git/HEAD', 'ref: refs/heads/main')
  put('.git/refs/heads/main', 'a'.repeat(40))
  put('.gitignore', 'node_modules/')
  put(
    'node_modules/foo/package.json',
    '{"name":"foo","dependencies":{"bar":"1"}}',
  )
  put('dist/app.js', 'import "foo"; import "../lib";')
  put('lib.ts', 'export class Bike {}')
  put('guide.md', '# Bikes\n[lib](lib.ts)')
  put('bin', Buffer.from([0, 1, 2]))
  put('.env', 'DO_NOT_INDEX')
  if (process.platform !== 'win32') symlinkSync(base, join(base, 'recursive'))
  await scan(a, root)
  assert.equal(a.status().roots[0].files, process.platform === 'win32' ? 9 : 10)
  assert.equal(a.neighbors('package:foo').length, 2)
  assert.equal(a.neighbors('package:bar')[0].rel, 'depends')
  assert.equal(a.neighbors(id + '.git/refs/heads/main').length, 3)
  assert.equal(a.neighbors(id + 'lib.ts').length, 5)
  assert.equal(a.snapshot(id + 'bin').kind, 'binary')
  assert.equal(a.snapshot(id + '.env').vector, null)
  a.run('delete from pending')
  await scan(a, root)
  assert.equal(a.status().pending, 0)
  put('lib.ts', 'export class Car {}')
  rmSync(join(base, 'dist'), { recursive: true })
  await scan(a, root)
  assert.equal(a.neighbors('symbol:' + root.id + '/lib.ts#Bike').length, 0)
  assert.equal(a.neighbors('package:foo').length, 1)
  assert.equal(a.status().pending, 2)
})

test('two independent writers, snapshot replacement, vector roundtrip, tombstones, no echo', async (t) => {
  const { a, b, root, base, put, url, id } = setup(t)
  b.add(base)
  const peer = b.status().roots[0]
  for (let i = 0; i < 35; i++) put(i + '.txt', 'hello world ' + i)
  await scan(a, root)
  await scan(b, peer)
  const drain = async (g) => {
    while (await sync(g, url)) {}
  }
  await drain(a)
  await drain(b)
  await drain(a)
  assert.deepEqual(await a.search('hello'), await b.search('hello'))
  assert.equal(b.snapshot(id + '0.txt').vector, a.snapshot(id + '0.txt').vector)
  put('0.txt', 'something different')
  rmSync(join(base, '1.txt'))
  await scan(a, root)
  await drain(a)
  await drain(b)
  assert.equal(b.snapshot(id + '1.txt'), null)
  assert.deepEqual(a.snapshot(id + '0.txt'), b.snapshot(id + '0.txt'))
  assert.equal(b.status().pending, 0)
  assert.equal(b.rows('select count(*) n from files')[0].n, 69)
})

test('watch handles edits and deletes and rejects a second writer', async (t) => {
  const { a, base, put, id } = setup(t)
  const c = new AbortController()
  const running = writer(a, () => watch(a, c.signal))
  async function until(fn) {
    for (let i = 0; i < 80; i++) {
      if (fn()) return
      await sleep(100)
    }
    assert.fail('watch timed out')
  }
  try {
    await until(() => a.get('watcher')?.startsWith('idle'))
    await assert.rejects(
      writer(a, () => {}),
      /busy/,
    )
    await sleep(250)
    put('foo.ts', 'export class Wheel {}')
    await until(() => a.snapshot(id + 'foo.ts'))
    put('foo.ts', 'export class Truck {}')
    await until(() =>
      a.snapshot(id + 'foo.ts')?.edges.some((e) => e[1].endsWith('#Truck')),
    )
    rmSync(join(base, 'foo.ts'))
    await until(() => !a.snapshot(id + 'foo.ts'))
  } finally {
    c.abort()
    await running
  }
})

test('stdio MCP handshake and queries against an open database', async (t) => {
  const { a, put, root, id } = setup(t)
  put('thing.md', '# Bicycle')
  await scan(a, root)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve('cli.js'), 'mcp'],
      env: { KLIQUE_HOME: a.home },
    }),
  )
  try {
    assert.equal((await client.listTools()).tools.length, 3)
    const query = async (name, args) =>
      JSON.parse(
        (await client.callTool({ name, arguments: args })).content[0].text,
      )
    assert.equal(
      (await query('search', { query: 'Bicycle' }))[0].id,
      id + 'thing.md',
    )
    assert.equal(
      (await query('neighbors', { id: 'topic:Bicycle' }))[0].rel,
      'heading',
    )
  } finally {
    await client.close()
  }
})

test('project calls rank above dependency matches and Klique storage stays out of the graph', async (t) => {
  const { a, put, root, id, base } = setup(t)
  const nested = open(join(base, '.klique'))
  try {
    put('app.ts', 'service.pedal()')
    put('node_modules/lib/app.ts', 'service.pedal()')
    await scan(nested, root)
    assert.equal(nested.rows('select count(*) n from files')[0].n, 2)
    assert.equal((await nested.search('pedal'))[0].id, id + 'app.ts')
    assert.equal(nested.neighbors('name:pedal').length, 2)
  } finally {
    nested.db.close()
  }
})

test('Ollama request and float encoding with a stub endpoint', async (t) => {
  const old = process.env.KLIQUE_MODEL
  process.env.KLIQUE_MODEL = 'test-embed'
  try {
    const { embed } = await import('../extract.js?mock')
    t.mock.method(globalThis, 'fetch', async (url, req) => {
      assert.equal(url, 'http://127.0.0.1:11434/api/embed')
      assert.deepEqual(JSON.parse(req.body), {
        model: 'test-embed',
        input: 'bikes',
      })
      return Response.json({ embeddings: [[0.25, 0.75]] })
    })
    assert.deepEqual(
      await embed('bikes'),
      Buffer.from(new Float32Array([0.25, 0.75]).buffer),
    )
  } finally {
    if (old === undefined) delete process.env.KLIQUE_MODEL
    else process.env.KLIQUE_MODEL = old
  }
})

test('git project naming handles remotes, subdirs, non-repos and legacy DB migration', (t) => {
  assert.equal(
    parseGitRemote('https://github.com/fingerskier/klique.git'),
    'fingerskier/klique',
  )
  assert.equal(
    parseGitRemote('git@github.com:osteostrong/touchstone_api.git'),
    'osteostrong/touchstone_api',
  )
  assert.equal(
    parseGitRemote('ssh://git@gitlab.com/team/sub/service.git/'),
    'sub/service',
  )
  assert.equal(parseGitRemote('file:///tmp/local-repo'), null)
  assert.equal(parseGitRemote('/tmp/local-repo'), null)

  const tmp = mkdtempSync(join(tmpdir(), 'klique-name-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = join(tmp, 'widget')
  const sub = join(repo, 'packages', 'api')
  const plain = join(tmp, 'plain')
  const noOrigin = join(tmp, 'no-origin')
  mkdirSync(sub, { recursive: true })
  mkdirSync(plain, { recursive: true })
  mkdirSync(noOrigin, { recursive: true })

  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', [
    '-C',
    repo,
    'remote',
    'add',
    'origin',
    'git@github.com:acme/widget.git',
  ])
  execFileSync('git', ['init', '-q', noOrigin])

  assert.equal(rootName(repo), 'acme/widget')
  assert.equal(rootName(sub), 'acme/widget/packages/api')
  assert.equal(rootName(plain), plain)
  assert.equal(rootName(noOrigin), noOrigin)

  // Legacy database without roots.name migrates and backfills cleanly
  const home = join(tmp, 'legacy-home')
  mkdirSync(home, { recursive: true })
  const legacy = new Database(join(home, 'graph.db'))
  legacy.exec(
    'create table roots(id text primary key,path text unique,active integer)',
  )
  legacy
    .prepare('insert into roots values(?,?,1)')
    .run('legacy-id', repo)
  legacy.close()

  const g = open(home)
  t.after(() => g.db.close())
  assert.equal(g.status().roots[0].name, 'acme/widget')
})

test('add rejects overlapping roots unless forced and remove cleans up files, edges and sync', async (t) => {
  const { a, b, base, put, root, url, id } = setup(t)
  const sub = join(base, 'sub')
  const parent = resolve(base, '..')
  mkdirSync(sub, { recursive: true })
  put('sub/item.ts', 'export function spin() {}')
  await scan(a, root)
  while (await sync(a, url)) {}
  while (await sync(b, url)) {}
  assert.ok(b.snapshot(id + 'sub/item.ts'))

  // Exact same path is idempotent
  a.run('update roots set active=0 where id=?', root.id)
  a.add(base)
  assert.equal(a.status().roots[0].active, 1)

  // Child and parent overlaps are rejected by default
  assert.throws(() => a.add(sub), /Overlaps existing root/)
  assert.throws(() => a.add(parent), /Overlaps existing root/)

  // --force overrides overlap rejection
  a.add(sub, { force: true })
  assert.equal(a.status().roots.length, 2)

  // Remove child by path, then remove parent by id and verify tombstone sync
  a.remove(sub)
  assert.equal(a.status().roots.length, 1)

  a.remove(root.id)
  assert.equal(a.status().roots.length, 0)
  assert.equal(a.rows('select count(*) n from files')[0].n, 0)
  assert.equal(a.rows('select count(*) n from edges')[0].n, 0)

  while (await sync(a, url)) {}
  while (await sync(b, url)) {}
  assert.equal(b.snapshot(id + 'sub/item.ts'), null)
  assert.equal(b.status().roots.length, 0)
})

test('remove works by unique name and deleted path, and rejects ambiguous names', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'klique-rm-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const g = open(join(tmp, 'home'))
  t.after(() => g.db.close())

  const r1 = join(tmp, 'clone1')
  const r2 = join(tmp, 'clone2')
  const gone = join(tmp, 'gone')
  for (const d of [r1, r2, gone]) mkdirSync(d)
  for (const d of [r1, r2]) {
    execFileSync('git', ['init', '-q', d])
    execFileSync('git', [
      '-C',
      d,
      'remote',
      'add',
      'origin',
      'https://github.com/acme/dup.git',
    ])
  }
  g.add(r1)
  g.add(r2)
  g.add(gone)

  // Ambiguous name throws
  assert.throws(() => g.remove('acme/dup'), /Multiple roots match/)

  // Remove one clone by path, then the remaining one by unique name
  g.remove(r1)
  g.remove('acme/dup')

  // Remove directory after it was deleted from disk
  rmSync(gone, { recursive: true, force: true })
  g.remove(gone)
  assert.equal(g.status().roots.length, 0)
})

test('install and uninstall manage a standalone launcher safely', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'klique-bin-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const binDir = join(tmp, 'bin')
  const home = join(tmp, 'home')

  const res = install({ binDir })
  assert.equal(res.installed, true)
  assert.equal(existsSync(res.path), true)

  // Launcher executes even with a stripped PATH (no mise/node on PATH)
  const out = execFileSync(res.path, ['status'], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', KLIQUE_HOME: home },
  })
  assert.deepEqual(JSON.parse(out).roots, [])

  // Re-install over klique-managed launcher succeeds
  assert.equal(install({ binDir }).installed, true)

  // Uninstall removes it and is idempotent
  assert.equal(uninstall({ binDir }).removed, true)
  assert.equal(existsSync(res.path), false)
  assert.equal(uninstall({ binDir }).removed, false)

  // Refuses to overwrite or remove foreign files without force
  writeFileSync(res.path, '#!/bin/sh\necho foreign\n', { mode: 0o755 })
  assert.throws(() => install({ binDir }), /Refusing to overwrite/)
  assert.throws(() => uninstall({ binDir }), /Refusing to remove/)
  assert.equal(install({ binDir, force: true }).installed, true)
  assert.equal(uninstall({ binDir }).removed, true)
})

test('removing a root while watch is running stops watching without leaving phantom files', async (t) => {
  const { a, base, put, root, id } = setup(t)
  put('initial.ts', 'export const x = 1')
  const c = new AbortController()
  const running = writer(a, () => watch(a, c.signal))
  async function until(fn) {
    for (let i = 0; i < 80; i++) {
      if (fn()) return
      await sleep(100)
    }
    assert.fail('watch timed out')
  }
  try {
    await until(() => a.snapshot(id + 'initial.ts'))
    a.remove(root.id)
    await sleep(700)
    put('after.ts', 'export const y = 2')
    await sleep(700)
    assert.equal(a.rows('select count(*) n from files')[0].n, 0)
    assert.equal(a.status().roots.length, 0)
  } finally {
    c.abort()
    await running
  }
})

function initGitRepo(dir, remoteUrl) {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remoteUrl])
}

function writeRel(base, rel, data) {
  mkdirSync(join(base, rel, '..'), { recursive: true })
  writeFileSync(join(base, rel), data)
}

test('GH#1 AT1: resolves exported package/symbols across repos despite installed copy, keeps unrelated symbols separate, leaves ambiguous packages unresolved', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'klique-gh1-at1-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const g = open(join(tmp, 'home'))
  t.after(() => g.db.close())

  const repoA = join(tmp, 'repo-a')
  const repoACopy = join(tmp, 'repo-a-checkout2')
  const repoB = join(tmp, 'repo-b')
  const repoC = join(tmp, 'repo-c')
  const repoD = join(tmp, 'repo-d')
  const repoE = join(tmp, 'repo-e')

  initGitRepo(repoA, 'git@github.com:acme/auth.git')
  initGitRepo(repoACopy, 'git@github.com:acme/auth.git')
  initGitRepo(repoB, 'git@github.com:acme/web.git')
  initGitRepo(repoC, 'git@github.com:acme/other.git')
  initGitRepo(repoD, 'git@github.com:acme/dup-one.git')
  initGitRepo(repoE, 'git@github.com:acme/dup-two.git')

  // Repo A exports @acme/auth with barrel re-export
  for (const r of [repoA, repoACopy]) {
    writeRel(
      r,
      'package.json',
      JSON.stringify({ name: '@acme/auth', version: '1.2.0', main: 'src/index.ts' }),
    )
    writeRel(
      r,
      'src/session.ts',
      'export interface SessionStore { get(id: string): string }\nexport function createSession() { return "ok" }\n',
    )
    writeRel(r, 'src/index.ts', "export * from './session'\n")
  }

  // Repo B imports @acme/auth and ALSO has an installed copy in node_modules
  writeRel(
    repoB,
    'package.json',
    JSON.stringify({ name: 'web-app', dependencies: { '@acme/auth': '^1.2.0' } }),
  )
  writeRel(
    repoB,
    'node_modules/@acme/auth/package.json',
    JSON.stringify({ name: '@acme/auth', version: '1.2.0' }),
  )
  writeRel(
    repoB,
    'node_modules/@acme/auth/dist/index.js',
    'export function createSession() { return "copy" }\n',
  )
  writeRel(
    repoB,
    'src/login.ts',
    "import { SessionStore, createSession } from '@acme/auth'\nexport class RedisStore implements SessionStore { get(id: string) { return createSession() } }\n",
  )

  // Repo C has an unrelated same-named symbol and unimported implements clause
  writeRel(repoC, 'package.json', JSON.stringify({ name: 'other-c' }))
  writeRel(
    repoC,
    'src/local.ts',
    'export function createSession() { return "unrelated" }\nexport class LocalStore implements SessionStore {}\n',
  )

  // Repos D and E are independent projects claiming the same package name (ambiguous)
  writeRel(repoD, 'package.json', JSON.stringify({ name: 'colliding-pkg' }))
  writeRel(repoE, 'package.json', JSON.stringify({ name: 'colliding-pkg' }))

  for (const r of [repoA, repoACopy, repoB, repoC, repoD, repoE]) g.add(r)
  for (const root of g.rows('select * from roots where active=1'))
    await scan(g, root)
  infer(g)

  const rootsByPath = new Map(g.status().roots.map((r) => [r.path, r]))
  const idA = 'file:' + rootsByPath.get(repoA).id + '/'
  const idACopy = 'file:' + rootsByPath.get(repoACopy).id + '/'
  const idB = 'file:' + rootsByPath.get(repoB).id + '/'
  const idC = 'file:' + rootsByPath.get(repoC).id + '/'

  // Canonical @acme/auth resolves despite two checkouts of acme/auth and B's node_modules copy
  const pkgEdges = g.neighbors('entity:package:@acme/auth')
  assert.ok(
    pkgEdges.some(
      (e) =>
        e.rel === 'defines_entity' &&
        (e.src === idA + 'package.json' || e.src === idACopy + 'package.json'),
    ),
  )
  assert.ok(
    pkgEdges.some(
      (e) => e.rel === 'uses_package' && e.src === idB + 'src/login.ts',
    ),
  )
  assert.ok(
    pkgEdges.some(
      (e) =>
        e.rel === 'installed_copy' &&
        e.src === idB + 'node_modules/@acme/auth/package.json',
    ),
  )
  // node_modules copy is NEVER counted as defines_entity or uses_package
  assert.equal(
    pkgEdges.some(
      (e) =>
        e.src.includes('node_modules') &&
        (e.rel === 'defines_entity' || e.rel === 'uses_package'),
    ),
    false,
  )

  // createSession in repo B resolves to repo A's source symbol; repo C stays separate
  const symEdges = g.neighbors('entity:symbol:@acme/auth#createSession')
  assert.ok(
    symEdges.some(
      (e) => e.rel === 'defines_entity' && e.src.endsWith('/src/session.ts'),
    ),
  )
  assert.ok(
    symEdges.some(
      (e) =>
        e.rel === 'uses_entity' &&
        e.src === idB + 'src/login.ts' &&
        e.origin === 'inferred' &&
        e.evidence.length >= 2,
    ),
  )
  assert.equal(
    symEdges.some((e) => e.src.startsWith(idC)),
    false,
  )
  assert.ok(
    g
      .entities('createSession')
      .some((e) => e.id === 'entity:symbol:other-c#createSession'),
  )

  // TS implements links repo B's RedisStore to @acme/auth#SessionStore with evidence, NOT repo C
  const ifaceEdges = g.neighbors('entity:symbol:@acme/auth#SessionStore')
  const impl = ifaceEdges.find(
    (e) => e.rel === 'implements' && e.src === idB + 'src/login.ts',
  )
  assert.ok(impl)
  assert.equal(impl.origin, 'inferred')
  assert.ok(impl.confidence >= 0.9)
  assert.ok(impl.evidence.some((ev) => ev.file === idB + 'src/login.ts' && ev.line === 2))
  assert.equal(
    ifaceEdges.some((e) => e.src.startsWith(idC)),
    false,
  )

  // Ambiguous package across two independent projects is left unresolved
  assert.equal(
    g.entities('colliding-pkg').length,
    0,
  )
})

test('GH#1 AT2: links doc and implementation with different terminology via embeddings, supports confidence filtering and extracted-only via CLI/MCP', async (t) => {
  const oldModel = process.env.KLIQUE_MODEL
  process.env.KLIQUE_MODEL = 'semantic-test'
  t.after(() => {
    if (oldModel === undefined) delete process.env.KLIQUE_MODEL
    else process.env.KLIQUE_MODEL = oldModel
  })

  // Stub Ollama embeddings: onboarding doc & signup code share semantic space despite different terms
  t.mock.method(globalThis, 'fetch', async (_url, req) => {
    const { input } = JSON.parse(req.body)
    let vec = [0, 0, 1]
    if (input.includes('Account Activation Handbook')) vec = [0.96, 0.28, 0]
    else if (input.includes('provisionTenant')) vec = [0.95, 0.31, 0]
    else if (input.includes('chargeInvoice')) vec = [0, 1, 0]
    return Response.json({ embeddings: [vec] })
  })

  const { a, put, root, id } = setup(t)
  put(
    'docs/onboarding.md',
    '# Account Activation Handbook\nWalks new customers through welcome steps.\n',
  )
  put(
    'src/signup.ts',
    'export function provisionTenant(orgId: string) { return orgId }\n',
  )
  put(
    'src/billing.ts',
    'export function chargeInvoice(amount: number) { return amount }\n',
  )

  await scan(a, root)
  infer(a)

  const docId = id + 'docs/onboarding.md'
  const codeId = id + 'src/signup.ts'
  const allEdges = a.neighbors(docId)
  const inferredDoc = allEdges.find(
    (e) => e.origin === 'inferred' && e.rel === 'documents' && e.dst === codeId,
  )
  assert.ok(inferredDoc)
  assert.equal(inferredDoc.method, 'embedding-cosine')
  assert.equal(inferredDoc.version, 'ollama:semantic-test')
  assert.ok(inferredDoc.confidence > 0.99)
  assert.equal(inferredDoc.evidence.length, 2)

  // Extracted-only query omits inferred link
  const extractedOnly = a.neighbors(docId, { includeInferred: false })
  assert.equal(
    extractedOnly.some((e) => e.origin === 'inferred'),
    false,
  )
  assert.equal(
    extractedOnly.some((e) => e.rel === 'documents'),
    false,
  )

  // High confidence threshold filters out matches below threshold
  const filtered = a.neighbors(docId, { minConfidence: 1.0 })
  assert.equal(
    filtered.some((e) => e.rel === 'documents' && e.dst === codeId),
    false,
  )

  // MCP keeps exact 3 tools and honors includeInferred / minConfidence
  const client = new Client({ name: 'test-gh1', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve('cli.js'), 'mcp'],
      env: { KLIQUE_HOME: a.home, KLIQUE_MODEL: 'semantic-test' },
    }),
  )
  t.after(() => client.close())

  assert.equal((await client.listTools()).tools.length, 3)
  const call = async (name, args) =>
    JSON.parse(
      (await client.callTool({ name, arguments: args })).content[0].text,
    )
  const mcpAll = await call('neighbors', { id: docId })
  assert.ok(mcpAll.some((e) => e.origin === 'inferred' && e.dst === codeId))
  const mcpExtracted = await call('neighbors', {
    id: docId,
    includeInferred: false,
  })
  assert.equal(
    mcpExtracted.some((e) => e.origin === 'inferred'),
    false,
  )
})

test('GH#1 AT3 & AT4: removing/editing evidence retracts or downgrades inferences on both machines after sync, and reindexing unchanged fixtures is deterministic', async (t) => {
  const oldModel = process.env.KLIQUE_MODEL
  process.env.KLIQUE_MODEL = 'sync-embed'
  t.after(() => {
    if (oldModel === undefined) delete process.env.KLIQUE_MODEL
    else process.env.KLIQUE_MODEL = oldModel
  })

  t.mock.method(globalThis, 'fetch', async (_url, req) => {
    const { input } = JSON.parse(req.body)
    let vec = [0, 0, 1]
    if (input.includes('STRONG_DOC_SIGNAL')) vec = [1, 0, 0]
    else if (input.includes('WEAK_DOC_SIGNAL')) vec = [0.8, 0.6, 0]
    else if (input.includes('engineCore')) vec = [0.99, 0.14, 0]
    return Response.json({ embeddings: [vec] })
  })

  const tmp = mkdtempSync(join(tmpdir(), 'klique-gh1-sync-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const url = 'file:' + join(tmp, 'hub.db')
  const a = open(join(tmp, 'machine-a'))
  const b = open(join(tmp, 'machine-b'))
  t.after(() => {
    a.db.close()
    b.db.close()
  })

  const repoA = join(tmp, 'engine')
  const repoB = join(tmp, 'consumer')
  initGitRepo(repoA, 'https://github.com/acme/engine.git')
  initGitRepo(repoB, 'https://github.com/acme/consumer.git')

  writeRel(
    repoA,
    'package.json',
    JSON.stringify({ name: '@acme/engine', version: '2.0.0' }),
  )
  writeRel(repoA, 'src/core.ts', 'export function engineCore() { return 1 }\n')
  writeRel(repoA, 'docs/guide.md', '# Guide\nSTRONG_DOC_SIGNAL\n')

  writeRel(
    repoB,
    'package.json',
    JSON.stringify({ name: 'consumer', dependencies: { '@acme/engine': '^2.0.0' } }),
  )
  writeRel(
    repoB,
    'src/run.ts',
    "import { engineCore } from '@acme/engine'\nexport const v = engineCore()\n",
  )

  a.add(repoA)
  b.add(repoB)
  const rootA = a.status().roots[0]
  const rootB = b.status().roots[0]
  const docId = 'file:' + rootA.id + '/docs/guide.md'
  const coreId = 'file:' + rootA.id + '/src/core.ts'

  const drain = async (g) => {
    while (await sync(g, url)) {}
  }

  await scan(a, rootA)
  infer(a)
  await scan(b, rootB)
  infer(b)
  await drain(a)
  await drain(b)
  await drain(a)

  // Peer project names synced cleanly
  assert.ok(b.status().roots.some((r) => r.name === 'acme/engine' && r.path === null))
  assert.ok(a.status().roots.some((r) => r.name === 'acme/consumer' && r.path === null))

  // Both machines infer cross-machine package usage AND semantic documents edge
  const edgeOnA = a
    .neighbors(docId)
    .find((e) => e.rel === 'documents' && e.dst === coreId)
  const edgeOnB = b
    .neighbors(docId)
    .find((e) => e.rel === 'documents' && e.dst === coreId)
  assert.ok(edgeOnA && edgeOnB)
  assert.ok(edgeOnA.confidence > 0.95)
  assert.equal(edgeOnB.confidence, edgeOnA.confidence)
  assert.ok(
    a
      .neighbors('entity:symbol:@acme/engine#engineCore')
      .some((e) => e.rel === 'uses_entity' && e.src === 'file:' + rootB.id + '/src/run.ts'),
  )

  // AT4: Reindexing unchanged fixtures preserves entity IDs and edge counts
  const snapEntitiesA = a.entities()
  const snapEdgesCountA = a.rows('select count(*) n from inferred_edges')[0].n
  await scan(a, rootA)
  infer(a, { full: true })
  await drain(a)
  await drain(b)
  assert.deepEqual(a.entities(), snapEntitiesA)
  assert.equal(
    a.rows('select count(*) n from inferred_edges')[0].n,
    snapEdgesCountA,
  )

  // AT3 (downgrade): edit doc so similarity weakens -> confidence drops on both machines
  writeRel(repoA, 'docs/guide.md', '# Guide\nWEAK_DOC_SIGNAL\n')
  await scan(a, rootA)
  infer(a)
  await drain(a)
  await drain(b)
  const weakA = a
    .neighbors(docId)
    .find((e) => e.rel === 'documents' && e.dst === coreId)
  const weakB = b
    .neighbors(docId)
    .find((e) => e.rel === 'documents' && e.dst === coreId)
  assert.ok(weakA && weakB)
  assert.ok(weakA.confidence < edgeOnA.confidence)
  assert.equal(weakB.confidence, weakA.confidence)

  // AT3 (retract): delete doc and remove export -> inferences retract on both machines
  rmSync(join(repoA, 'docs/guide.md'))
  writeRel(repoA, 'src/core.ts', 'const internalOnly = 1\n')
  await scan(a, rootA)
  infer(a)
  await drain(a)
  await drain(b)

  assert.equal(
    a.neighbors(coreId).some((e) => e.src === docId && e.rel === 'documents'),
    false,
  )
  assert.equal(
    b.neighbors(coreId).some((e) => e.src === docId && e.rel === 'documents'),
    false,
  )
  assert.equal(
    a.neighbors('entity:symbol:@acme/engine#engineCore').length,
    0,
  )
  assert.equal(
    b.neighbors('entity:symbol:@acme/engine#engineCore').length,
    0,
  )
})

test('UI server supports project CRUD, same-origin protection, two-level graph APIs and evidence inspection', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'klique-ui-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const g = open(join(tmp, 'home'))
  t.after(() => g.db.close())

  const repoA = join(tmp, 'pkg-a')
  const repoB = join(tmp, 'app-b')
  initGitRepo(repoA, 'git@github.com:acme/pkg-a.git')
  initGitRepo(repoB, 'git@github.com:acme/app-b.git')

  writeRel(
    repoA,
    'package.json',
    JSON.stringify({ name: '@acme/lib', version: '1.0.0' }),
  )
  writeRel(
    repoA,
    'src/index.ts',
    'export interface Runner { run(): void }\nexport function start() {}\n',
  )
  writeRel(repoA, 'README.md', '# Lib\nSee [index](src/index.ts) and `start`.\n')

  writeRel(
    repoB,
    'package.json',
    JSON.stringify({ name: 'app-b', dependencies: { '@acme/lib': '^1.0.0' } }),
  )
  writeRel(
    repoB,
    'src/main.ts',
    "import { Runner, start } from '@acme/lib'\nexport class AppRunner implements Runner { run() { start() } }\n",
  )

  const { server, url } = await serveUi(g, { port: 0 })
  t.after(() => server.close())

  // Static UI assets served cleanly
  for (const [p, ct] of [
    ['/', 'text/html'],
    ['/app.js', 'text/javascript'],
    ['/style.css', 'text/css'],
  ]) {
    const res = await fetch(url + p)
    assert.equal(res.status, 200)
    assert.ok(res.headers.get('content-type').includes(ct))
  }

  // Cross-origin mutating requests are rejected
  const csrf = await fetch(url + '/api/roots', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://evil.example',
    },
    body: JSON.stringify({ path: repoA }),
  })
  assert.equal(csrf.status, 403)

  // Browse directory endpoint works and detects git repos
  const browse = await (
    await fetch(url + '/api/browse?path=' + encodeURIComponent(tmp))
  ).json()
  assert.ok(browse.dirs.some((d) => d.name === 'pkg-a' && d.isGit))

  // Project CRUD: add both repos, verify overlap rejection, scan + infer
  const addA = await fetch(url + '/api/roots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: repoA }),
  })
  assert.equal(addA.status, 201)
  const addB = await fetch(url + '/api/roots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: repoB }),
  })
  assert.equal(addB.status, 201)
  const overlap = await fetch(url + '/api/roots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: join(repoA, 'src') }),
  })
  assert.equal(overlap.status, 400)

  for (const root of g.rows('select * from roots where active=1'))
    await scan(g, root)
  const infRes = await (
    await fetch(url + '/api/infer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ full: true }),
    })
  ).json()
  assert.ok(infRes.entities >= 3)
  assert.ok(infRes.inferred >= 4)

  // Level 1: high-level projects graph with aggregated cross-project edges
  const overview = await (await fetch(url + '/api/graph/projects')).json()
  assert.equal(overview.level, 'projects')
  assert.equal(overview.nodes.length, 2)
  assert.ok(
    overview.edges.some(
      (e) =>
        e.srcProject === 'acme/app-b' &&
        e.dstProject === 'acme/pkg-a' &&
        e.rel === 'implements',
    ),
  )

  // Level 2: zoom into acme/pkg-a entity & file graph with color classifications
  const projGraph = await (
    await fetch(
      url + '/api/graph/project/' + encodeURIComponent('acme/pkg-a'),
    )
  ).json()
  assert.equal(projGraph.level, 'project')
  assert.ok(projGraph.nodes.some((n) => n.nodeType === 'entity-package'))
  assert.ok(projGraph.nodes.some((n) => n.nodeType === 'entity-symbol'))
  assert.ok(projGraph.nodes.some((n) => n.nodeType === 'file-code'))
  assert.ok(projGraph.nodes.some((n) => n.nodeType === 'file-doc'))
  assert.ok(projGraph.nodes.some((n) => n.nodeType === 'file-manifest'))
  assert.ok(projGraph.nodes.some((n) => n.external && n.project === 'acme/app-b'))
  assert.ok(
    projGraph.edges.some(
      (e) => e.origin === 'inferred' && e.rel === 'implements' && e.evidence.length >= 2,
    ),
  )

  // Extracted-only filter omits inferred edges
  const extractedGraph = await (
    await fetch(
      url +
        '/api/graph/project/' +
        encodeURIComponent('acme/pkg-a') +
        '?includeInferred=0',
    )
  ).json()
  assert.equal(
    extractedGraph.edges.some((e) => e.origin === 'inferred'),
    false,
  )

  // Neighbors & search endpoints work
  const neigh = await (
    await fetch(
      url +
        '/api/neighbors?id=' +
        encodeURIComponent('entity:package:@acme/lib'),
    )
  ).json()
  assert.ok(neigh.edges.length >= 2)
  const search = await (
    await fetch(url + '/api/search?q=' + encodeURIComponent('Runner'))
  ).json()
  assert.ok(search.length >= 1)

  // Project CRUD: pause, resume, delete
  const rootB = g.status().roots.find((r) => r.name === 'acme/app-b')
  const pauseRes = await (
    await fetch(url + '/api/roots/' + encodeURIComponent(rootB.id), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: false }),
    })
  ).json()
  assert.equal(pauseRes.roots.find((r) => r.id === rootB.id).active, 0)

  const delRes = await (
    await fetch(url + '/api/roots/' + encodeURIComponent(rootB.id), {
      method: 'DELETE',
    })
  ).json()
  assert.equal(delRes.removed.id, rootB.id)
  assert.equal(delRes.status.roots.length, 1)
})
