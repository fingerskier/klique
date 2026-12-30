import { createServer } from 'node:http'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { classifyRole, classifyType } from './extract.js'
import { rootName } from './graph.js'
import { infer } from './infer.js'
import { writer } from './watch.js'

const UI_DIR = fileURLToPath(new URL('./ui', import.meta.url))
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
}
const MODULE_EXTS = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.json',
]

function parseBool(v, fallback = false) {
  if (v === null || v === undefined || v === '') return fallback
  return v === '1' || v === 'true' || v === 'yes'
}

function parseNum(v, fallback = 0, min = -Infinity, max = Infinity) {
  if (v === null || v === undefined || v === '') return fallback
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function parseEvidence(raw) {
  if (!raw) return []
  try {
    return JSON.parse(raw)
  } catch {
    return []
  }
}

function buildProjectsState(g) {
  const localRoots = g.rows('select id,path,active,name from roots order by name,path')
  const peerNames = new Map(
    g.rows('select id,name from peer_roots').map((r) => [r.id, r.name]),
  )
  const fileCounts = new Map()
  for (const r of g.rows(
    "select root,count(*) total,sum(case when role='source' then 1 else 0 end) source_files,sum(case when role='dependency' then 1 else 0 end) dep_files,sum(case when role='generated' then 1 else 0 end) gen_files from files group by root",
  ))
    fileCounts.set(r.root, r)

  const entityCounts = new Map()
  for (const r of g.rows('select project,count(*) n from entities group by project'))
    entityCounts.set(r.project, r.n)

  const localIds = new Set(localRoots.map((r) => r.id))
  const allRoots = []
  for (const r of localRoots) {
    const fc = fileCounts.get(r.id) || {
      total: 0,
      source_files: 0,
      dep_files: 0,
      gen_files: 0,
    }
    const project = r.name || r.id
    allRoots.push({
      id: r.id,
      name: r.name,
      project,
      path: r.path,
      active: !!r.active,
      isPeer: false,
      files: fc.total,
      sourceFiles: fc.source_files || 0,
      depFiles: fc.dep_files || 0,
      genFiles: fc.gen_files || 0,
    })
  }
  for (const [rid, fc] of fileCounts) {
    if (localIds.has(rid)) continue
    const name = peerNames.get(rid) || null
    allRoots.push({
      id: rid,
      name,
      project: name || rid,
      path: null,
      active: true,
      isPeer: true,
      files: fc.total,
      sourceFiles: fc.source_files || 0,
      depFiles: fc.dep_files || 0,
      genFiles: fc.gen_files || 0,
    })
  }

  const projects = new Map()
  const rootToProject = new Map()
  for (const r of allRoots) {
    rootToProject.set(r.id, r.project)
    if (!projects.has(r.project)) {
      projects.set(r.project, {
        key: r.project,
        id: 'project:' + r.project,
        label: r.project,
        roots: [],
        files: 0,
        sourceFiles: 0,
        depFiles: 0,
        genFiles: 0,
        entities: entityCounts.get(r.project) || 0,
        active: false,
        hasLocal: false,
        hasPeer: false,
      })
    }
    const p = projects.get(r.project)
    p.roots.push(r)
    p.files += r.files
    p.sourceFiles += r.sourceFiles
    p.depFiles += r.depFiles
    p.genFiles += r.genFiles
    if (r.active) p.active = true
    if (r.isPeer) p.hasPeer = true
    else p.hasLocal = true
  }

  return { projects, rootToProject, allRoots }
}

function fileRootId(nodeId) {
  if (!nodeId || !nodeId.startsWith('file:')) return null
  const slash = nodeId.indexOf('/', 5)
  return slash === -1 ? nodeId.slice(5) : nodeId.slice(5, slash)
}

function shortLabel(id, relPath) {
  if (relPath) {
    const parts = relPath.split('/')
    return parts.length > 2 ? parts.slice(-2).join('/') : relPath
  }
  if (id.startsWith('entity:package:')) return id.slice('entity:package:'.length)
  if (id.startsWith('entity:symbol:')) return id.slice('entity:symbol:'.length)
  if (id.startsWith('package:')) return id.slice('package:'.length)
  if (id.startsWith('topic:')) return id.slice('topic:'.length)
  if (id.startsWith('name:')) return id.slice('name:'.length)
  return id
}

function classifyNodeType(id, fileRow, entityRow) {
  if (entityRow) return entityRow.kind === 'package' ? 'entity-package' : 'entity-symbol'
  if (id.startsWith('entity:package:')) return 'entity-package'
  if (id.startsWith('entity:symbol:')) return 'entity-symbol'
  if (id.startsWith('package:')) return 'package-ref'
  if (id.startsWith('topic:')) return 'topic'
  if (id.startsWith('name:')) return 'name'
  if (fileRow) {
    const role = fileRow.role || classifyRole(fileRow.name)
    if (role !== 'source') return 'artifact-' + role
    const ft = classifyType(fileRow.name)
    if (ft === 'manifest') return 'file-manifest'
    if (ft === 'doc') return 'file-doc'
    if (ft === 'code') return 'file-code'
    return 'file-other'
  }
  return 'other'
}

export function describeNode(g, id, rootToProject) {
  if (id.startsWith('entity:')) {
    const e = g.rows('select * from entities where id=?', id)[0]
    if (e) {
      let meta = null
      try {
        meta = e.meta ? JSON.parse(e.meta) : null
      } catch {}
      return {
        id: e.id,
        label: e.kind === 'symbol' && meta?.package ? `${meta.package}#${e.name}` : e.name,
        nodeType: e.kind === 'package' ? 'entity-package' : 'entity-symbol',
        kind: e.kind,
        role: 'entity',
        fileType: e.kind,
        project: e.project,
        canonicalFile: e.canonical_file,
        version: e.version,
        meta,
      }
    }
  }
  if (id.startsWith('file:')) {
    const f = g.rows(
      'select id,root,name,size,kind,role,model from files where id=?',
      id,
    )[0]
    if (f) {
      const role = f.role || classifyRole(f.name)
      const ft = classifyType(f.name)
      return {
        id: f.id,
        label: shortLabel(f.id, f.name),
        nodeType: classifyNodeType(f.id, f, null),
        kind: f.kind,
        role,
        fileType: ft,
        project: rootToProject.get(f.root) || f.root,
        rootId: f.root,
        path: f.name,
        size: f.size,
        model: f.model,
      }
    }
  }
  return {
    id,
    label: shortLabel(id),
    nodeType: classifyNodeType(id, null, null),
    kind: id.split(':')[0] || 'node',
    role: 'reference',
    fileType: 'other',
    project: null,
  }
}

export function projectOverview(
  g,
  { includeInferred = true, minConfidence = 0 } = {},
) {
  const { projects, rootToProject } = buildProjectsState(g)
  const entityToProject = new Map(
    g.rows('select id,project from entities').map((e) => [e.id, e.project]),
  )
  const projectOf = (nodeId) => {
    if (entityToProject.has(nodeId)) return entityToProject.get(nodeId)
    const rid = fileRootId(nodeId)
    if (rid) return rootToProject.get(rid) || rid
    return null
  }

  const edgeMap = new Map()
  const addLink = (srcProj, rel, dstProj, origin, confidence, sample) => {
    if (!srcProj || !dstProj || srcProj === dstProj) return
    const key = `${srcProj}\0${rel}\0${dstProj}\0${origin}`
    if (!edgeMap.has(key)) {
      edgeMap.set(key, {
        src: 'project:' + srcProj,
        dst: 'project:' + dstProj,
        srcProject: srcProj,
        dstProject: dstProj,
        rel,
        origin,
        count: 0,
        maxConfidence: confidence,
        sumConfidence: 0,
        samples: [],
      })
    }
    const agg = edgeMap.get(key)
    agg.count++
    agg.sumConfidence += confidence
    if (confidence > agg.maxConfidence) agg.maxConfidence = confidence
    if (agg.samples.length < 12) agg.samples.push(sample)
  }

  if (includeInferred) {
    const inf = g.rows(
      'select src,rel,dst,confidence,method,version,evidence from inferred_edges where confidence>=? order by confidence desc',
      minConfidence,
    )
    for (const e of inf) {
      const sp = projectOf(e.src)
      const dp = projectOf(e.dst)
      if (!sp || !dp || sp === dp) continue
      addLink(sp, e.rel, dp, 'inferred', e.confidence, {
        src: e.src,
        dst: e.dst,
        rel: e.rel,
        confidence: e.confidence,
        method: e.method,
        version: e.version,
        evidence: parseEvidence(e.evidence),
      })
    }
  }

  // Extracted cross-project package links (visible even in extracted-only mode)
  const providers = new Map()
  for (const row of g.rows(
    "select e.dst,f.root,f.id from edges e join files f on f.id=e.src where e.rel='provides' and f.role='source'",
  )) {
    const proj = rootToProject.get(row.root) || row.root
    if (!providers.has(row.dst)) providers.set(row.dst, new Set())
    providers.get(row.dst).add(proj)
  }
  const uniqueProviders = new Map()
  for (const [pkg, set] of providers)
    if (set.size === 1) uniqueProviders.set(pkg, [...set][0])

  if (uniqueProviders.size) {
    const pkgList = [...uniqueProviders.keys()]
    const imports = g.rows(
      `select e.src,e.rel,e.dst,e.line,f.root from edges e join files f on f.id=e.src where e.rel in ('imports','depends') and f.role='source' and e.dst in (${pkgList.map(() => '?').join()})`,
      ...pkgList,
    )
    for (const imp of imports) {
      const sp = rootToProject.get(imp.root) || imp.root
      const dp = uniqueProviders.get(imp.dst)
      if (!sp || !dp || sp === dp) continue
      addLink(sp, imp.rel, dp, 'extracted', 1.0, {
        src: imp.src,
        dst: imp.dst,
        rel: imp.rel,
        line: imp.line,
      })
    }
  }

  const nodes = [...projects.values()].map((p) => ({
    ...p,
    nodeType: p.hasLocal
      ? p.active
        ? 'project-active'
        : 'project-paused'
      : 'project-peer',
  }))

  const edges = [...edgeMap.values()].map((e) => ({
    src: e.src,
    dst: e.dst,
    srcProject: e.srcProject,
    dstProject: e.dstProject,
    rel: e.rel,
    origin: e.origin,
    count: e.count,
    confidence: Math.round((e.sumConfidence / e.count) * 1000) / 1000,
    maxConfidence: Math.round(e.maxConfidence * 1000) / 1000,
    samples: e.samples,
  }))

  return {
    level: 'projects',
    nodes,
    edges,
    summary: {
      projects: nodes.length,
      crossProjectEdges: edges.length,
    },
  }
}

export function projectGraph(
  g,
  key,
  {
    includeInferred = true,
    minConfidence = 0,
    includeArtifacts = false,
    limit = 180,
  } = {},
) {
  const { projects, rootToProject } = buildProjectsState(g)
  const cleanKey = key.startsWith('project:') ? key.slice('project:'.length) : key
  let project = projects.get(cleanKey)
  if (!project && rootToProject.has(cleanKey))
    project = projects.get(rootToProject.get(cleanKey))
  if (!project) return null

  const rootIds = project.roots.map((r) => r.id)
  const rootPlaceholders = rootIds.map(() => '?').join()
  const projectEntities = g.rows(
    'select * from entities where project=? order by kind,id',
    project.key,
  )
  const projectEntityIds = new Set(projectEntities.map((e) => e.id))

  const roleClause = includeArtifacts
    ? "role in ('source','dependency','generated')"
    : "role='source'"
  const projectFiles = g.rows(
    `select id,root,name,size,kind,role,model from files where root in (${rootPlaceholders}) and ${roleClause} order by role='source' desc,name`,
    ...rootIds,
  )
  const fileById = new Map(projectFiles.map((f) => [f.id, f]))
  const byRootPath = new Map()
  for (const f of projectFiles) {
    if (!byRootPath.has(f.root)) byRootPath.set(f.root, new Map())
    byRootPath.get(f.root).set(f.name, f)
  }

  function resolveModuleTarget(modId) {
    const rest = modId.slice('module:'.length)
    const slash = rest.indexOf('/')
    if (slash === -1) return null
    const rid = rest.slice(0, slash)
    const base = rest.slice(slash + 1)
    const map = byRootPath.get(rid)
    if (!map) return null
    if (map.has(base)) return map.get(base).id
    for (const ext of MODULE_EXTS) {
      if (map.has(base + ext)) return map.get(base + ext).id
      if (map.has(base + '/index' + ext)) return map.get(base + '/index' + ext).id
      if (base.endsWith('.js') && map.has(base.slice(0, -3) + ext))
        return map.get(base.slice(0, -3) + ext).id
    }
    return null
  }

  const rawEdges = []
  const edgeKeys = new Set()
  const pushEdge = (e) => {
    const k = `${e.src}\0${e.rel}\0${e.dst}\0${e.origin}\0${e.method || ''}`
    if (edgeKeys.has(k)) return
    edgeKeys.add(k)
    rawEdges.push(e)
  }

  // 1. Inferred edges touching this project's files or entities
  if (includeInferred) {
    const likeClauses = []
    const params = [minConfidence]
    for (const rid of rootIds) {
      const pref = `file:${rid}/%`
      likeClauses.push('src like ?', 'dst like ?')
      params.push(pref, pref)
    }
    for (const eid of projectEntityIds) {
      likeClauses.push('src=?', 'dst=?')
      params.push(eid, eid)
    }
    if (likeClauses.length) {
      const inf = g.rows(
        `select src,rel,dst,confidence,method,version,evidence from inferred_edges where confidence>=? and (${likeClauses.join(' or ')}) order by confidence desc limit 2000`,
        ...params,
      )
      for (const e of inf) {
        if (!includeArtifacts && e.rel === 'installed_copy') continue
        const evidence = parseEvidence(e.evidence)
        pushEdge({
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
  }

  // 2. Extracted intra-project file links & imports
  const extracted = g.rows(
    `select e.src,e.rel,e.dst,e.line from edges e join files f on f.id=e.src where f.root in (${rootPlaceholders}) and f.${roleClause} and e.rel in ('imports','links','provides','depends') limit 4000`,
    ...rootIds,
  )
  for (const e of extracted) {
    let dst = e.dst
    if (dst.startsWith('module:')) {
      const resolved = resolveModuleTarget(dst)
      if (!resolved) continue
      dst = resolved
    } else if (dst.startsWith('file:')) {
      if (!fileById.has(dst)) continue
    } else {
      // Only include package: nodes when inferred is off or if it matches a project entity
      if (includeInferred) continue
    }
    if (dst === e.src) continue
    pushEdge({
      src: e.src,
      rel: e.rel,
      dst,
      line: e.line,
      origin: 'extracted',
    })
  }

  // Rank candidate nodes: project entities first, then connected external nodes, then highest-degree project files
  const degree = new Map()
  for (const e of rawEdges) {
    degree.set(e.src, (degree.get(e.src) || 0) + 1)
    degree.set(e.dst, (degree.get(e.dst) || 0) + 1)
  }

  const selected = new Map()
  const maxNodes = Math.max(20, Math.min(500, limit))

  // Always include project entities
  for (const e of projectEntities) {
    if (selected.size >= maxNodes) break
    let meta = null
    try {
      meta = e.meta ? JSON.parse(e.meta) : null
    } catch {}
    selected.set(e.id, {
      id: e.id,
      label:
        e.kind === 'symbol' && meta?.package ? `${meta.package}#${e.name}` : e.name,
      nodeType: e.kind === 'package' ? 'entity-package' : 'entity-symbol',
      kind: e.kind,
      role: 'entity',
      fileType: e.kind,
      project: e.project,
      canonicalFile: e.canonical_file,
      version: e.version,
      external: false,
      degree: degree.get(e.id) || 0,
    })
  }

  // Include external boundary nodes referenced by inferred edges (capped at 40)
  const externalCandidates = []
  const seenExt = new Set()
  for (const e of rawEdges) {
    for (const nid of [e.src, e.dst]) {
      if (selected.has(nid) || fileById.has(nid) || seenExt.has(nid)) continue
      seenExt.add(nid)
      externalCandidates.push(nid)
    }
  }
  externalCandidates.sort((a, b) => (degree.get(b) || 0) - (degree.get(a) || 0))
  for (const nid of externalCandidates.slice(0, 40)) {
    if (selected.size >= maxNodes) break
    const desc = describeNode(g, nid, rootToProject)
    selected.set(nid, {
      ...desc,
      external: desc.project !== project.key,
      degree: degree.get(nid) || 0,
    })
  }

  // Rank project files: source manifests/docs + connected source files first
  const scoredFiles = projectFiles.map((f) => {
    const ft = classifyType(f.name)
    const d = degree.get(f.id) || 0
    const bonus =
      (f.role === 'source' ? 100 : 0) +
      (ft === 'manifest' ? 30 : ft === 'doc' ? 15 : 0)
    return { f, score: bonus + d * 10 }
  })
  scoredFiles.sort((a, b) => b.score - a.score || a.f.name.localeCompare(b.f.name))

  for (const { f } of scoredFiles) {
    if (selected.size >= maxNodes) break
    if (selected.has(f.id)) continue
    const role = f.role || classifyRole(f.name)
    const ft = classifyType(f.name)
    selected.set(f.id, {
      id: f.id,
      label: shortLabel(f.id, f.name),
      nodeType: classifyNodeType(f.id, f, null),
      kind: f.kind,
      role,
      fileType: ft,
      project: project.key,
      rootId: f.root,
      path: f.name,
      size: f.size,
      external: false,
      degree: degree.get(f.id) || 0,
    })
  }

  const edges = rawEdges.filter((e) => selected.has(e.src) && selected.has(e.dst))
  // Recompute visible degree for sizing
  const visDeg = new Map()
  for (const e of edges) {
    visDeg.set(e.src, (visDeg.get(e.src) || 0) + 1)
    visDeg.set(e.dst, (visDeg.get(e.dst) || 0) + 1)
  }
  const nodes = [...selected.values()].map((n) => ({
    ...n,
    degree: visDeg.get(n.id) || 0,
  }))

  return {
    level: 'project',
    project,
    nodes,
    edges,
    summary: {
      totalFiles: project.files,
      sourceFiles: project.sourceFiles,
      entities: projectEntities.length,
      shownNodes: nodes.length,
      shownEdges: edges.length,
      truncated: projectFiles.length + projectEntities.length > nodes.length,
    },
  }
}

function browseDirs(g, rawPath) {
  const target = rawPath ? resolve(rawPath) : homedir()
  const base = realpathSync(target)
  const parent = dirname(base)
  const existing = new Set(g.rows('select path from roots').map((r) => r.path))
  const entries = readdirSync(base, { withFileTypes: true })
  const dirs = []
  for (const d of entries) {
    if (!d.isDirectory() || d.name === 'node_modules' || d.name === '.git')
      continue
    const full = join(base, d.name)
    let isGit = false
    try {
      isGit = existsSync(join(full, '.git'))
    } catch {}
    dirs.push({
      name: d.name,
      path: full,
      isGit,
      alreadyAdded: existing.has(full),
    })
  }
  dirs.sort((a, b) => {
    const ah = a.name.startsWith('.') ? 1 : 0
    const bh = b.name.startsWith('.') ? 1 : 0
    if (ah !== bh) return ah - bh
    return a.name.localeCompare(b.name)
  })
  return {
    path: base,
    parent: parent !== base ? parent : null,
    isGit: existsSync(join(base, '.git')),
    alreadyAdded: existing.has(base),
    dirs: dirs.slice(0, 200),
  }
}

function readJsonBody(req) {
  return new Promise((resolveBody, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 65536) {
        reject(Object.assign(Error('Request body too large'), { status: 413 }))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!raw.trim()) return resolveBody({})
      try {
        resolveBody(JSON.parse(raw))
      } catch {
        reject(Object.assign(Error('Invalid JSON body'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

function isSameOrigin(req) {
  const fetchSite = req.headers['sec-fetch-site']
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')
    return false
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const u = new URL(origin)
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  } catch {
    return false
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendStatic(res, file) {
  const full = join(UI_DIR, file)
  const ext = posix.extname(file)
  const body = readFileSync(full)
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': 'no-store',
    'content-length': body.length,
  })
  res.end(body)
}

export function createUiServer(g) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const method = req.method || 'GET'
      const path = url.pathname

      if (method !== 'GET' && method !== 'HEAD' && !isSameOrigin(req))
        return sendJson(res, 403, { error: 'Forbidden cross-origin request' })

      if (method === 'GET' && (path === '/' || path === '/index.html'))
        return sendStatic(res, 'index.html')
      if (method === 'GET' && path === '/app.js') return sendStatic(res, 'app.js')
      if (method === 'GET' && path === '/style.css')
        return sendStatic(res, 'style.css')

      if (method === 'GET' && path === '/api/status') {
        const st = g.status()
        const { allRoots } = buildProjectsState(g)
        return sendJson(res, 200, { ...st, detailedRoots: allRoots })
      }

      if (method === 'GET' && path === '/api/browse') {
        return sendJson(res, 200, browseDirs(g, url.searchParams.get('path')))
      }

      if (method === 'POST' && path === '/api/roots') {
        const body = await readJsonBody(req)
        if (!body.path || typeof body.path !== 'string')
          return sendJson(res, 400, { error: 'Missing path' })
        g.add(body.path, { force: !!body.force })
        g.set('request', '1')
        return sendJson(res, 201, g.status())
      }

      if (method === 'PATCH' && path.startsWith('/api/roots/')) {
        const id = decodeURIComponent(path.slice('/api/roots/'.length))
        const row = g.rows('select id,path,active,name from roots where id=?', id)[0]
        if (!row) return sendJson(res, 404, { error: 'Root not found' })
        const body = await readJsonBody(req)
        if (typeof body.active === 'boolean') {
          g.run('update roots set active=? where id=?', body.active ? 1 : 0, id)
        }
        if (body.refresh) {
          const fresh = rootName(row.path)
          g.atomic(() => {
            g.run('update roots set name=? where id=?', fresh, id)
            g.run('insert or ignore into pending values(?)', 'root:' + id)
            g.run('insert or ignore into dirty_infer values(?)', '*')
          })
        }
        return sendJson(res, 200, g.status())
      }

      if (method === 'DELETE' && path.startsWith('/api/roots/')) {
        const id = decodeURIComponent(path.slice('/api/roots/'.length))
        const removed = g.remove(id)
        return sendJson(res, 200, { removed, status: g.status() })
      }

      if (method === 'POST' && path === '/api/request') {
        g.set('request', '1')
        return sendJson(res, 200, { requested: true, status: g.status() })
      }

      if (method === 'POST' && path === '/api/infer') {
        const body = await readJsonBody(req)
        try {
          const result = await writer(g, () => infer(g, { full: !!body.full }))
          return sendJson(res, 200, { ...result, queued: false })
        } catch (e) {
          if (String(e.message).includes('busy')) {
            if (body.full) g.run('insert or ignore into dirty_infer values(?)', '*')
            g.set('request', '1')
            return sendJson(res, 202, {
              queued: true,
              message: 'Watcher active; inference requested',
            })
          }
          throw e
        }
      }

      if (method === 'GET' && path === '/api/graph/projects') {
        const includeInferred = parseBool(
          url.searchParams.get('includeInferred'),
          true,
        )
        const minConfidence = parseNum(
          url.searchParams.get('minConfidence'),
          0,
          0,
          1,
        )
        return sendJson(
          res,
          200,
          projectOverview(g, { includeInferred, minConfidence }),
        )
      }

      if (method === 'GET' && path.startsWith('/api/graph/project/')) {
        const key = decodeURIComponent(path.slice('/api/graph/project/'.length))
        const includeInferred = parseBool(
          url.searchParams.get('includeInferred'),
          true,
        )
        const minConfidence = parseNum(
          url.searchParams.get('minConfidence'),
          0,
          0,
          1,
        )
        const includeArtifacts = parseBool(
          url.searchParams.get('includeArtifacts'),
          false,
        )
        const limit = Math.round(
          parseNum(url.searchParams.get('limit'), 180, 20, 500),
        )
        const graph = projectGraph(g, key, {
          includeInferred,
          minConfidence,
          includeArtifacts,
          limit,
        })
        if (!graph) return sendJson(res, 404, { error: 'Project not found' })
        return sendJson(res, 200, graph)
      }

      if (method === 'GET' && path === '/api/neighbors') {
        const id = url.searchParams.get('id')
        if (!id) return sendJson(res, 400, { error: 'Missing id' })
        const includeInferred = parseBool(
          url.searchParams.get('includeInferred'),
          true,
        )
        const minConfidence = parseNum(
          url.searchParams.get('minConfidence'),
          0,
          0,
          1,
        )
        const { rootToProject } = buildProjectsState(g)
        const edges = g.neighbors(id, { includeInferred, minConfidence })
        const nodeIds = new Set([id])
        for (const e of edges) {
          nodeIds.add(e.src)
          nodeIds.add(e.dst)
        }
        const nodes = [...nodeIds].map((nid) =>
          describeNode(g, nid, rootToProject),
        )
        return sendJson(res, 200, { id, nodes, edges })
      }

      if (method === 'GET' && path === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim()
        if (!q) return sendJson(res, 200, [])
        const limit = Math.round(
          parseNum(url.searchParams.get('limit'), 20, 1, 100),
        )
        const { rootToProject } = buildProjectsState(g)
        const hits = await g.search(q, limit)
        const enriched = hits.map((h) => ({
          ...h,
          ...describeNode(g, h.id, rootToProject),
        }))
        return sendJson(res, 200, enriched)
      }

      if (method === 'GET' && path === '/api/entities') {
        const q = (url.searchParams.get('q') || '').trim()
        const limit = Math.round(
          parseNum(url.searchParams.get('limit'), 100, 1, 500),
        )
        return sendJson(res, 200, g.entities(q, limit))
      }

      return sendJson(res, 404, { error: 'Not found' })
    } catch (e) {
      const code = e.status || (e.code === 'ENOENT' ? 404 : 400)
      return sendJson(res, code, { error: e.message || 'Internal error' })
    }
  })
}

export async function serveUi(
  g,
  {
    host = '127.0.0.1',
    port = Number(process.env.KLIQUE_UI_PORT || 4173),
    signal,
  } = {},
) {
  const server = createUiServer(g)
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolveListen)
  })
  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const url = `http://${host}:${actualPort}`
  if (signal) {
    signal.addEventListener(
      'abort',
      () => {
        server.close()
      },
      { once: true },
    )
  }
  return { server, url, port: actualPort }
}
