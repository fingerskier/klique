import { posix } from 'node:path'
import { classifyType } from './extract.js'

export const INFER_VERSION = '1'
const SEMANTIC_MIN_CONFIDENCE = 0.75
const SEMANTIC_TOP_K = 5
const RESOLVE_EXTS = [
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

function parseMeta(raw) {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function pkgNameFromSpec(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/')) return null
  return spec
    .split('/')
    .slice(0, spec.startsWith('@') ? 2 : 1)
    .join('/')
}

function resolveRelative(fromRel, spec, rootFiles) {
  if (!rootFiles || !spec || !spec.startsWith('.')) return null
  const base = posix.join(posix.dirname(fromRel), spec)
  if (base.startsWith('../')) return null
  if (rootFiles.has(base)) return rootFiles.get(base)
  for (const ext of RESOLVE_EXTS) {
    if (rootFiles.has(base + ext)) return rootFiles.get(base + ext)
    if (rootFiles.has(base + '/index' + ext))
      return rootFiles.get(base + '/index' + ext)
    if (base.endsWith('.js')) {
      const swapped = base.slice(0, -3) + ext
      if (rootFiles.has(swapped)) return rootFiles.get(swapped)
    }
  }
  return null
}

function buildProjectMap(g) {
  const map = new Map()
  for (const r of g.rows('select id,name from roots'))
    map.set(r.id, r.name || r.id)
  for (const pr of g.rows('select id,name from peer_roots'))
    if (!map.has(pr.id)) map.set(pr.id, pr.name || pr.id)
  return map
}

function recomputeStructural(g, projectOf) {
  const sourceFiles = g.rows(
    "select id,root,name,hash,kind,meta from files where role='source' order by id",
  )
  const depManifests = g.rows(
    "select id,root,name,meta from files where role='dependency' and (name='package.json' or name like '%/package.json') order by id",
  )

  const byRoot = new Map()
  const metas = new Map()
  const manifestsByRoot = new Map()
  const manifestsByPkg = new Map()

  for (const f of sourceFiles) {
    if (!byRoot.has(f.root)) byRoot.set(f.root, new Map())
    byRoot.get(f.root).set(f.name, f)
    const meta = parseMeta(f.meta)
    if (meta) metas.set(f.id, meta)
    if (posix.basename(f.name) === 'package.json' && meta?.pkg?.name) {
      const dir = posix.dirname(f.name)
      const entry = { file: f, dir, pkg: meta.pkg }
      if (!manifestsByRoot.has(f.root)) manifestsByRoot.set(f.root, [])
      manifestsByRoot.get(f.root).push(entry)
      if (!manifestsByPkg.has(meta.pkg.name))
        manifestsByPkg.set(meta.pkg.name, [])
      manifestsByPkg.get(meta.pkg.name).push(entry)
    }
  }

  const entities = new Map()
  const edges = new Map()
  const addEntity = (e) => {
    if (!entities.has(e.id)) entities.set(e.id, e)
  }
  const addEdge = (src, rel, dst, confidence, method, evidence) => {
    const key = src + '\0' + rel + '\0' + dst + '\0' + method
    const prev = edges.get(key)
    if (!prev || confidence > prev.confidence)
      edges.set(key, {
        src,
        rel,
        dst,
        confidence: Math.round(confidence * 1000) / 1000,
        method,
        version: INFER_VERSION,
        evidence,
      })
  }

  // 1. Resolve unambiguous canonical package entities from source manifests only
  const canonicalPackages = new Map()
  for (const [pkgName, list] of manifestsByPkg) {
    const projects = new Set(list.map((m) => projectOf.get(m.file.root) || m.file.root))
    if (projects.size !== 1) continue // Ambiguous across independent projects: leave unresolved
    const project = [...projects][0]
    const primary = list[0]
    const entityId = 'entity:package:' + pkgName
    const info = {
      id: entityId,
      name: pkgName,
      project,
      canonical_file: primary.file.id,
      version: primary.pkg.version || null,
      manifests: list,
    }
    canonicalPackages.set(pkgName, info)
    addEntity({
      id: entityId,
      kind: 'package',
      name: pkgName,
      project,
      canonical_file: primary.file.id,
      version: info.version,
      meta: JSON.stringify({ checkouts: list.length }),
    })
    for (const m of list) {
      addEdge(m.file.id, 'defines_entity', entityId, 1.0, 'pkg-manifest', [
        {
          file: m.file.id,
          line: 1,
          reason:
            'source package.json defines ' +
            pkgName +
            (m.pkg.version ? '@' + m.pkg.version : ''),
        },
      ])
    }
  }

  // Tag installed dependency copies explicitly (never canonical definitions)
  for (const dep of depManifests) {
    const meta = parseMeta(dep.meta)
    const pkgName = meta?.pkg?.name
    if (!pkgName || !canonicalPackages.has(pkgName)) continue
    const entityId = 'entity:package:' + pkgName
    addEdge(dep.id, 'installed_copy', entityId, 0.9, 'pkg-dependency-copy', [
      {
        file: dep.id,
        line: 1,
        reason:
          'installed dependency copy of ' +
          pkgName +
          (meta.pkg.version ? '@' + meta.pkg.version : ''),
      },
    ])
  }

  // Helper: deepest enclosing package.json for a source file in the same root
  function enclosingManifest(file) {
    const list = manifestsByRoot.get(file.root)
    if (!list) return null
    let best = null
    for (const m of list) {
      if (m.dir === '.' || file.name.startsWith(m.dir + '/')) {
        if (!best || m.dir.length > best.dir.length) best = m
      }
    }
    return best
  }

  // Helper: resolve exports of a file (following barrel re-exports within the root)
  function fileExports(file, visited = new Set()) {
    if (!file || visited.has(file.id) || visited.size > 16) return []
    visited.add(file.id)
    const meta = metas.get(file.id)
    if (!meta?.exports?.length) return []
    const rootFiles = byRoot.get(file.root)
    const out = []
    for (const exp of meta.exports) {
      if (exp.star && exp.from) {
        const target = resolveRelative(file.name, exp.from, rootFiles)
        for (const sub of fileExports(target, new Set(visited)))
          if (sub.name !== 'default') out.push(sub)
      } else if (exp.from) {
        const target = resolveRelative(file.name, exp.from, rootFiles)
        const sub = fileExports(target, new Set(visited)).find(
          (s) => s.name === exp.local,
        )
        out.push({
          name: exp.name,
          kind: sub?.kind || exp.kind,
          definingFile: sub?.definingFile || file,
          line: sub?.line || exp.line,
        })
      } else {
        out.push({
          name: exp.name,
          kind: exp.kind,
          definingFile: file,
          line: exp.line,
        })
      }
    }
    return out
  }

  // 2. Resolve exported symbols for canonical packages + per-project unique symbol index
  const pkgExports = new Map() // pkgName -> Map<symName, { entityId, definingFile, line, kind }>
  const projectExports = new Map() // project -> Map<symName, Map<relPath, { file, line }>>

  for (const f of sourceFiles) {
    if (classifyType(f.name) !== 'code') continue
    const project = projectOf.get(f.root) || f.root
    const exps = fileExports(f)
    if (!exps.length) continue

    const manifest = enclosingManifest(f)
    const pkgName = manifest?.pkg?.name
    const canonicalPkg = pkgName ? canonicalPackages.get(pkgName) : null

    for (const exp of exps) {
      if (exp.name && exp.name !== 'default' && exp.name.length >= 4) {
        if (!projectExports.has(project)) projectExports.set(project, new Map())
        const pMap = projectExports.get(project)
        if (!pMap.has(exp.name)) pMap.set(exp.name, new Map())
        const byPath = pMap.get(exp.name)
        if (!byPath.has(exp.definingFile.name))
          byPath.set(exp.definingFile.name, {
            file: exp.definingFile,
            line: exp.line,
          })
      }
      if (!canonicalPkg) continue
      if (!pkgExports.has(pkgName)) pkgExports.set(pkgName, new Map())
      const symMap = pkgExports.get(pkgName)
      const entityId = 'entity:symbol:' + pkgName + '#' + exp.name
      if (!symMap.has(exp.name)) {
        symMap.set(exp.name, {
          entityId,
          definingFile: exp.definingFile,
          line: exp.line,
          kind: exp.kind,
        })
        addEntity({
          id: entityId,
          kind: 'symbol',
          name: exp.name,
          project: canonicalPkg.project,
          canonical_file: exp.definingFile.id,
          version: canonicalPkg.version,
          meta: JSON.stringify({ package: pkgName, symbolKind: exp.kind }),
        })
        addEdge(entityId, 'part_of', canonicalPkg.id, 1.0, 'pkg-export', [
          {
            file: exp.definingFile.id,
            line: exp.line,
            reason: 'exported ' + exp.kind + ' ' + exp.name + ' of ' + pkgName,
          },
          {
            file: canonicalPkg.canonical_file,
            line: 1,
            reason: 'canonical package ' + pkgName,
          },
        ])
      }
      addEdge(
        exp.definingFile.id,
        'defines_entity',
        entityId,
        1.0,
        'pkg-export',
        [
          {
            file: exp.definingFile.id,
            line: exp.line,
            reason:
              'exports ' + exp.kind + ' ' + exp.name + ' in package ' + pkgName,
          },
        ],
      )
    }
  }

  // 3. Resolve cross-repo package imports, symbol usages, and TS heritage clauses
  for (const f of sourceFiles) {
    const meta = metas.get(f.id)
    if (!meta) continue
    const rootFiles = byRoot.get(f.root)
    const manifest = enclosingManifest(f)
    const declaredDeps = manifest?.pkg?.deps || {}

    if (meta.imports?.length || meta.heritage?.length) {
      const bindings = new Map()
      for (const imp of meta.imports || []) {
        const pkgName = pkgNameFromSpec(imp.spec)
        if (pkgName) {
          const pkgInfo = canonicalPackages.get(pkgName)
          if (!pkgInfo) continue
          const depRange = declaredDeps[pkgName]
          const conf = depRange ? 0.95 : 0.85
          const pkgEvidence = [
            { file: f.id, line: imp.line, reason: 'imports ' + imp.spec },
          ]
          if (depRange && manifest)
            pkgEvidence.push({
              file: manifest.file.id,
              line: 1,
              reason: 'declares dependency ' + pkgName + ' (' + depRange + ')',
            })
          pkgEvidence.push({
            file: pkgInfo.canonical_file,
            line: 1,
            reason:
              'canonical source package ' +
              pkgName +
              (pkgInfo.version ? '@' + pkgInfo.version : ''),
          })
          addEdge(
            f.id,
            'uses_package',
            pkgInfo.id,
            conf,
            'pkg-import-resolution',
            pkgEvidence,
          )
          const symMap = pkgExports.get(pkgName)
          for (const n of imp.names || []) {
            if (n.imported === '*') {
              bindings.set(n.local, {
                kind: 'pkg-ns',
                pkgName,
                importLine: n.line,
              })
              continue
            }
            const exp = symMap?.get(n.imported)
            if (!exp) continue
            bindings.set(n.local, {
              kind: 'pkg',
              pkgName,
              importedName: n.imported,
              entityId: exp.entityId,
              targetFile: exp.definingFile.id,
              targetLine: exp.line,
              importLine: n.line,
            })
            addEdge(
              f.id,
              'uses_entity',
              exp.entityId,
              conf,
              'pkg-import-resolution',
              [
                {
                  file: f.id,
                  line: n.line,
                  reason: 'imports ' + n.imported + ' from ' + imp.spec,
                },
                {
                  file: exp.definingFile.id,
                  line: exp.line,
                  reason: 'exports ' + n.imported + ' in ' + pkgName,
                },
              ],
            )
          }
        } else if (imp.spec.startsWith('.')) {
          const target = resolveRelative(f.name, imp.spec, rootFiles)
          if (!target) continue
          const targetExps = new Map(
            fileExports(target).map((e) => [e.name, e]),
          )
          for (const n of imp.names || []) {
            const exp = targetExps.get(n.imported)
            bindings.set(n.local, {
              kind: 'local',
              importedName: n.imported,
              targetFile: exp?.definingFile?.id || target.id,
              targetLine: exp?.line || 0,
              importLine: n.line,
            })
          }
        }
      }

      for (const h of meta.heritage || []) {
        let binding = bindings.get(h.target)
        if (!binding && h.target.includes('.')) {
          const [ns, sym] = h.target.split('.')
          const nsBind = bindings.get(ns)
          if (nsBind?.kind === 'pkg-ns') {
            const exp = pkgExports.get(nsBind.pkgName)?.get(sym)
            if (exp)
              binding = {
                kind: 'pkg',
                pkgName: nsBind.pkgName,
                importedName: sym,
                entityId: exp.entityId,
                targetFile: exp.definingFile.id,
                targetLine: exp.line,
                importLine: nsBind.importLine,
              }
          }
        }
        if (!binding) continue // Never guess across repos on bare name alone
        if (binding.entityId) {
          const evidence = [
            {
              file: f.id,
              line: h.line,
              reason: h.cls + ' ' + h.rel + ' ' + h.target,
            },
            {
              file: f.id,
              line: binding.importLine,
              reason:
                'imports ' + binding.importedName + ' from ' + binding.pkgName,
            },
            {
              file: binding.targetFile,
              line: binding.targetLine,
              reason: 'exports ' + binding.importedName,
            },
          ]
          addEdge(f.id, h.rel, binding.entityId, 0.95, 'ts-heritage-import', evidence)
          addEdge(f.id, h.rel, binding.targetFile, 0.95, 'ts-heritage-import', evidence)
        } else if (binding.targetFile) {
          addEdge(f.id, h.rel, binding.targetFile, 0.95, 'ts-heritage-local', [
            {
              file: f.id,
              line: h.line,
              reason: h.cls + ' ' + h.rel + ' ' + h.target,
            },
            {
              file: f.id,
              line: binding.importLine,
              reason: 'imports ' + h.target,
            },
          ])
        }
      }
    }

    // 4. Structural `documents` inference for docs
    if (classifyType(f.name) === 'doc') {
      const project = projectOf.get(f.root) || f.root
      for (const link of meta.links || []) {
        const target = rootFiles?.get(link.target)
        if (target && classifyType(target.name) === 'code') {
          addEdge(f.id, 'documents', target.id, 0.9, 'doc-link', [
            {
              file: f.id,
              line: link.line,
              reason: 'markdown link to ' + link.target,
            },
          ])
        }
      }
      const pSymbols = projectExports.get(project)
      for (const ref of meta.refs || []) {
        if (canonicalPackages.has(ref.name)) {
          addEdge(
            f.id,
            'documents',
            'entity:package:' + ref.name,
            0.75,
            'doc-package-ref',
            [
              {
                file: f.id,
                line: ref.line,
                reason: 'references package `' + ref.name + '`',
              },
            ],
          )
        } else if (pSymbols?.has(ref.name)) {
          const matches = pSymbols.get(ref.name)
          if (matches.size === 1) {
            const { file: target, line: expLine } = [...matches.values()][0]
            addEdge(f.id, 'documents', target.id, 0.7, 'doc-symbol-ref', [
              {
                file: f.id,
                line: ref.line,
                reason: 'references exported symbol `' + ref.name + '`',
              },
              {
                file: target.id,
                line: expLine,
                reason: 'exports ' + ref.name,
              },
            ])
          }
        }
      }
    }
  }

  // Atomically replace structural entities and structural inferred edges
  g.atomic(() => {
    g.run('delete from entities')
    g.run("delete from inferred_edges where method != 'embedding-cosine'")
    const insEntity = g.db.prepare(
      'insert into entities(id,kind,name,project,canonical_file,version,meta) values(?,?,?,?,?,?,?)',
    )
    for (const e of entities.values())
      insEntity.run(
        e.id,
        e.kind,
        e.name,
        e.project,
        e.canonical_file,
        e.version,
        e.meta,
      )
    const insEdge = g.db.prepare(
      'insert or replace into inferred_edges(src,rel,dst,confidence,method,version,evidence) values(?,?,?,?,?,?,?)',
    )
    for (const e of edges.values())
      insEdge.run(
        e.src,
        e.rel,
        e.dst,
        e.confidence,
        e.method,
        e.version,
        JSON.stringify(e.evidence),
      )
  })
}

function recomputeSemantic(g, projectOf, dirtyIds, full) {
  const fullPass = full || dirtyIds.has('*')
  let targets
  if (fullPass) {
    targets = g.rows(
      "select id,root,name,hash,model,vector from files where role='source' and vector is not null and model is not null and model!='hash-v1' order by id",
    )
  } else {
    const ids = [...dirtyIds].filter((id) => id.startsWith('file:'))
    if (!ids.length) return 0
    g.atomic(() => {
      for (const id of ids)
        g.run(
          "delete from inferred_edges where method='embedding-cosine' and (src=? or dst=?)",
          id,
          id,
        )
    })
    targets = g.rows(
      "select id,root,name,hash,model,vector from files where role='source' and vector is not null and model is not null and model!='hash-v1' and id in (" +
        ids.map(() => '?').join() +
        ') order by id',
      ...ids,
    )
  }

  const newEdges = []
  const seenSourceKey = new Set()

  for (const f of targets) {
    const pF = projectOf.get(f.root) || f.root
    const dedupeKey = pF + '\0' + f.name + '\0' + f.hash
    if (fullPass && seenSourceKey.has(dedupeKey)) continue
    seenSourceKey.add(dedupeKey)
    const vec = Buffer.from(f.vector)

    const hits = g.rows(
      `select id,root,name,hash,
        1 - vector_distance_cos(vector, ?) as similarity
       from files
       where role='source'
         and model=?
         and length(vector)=?
         and id!=?
         and 1 - vector_distance_cos(vector, ?) >= ?
       order by similarity desc, id
       limit 20`,
      vec,
      f.model,
      vec.length,
      f.id,
      vec,
      SEMANTIC_MIN_CONFIDENCE,
    )

    const seenTargetKey = new Set()
    let kept = 0
    const tF = classifyType(f.name)

    for (const c of hits) {
      if (kept >= SEMANTIC_TOP_K) break
      const pC = projectOf.get(c.root) || c.root
      if (pF === pC && f.name === c.name) continue // Same file across checkouts
      const cKey = pC + '\0' + c.name + '\0' + c.hash
      if (seenTargetKey.has(cKey)) continue
      seenTargetKey.add(cKey)

      const tC = classifyType(c.name)
      let src, dst, rel
      if (tF === 'doc' && tC === 'code') {
        src = f.id
        dst = c.id
        rel = 'documents'
      } else if (tF === 'code' && tC === 'doc') {
        src = c.id
        dst = f.id
        rel = 'documents'
      } else {
        ;[src, dst] = f.id < c.id ? [f.id, c.id] : [c.id, f.id]
        rel = 'related_to'
      }
      const confidence = Math.round(c.similarity * 1000) / 1000
      newEdges.push({
        src,
        rel,
        dst,
        confidence,
        method: 'embedding-cosine',
        version: f.model,
        evidence: [
          {
            file: src,
            line: 0,
            reason:
              'embedding cosine similarity ' +
              confidence +
              ' (' +
              f.model +
              ')',
          },
          {
            file: dst,
            line: 0,
            reason: 'compatible embedding match (' + f.model + ')',
          },
        ],
      })
      kept++
    }
  }

  g.atomic(() => {
    if (fullPass)
      g.run("delete from inferred_edges where method='embedding-cosine'")
    const ins = g.db.prepare(
      'insert or replace into inferred_edges(src,rel,dst,confidence,method,version,evidence) values(?,?,?,?,?,?,?)',
    )
    for (const e of newEdges)
      ins.run(
        e.src,
        e.rel,
        e.dst,
        e.confidence,
        e.method,
        e.version,
        JSON.stringify(e.evidence),
      )
  })
  return targets.length
}

export function infer(g, { full = false } = {}) {
  const dirtyRows = g.rows('select id from dirty_infer')
  if (!full && !dirtyRows.length) {
    return {
      entities: g.rows('select count(*) n from entities')[0].n,
      inferred: g.rows('select count(*) n from inferred_edges')[0].n,
      processed: 0,
    }
  }
  const dirtyIds = new Set(dirtyRows.map((r) => r.id))
  const projectOf = buildProjectMap(g)
  recomputeStructural(g, projectOf)
  const semanticProcessed = recomputeSemantic(g, projectOf, dirtyIds, full)
  g.atomic(() => {
    for (const id of dirtyIds) g.run('delete from dirty_infer where id=?', id)
  })
  return {
    entities: g.rows('select count(*) n from entities')[0].n,
    inferred: g.rows('select count(*) n from inferred_edges')[0].n,
    processed: dirtyIds.size + semanticProcessed,
  }
}
