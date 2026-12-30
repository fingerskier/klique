import { createClient } from '@libsql/client'
import { infer } from './infer.js'

// One writer per root UUID. REPLACE allocates a fresh sequence number,
// so slow peers need only the newest snapshot (including tombstones).
export async function sync(g, url = process.env.TURSO_DATABASE_URL) {
  if (!url) throw Error('Set TURSO_DATABASE_URL first')
  if (g.get('remote') && g.get('remote') !== url)
    throw Error('Use a separate CLIQUE_HOME for a different remote')
  const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN })
  try {
    await client.execute(
      'create table if not exists clique_v1(seq integer primary key autoincrement,id text unique,payload text)',
    )
    g.set('remote', url)
    const batch = g.rows('select id from pending limit 32')
    if (batch.length) {
      await client.batch(
        batch.map(({ id }) => ({
          sql: 'insert or replace into clique_v1(id,payload) values(?,?)',
          args: [id, JSON.stringify(g.snapshot(id))],
        })),
        'write',
      )
      g.atomic(() => {
        for (const { id } of batch) g.run('delete from pending where id=?', id)
      })
    }
    const { rows } = await client.execute({
      sql: 'select seq,id,payload from clique_v1 where seq>? order by seq limit 32',
      args: [Number(g.get('cursor') || 0)],
    })
    const mine = new Set(g.rows('select id from roots').map((r) => r.id))
    g.atomic(() => {
      for (const { seq, id, payload } of rows) {
        if (id.startsWith('root:')) {
          const rid = id.slice(5)
          if (!mine.has(rid)) g.applyPeerRoot(rid, JSON.parse(payload))
        } else if (!mine.has(id.slice(5).split('/')[0])) {
          g.apply(id, JSON.parse(payload), false)
        }
        g.set('cursor', seq)
      }
      g.set('sync', new Date().toISOString())
    })
    const more = batch.length === 32 || rows.length === 32
    if (!more && g.rows('select 1 from dirty_infer limit 1').length) infer(g)
    return more
  } finally {
    client.close()
  }
}
