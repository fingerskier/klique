#!/usr/bin/env node
import { emitKeypressEvents } from 'node:readline'
import { spawn } from 'node:child_process'
import { open } from './graph.js'
import { infer } from './infer.js'
import { scan, watch, writer } from './watch.js'
import { sync } from './sync.js'
import { install, uninstall } from './install.js'

const [cmd = 'help', ...args] = process.argv.slice(2)
let store
const g = () => (store ??= open())
const print = (x) => console.log(JSON.stringify(x, null, 2))
const request = () => g().set('request', '1')
function parseFlags(argv) {
  let force = false
  const rest = []
  for (const a of argv) {
    if (a === '--force' || a === '-f') force = true
    else rest.push(a)
  }
  return { force, rest }
}
const requireArg = (list = args) => {
  if (!list[0]) throw Error('Missing argument')
}
function tui() {
  if (!process.stdin.isTTY) throw Error('Use status for non-interactive output')
  let index = 0,
    roots = []
  function draw() {
    const state = g().status()
    roots = state.roots.filter((r) => r.path)
    index = Math.min(Math.max(index, 0), Math.max(0, roots.length - 1))
    console.clear()
    console.log(
      'KLIQUE   /   ' + state.model + '   /   ' + state.pending + ' pending',
    )
    console.log(
      'Watcher',
      JSON.stringify(state.watcher || 'unknown'),
      '  Sync',
      state.sync || '—',
      '\n',
    )
    const counts = new Map()
    for (const r of roots) {
      const label = r.name || r.path
      counts.set(label, (counts.get(label) || 0) + 1)
    }
    for (const [i, r] of roots.entries()) {
      const label = r.name || r.path
      const display =
        counts.get(label) > 1 && r.name && r.name !== r.path
          ? `${label} (${r.path})`
          : label
      console.log(
        i === index ? '›' : ' ',
        r.active ? 'ON   ' : 'PAUSE',
        String(r.files).padStart(7),
        display,
      )
    }
    for (const r of state.roots.filter((r) => !r.path))
      console.log('  PEER ', r.files, r.name || r.id)
    console.log(
      '\n↑ ↓ select    space pause/resume    r request scan + sync    q exit',
    )
  }
  emitKeypressEvents(process.stdin)
  process.stdin.setRawMode(true)
  const timer = setInterval(draw, 1500)
  process.stdin.on('keypress', (_, key) => {
    if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
      clearInterval(timer)
      process.stdin.setRawMode(false)
      process.stdin.pause()
      return
    }
    if (key.name === 'up') index--
    if (key.name === 'down') index++
    if (key.name === 'space' && roots[index])
      g().run('update roots set active=1-active where id=?', roots[index].id)
    if (key.name === 'r') request()
    draw()
  })
  draw()
}
try {
  switch (cmd) {
    case 'add': {
      const { force, rest } = parseFlags(args)
      requireArg(rest)
      for (const p of rest) g().add(p, { force })
      print(g().status())
      break
    }
    case 'remove':
    case 'rm':
      requireArg()
      for (const target of args) g().remove(target)
      print(g().status())
      break
    case 'install': {
      const { force, rest } = parseFlags(args)
      const res = install({
        ...(rest[0] ? { binDir: rest[0] } : {}),
        force,
      })
      print(res)
      if (!res.onPath)
        console.error(
          `Add ${res.path.replace(/\/klique$/, '')} to your PATH to run klique directly.`,
        )
      if (res.shadowedBy)
        console.error(
          `Warning: ${res.shadowedBy} precedes ${res.path} on PATH (unlink it if installed via npm link).`,
        )
      break
    }
    case 'uninstall': {
      const { force, rest } = parseFlags(args)
      print(
        uninstall({
          ...(rest[0] ? { binDir: rest[0] } : {}),
          force,
        }),
      )
      break
    }
    case 'status':
      print(g().status())
      break
    case 'request':
      request()
      break
    case 'search':
      requireArg()
      print(await g().search(args.join(' ')))
      break
    case 'neighbors': {
      let includeInferred = true,
        minConfidence = 0
      const rest = []
      for (let i = 0; i < args.length; i++) {
        const a = args[i]
        if (a === '--extracted-only' || a === '--no-inferred')
          includeInferred = false
        else if (a === '--min-confidence' && args[i + 1] !== undefined) {
          minConfidence = Number(args[++i])
          if (!Number.isFinite(minConfidence))
            throw Error('Invalid --min-confidence value')
        } else rest.push(a)
      }
      requireArg(rest)
      print(
        g().neighbors(rest.join(' '), { includeInferred, minConfidence }),
      )
      break
    }
    case 'entities':
      print(g().entities(args.join(' ')))
      break
    case 'infer': {
      const full = args.includes('--full')
      await writer(g(), () => {
        print(infer(g(), { full }))
      })
      break
    }
    case 'scan':
      await writer(g(), async () => {
        for (const root of g().rows('select * from roots where active=1'))
          await scan(g(), root)
        infer(g())
      })
      break
    case 'sync':
      await writer(g(), async () => {
        while (await sync(g())) {}
        infer(g())
      })
      break
    case 'watch': {
      const controller = new AbortController()
      for (const sig of ['SIGINT', 'SIGTERM'])
        process.once(sig, () => controller.abort())
      await writer(g(), () => watch(g(), controller.signal))
      break
    }
    case 'tui':
      tui()
      break
    case 'gui':
    case 'ui': {
      let port = Number(process.env.KLIQUE_UI_PORT || 4173)
      let host = '127.0.0.1'
      let openBrowser = process.stdout.isTTY
      for (let i = 0; i < args.length; i++) {
        const a = args[i]
        if ((a === '--port' || a === '-p') && args[i + 1] !== undefined) {
          port = Number(args[++i])
          if (!Number.isInteger(port) || port < 0 || port > 65535)
            throw Error('Invalid --port value')
        } else if (a === '--host' && args[i + 1] !== undefined) {
          host = args[++i]
        } else if (a === '--no-open') {
          openBrowser = false
        } else if (a === '--open') {
          openBrowser = true
        }
      }
      const { serveUi } = await import('./ui.js')
      const controller = new AbortController()
      for (const sig of ['SIGINT', 'SIGTERM'])
        process.once(sig, () => controller.abort())
      const { server, url } = await serveUi(g(), {
        host,
        port,
        signal: controller.signal,
      })
      console.log(`Klique UI listening on ${url}`)
      if (openBrowser) {
        const opener =
          process.platform === 'darwin'
            ? 'open'
            : process.platform === 'win32'
              ? 'cmd'
              : 'xdg-open'
        const openerArgs =
          process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
        const child = spawn(opener, openerArgs, {
          detached: true,
          stdio: 'ignore',
        })
        child.on('error', () => {})
        child.unref()
      }
      await new Promise((r) => server.once('close', r))
      break
    }
    case 'mcp':
      await (await import('./mcp.js')).serve(g())
      break
    default:
      console.log(
        'klique add [--force] DIR... | remove TARGET... | install [--force] [DIR] | uninstall [--force] [DIR] | watch | scan | infer [--full] | request | sync | status | tui | gui [--port PORT] [--host HOST] [--no-open] | search QUERY | neighbors [--extracted-only] [--min-confidence N] ID | entities [QUERY] | mcp',
      )
      if (cmd !== 'help' && cmd !== '--help') process.exitCode = 1
  }
} catch (e) {
  console.error(e.message)
  process.exitCode = 1
}
