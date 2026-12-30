import Database from 'libsql'
import chokidar from 'chokidar'
import { join, relative, sep, resolve } from 'node:path'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { extract, getModel } from './extract.js'
import { inside } from './graph.js'
import { infer } from './infer.js'
import { sync } from './sync.js'
export async function writer(g, fn) {
  const lock = new Database(join(g.home, 'writer.db'))
  try {
    try {
      lock.exec('begin immediate')
    } catch {
      throw Error('Writer busy. Use request while watch is running.')
    }
    return await fn()
  } finally {
    lock.close()
  }
}
function report(e) {
  console.error(new Date().toISOString(), e.message)
}

export async function scan(g, root, changes = null, signal) {
  const base = root.path
  if (
    (await realpath(base)) !== base ||
    !(await lstat(base)).isDirectory() ||
    inside(g.home, base)
  )
    throw Error('Invalid root ' + base)
  const old = changes
    ? null
    : new Map(
        g
          .rows('select id,stamp from files where root=?', root.id)
          .map((r) => [r.id, r.stamp]),
      )
  let complete = true,
    removed = false
  const tracked = g.rows('select 1 from roots where id=?', root.id).length > 0
  const batch = []
  function flush() {
    if (!batch.length) return
    g.atomic(() => {
      if (tracked && !g.rows('select 1 from roots where id=?', root.id).length) {
        removed = true
        return
      }
      for (const [id, file] of batch) g.apply(id, file)
    })
    batch.length = 0
  }
  async function visit(p) {
    if (signal?.aborted || removed || inside(g.home, p) || !inside(base, p))
      return
    const name = relative(base, p).split(sep).join('/')
    const id = 'file:' + root.id + '/' + name
    let st
    try {
      st = await lstat(p)
    } catch (e) {
      if (changes && e.code === 'ENOENT') {
        if (g.rows('select id from files where id=?', id).length)
          batch.push([id, null])
        return
      }
      complete = false
      report(e)
      return
    }
    if (st.isDirectory()) {
      if (changes) return
      let names
      try {
        names = await readdir(p)
      } catch (e) {
        complete = false
        report(e)
        return
      }
      for (const child of names) {
        if (signal?.aborted) break
        await visit(join(p, child))
      }
      return
    }
    const prev = old
      ? old.get(id)
      : g.rows('select stamp from files where id=?', id)[0]?.stamp
    old?.delete(id)
    const stamp = [st.size, st.mtimeMs, st.ctimeMs, getModel(), '3'].join('/')
    if (stamp === prev) return
    try {
      if (changes && (await realpath(resolve(p, '..'))) !== resolve(p, '..'))
        return
      batch.push([id, await extract(root.id, name, p, st, stamp)])
    } catch (e) {
      report(e)
      return
    }
    if (batch.length >= 64) flush()
  }
  if (changes) {
    for (const p of changes) await visit(p)
  } else {
    await visit(base)
    if (
      complete &&
      !signal?.aborted &&
      !removed &&
      (await realpath(base)) === base
    )
      for (const id of old.keys()) {
        batch.push([id, null])
        if (batch.length >= 64) flush()
      }
  }
  flush()
}

export async function watch(g, signal) {
  const live = new Map()
  let full = 0,
    nextSync = 0,
    inferAt = 0
  try {
    while (!signal.aborted) {
      const roots = g.rows('select * from roots where active=1')
      for (const [id, state] of live)
        if (!roots.some((r) => r.id === id)) {
          await state.w.close()
          live.delete(id)
        }
      const requested = g.get('request')
      const all = Date.now() >= full || !!requested
      if (requested) {
        g.set('request', '')
        nextSync = 0
        inferAt = Date.now()
      }
      let scanned = false
      for (const root of roots) {
        if (signal.aborted) break
        let s = live.get(root.id)
        if (!s) {
          if (inside(g.home, root.path)) continue
          const w = chokidar.watch(root.path, {
            ignoreInitial: true,
            followSymlinks: false,
            ignored: (p) => inside(g.home, p),
            atomic: true,
          })
          s = { w, paths: new Set(), full: true }
          live.set(root.id, s)
          w.on('error', report).on('all', (event, p) => {
            if (event === 'unlinkDir' || s.paths.size >= 10000) s.full = true
            else if (!s.full) s.paths.add(p)
          })
        }
        if (!all && !s.full && !s.paths.size) continue
        const changes = all || s.full ? null : s.paths
        s.paths = new Set()
        s.full = false
        g.set('watcher', 'scanning ' + root.path)
        try {
          await scan(g, root, changes, signal)
          scanned = true
        } catch (e) {
          report(e)
        }
      }
      if (all) full = Date.now() + 120000
      if (scanned) {
        const hasDirty = g.rows('select 1 from dirty_infer limit 1').length > 0
        if (hasDirty) inferAt = requested ? Date.now() : Date.now() + 1000
      } else if (
        !inferAt &&
        g.rows('select 1 from dirty_infer limit 1').length > 0
      ) {
        inferAt = Date.now() + 1000
      }
      if (inferAt && Date.now() >= inferAt && !signal.aborted) {
        inferAt = 0
        g.set('watcher', 'inferring')
        try {
          infer(g)
        } catch (e) {
          report(e)
        }
      }
      if (
        process.env.TURSO_DATABASE_URL &&
        Date.now() >= nextSync &&
        !signal.aborted
      ) {
        try {
          nextSync = Date.now() + ((await sync(g)) ? 0 : 10000)
        } catch (e) {
          report(e)
          g.set('sync', 'failed, retrying')
          nextSync = Date.now() + 30000
        }
      }
      g.set('watcher', 'idle ' + new Date().toISOString())
      await sleep(500)
    }
  } finally {
    await Promise.all([...live.values()].map((s) => s.w.close()))
    g.set('watcher', 'stopped')
  }
}
