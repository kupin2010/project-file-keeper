import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerMonitor, shell, Tray } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { AppSettings, CreateProjectInput, RememberAssignmentOptions, RoutingRuleKind } from '../shared/types'
import { createWorkspacePaths, ensureWorkspace, resolveDataRoot } from './app-paths'
import { resolveInside } from './fs-utils'
import { LibraryService } from './library-service'
import { SecurityManager } from './security-manager'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let engine: LibraryService
let security: SecurityManager
let quitting = false

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.quit()

function iconPath(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'icon.ico') : path.join(app.getAppPath(), 'build', 'icon.ico')
}

function showWindow(): void {
  if (!mainWindow) createWindow()
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    title: '项目文件管家',
    backgroundColor: '#f5f3ee',
    icon: fs.existsSync(iconPath()) ? iconPath() : undefined,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  mainWindow.setMenuBarVisibility(false)
  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.on('close', event => {
    if (!quitting) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })
  mainWindow.on('closed', () => { mainWindow = null })
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}

function createTray(): void {
  let image = nativeImage.createFromPath(iconPath())
  if (image.isEmpty()) image = nativeImage.createEmpty()
  tray = new Tray(image.resize({ width: 32, height: 32 }))
  tray.setToolTip('项目文件管家正在记录版本')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开项目文件管家', click: showWindow },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit() } }
  ]))
  tray.on('double-click', showWindow)
}

