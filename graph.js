import Database from 'libsql'
import { mkdirSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { model, embed } from './extract.js'

export function open(
  folder = process.env.CLIQUE_HOME || join(homedir(), '.clique'),
) {
  mkdirSync(resolve(folder), { recursive: true, mode: 0o700 })
  const home = realpathSync(folder)
  const db = new Database(join(home, 'graph.db'))
  db.exec(`
    pragma busy_timeout=5000;
    pragma journal_mode=WAL;
    create table if not exists roots(id text primary key,path text unique,active integer);
    create table if not exists files(id text primary key,root text,name text,stamp text,size integer,kind text,hash text,model text,vector blob);
    create index if not exists by_root on files(root,name);
    create table if not exists edges(src text,rel text,dst text,line integer);
    create index if not exists outgoing on edges(src);
    create index if not exists incoming on edges(dst);
    create table if not exists pending(id text primary key);
    create table if not exists settings(key text primary key,value text);
  `)
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const rows = (sql, ...args) =>
    db
      .prepare(sql)
      .all(...args)
      .map(({ _metadata, ...row }) => row)
  const get = (k) => rows('select value from settings where key=?', k)[0]?.value
  const set = (k, v) =>
    run('insert or replace into settings values(?,?)', k, String(v))
  function apply(id, f, local = true) {
    run('delete from edges where src=?', id)
    if (f) {
      run(
        'insert or replace into files values(?,?,?,?,?,?,?,?,?)',
        id,
        f.root,
        f.name,
        f.stamp,
        f.size,
        f.kind,
        f.hash,
        f.model,
        f.vector ? Buffer.from(f.vector, 'base64') : null,
      )
      const edge = db.prepare('insert into edges values(?,?,?,?)')
      for (const e of f.edges) edge.run(id, ...e)
    } else run('delete from files where id=?', id)
    if (local) run('insert or ignore into pending values(?)', id)
  }
  function snapshot(id) {
    const f = rows('select * from files where id=?', id)[0]
    if (!f) return null
    f.vector = f.vector ? Buffer.from(f.vector).toString('base64') : null
    f.edges = rows('select rel,dst,line from edges where src=?', id).map(
      (e) => [e.rel, e.dst, e.line],
    )
    return f
  }
  function neighbors(id) {
    const aliases = [id]
    if (id.startsWith('file:')) {
      const mod = 'module:' + id.slice(5)
      const bare = mod.replace(/\.[cm]?[jt]sx?$|\.json$/i, '')
      aliases.push(mod, bare, bare.replace(/\/index$/, ''))
      if (bare !== mod) aliases.push(bare + '.js')
    }
    const refs = rows(
      'select src,rel,dst,line from edges where src=? or dst in (' +
        aliases.map(() => '?').join() +
        ') limit 200',
      id,
      ...aliases,
    )
    if (id.startsWith('module:')) {
      const base = 'file:' + id.slice(7)
      const candidates = new Set([base])
      for (const ext of [
        '.ts',
        '.tsx',
        '.js',
        '.jsx',
        '.mjs',
        '.cjs',
        '.json',
        '.mts',
        '.cts',
      ]) {
        candidates.add(base + ext)
        candidates.add(base + '/index' + ext)
        candidates.add(base.replace(/\.js$/, ext))
      }
      for (const f of rows(
        'select id from files where id in (' +
          [...candidates].map(() => '?').join() +
          ')',
        ...candidates,
      ))
        refs.unshift({ src: id, rel: 'candidate', dst: f.id, line: 0 })
    }
    return refs
  }
  async function search(q, limit = 15) {
    const v = await embed(q)
    return rows(
      `select id,kind,case when model=? and length(vector)=? then 1-vector_distance_cos(vector,?) end as similarity,
      instr(lower(name),lower(?))>0 as path_match,
      id in (select src from edges where dst in (?,?,?)) as graph_match,
      ('/'||name) glob '*/node_modules/*' or ('/'||name) glob '*/dist/*' or name glob '*.map' or ('/'||name) glob '*/.git/*' as artifact
      from files
      where path_match or graph_match or similarity is not null
      order by graph_match desc,path_match desc,case when graph_match or path_match then artifact end, similarity desc,id limit ?`,
      model,
      v.length,
      v,
      q,
      'name:' + q,
      'package:' + q,
      'topic:' + q,
      limit,
    )
  }
  const status = () => ({
    model,
    watcher: get('watcher'),
    sync: get('sync'),
    pending: rows('select count(*) n from pending')[0].n,
    roots:
      rows(`select r.id,r.path,r.active,count(f.id) files from roots r left join files f on r.id=f.root group by r.id
    union all select root,null,null,count(*) from files where root not in (select id from roots) group by root`),
  })
  function add(path) {
    run(
      'insert into roots values(?,?,1) on conflict(path) do update set active=1',
      randomUUID(),
      realpathSync(path),
    )
  }
  return {
    home,
    db,
    run,
    rows,
    get,
    set,
    apply,
    snapshot,
    neighbors,
    search,
    status,
    add,
    atomic: (fn) => db.transaction(fn).immediate(),
  }
}
