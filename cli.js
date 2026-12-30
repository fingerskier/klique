#!/usr/bin/env node
import { statSync, realpathSync } from 'node:fs'
import { emitKeypressEvents } from 'node:readline'
import { open } from './graph.js'
import { scan, watch, writer } from './watch.js'
import { sync } from './sync.js'

const [cmd = 'help', ...args] = process.argv.slice(2)
const g = open()
const print = (x) => console.log(JSON.stringify(x, null, 2))
const request = () => g.set('request', '1')
const requireArg = () => {
  if (!args[0]) throw Error('Missing argument')
}
function tui() {
  if (!process.stdin.isTTY) throw Error('Use status for non-interactive output')
  let index = 0,
    roots = []
  function draw() {
    const state = g.status()
    roots = state.roots.filter((r) => r.path)
    index = Math.min(Math.max(index, 0), Math.max(0, roots.length - 1))
    console.clear()
    console.log(
      'CLIQUE   /   ' + state.model + '   /   ' + state.pending + ' pending',
    )
    console.log(
      'Watcher',
      JSON.stringify(state.watcher || 'unknown'),
      '  Sync',
      state.sync || '—',
      '\n',
    )
    for (const [i, r] of roots.entries())
      console.log(
        i === index ? '›' : ' ',
        r.active ? 'ON   ' : 'PAUSE',
        String(r.files).padStart(7),
        JSON.stringify(r.path),
      )
    for (const r of state.roots.filter((r) => !r.path))
      console.log('  PEER ', r.files, r.id)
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
      g.run('update roots set active=1-active where id=?', roots[index].id)
    if (key.name === 'r') request()
    draw()
  })
  draw()
}
try {
  switch (cmd) {
    case 'add':
      requireArg()
      for (const p of args) {
        if (!statSync(p).isDirectory() || realpathSync(p) === g.home)
          throw Error('Invalid directory ' + p)
        g.add(p)
      }
      print(g.status())
      break
    case 'status':
      print(g.status())
      break
    case 'request':
      request()
      break
    case 'search':
      requireArg()
      print(await g.search(args.join(' ')))
      break
    case 'neighbors':
      requireArg()
      print(g.neighbors(args.join(' ')))
      break
    case 'scan':
      await writer(g, async () => {
        for (const root of g.rows('select * from roots where active=1'))
          await scan(g, root)
      })
      break
    case 'sync':
      await writer(g, async () => {
        while (await sync(g)) {}
      })
      break
    case 'watch': {
      const controller = new AbortController()
      for (const sig of ['SIGINT', 'SIGTERM'])
        process.once(sig, () => controller.abort())
      await writer(g, () => watch(g, controller.signal))
      break
    }
    case 'tui':
      tui()
      break
    case 'mcp':
      await (await import('./mcp.js')).serve(g)
      break
    default:
      console.log(
        'clique add DIR... | watch | scan | request | sync | status | tui | search QUERY | neighbors ID | mcp',
      )
      if (cmd !== 'help' && cmd !== '--help') process.exitCode = 1
  }
} catch (e) {
  console.error(e.message)
  process.exitCode = 1
}
