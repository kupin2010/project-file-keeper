export const CATEGORY_NAMES = [
  '演示文稿',
  '文档',
  '表格',
  '图片',
  '音视频',
  '设计稿',
  '压缩包',
  '其他'
] as const

export type CategoryName = (typeof CATEGORY_NAMES)[number]

export type SnapshotKind = 'initial' | 'import' | 'auto' | 'manual' | 'safety' | 'restore' | 'operation'

export interface SnapshotEntry {
  fileId: string
  path: string
  hash: string
  size: number
  mtimeMs: number
}

export interface SnapshotSummary {
  id: string
  projectId: string
  createdAt: string
  kind: SnapshotKind
  note: string
  pinned: boolean
  reason: string
  entryCount: number
  totalSize: number
}

export interface SnapshotDetail extends SnapshotSummary {
  entries: SnapshotEntry[]
}

export interface ProjectSummary {
  id: string
  name: string
  path: string
  createdAt: string
  updatedAt: string
  fileCount: number
  totalSize: number
  versionCount: number
  lastSnapshot?: SnapshotSummary
  status: 'ready' | 'missing' | 'scanning'
  protected?: boolean
}

export interface SecurityStatus {
  configured: boolean
  enabled: boolean
  unlocked: boolean
  unlockExpiresAt?: string
  remainingSeconds: number
  protectedProjectIds: string[]
  systemDriverAvailable: false
}

export interface SecurityAuthResult {
  ok: boolean
  message?: string
  status: SecurityStatus
}

export interface ProjectDetail {
  project: ProjectSummary
  snapshots: SnapshotSummary[]
  entries: SnapshotEntry[]
}

export interface FileVersionView {
  snapshotId: string
  createdAt: string
  kind: SnapshotKind
  note: string
  reason: string
  pinned: boolean
  path: string
  hash: string
  size: number
  existsInCurrent: boolean
  isCurrent: boolean
}

export interface DropInspection {
  path: string
  name: string
  kind: 'directory' | 'file' | 'missing'
  cleanedName: string
}

export interface CreateProjectInput {
  name: string
  sourcePaths?: string[]
}

export interface CreateProjectResult {
  project: ProjectSummary
  created: boolean
  importedCount: number
  warnings: string[]
}

export interface AddItemsResult {
  projectId: string
  added: number
  unchanged: number
  versioned: number
  messages: string[]
}

export interface SnapshotDiffItem {
  path: string
  action: 'add' | 'replace' | 'remove'
  oldSize?: number
  newSize?: number
}

export interface SnapshotDiff {
  fromSnapshotId?: string
  toSnapshotId: string
  items: SnapshotDiffItem[]
  added: number
  replaced: number
  removed: number
  unchanged: number
}

export interface RecycleEntry {
  id: string
  projectId: string
  projectName: string
  createdAt: string
  items: string[]
  bytes: number
}

export interface PendingItem {
  id: string
  kind: 'unmatched' | 'ambiguous' | 'folder_conflict'
  sourcePaths: string[]
  suggestedName: string
  candidateProjects: Array<{ id: string; name: string }>
  message: string
  createdAt: string
}

export interface StorageInfo {
  dataRoot: string
  projectsBytes: number
  vaultBytes: number
  recycleBytes: number
  totalBytes: number
  freeBytes: number
  projectCount: number
  snapshotCount: number
  blobCount: number
  settings: AppSettings
}

export interface AppSettings {
  autoSnapshot: boolean
  scanIntervalMinutes: number
  startOnLogin: boolean
}

export interface RenameResult {
  path: string
}

export interface RoutingResult {
  routed: string[]
  pending: PendingItem[]
  results: Array<{ projectId: string; projectName: string; paths: string[] }>
  decisions: RoutingDecision[]
}

export type RoutingRuleKind = 'directory' | 'keyword'

export interface RoutingRule {
  id: string
  projectId: string
  kind: RoutingRuleKind
  value: string
  displayValue: string
  enabled: boolean
  createdAt: string
}

export interface RoutingDecision {
  sourcePath: string
  projectId?: string
  projectName?: string
  candidates: Array<{ id: string; name: string }>
  reason: 'explicit' | 'directory' | 'name' | 'keyword' | 'ambiguous' | 'unmatched'
  matchedValue?: string
}

