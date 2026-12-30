import { isUtf8 } from 'node:buffer'
import ts from 'typescript'
import path from 'node:path'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createHash } from 'node:crypto'

export const getModel = () =>
  process.env.KLIQUE_MODEL ? 'ollama:' + process.env.KLIQUE_MODEL : 'hash-v1'
export const model = getModel()
export async function embed(input) {
  const active = getModel()
  if (active.startsWith('ollama:')) {
    const res = await fetch('http://127.0.0.1:11434/api/embed', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: active.slice(7),
        input: input.slice(0, 6000),
      }),
      signal: AbortSignal.timeout(60000),
    })
    if (!res.ok) throw Error('Ollama HTTP ' + res.status)
    const v = (await res.json()).embeddings[0]
    if (!v?.length || !v.every(Number.isFinite))
      throw Error('Invalid embedding')
    return Buffer.from(Float32Array.from(v).buffer)
  }
  const vector = new Float32Array(256)
  const words =
    input
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) || []
  for (const word of new Set(words)) {
    let h = 2166136261
    for (const c of word) h = Math.imul(h ^ c.codePointAt(0), 16777619)
    vector[h & 255] += h < 0 ? -1 : 1
  }
  if (!vector.some(Boolean)) vector[0] = 1
  return Buffer.from(vector.buffer)
}

const sensitive =
  /(^|\/)(\.env[^/]*|\.npmrc|\.netrc|\.pypirc|\.git\/config|\.ssh|\.aws|credentials[^/]*|id_rsa[^/]*|id_ed25519[^/]*|[^/]+\.(pem|key|p12|pfx))($|\/)/i
const digest = (data) => createHash('sha256').update(data).digest('hex')

export function classifyRole(name) {
  const p = '/' + String(name || '').replace(/\\/g, '/')
  if (/(^|\/)\.git(\/|$)/.test(p)) return 'vcs'
  if (/(^|\/)(node_modules|vendor|\.venv|venv)(\/|$)/.test(p))
    return 'dependency'
  if (
    /(^|\/)(dist|build|out|\.next|\.nuxt|coverage)(\/|$)/.test(p) ||
    /\.min\.[^/]+$/i.test(p) ||
    /\.map$/i.test(p)
  )
    return 'generated'
  return 'source'
}

export function classifyType(name) {
  const base = path.posix.basename(String(name || ''))
  if (
    base === 'package.json' ||
    base === 'Cargo.toml' ||
    base === 'pyproject.toml' ||
    base === 'go.mod'
  )
    return 'manifest'
  if (/\.(mdx?|txt|rst|adoc)$/i.test(name)) return 'doc'
  if (
    /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|cpp|c|h|hpp|swift|sh|sql|vue|svelte)$/i.test(
      name,
    )
  )
    return 'code'
  return 'other'
}

function collectExportPaths(val, out) {
  if (out.length >= 32 || !val) return
  if (typeof val === 'string') {
    const clean = val.replace(/^\.\//, '')
    if (clean && !out.includes(clean)) out.push(clean)
  } else if (Array.isArray(val)) {
    for (const item of val) collectExportPaths(item, out)
  } else if (typeof val === 'object') {
    for (const v of Object.values(val)) collectExportPaths(v, out)
  }
}

function declKind(node) {
  if (ts.isFunctionDeclaration(node)) return 'function'
  if (ts.isClassDeclaration(node)) return 'class'
  if (ts.isInterfaceDeclaration(node)) return 'interface'
  if (ts.isTypeAliasDeclaration(node)) return 'type'
  if (ts.isEnumDeclaration(node)) return 'enum'
  return 'const'
}

function heritageName(expr) {
  if (ts.isIdentifier(expr)) return expr.text
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    ts.isIdentifier(expr.name)
  )
    return expr.expression.text + '.' + expr.name.text
  return null
}

function trimMeta(meta) {
  if (!meta) return null
  let json = JSON.stringify(meta)
  if (json.length <= 16384) return json
  const slim = { ...meta }
  for (const k of ['exports', 'imports', 'heritage', 'headings', 'links', 'refs'])
    if (Array.isArray(slim[k])) slim[k] = slim[k].slice(0, 32)
  json = JSON.stringify(slim)
  return json.length <= 16384 ? json : null
}

