import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { FSWatcher } from 'node:fs'
import { classifyFileName, COMPLETE_FOLDER_NAME } from '../shared/classification'
import { cleanProjectName, normalizedName, safeWindowsName } from '../shared/name-cleaner'
import type {
  AddItemsResult,
  AppSettings,
  AssignmentSuggestions,
  CreateProjectInput,
  CreateProjectResult,
  FileVersionView,
  PendingItem,
  ProjectDetail,
  ProjectSummary,
  RecycleEntry,
  RememberAssignmentOptions,
  RenameResult,
  RoutingDecision,
  RoutingRule,
  RoutingRuleKind,
  RoutingResult,
  SnapshotDetail,
  SnapshotDiff,
  SnapshotEntry,
  SnapshotKind,
  SnapshotSummary,
  StorageInfo
} from '../shared/types'
import { readSettings, writeSettings, type WorkspacePaths } from './app-paths'
import { LibraryDatabase, type ProjectRow, type SnapshotRow } from './database'
import {
  directoryBytes,
  hashTree,
  isIgnoredName,
  newId,
  removeEmptyDirectories,
  resolveInside,
  sha256File,
  toPosix,
  treesEqual,
  uniqueAvailablePath
} from './fs-utils'
import {
  isDirectoryInside,
  isLearnableSourceDirectory,
  normalizeDirectoryPath,
  normalizeKeyword,
  parseKeywordInput,
  suggestKeyword,
  validateKeyword
} from './routing'

interface ScanEntry {
  absolute: string
  path: string
  size: number
  mtimeMs: number
}

interface ServiceOptions {
  stabilityDelayMs?: number
  debounceMs?: number
  periodicScan?: boolean
}

export interface RecycleMetadata {
  id: string
  projectId: string
  projectName: string
  createdAt: string
  items: string[]
  bytes: number
}

export class LibraryService {
  readonly db: LibraryDatabase
  private readonly projectLocks = new Map<string, Promise<unknown>>()
  private readonly watchers = new Map<string, FSWatcher>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly changeListeners = new Set<() => void>()
  private readonly stabilityDelayMs: number
  private readonly debounceMs: number
  private scanTimer?: NodeJS.Timeout
  private settings: AppSettings
  private closed = false

  constructor(readonly paths: WorkspacePaths, private readonly options: ServiceOptions = {}) {
    this.db = new LibraryDatabase(paths.database)
    this.settings = readSettings(paths)
    this.stabilityDelayMs = options.stabilityDelayMs ?? 650
    this.debounceMs = options.debounceMs ?? 1800
  }

