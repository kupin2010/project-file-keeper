import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`
}

export function toPosix(value: string): string {
  return value.split(path.sep).join('/')
}

export function fromPosix(value: string): string {
  return value.split('/').join(path.sep)
}

export function isIgnoredName(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower.startsWith('~$') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('.temp') ||
    lower.endsWith('.crdownload') ||
    lower.endsWith('.part') ||
    lower.endsWith('.partial') ||
    lower === 'thumbs.db' ||
    lower === 'desktop.ini'
  )
}

export function resolveInside(root: string, relative: string): string {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(resolvedRoot, fromPosix(relative))
  const relativeCheck = path.relative(resolvedRoot, resolved)
  if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
    throw new Error('目标路径超出了项目目录')
  }
  return resolved
}

export async function sha256File(file: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

export async function directoryBytes(directory: string): Promise<number> {
  if (!fs.existsSync(directory)) return 0
  let total = 0
  const stack = [directory]
  while (stack.length) {
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(target)
      else if (entry.isFile()) {
        try { total += (await fsp.stat(target)).size } catch { /* file changed while measuring */ }
      }
    }
  }
  return total
}

export async function uniqueAvailablePath(candidate: string): Promise<string> {
  if (!fs.existsSync(candidate)) return candidate
  const parsed = path.parse(candidate)
  for (let index = 2; index < 10000; index += 1) {
    const next = path.join(parsed.dir, `${parsed.name} (${index})${parsed.ext}`)
    if (!fs.existsSync(next)) return next
  }
  throw new Error('无法生成可用的目标名称')
}

export interface TreeSnapshot {
  files: Map<string, string>
  links: Map<string, string>
}

/** Hashes a complete tree for copy verification. Links are checked separately and never followed. */
export async function hashTree(root: string): Promise<TreeSnapshot> {
  const files = new Map<string, string>()
  const links = new Map<string, string>()
  async function walk(current: string, relative: string): Promise<void> {
    const entries = await fsp.readdir(current, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const absolute = path.join(current, entry.name)
      const child = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) links.set(child, await fsp.readlink(absolute))
      else if (entry.isDirectory()) await walk(absolute, child)
      else if (entry.isFile()) files.set(child, await sha256File(absolute))
    }
  }
  await walk(root, '')
  return { files, links }
}

export async function treesEqual(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([hashTree(left), hashTree(right)])
  if (a.files.size !== b.files.size || a.links.size !== b.links.size) return false
  for (const [key, value] of a.files) if (b.files.get(key) !== value) return false
  for (const [key, value] of a.links) if (b.links.get(key) !== value) return false
  return true
}

export async function removeEmptyDirectories(root: string): Promise<void> {
  if (!fs.existsSync(root)) return
  async function clean(current: string): Promise<boolean> {
    let entries: fs.Dirent[]
    try { entries = await fsp.readdir(current, { withFileTypes: true }) } catch { return false }
    let empty = true
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (!(await clean(path.join(current, entry.name)))) empty = false
      } else empty = false
    }
    if (empty && current !== root) {
      try { await fsp.rmdir(current); return true } catch { return false }
    }
    return false
  }
  await clean(root)
}
