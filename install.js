import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const MARKER = '# Installed by klique'
const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'"

export function defaultBinDir() {
  return resolve(process.env.KLIQUE_BIN_DIR || join(homedir(), '.local', 'bin'))
}

function isKliqueManaged(target, cliPath) {
  const st = lstatSync(target)
  if (st.isSymbolicLink()) {
    try {
      return realpathSync(target) === cliPath
    } catch {
      return false
    }
  }
  if (!st.isFile()) return false
  return readFileSync(target, 'utf8').includes(MARKER)
}

function resolveSafe(p) {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

export function install({
  binDir = defaultBinDir(),
  nodePath = realpathSync(process.execPath),
  cliPath = realpathSync(fileURLToPath(new URL('./cli.js', import.meta.url))),
  force = false,
} = {}) {
  const dir = resolve(binDir)
  mkdirSync(dir, { recursive: true })
  const target = join(dir, 'klique')
  let exists = false
  try {
    lstatSync(target)
    exists = true
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  if (exists && !force && !isKliqueManaged(target, cliPath))
    throw Error(
      `Refusing to overwrite ${target} (not installed by klique; pass --force to replace)`,
    )
  if (exists) unlinkSync(target)
  const script = [
    '#!/bin/sh',
    MARKER,
    `NODE_BIN=${quote(nodePath)}`,
    'if [ ! -x "$NODE_BIN" ]; then',
    '  if command -v mise >/dev/null 2>&1; then',
    `    exec mise x node@latest -- node ${quote(cliPath)} "$@"`,
    '  fi',
    '  NODE_BIN=node',
    'fi',
    `exec "$NODE_BIN" ${quote(cliPath)} "$@"`,
    '',
  ].join('\n')
  writeFileSync(target, script, { mode: 0o755 })
  chmodSync(target, 0o755)

  const resolvedDir = resolveSafe(dir)
  const resolvedTarget = resolveSafe(target)
  let onPath = false
  let shadowedBy = null
  for (const entry of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    if (resolveSafe(entry) === resolvedDir) {
      onPath = true
      break
    }
    const candidate = join(entry, 'klique')
    try {
      accessSync(candidate, constants.X_OK)
      if (!shadowedBy && resolveSafe(candidate) !== resolvedTarget)
        shadowedBy = candidate
    } catch {}
  }
  return {
    installed: true,
    path: target,
    node: nodePath,
    cli: cliPath,
    onPath,
    ...(shadowedBy ? { shadowedBy } : {}),
  }
}

export function uninstall({
  binDir = defaultBinDir(),
  cliPath = realpathSync(fileURLToPath(new URL('./cli.js', import.meta.url))),
  force = false,
} = {}) {
  const target = join(resolve(binDir), 'klique')
  try {
    lstatSync(target)
  } catch (e) {
    if (e.code === 'ENOENT') return { removed: false, path: target }
    throw e
  }
  if (!force && !isKliqueManaged(target, cliPath))
    throw Error(
      `Refusing to remove ${target} (not installed by klique; pass --force to remove)`,
    )
  unlinkSync(target)
  return { removed: true, path: target }
}
