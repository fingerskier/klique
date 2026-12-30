import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { open } from '../graph.js'
import { scan, watch, writer } from '../watch.js'
import { sync } from '../sync.js'

delete process.env.TURSO_DATABASE_URL
function setup(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'clique-'))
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
      env: { CLIQUE_HOME: a.home },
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

test('project calls rank above dependency matches and Clique storage stays out of the graph', async (t) => {
  const { a, put, root, id, base } = setup(t)
  const nested = open(join(base, '.clique'))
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
  const old = process.env.CLIQUE_MODEL
  process.env.CLIQUE_MODEL = 'test-embed'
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
    if (old === undefined) delete process.env.CLIQUE_MODEL
    else process.env.CLIQUE_MODEL = old
  }
})