export async function extract(root, name, absolute, stat, stamp) {
  const dir = path.posix.dirname(name)
  const role = classifyRole(name)
  const edges = new Map()
  let budget = 40000
  function add(rel, target, line = 0) {
    if (edges.size < 256 && target && target.length <= 1024) {
      const e = [rel, target, line]
      const key = JSON.stringify([rel, target])
      const cost = Buffer.byteLength(JSON.stringify(e))
      if (!edges.has(key) && cost <= budget) {
        edges.set(key, e)
        budget -= cost
      }
    }
  }
  add('in', 'dir:' + root + '/' + dir)
  const file = {
    root,
    name,
    stamp,
    size: stat.size,
    kind: 'metadata',
    role,
    hash: null,
    model: null,
    vector: null,
    meta: null,
  }
  if (stat.isFile() && stat.size <= 524288 && !sensitive.test(name)) {
    const handle = await open(
      absolute,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW || 0) |
        (constants.O_NONBLOCK || 0),
    )
    let bytes
    try {
      const current = await handle.stat()
      if (
        !current.isFile() ||
        current.ino !== stat.ino ||
        current.size !== stat.size
      )
        throw Error('Changed during scan ' + name)
      bytes = await handle.readFile()
    } finally {
      await handle.close()
    }
    file.hash = digest(bytes)
    if (!bytes.includes(0) && isUtf8(bytes)) {
      const source = bytes.toString()
      file.kind = 'text'
      file.model = getModel()
      let meta = null
      function link(spec, line) {
        if (!spec) return
        if (spec.startsWith('.')) {
          const local = path.posix.join(dir, spec)
          if (!local.startsWith('../'))
            add('imports', 'module:' + root + '/' + local, line)
        } else
          add(
            'imports',
            'package:' +
              spec
                .split('/')
                .slice(0, spec.startsWith('@') ? 2 : 1)
                .join('/'),
            line,
          )
      }
      if (/\.[cm]?[jt]sx?$/i.test(name)) {
        const ast = ts.createSourceFile(name, source, ts.ScriptTarget.Latest)
        const exportsList = []
        const importsList = []
        const heritageList = []
        const collectMeta = role === 'source'
        function visit(n) {
          const line = () =>
            ast.getLineAndCharacterOfPosition(n.getStart(ast)).line + 1
          if (ts.isImportDeclaration(n)) {
            const spec = n.moduleSpecifier?.text
            link(spec, line())
            if (collectMeta && spec && importsList.length < 128) {
              const names = []
              const l = line()
              if (n.importClause?.name)
                names.push({
                  imported: 'default',
                  local: n.importClause.name.text,
                  line: l,
                })
              const nb = n.importClause?.namedBindings
              if (nb && ts.isNamedImports(nb)) {
                for (const el of nb.elements)
                  names.push({
                    imported: el.propertyName?.text || el.name.text,
                    local: el.name.text,
                    line: l,
                  })
              } else if (nb && ts.isNamespaceImport(nb)) {
                names.push({ imported: '*', local: nb.name.text, line: l })
              }
              importsList.push({ spec, names, line: l })
            }
          }
          if (ts.isExportDeclaration(n)) {
            const spec = n.moduleSpecifier?.text
            link(spec, line())
            if (collectMeta && exportsList.length < 128) {
              const l = line()
              if (n.exportClause && ts.isNamedExports(n.exportClause)) {
                for (const el of n.exportClause.elements)
                  if (exportsList.length < 128)
                    exportsList.push({
                      name: el.name.text,
                      local: el.propertyName?.text || el.name.text,
                      from: spec || null,
                      kind: 'reexport',
                      line: l,
                    })
              } else if (!n.exportClause && spec) {
                exportsList.push({
                  star: true,
                  from: spec,
                  kind: 'reexport',
                  line: l,
                })
              }
            }
          }
          if (
            collectMeta &&
            ts.isExportAssignment(n) &&
            exportsList.length < 128
          ) {
            exportsList.push({
              name: 'default',
              local: ts.isIdentifier(n.expression) ? n.expression.text : null,
              kind: 'default',
              line: line(),
            })
          }
          if (collectMeta && ts.isVariableStatement(n)) {
            const mods = ts.getModifiers(n)
            if (mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
              const l = line()
              for (const d of n.declarationList.declarations)
                if (ts.isIdentifier(d.name) && exportsList.length < 128)
                  exportsList.push({ name: d.name.text, kind: 'const', line: l })
            }
          }
          if (
            collectMeta &&
            (ts.isFunctionDeclaration(n) ||
              ts.isClassDeclaration(n) ||
              ts.isInterfaceDeclaration(n) ||
              ts.isTypeAliasDeclaration(n) ||
              ts.isEnumDeclaration(n))
          ) {
            const mods = ts.getModifiers(n)
            const isExp = !!mods?.some(
              (m) => m.kind === ts.SyntaxKind.ExportKeyword,
            )
            const isDef = !!mods?.some(
              (m) => m.kind === ts.SyntaxKind.DefaultKeyword,
            )
            if (isExp && exportsList.length < 128) {
              const l = line()
              const k = declKind(n)
              if (isDef)
                exportsList.push({
                  name: 'default',
                  local: n.name?.text || 'default',
                  kind: k,
                  line: l,
                })
              else if (n.name && ts.isIdentifier(n.name))
                exportsList.push({ name: n.name.text, kind: k, line: l })
            }
            if (
              (ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n)) &&
              n.heritageClauses &&
              heritageList.length < 128
            ) {
              const cls = n.name?.text || 'default'
              for (const clause of n.heritageClauses) {
                const rel =
                  clause.token === ts.SyntaxKind.ImplementsKeyword
                    ? 'implements'
                    : clause.token === ts.SyntaxKind.ExtendsKeyword
                      ? 'extends'
                      : null
                if (!rel) continue
                for (const t of clause.types) {
                  const target = heritageName(t.expression)
                  if (target && heritageList.length < 128)
                    heritageList.push({ cls, rel, target, line: line() })
                }
              }
            }
          }
          if (ts.isCallExpression(n)) {
            const callee = ts.isIdentifier(n.expression)
              ? n.expression
              : n.expression.name
            if (callee && ts.isIdentifier(callee))
              add('calls', 'name:' + callee.text, line())
          }
          if (
            ts.isCallExpression(n) &&
            (n.expression.text === 'require' ||
              n.expression.kind === ts.SyntaxKind.ImportKeyword) &&
            n.arguments[0] &&
            ts.isStringLiteralLike(n.arguments[0])
          ) {
            const spec = n.arguments[0].text
            const l = line()
            link(spec, l)
            if (
              collectMeta &&
              n.expression.text === 'require' &&
              importsList.length < 128
            ) {
              const names = []
              if (n.parent && ts.isVariableDeclaration(n.parent)) {
                if (ts.isIdentifier(n.parent.name))
                  names.push({
                    imported: 'default',
                    local: n.parent.name.text,
                    line: l,
                  })
                else if (ts.isObjectBindingPattern(n.parent.name)) {
                  for (const el of n.parent.name.elements)
                    if (ts.isIdentifier(el.name))
                      names.push({
                        imported:
                          el.propertyName && ts.isIdentifier(el.propertyName)
                            ? el.propertyName.text
                            : el.name.text,
                        local: el.name.text,
                        line: l,
                      })
                }
              }
              importsList.push({ spec, names, line: l })
            }
          }
          if (
            collectMeta &&
            ts.isBinaryExpression(n) &&
            n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isPropertyAccessExpression(n.left) &&
            exportsList.length < 128
          ) {
            const lhs = n.left
            if (
              ts.isIdentifier(lhs.expression) &&
              lhs.expression.text === 'exports' &&
              ts.isIdentifier(lhs.name)
            ) {
              exportsList.push({
                name: lhs.name.text,
                kind: 'cjs',
                line: line(),
              })
            } else if (
              ts.isPropertyAccessExpression(lhs.expression) &&
              ts.isIdentifier(lhs.expression.expression) &&
              lhs.expression.expression.text === 'module' &&
              lhs.expression.name.text === 'exports' &&
              ts.isIdentifier(lhs.name)
            ) {
              exportsList.push({
                name: lhs.name.text,
                kind: 'cjs',
                line: line(),
              })
            }
          }
          if (
            (ts.isFunctionDeclaration(n) ||
              ts.isClassDeclaration(n) ||
              ts.isInterfaceDeclaration(n) ||
              ts.isTypeAliasDeclaration(n) ||
              ts.isEnumDeclaration(n) ||
              ts.isVariableDeclaration(n)) &&
            n.name &&
            ts.isIdentifier(n.name)
          ) {
            add(
              'defines',
              'symbol:' + root + '/' + name + '#' + n.name.text,
              line(),
            )
            add('declares', 'name:' + n.name.text, line())
          }
          if (edges.size < 256 || collectMeta) ts.forEachChild(n, visit)
        }
        visit(ast)
        if (
          collectMeta &&
          (exportsList.length || importsList.length || heritageList.length)
        ) {
          meta = {}
          if (exportsList.length) meta.exports = exportsList
          if (importsList.length) meta.imports = importsList
          if (heritageList.length) meta.heritage = heritageList
        }
      } else if (path.posix.basename(name) === 'package.json') {
        let pkg
        try {
          pkg = JSON.parse(source)
        } catch {}
        if (typeof pkg?.name === 'string')
          add('provides', 'package:' + pkg.name)
        const rawDeps = {
          ...pkg?.dependencies,
          ...pkg?.devDependencies,
          ...pkg?.peerDependencies,
        }
        for (const dep of Object.keys(rawDeps)) add('depends', 'package:' + dep)
        if (
          (role === 'source' || role === 'dependency') &&
          typeof pkg?.name === 'string'
        ) {
          const entries = []
          if (role === 'source') {
            collectExportPaths(pkg.exports, entries)
            collectExportPaths(pkg.module, entries)
            collectExportPaths(pkg.main, entries)
          }
          const deps = {}
          if (role === 'source') {
            for (const [k, v] of Object.entries(rawDeps).slice(0, 256))
              if (typeof v === 'string') deps[k] = v
          }
          meta = {
            pkg: {
              name: pkg.name,
              version: typeof pkg.version === 'string' ? pkg.version : null,
              ...(entries.length ? { entries } : {}),
              ...(Object.keys(deps).length ? { deps } : {}),
            },
          }
        }
      } else if (/\.mdx?$/i.test(name)) {
        const headings = []
        const links = []
        const refs = []
        const seenRefs = new Set()
        source.split('\n').forEach((s, i) => {
          const l = i + 1
          const title = s.match(/^#+\s+(.+)/)
          if (title) {
            const text = title[1].trim()
            add('heading', 'topic:' + text, l)
            if (role === 'source' && headings.length < 64)
              headings.push({ text, line: l })
          }
          for (const m of s.matchAll(/\]\(([^\s)#?]+)[^)]*\)/g))
            if (!/^([a-z]+:|\/)/i.test(m[1])) {
              const target = path.posix.join(dir, m[1])
              add('links', 'file:' + root + '/' + target, l)
              if (role === 'source' && links.length < 64)
                links.push({ target, line: l })
            }
          if (role === 'source' && refs.length < 64) {
            for (const m of s.matchAll(
              /`(@[a-z0-9._-]+\/[a-z0-9._-]+|[A-Za-z_][A-Za-z0-9_.-]{2,63})`/g,
            )) {
              const ref = m[1]
              if (!seenRefs.has(ref) && refs.length < 64) {
                seenRefs.add(ref)
                refs.push({ name: ref, line: l })
              }
            }
          }
        })
        if (role === 'source' && (headings.length || links.length || refs.length)) {
          meta = {}
          if (headings.length) meta.headings = headings
          if (links.length) meta.links = links
          if (refs.length) meta.refs = refs
        }
      } else if (/(^|\/)\.git\/(HEAD|refs\/.*)$/.test(name)) {
        const ref = source.trim()
        if (ref.startsWith('ref: '))
          add('points', 'file:' + root + '/' + dir + '/' + ref.slice(5))
        else if (/^[a-f0-9]{40,64}$/.test(ref)) add('points', 'commit:' + ref)
      }
      file.meta = trimMeta(meta)
      file.vector = (await embed(name + '\n' + source.slice(0, 6000))).toString(
        'base64',
      )
    } else file.kind = 'binary'
  }
  return { ...file, edges: [...edges.values()] }
}
