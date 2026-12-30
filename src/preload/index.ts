import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { DesktopApi } from '../shared/types'

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> => ipcRenderer.invoke(channel, ...args) as Promise<T>

const api: DesktopApi = {
  cleanupProjectName: value => invoke('project:clean-name', value),
  inspectDropPaths: paths => invoke('drop:inspect', paths),
  getPathForFile: file => webUtils.getPathForFile(file),
  chooseFolders: () => invoke('dialog:choose-folders'),
  chooseRecoveryFolder: () => invoke('dialog:choose-recovery-folder'),
  createProject: input => invoke('project:create', input),
  listProjects: () => invoke('project:list'),
  getProject: projectId => invoke('project:get', projectId),
  addItems: (projectId, sourcePaths, targetRelative) => invoke('project:add-items', projectId, sourcePaths, targetRelative),
  previewIncoming: sourcePaths => invoke('library:preview-incoming', sourcePaths),
  routeIncoming: sourcePaths => invoke('library:route-incoming', sourcePaths),
  listPending: () => invoke('pending:list'),
  resolvePendingAsExisting: (id, projectId, remember) => invoke('pending:resolve-existing', id, projectId, remember),
  resolvePendingAsNew: (id, name) => invoke('pending:resolve-new', id, name),
  dismissPending: id => invoke('pending:dismiss', id),
  getAssignmentSuggestions: (sourcePaths, projectId) => invoke('assignment:suggestions', sourcePaths, projectId),
  listRoutingRules: projectId => invoke('routing:list', projectId),
  addRoutingRule: (projectId, kind, value) => invoke('routing:add', projectId, kind, value),
  setRoutingRuleEnabled: (ruleId, enabled) => invoke('routing:set-enabled', ruleId, enabled),
  removeRoutingRule: ruleId => invoke('routing:remove', ruleId),
  getSnapshot: (projectId, snapshotId) => invoke('version:get-snapshot', projectId, snapshotId),
  getFileHistory: (projectId, fileId) => invoke('version:file-history', projectId, fileId),
  saveMilestone: (projectId, note, pinned) => invoke('version:save-milestone', projectId, note, pinned),
  planSnapshotRestore: (projectId, snapshotId) => invoke('version:plan-restore', projectId, snapshotId),
  restoreSnapshot: (projectId, snapshotId) => invoke('version:restore-snapshot', projectId, snapshotId),
  restoreSnapshotTo: (projectId, snapshotId) => invoke('version:restore-snapshot-to', projectId, snapshotId),
  restoreFileVersion: (projectId, snapshotId, relativePath) => invoke('version:restore-file', projectId, snapshotId, relativePath),
  restoreFileCopyTo: (projectId, snapshotId, relativePath) => invoke('version:copy-file-to', projectId, snapshotId, relativePath),
  renameEntry: (projectId, relativePath, newName) => invoke('file:rename', projectId, relativePath, newName),
  moveEntry: (projectId, relativePath, targetDirectory) => invoke('file:move', projectId, relativePath, targetDirectory),
  deleteEntries: (projectId, relativePaths) => invoke('file:delete', projectId, relativePaths),
  listRecycle: () => invoke('recycle:list'),
  restoreRecycle: id => invoke('recycle:restore', id),
  openFile: (projectId, relativePath) => invoke('file:open', projectId, relativePath),
  revealEntry: (projectId, relativePath) => invoke('file:reveal', projectId, relativePath),
  openDataRoot: () => invoke('app:open-data-root'),
  getStorageInfo: () => invoke('storage:get'),
  updateSettings: patch => invoke('settings:update', patch),
  getSecurityStatus: () => invoke('security:status'),
  enableSecurity: password => invoke('security:enable', password),
  unlockSecurity: password => invoke('security:unlock', password),
  lockSecurity: () => invoke('security:lock'),
  disableSecurity: password => invoke('security:disable', password),
  reenableSecurity: password => invoke('security:reenable', password),
  resetSecurityPassword: (recoveryKey, newPassword) => invoke('security:reset', recoveryKey, newPassword),
  setProjectProtection: (projectId, protect, password) => invoke('security:set-project', projectId, protect, password),
  authorizeProtectedDelete: (projectId, password) => invoke('security:authorize-delete', projectId, password),
  deleteEntriesProtected: (projectId, paths, token) => invoke('file:delete-protected', projectId, paths, token),
  onLibraryChanged: callback => {
    const listener = (): void => callback()
    ipcRenderer.on('library:changed', listener)
    return () => ipcRenderer.removeListener('library:changed', listener)
  }
}

contextBridge.exposeInMainWorld('projectKeeper', api)
