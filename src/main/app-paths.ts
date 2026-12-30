import { app } from 'electron'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AppSettings } from '../shared/types'

export interface WorkspacePaths {
  dataRoot: string
  projects: string
  vault: string
  objects: string
  vaultTemp: string
  recycle: string
  system: string
  staging: string
  database: string
  settings: string
  logs: string
}

const DEFAULT_SETTINGS: AppSettings = {
  autoSnapshot: true,
  scanIntervalMinutes: 10,
  startOnLogin: false
}

function readInstalledDataRoot(): string | undefined {
  // The installer writes this Unicode file next to the executable. Reading it first
  // avoids relying on reg.exe's console code page (which differs on Chinese Windows).
  try {
    const configured = path.join(path.dirname(process.execPath), 'data-root.txt')
    const bytes = fs.readFileSync(configured)
    const text = bytes[0] === 0xff && bytes[1] === 0xfe
      ? bytes.subarray(2).toString('utf16le')
      : bytes.toString('utf8').replace(/^\uFEFF/, '')
    const value = text.replace(/\0+$/g, '').trim()
    if (value) return value
  } catch {
    // Older installations only have the registry value; fall through.
  }
  try {
    const output = execFileSync('reg.exe', ['query', 'HKCU\\Software\\ProjectFileKeeper', '/v', 'DataRoot'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    // reg.exe emits text in the active Windows console code page. GB18030 is a
    // superset of GBK, used by the Simplified Chinese systems this app targets.
    const decoded = new TextDecoder('gb18030').decode(output)
    const match = decoded.match(/DataRoot\s+REG_SZ\s+(.+)/i)
    return match?.[1]?.trim()
  } catch {
    return undefined
  }
}

export function resolveDataRoot(): string {
  const override = process.env.PROJECT_KEEPER_DATA_ROOT?.trim()
  if (override) return path.resolve(override)
  if (app.isPackaged) {
    const installed = readInstalledDataRoot()
    if (installed) return path.resolve(installed)
  }
  return path.join(os.homedir(), 'Documents', '项目文件管家数据')
}

export function createWorkspacePaths(dataRoot: string): WorkspacePaths {
  const root = path.resolve(dataRoot)
  return {
    dataRoot: root,
    projects: path.join(root, '项目库'),
    vault: path.join(root, '版本库'),
    objects: path.join(root, '版本库', 'objects'),
    vaultTemp: path.join(root, '版本库', 'temp'),
    recycle: path.join(root, '回收站'),
    system: path.join(root, '系统数据'),
    staging: path.join(root, '系统数据', 'staging'),
    database: path.join(root, '系统数据', 'library.db'),
    settings: path.join(root, '系统数据', 'settings.json'),
    logs: path.join(root, '系统数据', 'logs')
  }
}

export function ensureWorkspace(paths: WorkspacePaths): void {
  for (const directory of [
    paths.dataRoot,
    paths.projects,
    paths.vault,
    paths.objects,
    paths.vaultTemp,
    paths.recycle,
    paths.system,
    paths.staging,
    paths.logs
  ]) {
    fs.mkdirSync(directory, { recursive: true })
  }
  if (!fs.existsSync(paths.settings)) {
    fs.writeFileSync(paths.settings, JSON.stringify(DEFAULT_SETTINGS, null, 2), 'utf8')
  }
}

export function readSettings(paths: WorkspacePaths): AppSettings {
  try {
    const parsed = JSON.parse(fs.readFileSync(paths.settings, 'utf8')) as Partial<AppSettings>
    return {
      autoSnapshot: parsed.autoSnapshot ?? DEFAULT_SETTINGS.autoSnapshot,
      scanIntervalMinutes: Math.min(120, Math.max(1, parsed.scanIntervalMinutes ?? DEFAULT_SETTINGS.scanIntervalMinutes)),
      startOnLogin: parsed.startOnLogin ?? DEFAULT_SETTINGS.startOnLogin
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

export function writeSettings(paths: WorkspacePaths, settings: AppSettings): void {
  const temp = `${paths.settings}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(settings, null, 2), 'utf8')
  fs.renameSync(temp, paths.settings)
}