function registerHandlers(): void {
  const handle = (channel: string, work: (...args: any[]) => unknown): void => {
    ipcMain.handle(channel, async (_event, ...args: any[]) => await work(...args))
  }
  handle('project:clean-name', (value: string) => engine.cleanupName(value))
  handle('drop:inspect', (paths: string[]) => paths.map(source => {
    if (!fs.existsSync(source)) return { path: source, name: path.basename(source), kind: 'missing', cleanedName: '' }
    const stat = fs.statSync(source)
    const name = path.basename(source)
    return {
      path: source,
      name,
      kind: stat.isDirectory() ? 'directory' : 'file',
      cleanedName: engine.cleanupName(stat.isDirectory() ? name : path.parse(name).name)
    }
  }))
  handle('dialog:choose-folders', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, { title: '选择项目文件夹', properties: ['openDirectory', 'multiSelections'] })
    return result.canceled ? [] : result.filePaths
  })
  handle('dialog:choose-recovery-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, { title: '选择恢复位置', properties: ['openDirectory', 'createDirectory'] })
    return result.canceled ? null : result.filePaths[0]
  })
  handle('project:create', (input: CreateProjectInput) => engine.createProject(input))
  handle('project:list', () => engine.listProjects().map(project => ({ ...project, protected: security.isProtected(project.id) })))
  handle('project:get', (id: string) => {
    const detail = engine.getProject(id)
    const protectedProject = security.isProtected(id)
    if (!protectedProject || security.isUnlocked()) return { ...detail, project: { ...detail.project, protected: protectedProject } }
    return {
      project: {
        ...detail.project, protected: true, totalSize: 0,
        lastSnapshot: detail.project.lastSnapshot ? { ...detail.project.lastSnapshot, totalSize: 0, note: '', reason: '' } : undefined
      },
      snapshots: detail.snapshots.map(snapshot => ({ ...snapshot, totalSize: 0, note: '', reason: '' })),
      entries: detail.entries.map(entry => ({ ...entry, hash: '', size: 0, mtimeMs: 0 }))
    }
  })
  handle('project:add-items', (id: string, paths: string[], target?: string | null) => { requireUnlocked(id); return engine.addItems(id, paths, target) })
  handle('library:preview-incoming', (paths: string[]) => engine.previewIncoming(paths))
  handle('library:route-incoming', (paths: string[]) => engine.routeIncoming(paths))
  handle('pending:list', () => engine.listPending())
  handle('pending:resolve-existing', (id: string, projectId: string, remember?: RememberAssignmentOptions) => engine.resolvePendingAsExisting(id, projectId, remember))
  handle('pending:resolve-new', (id: string, name: string) => engine.resolvePendingAsNew(id, name))
  handle('pending:dismiss', (id: string) => engine.dismissPending(id))
  handle('assignment:suggestions', (paths: string[], projectId: string) => engine.getAssignmentSuggestions(paths, projectId))
  handle('routing:list', (projectId: string) => engine.listRoutingRules(projectId))
  handle('routing:add', (projectId: string, kind: RoutingRuleKind, value: string) => engine.addRoutingRule(projectId, kind, value))
  handle('routing:set-enabled', (ruleId: string, enabled: boolean) => engine.setRoutingRuleEnabled(ruleId, enabled))
  handle('routing:remove', (ruleId: string) => engine.removeRoutingRule(ruleId))
  handle('version:get-snapshot', (projectId: string, id: string) => { requireUnlocked(projectId); return engine.getSnapshot(projectId, id) })
  handle('version:file-history', (projectId: string, fileId: string) => { requireUnlocked(projectId); return engine.getFileHistory(projectId, fileId) })
  handle('version:save-milestone', (projectId: string, note: string, pinned: boolean) => engine.saveMilestone(projectId, note, pinned))
  handle('version:plan-restore', (projectId: string, id: string) => { requireUnlocked(projectId); return engine.planSnapshotRestore(projectId, id) })
  handle('version:restore-snapshot', (projectId: string, id: string) => { requireUnlocked(projectId); return engine.restoreSnapshot(projectId, id) })
  handle('version:restore-snapshot-to', async (projectId: string, id: string) => {
    requireUnlocked(projectId)
    const choice = await dialog.showOpenDialog(mainWindow!, { title: '选择整个项目的恢复位置', properties: ['openDirectory', 'createDirectory'] })
    if (choice.canceled || !choice.filePaths[0]) throw new Error('已取消恢复')
    return engine.restoreSnapshotTo(projectId, id, choice.filePaths[0])
  })
  handle('version:restore-file', (projectId: string, id: string, relative: string) => { requireUnlocked(projectId); return engine.restoreFileVersion(projectId, id, relative) })
  handle('version:copy-file-to', async (projectId: string, id: string, relative: string) => {
    requireUnlocked(projectId)
    const choice = await dialog.showOpenDialog(mainWindow!, { title: '选择历史版本的保存位置', properties: ['openDirectory', 'createDirectory'] })
    if (choice.canceled || !choice.filePaths[0]) throw new Error('已取消保存')
    return engine.copyFileVersionTo(projectId, id, relative, choice.filePaths[0])
  })
  handle('file:rename', (projectId: string, relative: string, name: string) => { requireUnlocked(projectId); return engine.renameEntry(projectId, relative, name) })
  handle('file:move', (projectId: string, relative: string, target: string) => { requireUnlocked(projectId); return engine.moveEntry(projectId, relative, target) })
  handle('file:delete', (projectId: string, paths: string[]) => {
    if (security.isProtected(projectId)) throw new Error('受保护项目的删除需要单独验证密码')
    return engine.deleteEntries(projectId, paths)
  })
  handle('recycle:list', () => engine.listRecycle())
  handle('recycle:restore', async (id: string) => {
    const entry = (await engine.listRecycle()).find(item => item.id === id)
    if (entry) requireUnlocked(entry.projectId)
    return engine.restoreRecycle(id)
  })
  handle('file:open', async (projectId: string, relative: string) => {
    requireUnlocked(projectId)
    const project = engine.db.getProject(projectId)
    if (!project) throw new Error('找不到项目')
    const error = await shell.openPath(resolveInside(project.root_path, relative))
    if (error) throw new Error(error)
  })
  handle('file:reveal', (projectId: string, relative?: string) => {
    requireUnlocked(projectId)
    const project = engine.db.getProject(projectId)
    if (!project) throw new Error('找不到项目')
    const target = relative ? resolveInside(project.root_path, relative) : project.root_path
    shell.showItemInFolder(target)
  })
  handle('app:open-data-root', async () => {
    const error = await shell.openPath(engine.paths.dataRoot)
    if (error) throw new Error(error)
  })
  handle('storage:get', () => engine.getStorageInfo())
  handle('settings:update', (patch: Partial<AppSettings>) => {
    const settings = engine.updateSettings(patch)
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: settings.startOnLogin, path: process.execPath })
    return settings
  })
  handle('security:status', () => security.status())
  handle('security:enable', (password: string) => security.enable(password))
  handle('security:unlock', (password: string) => security.unlock(password))
  handle('security:lock', () => security.lock())
  handle('security:disable', (password: string) => security.disable(password))
  handle('security:reenable', (password: string) => security.reenable(password))
  handle('security:reset', (recoveryKey: string, newPassword: string) => security.reset(recoveryKey, newPassword))
  handle('security:set-project', (projectId: string, protect: boolean, password: string) => security.setProjectProtection(projectId, protect, password))
  handle('security:authorize-delete', (projectId: string, password: string) => security.authorizeDelete(projectId, password))
  handle('file:delete-protected', (projectId: string, paths: string[], token: string) => {
    if (!security.consumeDeleteAuthorization(projectId, token)) throw new Error('删除验证已失效，请重新输入密码')
    return engine.deleteEntries(projectId, paths)
  })
}

function requireUnlocked(projectId: string): void {
  if (security.isProtected(projectId) && !security.isUnlocked()) throw new Error('受保护项目需要先验证密码')
}

app.on('second-instance', showWindow)
app.on('before-quit', () => { quitting = true })
app.on('window-all-closed', () => { /* background version recording continues in the tray */ })
app.on('activate', showWindow)

void app.whenReady().then(async () => {
  app.setAppUserModelId('com.projectkeeper.desktop')
  const paths = createWorkspacePaths(resolveDataRoot())
  ensureWorkspace(paths)
  engine = new LibraryService(paths)
  security = new SecurityManager(paths.system)
  registerHandlers()
  engine.onChanged(() => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('library:changed')
  })
  security.onChanged(() => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('library:changed')
  })
  powerMonitor.on('lock-screen', () => security.lock())
  powerMonitor.on('suspend', () => security.lock())
  createWindow()
  createTray()
  void engine.start().catch(error => console.error('startup scan failed', error))
})

process.on('uncaughtException', error => console.error('uncaught exception', error))
process.on('unhandledRejection', error => console.error('unhandled rejection', error))
