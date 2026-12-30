import { isUtf8 } from 'node:buffer'
import ts from 'typescript'
import path from 'node:path'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createHash } from 'node:crypto'

export const model = process.env.CLIQUE_MODEL
  ? 'ollama:' + process.env.CLIQUE_MODEL
  : 'hash-v1'
export async function embed(input) {
  if (model.startsWith('ollama:')) {
    const res = await fetch('http://127.0.0.1:11434/api/embed', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: model.slice(7),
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
export async function extract(root, name, absolute, stat, stamp) {
  const dir = path.posix.dirname(name)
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
    hash: null,
    model: null,
    vector: null,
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
      file.model = model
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
        function visit(n) {
          const line = () =>
            ast.getLineAndCharacterOfPosition(n.getStart(ast)).line + 1
          if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n))
            link(n.moduleSpecifier?.text, line())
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
          )
            link(n.arguments[0].text, line())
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
          if (edges.size < 256) ts.forEachChild(n, visit)
        }
        visit(ast)
      } else if (path.posix.basename(name) === 'package.json') {
        let pkg
        try {
          pkg = JSON.parse(source)
        } catch {}
        if (typeof pkg?.name === 'string')
          add('provides', 'package:' + pkg.name)
        for (const dep of Object.keys({
          ...pkg?.dependencies,
          ...pkg?.devDependencies,
          ...pkg?.peerDependencies,
        }))
          add('depends', 'package:' + dep)
      } else if (/\.mdx?$/i.test(name)) {
        source.split('\n').forEach((s, i) => {
          const title = s.match(/^#+\s+(.+)/)
          if (title) add('heading', 'topic:' + title[1].trim(), i + 1)
          for (const m of s.matchAll(/\]\(([^\s)#?]+)[^)]*\)/g))
            if (!/^([a-z]+:|\/)/i.test(m[1]))
              add(
                'links',
                'file:' + root + '/' + path.posix.join(dir, m[1]),
                i + 1,
              )
        })
      } else if (/(^|\/)\.git\/(HEAD|refs\/.*)$/.test(name)) {
        const ref = source.trim()
        if (ref.startsWith('ref: '))
          add('points', 'file:' + root + '/' + dir + '/' + ref.slice(5))
        else if (/^[a-f0-9]{40,64}$/.test(ref)) add('points', 'commit:' + ref)
      }
      file.vector = (await embed(name + '\n' + source.slice(0, 6000))).toString(
        'base64',
      )
    } else file.kind = 'binary'
  }
  return { ...file, edges: [...edges.values()] }
}
