import Database from 'libsql'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { getModel, embed, classifyRole } from './extract.js'

export function inside(base, p) {
  const r = relative(base, p)
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep)
}

export function publicRootName(name, path) {
  if (!name || name === path) return null
  if (isAbsolute(name) || /^[A-Za-z]:[\\/]/.test(name)) return null
  return name
}

export function parseGitRemote(raw) {
  const url = String(raw || '').trim()
  if (!url) return null
  let pathname = null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const u = new URL(url)
      if (!['http:', 'https:', 'ssh:', 'git:'].includes(u.protocol)) return null
      pathname = u.pathname
    } catch {
      return null
    }
  } else if (!url.startsWith('/') && !url.startsWith('./') && !url.startsWith('../')) {
    const m = url.match(/^(?:[^/@\s]+@)?([^:/\s]{2,}):(.+)$/)
    if (!m) return null
    pathname = m[2]
  }
  if (!pathname) return null
  const parts = pathname
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
  if (parts.length < 2) return null
  return parts.slice(-2).join('/')
}

export function rootName(dir) {
  let base = dir
  try {
    base = realpathSync(dir)
  } catch {}
  try {
    const out = execFileSync(
      'git',
      ['-C', base, 'rev-parse', '--show-toplevel', '--show-prefix'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const [, rawPrefix = ''] = out.split(/\r?\n/)
    const remote = execFileSync(
      'git',
      ['-C', base, 'remote', 'get-url', 'origin'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    const repo = parseGitRemote(remote)
    if (!repo) return base
    const prefix = rawPrefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    return prefix ? repo + '/' + prefix : repo
  } catch {
    return base
  }
}

export function open(
  folder = process.env.CLIQUE_HOME || join(homedir(), '.clique'),
) {
  mkdirSync(resolve(folder), { recursive: true, mode: 0o700 })
  const home = realpathSync(folder)
  const db = new Database(join(home, 'graph.db'))
  db.exec(`
    pragma busy_timeout=5000;
    pragma journal_mode=WAL;
    create table if not exists roots(id text primary key,path text unique,active integer,name text);
    create table if not exists peer_roots(id text primary key,name text);
    create table if not exists files(id text primary key,root text,name text,stamp text,size integer,kind text,hash text,model text,vector blob,role text,meta text);
    create index if not exists by_root on files(root,name);
    create table if not exists edges(src text,rel text,dst text,line integer);
    create index if not exists outgoing on edges(src);
    create index if not exists incoming on edges(dst);
    create table if not exists entities(id text primary key,kind text,name text,project text,canonical_file text,version text,meta text);
    create table if not exists inferred_edges(src text,rel text,dst text,confidence real,method text,version text,evidence text,primary key(src,rel,dst,method));
    create index if not exists inf_out on inferred_edges(src);
    create index if not exists inf_in on inferred_edges(dst);
    create table if not exists dirty_infer(id text primary key);
    create table if not exists pending(id text primary key);
    create table if not exists settings(key text primary key,value text);
  `)
  const rootCols = db.prepare('pragma table_info(roots)').all()
  if (!rootCols.some((c) => c.name === 'name'))
    db.exec('alter table roots add column name text')
  const fileCols = db.prepare('pragma table_info(files)').all()
  if (!fileCols.some((c) => c.name === 'role'))
    db.exec('alter table files add column role text')
  if (!fileCols.some((c) => c.name === 'meta'))
    db.exec('alter table files add column meta text')
  db.exec(`
    create index if not exists by_role on files(role,root);
    update files set role = case
      when ('/'||name) glob '*/.git/*' or name='.git' then 'vcs'
      when ('/'||name) glob '*/node_modules/*' or ('/'||name) glob '*/vendor/*' or ('/'||name) glob '*/.venv/*' or ('/'||name) glob '*/venv/*' then 'dependency'
      when ('/'||name) glob '*/dist/*' or ('/'||name) glob '*/build/*' or ('/'||name) glob '*/out/*' or ('/'||name) glob '*/.next/*' or ('/'||name) glob '*/.nuxt/*' or ('/'||name) glob '*/coverage/*' or name glob '*.map' or name glob '*.min.*' then 'generated'
      else 'source'
    end where role is null;
  `)
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const rows = (sql, ...args) =>
    db
      .prepare(sql)
      .all(...args)
      .map(({ _metadata, ...row }) => row)
  const atomic = (fn) => db.transaction(fn).immediate()
  for (const r of rows('select id,path from roots where name is null'))
    run('update roots set name=? where id=?', rootName(r.path), r.id)
  const get = (k) => rows('select value from settings where key=?', k)[0]?.value
  const set = (k, v) =>
    run('insert or replace into settings values(?,?)', k, String(v))
  function apply(id, f, local = true) {
    run('delete from edges where src=?', id)
    if (f) {
      const role = f.role || classifyRole(f.name)
      run(
        'insert or replace into files(id,root,name,stamp,size,kind,hash,model,vector,role,meta) values(?,?,?,?,?,?,?,?,?,?,?)',
        id,
        f.root,
        f.name,
        f.stamp,
        f.size,
        f.kind,
        f.hash,
        f.model,
        f.vector ? Buffer.from(f.vector, 'base64') : null,
        role,
        f.meta || null,
      )
      const edge = db.prepare('insert into edges values(?,?,?,?)')
      for (const e of f.edges) edge.run(id, ...e)
      if (role === 'source' || posix.basename(f.name) === 'package.json')
        run('insert or ignore into dirty_infer values(?)', id)
    } else {
      run('delete from files where id=?', id)
      run('insert or ignore into dirty_infer values(?)', id)
    }
    if (local) run('insert or ignore into pending values(?)', id)
  }
  function applyPeerRoot(id, payload) {
    if (payload?.name)
      run('insert or replace into peer_roots values(?,?)', id, payload.name)
    else run('delete from peer_roots where id=?', id)
    run('insert or ignore into dirty_infer values(?)', '*')
  }
  function snapshot(id) {
    if (id.startsWith('root:')) {
      const r = rows('select id,path,name from roots where id=?', id.slice(5))[0]
      if (!r) return null
      return { id: r.id, name: publicRootName(r.name, r.path) }
    }
    const f = rows('select * from files where id=?', id)[0]
    if (!f) return null
    f.vector = f.vector ? Buffer.from(f.vector).toString('base64') : null
    f.edges = rows('select rel,dst,line from edges where src=?', id).map(
      (e) => [e.rel, e.dst, e.line],
    )
    return f
  }
  function neighbors(id, { includeInferred = true, minConfidence = 0 } = {}) {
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
    ).map((r) => ({ ...r, origin: 'extracted' }))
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
        refs.unshift({
          src: id,
          rel: 'candidate',
          dst: f.id,
          line: 0,
          origin: 'extracted',
        })
    }
    if (includeInferred) {
      const inf = rows(
        'select src,rel,dst,confidence,method,version,evidence from inferred_edges where (src=? or dst=?) and confidence>=? order by confidence desc,src,rel,dst limit 200',
        id,
        id,
        minConfidence,
      )
      for (const e of inf) {
        let evidence = []
        try {
          evidence = JSON.parse(e.evidence)
        } catch {}
        refs.push({
          src: e.src,
          rel: e.rel,
          dst: e.dst,
          line: evidence[0]?.line || 0,
          origin: 'inferred',
          confidence: e.confidence,
          method: e.method,
          version: e.version,
          evidence,
        })
      }
    }
    return refs
  }
  function entities(query = '', limit = 50) {
    const list = query
      ? rows(
          "select * from entities where instr(lower(id),lower(?))>0 or instr(lower(name),lower(?))>0 or instr(lower(coalesce(project,'')),lower(?))>0 order by kind,id limit ?",
          query,
          query,
          query,
          limit,
        )
      : rows('select * from entities order by kind,id limit ?', limit)
    return list.map((e) => {
      let meta = null
      try {
        meta = e.meta ? JSON.parse(e.meta) : null
      } catch {}
      return { ...e, meta }
    })
  }
  async function search(q, limit = 15) {
    const activeModel = getModel()
    const v = await embed(q)
    return rows(
      `select id,kind,role,case when model=? and length(vector)=? then 1-vector_distance_cos(vector,?) end as similarity,
      instr(lower(name),lower(?))>0 as path_match,
      id in (select src from edges where dst in (?,?,?)) as graph_match,
      role != 'source' as artifact
      from files
      where path_match or graph_match or similarity is not null
      order by graph_match desc,path_match desc,case when graph_match or path_match then artifact end, similarity desc,id limit ?`,
      activeModel,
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
    model: getModel(),
    watcher: get('watcher'),
    sync: get('sync'),
    pending: rows('select count(*) n from pending')[0].n,
    entities: rows('select count(*) n from entities')[0].n,
    inferred: rows('select count(*) n from inferred_edges')[0].n,
    roots:
      rows(`select r.id,r.name,r.path,r.active,count(f.id) files from roots r left join files f on r.id=f.root group by r.id
    union all select f.root,pr.name,null,null,count(*) from files f left join peer_roots pr on pr.id=f.root where f.root not in (select id from roots) group by f.root`),
  })
  function add(path, { force = false } = {}) {
    const p = realpathSync(path)
    if (!statSync(p).isDirectory() || inside(home, p))
      throw Error('Invalid directory ' + path)
    if (!force) {
      const conflict = rows('select id,path,name from roots').find(
        (r) => r.path !== p && (inside(r.path, p) || inside(p, r.path)),
      )
      if (conflict)
        throw Error(
          `Overlaps existing root ${conflict.name || conflict.path} (${conflict.path}). Remove it first or pass --force.`,
        )
    }
    const name = rootName(p)
    const id =
      rows('select id from roots where path=?', p)[0]?.id || randomUUID()
    atomic(() => {
      run(
        'insert into roots(id,path,active,name) values(?,?,1,?) on conflict(path) do update set active=1,name=excluded.name',
        id,
        p,
        name,
      )
      run('insert or ignore into pending values(?)', 'root:' + id)
      run('insert or ignore into dirty_infer values(?)', '*')
    })
  }
  function remove(target) {
    const all = rows('select id,path,active,name from roots')
    let match = all.find((r) => r.id === target)
    if (!match) {
      let resolved
      try {
        resolved = realpathSync(target)
      } catch {
        resolved = resolve(target)
      }
      match = all.find((r) => r.path === resolved || r.path === target)
    }
    if (!match) {
      const byName = all.filter((r) => r.name === target)
      if (byName.length === 1) match = byName[0]
      else if (byName.length > 1)
        throw Error(
          `Multiple roots match ${target}; remove by path or id: ${byName.map((r) => r.path).join(', ')}`,
        )
    }
    if (!match) throw Error('Root not found ' + target)
    const prefix = 'file:' + match.id + '/%'
    atomic(() => {
      run(
        'insert or ignore into pending(id) select id from files where root=?',
        match.id,
      )
      run('insert or ignore into pending values(?)', 'root:' + match.id)
      run(
        'delete from edges where src in (select id from files where root=?)',
        match.id,
      )
      run(
        'delete from inferred_edges where src like ? or dst like ?',
        prefix,
        prefix,
      )
      run('delete from files where root=?', match.id)
      run('delete from roots where id=?', match.id)
      run('insert or ignore into dirty_infer values(?)', '*')
    })
    return match
  }
  return {
    home,
    db,
    run,
    rows,
    get,
    set,
    apply,
    applyPeerRoot,
    snapshot,
    neighbors,
    entities,
    search,
    status,
    add,
    remove,
    atomic,
  }
}