  onChanged(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  private changed(): void {
    for (const listener of this.changeListeners) {
      try { listener() } catch { /* a renderer may already be closed */ }
    }
  }

  async start(): Promise<void> {
    const projects = this.db.listProjectRows()
    for (const project of projects) this.watchProject(project.id)
    this.restartPeriodicScan()
    // Startup reconciliation recovers writes made while the UI was not running.
    for (const project of projects) {
      if (!fs.existsSync(project.root_path)) continue
      try { await this.captureSnapshot(project.id, 'auto', '', false, '启动时自动核对') } catch (error) {
        this.logError('startup snapshot', error)
      }
    }
    this.changed()
  }

  close(): void {
    this.closed = true
    if (this.scanTimer) clearInterval(this.scanTimer)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    this.db.close()
  }

  private logError(context: string, error: unknown): void {
    try {
      const line = `${new Date().toISOString()} [${context}] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
      fs.mkdirSync(this.paths.logs, { recursive: true })
      fs.appendFileSync(path.join(this.paths.logs, 'application.log'), line, 'utf8')
    } catch { /* logging must never break file work */ }
  }

  private async withProjectLock<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.projectLocks.get(projectId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const queued = previous.catch(() => undefined).then(() => gate)
    this.projectLocks.set(projectId, queued)
    await previous.catch(() => undefined)
    try {
      return await work()
    } finally {
      release()
      if (this.projectLocks.get(projectId) === queued) this.projectLocks.delete(projectId)
    }
  }

  private requireProject(projectId: string): ProjectRow {
    const project = this.db.getProject(projectId)
    if (!project) throw new Error('找不到这个项目')
    if (!fs.existsSync(project.root_path)) throw new Error('项目文件夹当前不可用，请检查磁盘或目录位置')
    return project
  }

  cleanupName(value: string): string {
    return cleanProjectName(value)
  }

  async createProject(input: CreateProjectInput): Promise<CreateProjectResult> {
    const cleaned = cleanProjectName(input.name)
    if (!cleaned) throw new Error('项目名需要包含日期以外的文字')
    const displayName = safeWindowsName(cleaned)
    const normalized = normalizedName(displayName)
    const existing = this.db.getProjectByNormalizedName(normalized)
    if (existing) {
      const warnings: string[] = []
      let importedCount = 0
      if (input.sourcePaths?.length) {
        const result = await this.addItems(existing.id, input.sourcePaths, null)
        importedCount = result.added + result.versioned
        warnings.push(...result.messages)
      }
      return { project: this.projectSummary(existing), created: false, importedCount, warnings }
    }

    const root = path.join(this.paths.projects, displayName)
    if (fs.existsSync(root)) throw new Error(`“${displayName}”目录已经存在，但不属于项目库。请换一个项目名。`)
    const now = new Date().toISOString()
    const id = newId('prj')
    const sources = input.sourcePaths ?? []
    const folderAsRoot = sources.length === 1 && fs.existsSync(sources[0]) && fs.statSync(sources[0]).isDirectory()
    const warnings: string[] = []

    if (folderAsRoot) {
      await this.materializeFolder(sources[0], root)
    } else {
      await fsp.mkdir(root, { recursive: false })
    }

    try {
      const row: ProjectRow = {
        id,
        name: displayName,
        normalized_name: normalized,
        root_path: root,
        created_at: now,
        updated_at: now,
        last_scan_at: null
      }
      this.db.insertProject(row, normalized)
      if (folderAsRoot) {
        const sourceAlias = normalizedName(path.basename(sources[0]))
        if (sourceAlias && sourceAlias !== normalized) this.db.addAlias(sourceAlias, id)
      }
      await this.captureSnapshot(id, folderAsRoot ? 'import' : 'initial', folderAsRoot ? `从“${path.basename(sources[0])}”导入` : '创建项目', false, '建立初始版本')
      this.watchProject(id)
      let importedCount = folderAsRoot ? 1 : 0
      if (!folderAsRoot && sources.length) {
        const result = await this.addItems(id, sources, null)
        importedCount = result.added + result.versioned
        warnings.push(...result.messages)
      }
      this.changed()
      return { project: this.projectSummary(row), created: true, importedCount, warnings }
    } catch (error) {
      // A failed metadata transaction must not leave an untracked half-project in the library.
      if (!this.db.getProject(id)) await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  private async materializeFolder(source: string, destination: string): Promise<void> {
    const stage = path.join(this.paths.staging, newId('import'))
    try {
      await fsp.cp(source, stage, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, dereference: false })
      if (!(await treesEqual(source, stage))) throw new Error('复制后的内容与源文件夹不一致，已停止导入')
      await fsp.mkdir(path.dirname(destination), { recursive: true })
      await fsp.rename(stage, destination)
    } catch (error) {
      await fsp.rm(stage, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  listProjects(): ProjectSummary[] {
    return this.db.listProjectRows().map(row => this.projectSummary(row))
  }

  private projectSummary(row: ProjectRow): ProjectSummary {
    const latest = this.db.latestSnapshot(row.id)
    const count = this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM snapshots WHERE project_id = ?', row.id)?.count ?? 0
    return {
      id: row.id,
      name: row.name,
      path: row.root_path,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      fileCount: latest?.entry_count ?? 0,
      totalSize: latest?.total_size ?? 0,
      versionCount: count,
      lastSnapshot: latest ? this.snapshotSummary(latest) : undefined,
      status: !fs.existsSync(row.root_path) ? 'missing' : 'ready'
    }
  }

  private snapshotSummary(row: SnapshotRow): SnapshotSummary {
    return {
      id: row.id,
      projectId: row.project_id,
      createdAt: row.created_at,
      kind: row.kind,
      note: row.note,
      pinned: Boolean(row.pinned),
      reason: row.reason,
      entryCount: row.entry_count,
      totalSize: row.total_size
    }
  }

  getProject(projectId: string): ProjectDetail {
    const project = this.requireProject(projectId)
    const snapshots = this.db.listSnapshots(projectId).map(row => this.snapshotSummary(row))
    const latest = this.db.latestSnapshot(projectId)
    return {
      project: this.projectSummary(project),
      snapshots,
      entries: latest ? this.db.getEntries(latest.id) : []
    }
  }

  getSnapshot(projectId: string, snapshotId: string): SnapshotDetail {
    this.requireProject(projectId)
    const row = this.db.getSnapshot(snapshotId)
    if (!row || row.project_id !== projectId) throw new Error('找不到这个版本')
    return { ...this.snapshotSummary(row), entries: this.db.getEntries(snapshotId) }
  }

  private async scanStable(root: string): Promise<ScanEntry[]> {
    if (!fs.existsSync(root)) throw new Error('项目目录不可用')
    let previous = await this.scanOnce(root)
    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (this.stabilityDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.stabilityDelayMs))
      const current = await this.scanOnce(root)
      if (this.sameScanState(previous, current)) return current
      previous = current
    }
    // Return the last stable observation; later periodic reconciliation will catch late writes.
    return previous
  }

  private sameScanState(left: ScanEntry[], right: ScanEntry[]): boolean {
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      const a = left[index]
      const b = right[index]
      if (a.path !== b.path || a.size !== b.size || a.mtimeMs !== b.mtimeMs) return false
    }
    return true
  }

  private async scanOnce(root: string): Promise<ScanEntry[]> {
    const result: ScanEntry[] = []
    const walk = async (directory: string, relative: string): Promise<void> => {
      let entries: fs.Dirent[]
      try { entries = await fsp.readdir(directory, { withFileTypes: true }) } catch { return }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (isIgnoredName(entry.name) || entry.isSymbolicLink()) continue
        const absolute = path.join(directory, entry.name)
        const child = relative ? `${relative}/${entry.name}` : entry.name
        if (entry.isDirectory()) await walk(absolute, child)
        else if (entry.isFile()) {
          try {
            const stat = await fsp.stat(absolute)
            result.push({ absolute, path: child, size: stat.size, mtimeMs: stat.mtimeMs })
          } catch { /* the file moved while scanning */ }
        }
      }
    }
    await walk(root, '')
    return result
  }

  private blobPath(hash: string): string {
    return path.join(this.paths.objects, hash.slice(0, 2), hash)
  }

  private async storeBlob(source: string, hash: string): Promise<void> {
    const destination = this.blobPath(hash)
    if (fs.existsSync(destination)) return
    await fsp.mkdir(path.dirname(destination), { recursive: true })
    await fsp.mkdir(this.paths.vaultTemp, { recursive: true })
    const temp = path.join(this.paths.vaultTemp, `${hash}.${process.pid}.${crypto.randomUUID()}.tmp`)
    try {
      await fsp.copyFile(source, temp)
      if ((await sha256File(temp)) !== hash) throw new Error('写入版本库时校验失败')
      try { await fsp.rename(temp, destination) } catch {
        if (!fs.existsSync(destination)) throw new Error('无法将内容写入版本库')
        await fsp.rm(temp, { force: true })
      }
    } finally {
      await fsp.rm(temp, { force: true }).catch(() => undefined)
    }
  }

  async captureSnapshot(projectId: string, kind: SnapshotKind, note = '', pinned = false, reason = ''): Promise<SnapshotSummary> {
    return this.withProjectLock(projectId, () => this.captureUnlocked(projectId, kind, note, pinned, reason))
  }

  private async captureUnlocked(projectId: string, kind: SnapshotKind, note: string, pinned: boolean, reason: string): Promise<SnapshotSummary> {
    const project = this.requireProject(projectId)
    const scanned = await this.scanStable(project.root_path)
    const previousRow = this.db.latestSnapshot(projectId)
    const previousEntries = previousRow ? this.db.getEntries(previousRow.id) : []
    const previousByPath = new Map(previousEntries.map(entry => [entry.path, entry]))
    const availableByHash = new Map<string, SnapshotEntry[]>()
    for (const entry of previousEntries) {
      const group = availableByHash.get(entry.hash) ?? []
      group.push(entry)
      availableByHash.set(entry.hash, group)
    }
    const claimed = new Set<string>()
    const entries: SnapshotEntry[] = []
    for (const file of scanned) {
      const hash = await sha256File(file.absolute)
      await this.storeBlob(file.absolute, hash)
      let fileId: string | undefined
      const samePath = previousByPath.get(file.path)
      if (samePath) {
        fileId = samePath.fileId
      } else {
        const candidates = (availableByHash.get(hash) ?? []).filter(candidate => !claimed.has(candidate.fileId))
        if (candidates.length === 1) fileId = candidates[0].fileId
      }
      fileId ??= newId('fil')
      claimed.add(fileId)
      entries.push({ fileId, path: file.path, hash, size: file.size, mtimeMs: file.mtimeMs })
    }
    const manifestHash = crypto.createHash('sha256')
      .update(entries.map(entry => `${entry.path}\0${entry.hash}\0${entry.fileId}`).join('\n'))
      .digest('hex')
    const previousManifest = this.db.get<{ manifest_hash: string; id: string }>('SELECT manifest_hash, id FROM snapshots WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', projectId)
    if (kind === 'auto' && previousManifest?.manifest_hash === manifestHash) {
      this.db.setLastScan(projectId, new Date().toISOString())
      return this.snapshotSummary(this.db.getSnapshot(previousManifest.id)!)
    }
    const createdAt = new Date().toISOString()
    const id = newId('snp')
    this.db.insertSnapshot({
      id, project_id: projectId, created_at: createdAt, kind, note, pinned: pinned ? 1 : 0, reason
    }, entries, manifestHash)
    this.db.setLastScan(projectId, createdAt)
    return this.snapshotSummary(this.db.getSnapshot(id)!)
  }

  private watchProject(projectId: string): void {
    this.watchers.get(projectId)?.close()
    const project = this.db.getProject(projectId)
    if (!project || !fs.existsSync(project.root_path)) return
    try {
      const watcher = fs.watch(project.root_path, { recursive: true, persistent: false }, (_event, filename) => {
        if (filename && isIgnoredName(path.basename(String(filename)))) return
        this.scheduleSnapshot(projectId)
      })
      watcher.on('error', error => this.logError('watch project', error))
      this.watchers.set(projectId, watcher)
    } catch (error) {
      this.logError('watch project', error)
    }
  }

  private scheduleSnapshot(projectId: string): void {
    if (!this.settings.autoSnapshot || this.closed) return
    const existing = this.timers.get(projectId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.timers.delete(projectId)
      if (this.closed || !this.settings.autoSnapshot) return
      this.captureSnapshot(projectId, 'auto', '', false, '检测到文件保存')
        .then(() => this.changed())
        .catch(error => this.logError('automatic snapshot', error))
    }, this.debounceMs)
    this.timers.set(projectId, timer)
  }

  private restartPeriodicScan(): void {
    if (this.scanTimer) clearInterval(this.scanTimer)
    if (this.options.periodicScan === false) return
    this.scanTimer = setInterval(() => {
      if (this.closed) return
      void (async () => {
        for (const project of this.db.listProjectRows()) {
          if (!fs.existsSync(project.root_path)) continue
          try {
            await this.captureSnapshot(project.id, 'auto', '', false, '定期自动核对')
          } catch (error) { this.logError('periodic reconciliation', error) }
        }
        this.changed()
      })()
    }, this.settings.scanIntervalMinutes * 60_000)
    this.scanTimer.unref?.()
  }

  private async copyFileAtomic(source: string, destination: string): Promise<void> {
    await fsp.mkdir(path.dirname(destination), { recursive: true })
    const temp = path.join(path.dirname(destination), `.projectkeeper-${crypto.randomUUID()}.tmp`)
    try {
      await fsp.copyFile(source, temp)
      try {
        await fsp.rename(temp, destination)
      } catch (error) {
        if (!fs.existsSync(destination)) throw error
        await fsp.rm(destination, { force: true })
        await fsp.rename(temp, destination)
      }
    } finally {
      await fsp.rm(temp, { force: true }).catch(() => undefined)
    }
  }

  async addItems(projectId: string, sourcePaths: string[], targetRelative?: string | null): Promise<AddItemsResult> {
    return this.withProjectLock(projectId, () => this.addItemsUnlocked(projectId, sourcePaths, targetRelative))
  }

  private async addItemsUnlocked(projectId: string, sourcePaths: string[], targetRelative?: string | null): Promise<AddItemsResult> {
    const project = this.requireProject(projectId)
    const result: AddItemsResult = { projectId, added: 0, unchanged: 0, versioned: 0, messages: [] }
    let changedOnDisk = false
    let safetyCaptured = false
    const targetRoot = targetRelative ? resolveInside(project.root_path, targetRelative) : undefined
    if (targetRoot) await fsp.mkdir(targetRoot, { recursive: true })

    for (const source of sourcePaths) {
      if (!fs.existsSync(source)) {
        result.messages.push(`找不到：${source}`)
        continue
      }
      const sourceResolved = path.resolve(source)
      const stat = await fsp.stat(sourceResolved)
      if (stat.isDirectory()) {
        if (sourceResolved === path.resolve(project.root_path) || project.root_path.startsWith(`${sourceResolved}${path.sep}`)) {
          result.messages.push(`已跳过项目自身：${path.basename(sourceResolved)}`)
          continue
        }
        const relative = targetRelative
          ? path.posix.join(targetRelative.replace(/\\/g, '/'), path.basename(sourceResolved))
          : path.posix.join(COMPLETE_FOLDER_NAME, path.basename(sourceResolved))
        const destination = resolveInside(project.root_path, relative)
        let replacing = false
        if (fs.existsSync(destination)) {
          const destinationStat = await fsp.stat(destination)
          if (!destinationStat.isDirectory()) {
            this.addFolderConflict(projectId, sourceResolved, destination)
            result.messages.push(`“${path.basename(sourceResolved)}”与已有同名文件冲突，已放入待确认，原内容未改动`)
            continue
          }
          if (await treesEqual(sourceResolved, destination)) {
            result.unchanged += 1
            result.messages.push(`“${path.basename(sourceResolved)}”已经存在且内容相同`)
            continue
          }
          replacing = true
        }
        const stage = path.join(this.paths.staging, newId('folder'))
        const backup = path.join(this.paths.staging, newId('replaced-folder'))
        try {
          await fsp.cp(sourceResolved, stage, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, dereference: false })
          if (!(await treesEqual(sourceResolved, stage))) throw new Error(`“${path.basename(sourceResolved)}”复制校验失败`)
          await fsp.mkdir(path.dirname(destination), { recursive: true })
          if (replacing) {
            // A changed whole folder with the same name is a new version. Keep the
            // previous working folder aside until the verified copy is in place.
            if (!safetyCaptured) {
              await this.captureUnlocked(projectId, 'safety', '接收完整文件夹新版本前', false, '覆盖文件夹前保护当前状态')
              safetyCaptured = true
            }
            await fsp.rename(destination, backup)
            try {
              await fsp.rename(stage, destination)
            } catch (error) {
              if (!fs.existsSync(destination) && fs.existsSync(backup)) await fsp.rename(backup, destination).catch(() => undefined)
              throw error
            }
            await fsp.rm(backup, { recursive: true, force: true }).catch(() => undefined)
            result.versioned += 1
            result.messages.push(`“${path.basename(sourceResolved)}”已保存为此文件夹的新版本`)
          } else {
            await fsp.rename(stage, destination)
            result.added += 1
          }
          changedOnDisk = true
        } finally {
          await fsp.rm(stage, { recursive: true, force: true }).catch(() => undefined)
          await fsp.rm(backup, { recursive: true, force: true }).catch(() => undefined)
        }
      } else if (stat.isFile()) {
        const name = path.basename(sourceResolved)
        const relativeDir = targetRelative ? toPosix(targetRelative) : classifyFileName(name)
        const relative = path.posix.join(relativeDir, name)
        const destination = resolveInside(project.root_path, relative)
        if (path.resolve(destination) === sourceResolved) {
          result.unchanged += 1
          continue
        }
        if (fs.existsSync(destination)) {
          const [sourceHash, destinationHash] = await Promise.all([sha256File(sourceResolved), sha256File(destination)])
          if (sourceHash === destinationHash) {
            result.unchanged += 1
            continue
          }
          if (!safetyCaptured) {
            await this.captureUnlocked(projectId, 'safety', '接收同名新内容前', false, '覆盖前保护当前文件')
            safetyCaptured = true
          }
          await this.copyFileAtomic(sourceResolved, destination)
          result.versioned += 1
          changedOnDisk = true
        } else {
          await this.copyFileAtomic(sourceResolved, destination)
          result.added += 1
          changedOnDisk = true
        }
      }
    }
    if (changedOnDisk) {
      await this.captureUnlocked(projectId, 'operation', '', false, '导入或归档文件')
      this.changed()
    }
    return result
  }

  private addFolderConflict(projectId: string, source: string, destination: string): void {
    const project = this.db.getProject(projectId)!
    const item: PendingItem = {
      id: newId('pnd'),
      kind: 'folder_conflict',
      sourcePaths: [source],
      suggestedName: path.basename(source),
      candidateProjects: [{ id: projectId, name: project.name }],
      message: `目标中已有同名文件夹“${path.basename(destination)}”且内容不同，为避免覆盖已保留原文件。`,
      createdAt: new Date().toISOString()
    }
    this.db.insertPending(item)
  }

  listRoutingRules(projectId: string): RoutingRule[] {
    this.requireProject(projectId)
    return this.db.listRoutingRules(projectId)
  }

  addRoutingRule(projectId: string, kind: RoutingRuleKind, rawValue: string): RoutingRule {
    const project = this.db.getProject(projectId)
    if (!project) throw new Error('找不到要设置规则的项目')
    let value: string
    let displayValue: string
    if (kind === 'directory') {
      if (!rawValue || !path.isAbsolute(rawValue)) throw new Error('请选择有效的来源文件夹')
      const resolved = path.resolve(rawValue)
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw new Error('来源文件夹当前不存在')
      if (!isLearnableSourceDirectory(resolved)) throw new Error('桌面、下载、文档、用户目录和临时目录属于通用位置，请使用文件名识别词')
      value = normalizeDirectoryPath(resolved)
      displayValue = resolved
    } else if (kind === 'keyword') {
      const checked = validateKeyword(rawValue)
      value = checked.value
      displayValue = checked.displayValue
    } else {
      throw new Error('不支持的自动归入规则')
    }
    const existing = this.db.getRoutingRuleByValue(projectId, kind, value)
    if (existing) {
      if (!existing.enabled) {
        this.db.setRoutingRuleEnabled(existing.id, true)
        this.changed()
      }
      return this.db.getRoutingRule(existing.id)!
    }
    const rule: RoutingRule = {
      id: newId('rul'),
      projectId,
      kind,
      value,
      displayValue,
      enabled: true,
      createdAt: new Date().toISOString()
    }
    this.db.insertRoutingRule(rule)
    this.changed()
    return this.db.getRoutingRule(rule.id)!
  }

  setRoutingRuleEnabled(ruleId: string, enabled: boolean): RoutingRule {
    const rule = this.db.getRoutingRule(ruleId)
    if (!rule) throw new Error('找不到这条自动归入规则')
    this.db.setRoutingRuleEnabled(ruleId, enabled)
    this.changed()
    return this.db.getRoutingRule(ruleId)!
  }

  removeRoutingRule(ruleId: string): void {
    if (!this.db.getRoutingRule(ruleId)) return
    this.db.removeRoutingRule(ruleId)
    this.changed()
  }

  private sourceDirectory(source: string): string {
    const absolute = path.resolve(source)
    return fs.existsSync(absolute) && fs.statSync(absolute).isDirectory() ? absolute : path.dirname(absolute)
  }

  getAssignmentSuggestions(sourcePaths: string[], projectId: string): AssignmentSuggestions {
    const project = this.db.getProject(projectId)
    if (!project) throw new Error('找不到所选项目')
    const source = sourcePaths.find(item => fs.existsSync(item))
    if (!source) return { keywordSuggestions: [] }
    const directory = this.sourceDirectory(source)
    const folder = isLearnableSourceDirectory(directory)
      ? { value: normalizeDirectoryPath(directory), displayValue: directory, sourceDirectory: directory }
      : undefined
    return {
      folder,
      keywordSuggestions: suggestKeyword(path.basename(source), project.name)
    }
  }

  private decideIncoming(source: string): RoutingDecision {
    const absolute = path.resolve(source)
    const stat = fs.statSync(absolute)
    const isDirectory = stat.isDirectory()
    const locationDirectory = isDirectory ? absolute : path.dirname(absolute)
    const rawName = isDirectory ? path.basename(absolute) : path.parse(absolute).name
    const cleanedName = cleanProjectName(rawName)
    const enabledRules = this.db.listAllRoutingRules(true)

    // A learned source folder is the strongest contextual signal. If nested rules
    // exist, the longest matching directory is the most specific one.
    const directoryRules = enabledRules
      .filter(rule => rule.kind === 'directory' && isDirectoryInside(locationDirectory, rule.value))
      .sort((a, b) => b.value.length - a.value.length)
    if (directoryRules.length) {
      const longest = directoryRules[0].value.length
      const mostSpecific = directoryRules.filter(rule => rule.value.length === longest)
      const projectIds = [...new Set(mostSpecific.map(rule => rule.projectId))]
      const candidates = projectIds.map(id => this.db.getProject(id)).filter((row): row is ProjectRow => Boolean(row))
      if (candidates.length === 1) {
        return {
          sourcePath: source, projectId: candidates[0].id, projectName: candidates[0].name,
          candidates: [{ id: candidates[0].id, name: candidates[0].name }], reason: 'directory', matchedValue: mostSpecific[0].displayValue
        }
      }
      return {
        sourcePath: source, candidates: candidates.map(row => ({ id: row.id, name: row.name })), reason: 'ambiguous', matchedValue: mostSpecific[0].displayValue
      }
    }

    // Compare the cleaned file stem and the containing folder against exact project
    // names and aliases. This is where older versions ignored the parent folder.
    const exactNames = [cleanedName]
    exactNames.push(cleanProjectName(path.basename(isDirectory ? path.dirname(absolute) : locationDirectory)))
    const exactProjects = new Map<string, ProjectRow>()
    let exactMatched = ''
    for (const candidate of exactNames) {
      const alias = normalizedName(candidate)
      if (!alias) continue
      const matches = this.db.findProjectsByAlias(alias)
      if (matches.length && !exactMatched) exactMatched = candidate
      for (const match of matches) exactProjects.set(match.id, match)
    }
    if (exactProjects.size === 1) {
      const project = [...exactProjects.values()][0]
      return { sourcePath: source, projectId: project.id, projectName: project.name, candidates: [{ id: project.id, name: project.name }], reason: 'name', matchedValue: exactMatched }
    }
    if (exactProjects.size > 1) {
      const candidates = [...exactProjects.values()].map(row => ({ id: row.id, name: row.name }))
      return { sourcePath: source, candidates, reason: 'ambiguous', matchedValue: exactMatched }
    }

    const searchableName = normalizeKeyword(rawName)
    const matchingKeywords = enabledRules.filter(rule => rule.kind === 'keyword' && searchableName.includes(rule.value))
    const keywordProjectIds = [...new Set(matchingKeywords.map(rule => rule.projectId))]
    if (keywordProjectIds.length === 1) {
      const project = this.db.getProject(keywordProjectIds[0])
      if (project) {
        const matchedRule = matchingKeywords.find(rule => rule.projectId === project.id)!
        return { sourcePath: source, projectId: project.id, projectName: project.name, candidates: [{ id: project.id, name: project.name }], reason: 'keyword', matchedValue: matchedRule.displayValue }
      }
    }
    if (keywordProjectIds.length > 1) {
      const candidates: RoutingDecision['candidates'] = []
      const seen = new Set<string>()
      for (const rule of matchingKeywords) {
        if (seen.has(rule.projectId)) continue
        const project = this.db.getProject(rule.projectId)
        if (!project) continue
        seen.add(project.id)
        candidates.push({ id: project.id, name: project.name })
      }
      return { sourcePath: source, candidates, reason: 'ambiguous', matchedValue: matchingKeywords.map(rule => rule.displayValue).join('、') }
    }
    return { sourcePath: source, candidates: [], reason: 'unmatched' }
  }

  previewIncoming(sourcePaths: string[]): RoutingDecision[] {
    return sourcePaths.filter(source => fs.existsSync(source)).map(source => this.decideIncoming(source))
  }

  async routeIncoming(sourcePaths: string[]): Promise<RoutingResult> {
    const groups = new Map<string, string[]>()
    const pending: PendingItem[] = []
    const decisions: RoutingDecision[] = []
    for (const source of sourcePaths) {
      if (!fs.existsSync(source)) continue
      const decision = this.decideIncoming(source)
      decisions.push(decision)
      if (decision.projectId) {
        const list = groups.get(decision.projectId) ?? []
        list.push(source)
        groups.set(decision.projectId, list)
        continue
      }
      const rawName = path.basename(source, path.extname(source))
      const cleaned = cleanProjectName(rawName)
      const item: PendingItem = {
        id: newId('pnd'),
        kind: decision.reason === 'ambiguous' ? 'ambiguous' : 'unmatched',
        sourcePaths: [source],
        suggestedName: cleaned || rawName,
        candidateProjects: decision.candidates,
        message: decision.reason === 'ambiguous'
          ? `“${decision.matchedValue ?? '当前线索'}”可以对应多个项目，请选择归档目标。`
          : '没有找到可以确定归入的项目，请选择已有项目或创建一个新项目。',
        createdAt: new Date().toISOString()
      }
      this.db.insertPending(item)
      pending.push(item)
    }
    const results: RoutingResult['results'] = []
    for (const [projectId, sources] of groups) {
      const project = this.db.getProject(projectId)!
      const result = await this.addItems(projectId, sources, null)
      results.push({ projectId, projectName: project.name, paths: sources })
      if (result.messages.length) this.changed()
    }
    if (pending.length) this.changed()
    return { routed: results.flatMap(group => group.paths), pending, results, decisions }
  }

  listPending(): PendingItem[] {
    return this.db.listPending()
  }

  async resolvePendingAsExisting(id: string, projectId: string, remember: RememberAssignmentOptions = {}): Promise<AddItemsResult> {
    const pending = this.db.getPending(id)
    if (!pending) throw new Error('待确认事项已经处理')
    if (pending.kind === 'folder_conflict') throw new Error('同名文件夹需要先改名或手动整理')
    const directoryRule = remember.rememberFolder ? this.sourceDirectory(pending.sourcePaths[0]) : undefined
    if (directoryRule && !isLearnableSourceDirectory(directoryRule)) throw new Error('这个来源属于通用目录，不能用文件夹规则记住')
    const keywords = parseKeywordInput(remember.keywords ?? []).map(value => validateKeyword(value).displayValue)
    const result = await this.addItems(projectId, pending.sourcePaths, null)
    // Rules are saved only after the current file imported successfully.
    if (directoryRule) this.addRoutingRule(projectId, 'directory', directoryRule)
    for (const keyword of keywords) this.addRoutingRule(projectId, 'keyword', keyword)
    this.db.removePending(id)
    this.changed()
    return result
  }

  async resolvePendingAsNew(id: string, name: string): Promise<CreateProjectResult> {
    const pending = this.db.getPending(id)
    if (!pending) throw new Error('待确认事项已经处理')
    const result = await this.createProject({ name, sourcePaths: pending.sourcePaths })
    this.db.removePending(id)
    this.changed()
    return result
  }

  dismissPending(id: string): void {
    this.db.removePending(id)
    this.changed()
  }

  getFileHistory(projectId: string, fileId: string): FileVersionView[] {
    this.requireProject(projectId)
    const latest = this.db.latestSnapshot(projectId)
    const rows = this.db.all<{
      snapshot_id: string
      created_at: string
      kind: SnapshotKind
      note: string
      reason: string
      pinned: number
      path: string
      hash: string
      size: number
    }>(
      `SELECT s.id AS snapshot_id, s.created_at, s.kind, s.note, s.reason, s.pinned, e.path, e.hash, e.size
       FROM snapshot_entries e JOIN snapshots s ON s.id = e.snapshot_id
       WHERE s.project_id = ? AND e.file_id = ? ORDER BY s.created_at DESC, s.rowid DESC`,
      projectId, fileId
    )
    return rows.map(row => ({
      snapshotId: row.snapshot_id,
      createdAt: row.created_at,
      kind: row.kind,
      note: row.note,
      reason: row.reason,
      pinned: Boolean(row.pinned),
      path: row.path,
      hash: row.hash,
      size: row.size,
      existsInCurrent: latest ? this.db.getEntries(latest.id).some(entry => entry.fileId === fileId) : false,
      isCurrent: latest ? row.snapshot_id === latest.id : false
    }))
  }

  async saveMilestone(projectId: string, note: string, pinned: boolean): Promise<SnapshotSummary> {
    const result = await this.captureSnapshot(projectId, 'manual', note.trim(), pinned, pinned ? '手动保存并固定重要版本' : '手动保存版本')
    this.changed()
    return result
  }

  planSnapshotRestore(projectId: string, snapshotId: string): SnapshotDiff {
    this.requireProject(projectId)
    const target = this.db.getSnapshot(snapshotId)
    if (!target || target.project_id !== projectId) throw new Error('找不到要恢复的版本')
    const current = this.db.latestSnapshot(projectId)
    const currentEntries = current ? this.db.getEntries(current.id) : []
    const targetEntries = this.db.getEntries(snapshotId)
    const currentMap = new Map(currentEntries.map(entry => [entry.path, entry]))
    const targetMap = new Map(targetEntries.map(entry => [entry.path, entry]))
    const items: SnapshotDiff['items'] = []
    let added = 0
    let replaced = 0
    let removed = 0
    let unchanged = 0
    for (const entry of targetEntries) {
      const existing = currentMap.get(entry.path)
      if (!existing) { items.push({ path: entry.path, action: 'add', newSize: entry.size }); added += 1 }
      else if (existing.hash !== entry.hash) { items.push({ path: entry.path, action: 'replace', oldSize: existing.size, newSize: entry.size }); replaced += 1 }
      else unchanged += 1
    }
    for (const entry of currentEntries) {
      if (!targetMap.has(entry.path)) { items.push({ path: entry.path, action: 'remove', oldSize: entry.size }); removed += 1 }
    }
    return { fromSnapshotId: current?.id, toSnapshotId: snapshotId, items, added, replaced, removed, unchanged }
  }

  private async writeBlobToFile(hash: string, destination: string): Promise<void> {
    const source = this.blobPath(hash)
    if (!fs.existsSync(source)) throw new Error('版本库缺少这份历史内容，暂时无法恢复')
    await this.copyFileAtomic(source, destination)
  }

  async restoreSnapshot(projectId: string, snapshotId: string): Promise<SnapshotSummary> {
    return this.withProjectLock(projectId, async () => {
      const project = this.requireProject(projectId)
      const target = this.db.getSnapshot(snapshotId)
      if (!target || target.project_id !== projectId) throw new Error('找不到要恢复的版本')
      await this.captureUnlocked(projectId, 'safety', '恢复项目前', false, '恢复前保护当前状态')
      const before = this.db.latestSnapshot(projectId)!
      const beforeEntries = this.db.getEntries(before.id)
      const targetEntries = this.db.getEntries(snapshotId)
      const targetPaths = new Set(targetEntries.map(entry => entry.path))
      const extras = beforeEntries.filter(entry => !targetPaths.has(entry.path)).map(entry => entry.path)
      if (extras.length) await this.movePathsToRecycleUnlocked(projectId, extras)
      for (const entry of targetEntries) {
        const destination = resolveInside(project.root_path, entry.path)
        if (fs.existsSync(destination)) {
          try {
            if ((await fsp.stat(destination)).isFile() && (await sha256File(destination)) === entry.hash) continue
          } catch { /* replace a changing file from the verified blob */ }
        }
        await this.writeBlobToFile(entry.hash, destination)
      }
      await removeEmptyDirectories(project.root_path)
      const snapshot = await this.captureUnlocked(projectId, 'restore', `恢复自 ${new Date(target.created_at).toLocaleString('zh-CN')}`, false, '恢复整个项目')
      this.changed()
      return snapshot
    })
  }

  async restoreSnapshotTo(projectId: string, snapshotId: string, destinationParent?: string): Promise<{ destination: string; restored: number }> {
    const project = this.requireProject(projectId)
    const target = this.db.getSnapshot(snapshotId)
    if (!target || target.project_id !== projectId) throw new Error('找不到要恢复的版本')
    const destination = await uniqueAvailablePath(path.join(destinationParent ?? this.paths.projects, `${project.name}_恢复_${this.sortableTime()}`))
    const entries = this.db.getEntries(snapshotId)
    await this.materializeSnapshotAt(entries, destination)
    this.changed()
    return { destination, restored: entries.length }
  }

  private async materializeSnapshotAt(entries: SnapshotEntry[], destination: string): Promise<void> {
    const stage = path.join(path.dirname(destination), `.projectkeeper-${crypto.randomUUID()}-restore`)
    await fsp.mkdir(stage, { recursive: true })
    try {
      for (const entry of entries) {
        const target = resolveInside(stage, entry.path)
        await fsp.mkdir(path.dirname(target), { recursive: true })
        const blob = this.blobPath(entry.hash)
        if (!fs.existsSync(blob)) throw new Error(`版本库缺少文件：${entry.path}`)
        await fsp.copyFile(blob, target)
        if ((await sha256File(target)) !== entry.hash) throw new Error(`恢复校验失败：${entry.path}`)
      }
      await fsp.rename(stage, destination)
    } catch (error) {
      await fsp.rm(stage, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  async restoreFileVersion(projectId: string, snapshotId: string, relativePath: string): Promise<SnapshotSummary> {
    return this.withProjectLock(projectId, async () => {
      const project = this.requireProject(projectId)
      const target = this.db.getSnapshot(snapshotId)
      if (!target || target.project_id !== projectId) throw new Error('找不到这个文件版本')
      const entry = this.db.getEntries(snapshotId).find(item => item.path === relativePath)
      if (!entry) throw new Error('这个版本中没有该文件')
      await this.captureUnlocked(projectId, 'safety', '取回历史文件前', false, '恢复文件前保护当前状态')
      await this.writeBlobToFile(entry.hash, resolveInside(project.root_path, relativePath))
      const snapshot = await this.captureUnlocked(projectId, 'restore', `取回自 ${new Date(target.created_at).toLocaleString('zh-CN')}`, false, `恢复文件：${relativePath}`)
      this.changed()
      return snapshot
    })
  }

  async copyFileVersionTo(projectId: string, snapshotId: string, relativePath: string, destinationParent: string): Promise<string> {
    this.requireProject(projectId)
    const entry = this.db.getEntries(snapshotId).find(item => item.path === relativePath)
    if (!entry) throw new Error('这个版本中没有该文件')
    const parsed = path.parse(path.basename(relativePath))
    const stamp = this.sortableTime().replace(/[-_]/g, '')
    const candidate = path.join(destinationParent, `${parsed.name}_历史版本_${stamp}${parsed.ext}`)
    const destination = await uniqueAvailablePath(candidate)
    await this.writeBlobToFile(entry.hash, destination)
    return destination
  }

  async renameEntry(projectId: string, relativePath: string, newName: string): Promise<RenameResult> {
    return this.withProjectLock(projectId, async () => {
      const project = this.requireProject(projectId)
      const source = resolveInside(project.root_path, relativePath)
      if (!fs.existsSync(source)) throw new Error('要改名的文件已经不存在')
      if (!newName.trim() || /[\\/]|^[. ]+$/.test(newName) || /[<>:"|?*]/.test(newName)) throw new Error('文件名包含无法使用的字符')
      const destination = path.join(path.dirname(source), newName.trim())
      if (source === destination) return { path: relativePath }
      if (fs.existsSync(destination)) throw new Error('同一位置已经有同名文件或文件夹')
      await this.captureUnlocked(projectId, 'safety', '改名之前', false, '改名之前保护当前状态')
      await fsp.rename(source, destination)
      const newRelative = toPosix(path.relative(project.root_path, destination))
      await this.captureUnlocked(projectId, 'operation', '', false, `改名：${relativePath} → ${newRelative}`)
      this.changed()
      return { path: newRelative }
    })
  }

  async moveEntry(projectId: string, relativePath: string, targetDirectory: string): Promise<RenameResult> {
    return this.withProjectLock(projectId, async () => {
      const project = this.requireProject(projectId)
      const source = resolveInside(project.root_path, relativePath)
      const targetDir = resolveInside(project.root_path, targetDirectory)
      if (!fs.existsSync(source)) throw new Error('要移动的文件已经不存在')
      if (!fs.existsSync(targetDir) || !(await fsp.stat(targetDir)).isDirectory()) throw new Error('目标目录不存在')
      if (source === targetDir || targetDir.startsWith(`${source}${path.sep}`)) throw new Error('不能把文件夹移动到它自己里面')
      const destination = path.join(targetDir, path.basename(source))
      if (destination === source) return { path: relativePath }
      if (fs.existsSync(destination)) throw new Error('目标目录已经有同名文件或文件夹')
      await this.captureUnlocked(projectId, 'safety', '移动之前', false, '移动之前保护当前状态')
      await fsp.rename(source, destination)
      await removeEmptyDirectories(project.root_path)
      const newRelative = toPosix(path.relative(project.root_path, destination))
      await this.captureUnlocked(projectId, 'operation', '', false, `移动：${relativePath} → ${newRelative}`)
      this.changed()
      return { path: newRelative }
    })
  }

  async deleteEntries(projectId: string, requestedPaths: string[]): Promise<RecycleEntry> {
    return this.withProjectLock(projectId, async () => {
      this.requireProject(projectId)
      const paths = this.normalizeSelectedPaths(requestedPaths)
      if (!paths.length) throw new Error('请选择要删除的文件')
      await this.captureUnlocked(projectId, 'safety', '删除之前', false, '删除之前保护当前状态')
      const entry = await this.movePathsToRecycleUnlocked(projectId, paths)
      await this.captureUnlocked(projectId, 'operation', '', false, `移入回收站：${paths.join('、')}`)
      this.changed()
      return entry
    })
  }

  private normalizeSelectedPaths(paths: string[]): string[] {
    const unique = [...new Set(paths.map(value => value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean))]
    return unique.filter(candidate => !unique.some(other => other !== candidate && candidate.startsWith(`${other}/`)))
  }

  private async movePathsToRecycleUnlocked(projectId: string, relativePaths: string[]): Promise<RecycleEntry> {
    const project = this.requireProject(projectId)
    const paths = this.normalizeSelectedPaths(relativePaths)
    const existing = paths.filter(relative => fs.existsSync(resolveInside(project.root_path, relative)))
    const id = newId('rec')
    const job = path.join(this.paths.recycle, projectId, id)
    const filesRoot = path.join(job, 'files')
    await fsp.mkdir(filesRoot, { recursive: true })
    let bytes = 0
    for (const relative of existing) {
      const source = resolveInside(project.root_path, relative)
      const target = resolveInside(filesRoot, relative)
      if (fs.existsSync(target)) continue
      const stat = await fsp.stat(source)
      bytes += stat.isDirectory() ? await directoryBytes(source) : stat.size
      await fsp.mkdir(path.dirname(target), { recursive: true })
      await fsp.rename(source, target)
    }
    const metadata: RecycleMetadata = {
      id, projectId, projectName: project.name, createdAt: new Date().toISOString(), items: existing, bytes
    }
    await fsp.writeFile(path.join(job, 'metadata.json'), JSON.stringify(metadata, null, 2), 'utf8')
    await removeEmptyDirectories(project.root_path)
    return { ...metadata }
  }

  async listRecycle(): Promise<RecycleEntry[]> {
    const result: RecycleEntry[] = []
    if (!fs.existsSync(this.paths.recycle)) return result
    for (const projectDir of await fsp.readdir(this.paths.recycle, { withFileTypes: true })) {
      if (!projectDir.isDirectory()) continue
      const projectPath = path.join(this.paths.recycle, projectDir.name)
      for (const job of await fsp.readdir(projectPath, { withFileTypes: true })) {
        if (!job.isDirectory()) continue
        try {
          const metadata = JSON.parse(await fsp.readFile(path.join(projectPath, job.name, 'metadata.json'), 'utf8')) as RecycleMetadata
          result.push({ ...metadata })
        } catch { /* incomplete recycle job is ignored until cleanup */ }
      }
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async restoreRecycle(id: string): Promise<void> {
    const entry = (await this.listRecycle()).find(item => item.id === id)
    if (!entry) throw new Error('回收站中找不到这份内容')
    const project = this.requireProject(entry.projectId)
    return this.withProjectLock(project.id, async () => {
      for (const relative of entry.items) {
        if (fs.existsSync(resolveInside(project.root_path, relative))) throw new Error(`“${relative}”的位置已经存在文件，无法直接恢复`)
      }
      await this.captureUnlocked(project.id, 'safety', '从回收站恢复前', false, '恢复前保护当前状态')
      const job = path.join(this.paths.recycle, entry.projectId, entry.id)
      for (const relative of entry.items) {
        const source = resolveInside(path.join(job, 'files'), relative)
        const destination = resolveInside(project.root_path, relative)
        if (!fs.existsSync(source)) throw new Error(`回收站中的“${relative}”不完整`)
        await fsp.mkdir(path.dirname(destination), { recursive: true })
        await fsp.rename(source, destination)
      }
      await fsp.rm(job, { recursive: true, force: true })
      await this.captureUnlocked(project.id, 'restore', '', false, `从回收站恢复：${entry.items.join('、')}`)
      this.changed()
    })
  }

  async getStorageInfo(): Promise<StorageInfo> {
    const [projectsBytes, vaultBytes, recycleBytes] = await Promise.all([
      directoryBytes(this.paths.projects), directoryBytes(this.paths.vault), directoryBytes(this.paths.recycle)
    ])
    let freeBytes = 0
    try {
      const stats = fs.statfsSync(this.paths.dataRoot)
      freeBytes = Number(stats.bavail) * Number(stats.bsize)
    } catch { /* optional disk measurement */ }
    const count = (sql: string) => this.db.get<{ count: number }>(sql)?.count ?? 0
    return {
      dataRoot: this.paths.dataRoot,
      projectsBytes,
      vaultBytes,
      recycleBytes,
      totalBytes: projectsBytes + vaultBytes + recycleBytes,
      freeBytes,
      projectCount: count('SELECT COUNT(*) AS count FROM projects'),
      snapshotCount: count('SELECT COUNT(*) AS count FROM snapshots'),
      blobCount: count('SELECT COUNT(*) AS count FROM (SELECT DISTINCT hash FROM snapshot_entries)'),
      settings: this.settings
    }
  }

  getSettings(): AppSettings {
    return { ...this.settings }
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    this.settings = {
      autoSnapshot: patch.autoSnapshot ?? this.settings.autoSnapshot,
      scanIntervalMinutes: Math.min(120, Math.max(1, patch.scanIntervalMinutes ?? this.settings.scanIntervalMinutes)),
      startOnLogin: patch.startOnLogin ?? this.settings.startOnLogin
    }
    writeSettings(this.paths, this.settings)
    this.restartPeriodicScan()
    this.changed()
    return { ...this.settings }
  }

  private sortableTime(date = new Date()): string {
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  }
}