export interface AssignmentSuggestions {
  folder?: { value: string; displayValue: string; sourceDirectory: string }
  keywordSuggestions: string[]
}

export interface RememberAssignmentOptions {
  rememberFolder?: boolean
  keywords?: string[]
}

export interface DesktopApi {
  cleanupProjectName(value: string): Promise<string>
  inspectDropPaths(paths: string[]): Promise<DropInspection[]>
  getPathForFile(file: File): string
  chooseFolders(): Promise<string[]>
  chooseRecoveryFolder(): Promise<string | null>
  createProject(input: CreateProjectInput): Promise<CreateProjectResult>
  listProjects(): Promise<ProjectSummary[]>
  getProject(projectId: string): Promise<ProjectDetail>
  addItems(projectId: string, sourcePaths: string[], targetRelative?: string | null): Promise<AddItemsResult>
  previewIncoming(sourcePaths: string[]): Promise<RoutingDecision[]>
  routeIncoming(sourcePaths: string[]): Promise<RoutingResult>
  listPending(): Promise<PendingItem[]>
  resolvePendingAsExisting(id: string, projectId: string, remember?: RememberAssignmentOptions): Promise<AddItemsResult>
  resolvePendingAsNew(id: string, name: string): Promise<CreateProjectResult>
  dismissPending(id: string): Promise<void>
  getAssignmentSuggestions(sourcePaths: string[], projectId: string): Promise<AssignmentSuggestions>
  listRoutingRules(projectId: string): Promise<RoutingRule[]>
  addRoutingRule(projectId: string, kind: RoutingRuleKind, value: string): Promise<RoutingRule>
  setRoutingRuleEnabled(ruleId: string, enabled: boolean): Promise<RoutingRule>
  removeRoutingRule(ruleId: string): Promise<void>
  getSnapshot(projectId: string, snapshotId: string): Promise<SnapshotDetail>
  getFileHistory(projectId: string, fileId: string): Promise<FileVersionView[]>
  saveMilestone(projectId: string, note: string, pinned: boolean): Promise<SnapshotSummary>
  planSnapshotRestore(projectId: string, snapshotId: string): Promise<SnapshotDiff>
  restoreSnapshot(projectId: string, snapshotId: string): Promise<SnapshotSummary>
  restoreSnapshotTo(projectId: string, snapshotId: string): Promise<{ destination: string; restored: number }>
  restoreFileVersion(projectId: string, snapshotId: string, relativePath: string): Promise<SnapshotSummary>
  restoreFileCopyTo(projectId: string, snapshotId: string, relativePath: string): Promise<string>
  renameEntry(projectId: string, relativePath: string, newName: string): Promise<RenameResult>
  moveEntry(projectId: string, relativePath: string, targetDirectory: string): Promise<RenameResult>
  deleteEntries(projectId: string, relativePaths: string[]): Promise<RecycleEntry>
  listRecycle(): Promise<RecycleEntry[]>
  restoreRecycle(id: string): Promise<void>
  openFile(projectId: string, relativePath: string): Promise<void>
  revealEntry(projectId: string, relativePath?: string): Promise<void>
  openDataRoot(): Promise<void>
  getStorageInfo(): Promise<StorageInfo>
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>
  onLibraryChanged(callback: () => void): () => void
  getSecurityStatus(): Promise<SecurityStatus>
  enableSecurity(password: string): Promise<{ status: SecurityStatus; recoveryKey: string }>
  unlockSecurity(password: string): Promise<SecurityAuthResult>
  lockSecurity(): Promise<SecurityStatus>
  disableSecurity(password: string): Promise<SecurityAuthResult>
  reenableSecurity(password: string): Promise<SecurityAuthResult>
  resetSecurityPassword(recoveryKey: string, newPassword: string): Promise<{ status: SecurityStatus; recoveryKey: string }>
  setProjectProtection(projectId: string, protect: boolean, password: string): Promise<SecurityAuthResult>
  authorizeProtectedDelete(projectId: string, password: string): Promise<{ ok: boolean; message?: string; token?: string }>
  deleteEntriesProtected(projectId: string, paths: string[], token: string): Promise<RecycleEntry>
}

export interface RendererEventMap {
  'library:changed': undefined
}
