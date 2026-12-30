import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import type { PendingItem, RoutingRule, RoutingRuleKind, SnapshotEntry, SnapshotKind } from '../shared/types'

export interface ProjectRow {
  id: string
  name: string
  normalized_name: string
  root_path: string
  created_at: string
  updated_at: string
  last_scan_at: string | null
}

export interface SnapshotRow {
  id: string
  project_id: string
  created_at: string
  kind: SnapshotKind
  note: string
  pinned: number
  reason: string
  entry_count: number
  total_size: number
}

export class LibraryDatabase {
  private readonly db: DatabaseSync

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;')
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL UNIQUE,
        root_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_scan_at TEXT
      );
      CREATE TABLE IF NOT EXISTS project_aliases (
        alias TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        PRIMARY KEY(alias, project_id)
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        kind TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        manifest_hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS snapshots_project_time ON snapshots(project_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS snapshot_entries (
        snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
        file_id TEXT NOT NULL,
        path TEXT NOT NULL,
        hash TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        PRIMARY KEY(snapshot_id, path)
      );
      CREATE INDEX IF NOT EXISTS entries_file ON snapshot_entries(file_id, snapshot_id);
      CREATE TABLE IF NOT EXISTS pending (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        source_paths TEXT NOT NULL,
        suggested_name TEXT NOT NULL,
        candidate_projects TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload TEXT
      );
      CREATE TABLE IF NOT EXISTS routing_rules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('directory', 'keyword')),
        value TEXT NOT NULL,
        display_value TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        UNIQUE(project_id, kind, value)
      );
      CREATE INDEX IF NOT EXISTS routing_rules_lookup ON routing_rules(kind, enabled, value);
    `)
  }

  close(): void {
    this.db.close()
  }

  run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params)
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[]
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getProject(id: string): ProjectRow | undefined {
    return this.get<ProjectRow>('SELECT * FROM projects WHERE id = ?', id)
  }

  getProjectByNormalizedName(value: string): ProjectRow | undefined {
    return this.get<ProjectRow>('SELECT * FROM projects WHERE normalized_name = ?', value)
  }

  listProjectRows(): ProjectRow[] {
    return this.all<ProjectRow>('SELECT * FROM projects ORDER BY updated_at DESC, name COLLATE NOCASE')
  }

  insertProject(row: ProjectRow, alias?: string): void {
    this.transaction(() => {
      this.run(
        'INSERT INTO projects(id, name, normalized_name, root_path, created_at, updated_at, last_scan_at) VALUES(?,?,?,?,?,?,?)',
        row.id, row.name, row.normalized_name, row.root_path, row.created_at, row.updated_at, row.last_scan_at
      )
      if (alias) this.run('INSERT OR IGNORE INTO project_aliases(alias, project_id) VALUES(?,?)', alias, row.id)
    })
  }

  addAlias(alias: string, projectId: string): void {
    if (alias) this.run('INSERT OR IGNORE INTO project_aliases(alias, project_id) VALUES(?,?)', alias, projectId)
  }

  findProjectsByAlias(alias: string): ProjectRow[] {
    return this.all<ProjectRow>(
      `SELECT DISTINCT p.* FROM projects p
       LEFT JOIN project_aliases a ON a.project_id = p.id
       WHERE p.normalized_name = ? OR a.alias = ? ORDER BY p.name COLLATE NOCASE`,
      alias, alias
    )
  }

  getSnapshot(id: string): SnapshotRow | undefined {
    return this.get<SnapshotRow>(
      `SELECT s.*, COUNT(e.path) AS entry_count, COALESCE(SUM(e.size), 0) AS total_size
       FROM snapshots s LEFT JOIN snapshot_entries e ON e.snapshot_id = s.id
       WHERE s.id = ? GROUP BY s.id`, id
    )
  }

  listSnapshots(projectId: string): SnapshotRow[] {
    return this.all<SnapshotRow>(
      `SELECT s.*, COUNT(e.path) AS entry_count, COALESCE(SUM(e.size), 0) AS total_size
       FROM snapshots s LEFT JOIN snapshot_entries e ON e.snapshot_id = s.id
       WHERE s.project_id = ? GROUP BY s.id ORDER BY s.created_at DESC, s.rowid DESC`, projectId
    )
  }

  latestSnapshot(projectId: string): SnapshotRow | undefined {
    return this.get<SnapshotRow>(
      `SELECT s.*, COUNT(e.path) AS entry_count, COALESCE(SUM(e.size), 0) AS total_size
       FROM snapshots s LEFT JOIN snapshot_entries e ON e.snapshot_id = s.id
       WHERE s.project_id = ? GROUP BY s.id ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1`, projectId
    )
  }

  getEntries(snapshotId: string): SnapshotEntry[] {
    return this.all<{ file_id: string; path: string; hash: string; size: number; mtime_ms: number }>(
      'SELECT file_id, path, hash, size, mtime_ms FROM snapshot_entries WHERE snapshot_id = ? ORDER BY path', snapshotId
    ).map(row => ({ fileId: row.file_id, path: row.path, hash: row.hash, size: row.size, mtimeMs: row.mtime_ms }))
  }

  insertSnapshot(row: Omit<SnapshotRow, 'entry_count' | 'total_size'>, entries: SnapshotEntry[], manifestHash: string): void {
    this.transaction(() => {
      this.run(
        'INSERT INTO snapshots(id, project_id, created_at, kind, note, pinned, reason, manifest_hash) VALUES(?,?,?,?,?,?,?,?)',
        row.id, row.project_id, row.created_at, row.kind, row.note, row.pinned, row.reason, manifestHash
      )
      const insert = this.db.prepare(
        'INSERT INTO snapshot_entries(snapshot_id, file_id, path, hash, size, mtime_ms) VALUES(?,?,?,?,?,?)'
      )
      for (const entry of entries) {
        insert.run(row.id, entry.fileId, entry.path, entry.hash, entry.size, entry.mtimeMs)
      }
      this.run('UPDATE projects SET updated_at = ? WHERE id = ?', row.created_at, row.project_id)
    })
  }

  setLastScan(projectId: string, time: string): void {
    this.run('UPDATE projects SET last_scan_at = ? WHERE id = ?', time, projectId)
  }

  updateSnapshot(id: string, note: string, pinned: boolean): void {
    this.run('UPDATE snapshots SET note = ?, pinned = ? WHERE id = ?', note, pinned ? 1 : 0, id)
  }

  insertPending(item: PendingItem): void {
    this.run(
      'INSERT INTO pending(id, kind, source_paths, suggested_name, candidate_projects, message, created_at) VALUES(?,?,?,?,?,?,?)',
      item.id, item.kind, JSON.stringify(item.sourcePaths), item.suggestedName, JSON.stringify(item.candidateProjects), item.message, item.createdAt
    )
  }

  listPending(): PendingItem[] {
    const rows = this.all<{ id: string; kind: PendingItem['kind']; source_paths: string; suggested_name: string; candidate_projects: string; message: string; created_at: string }>(
      'SELECT * FROM pending ORDER BY created_at DESC'
    )
    return rows.map(row => ({
      id: row.id,
      kind: row.kind,
      sourcePaths: JSON.parse(row.source_paths) as string[],
      suggestedName: row.suggested_name,
      candidateProjects: JSON.parse(row.candidate_projects) as PendingItem['candidateProjects'],
      message: row.message,
      createdAt: row.created_at
    }))
  }

  getPending(id: string): PendingItem | undefined {
    return this.listPending().find(item => item.id === id)
  }

  removePending(id: string): void {
    this.run('DELETE FROM pending WHERE id = ?', id)
  }

  private mapRoutingRule(row: { id: string; project_id: string; kind: RoutingRuleKind; value: string; display_value: string; enabled: number; created_at: string }): RoutingRule {
    return {
      id: row.id,
      projectId: row.project_id,
      kind: row.kind,
      value: row.value,
      displayValue: row.display_value,
      enabled: Boolean(row.enabled),
      createdAt: row.created_at
    }
  }

  listRoutingRules(projectId: string, enabledOnly = false): RoutingRule[] {
    const rows = this.all<{ id: string; project_id: string; kind: RoutingRuleKind; value: string; display_value: string; enabled: number; created_at: string }>(
      `SELECT * FROM routing_rules WHERE project_id = ? ${enabledOnly ? 'AND enabled = 1' : ''} ORDER BY kind, created_at, display_value COLLATE NOCASE`,
      projectId
    )
    return rows.map(row => this.mapRoutingRule(row))
  }

  listAllRoutingRules(enabledOnly = false): RoutingRule[] {
    const rows = this.all<{ id: string; project_id: string; kind: RoutingRuleKind; value: string; display_value: string; enabled: number; created_at: string }>(
      `SELECT * FROM routing_rules ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY kind, created_at, display_value COLLATE NOCASE`
    )
    return rows.map(row => this.mapRoutingRule(row))
  }

  getRoutingRule(id: string): RoutingRule | undefined {
    const row = this.get<{ id: string; project_id: string; kind: RoutingRuleKind; value: string; display_value: string; enabled: number; created_at: string }>(
      'SELECT * FROM routing_rules WHERE id = ?', id
    )
    return row ? this.mapRoutingRule(row) : undefined
  }

  getRoutingRuleByValue(projectId: string, kind: RoutingRuleKind, value: string): RoutingRule | undefined {
    const row = this.get<{ id: string; project_id: string; kind: RoutingRuleKind; value: string; display_value: string; enabled: number; created_at: string }>(
      'SELECT * FROM routing_rules WHERE project_id = ? AND kind = ? AND value = ?', projectId, kind, value
    )
    return row ? this.mapRoutingRule(row) : undefined
  }

  insertRoutingRule(rule: RoutingRule): void {
    this.run(
      'INSERT OR IGNORE INTO routing_rules(id, project_id, kind, value, display_value, enabled, created_at) VALUES(?,?,?,?,?,?,?)',
      rule.id, rule.projectId, rule.kind, rule.value, rule.displayValue, rule.enabled ? 1 : 0, rule.createdAt
    )
  }

  setRoutingRuleEnabled(id: string, enabled: boolean): void {
    this.run('UPDATE routing_rules SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id)
  }

  removeRoutingRule(id: string): void {
    this.run('DELETE FROM routing_rules WHERE id = ?', id)
  }
}
