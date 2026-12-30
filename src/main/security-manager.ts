import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SecurityAuthResult, SecurityStatus } from '../shared/types'

interface SecretVerifier {
  salt: string
  hash: string
}

interface SecurityConfig {
  version: 1
  enabled: boolean
  password: SecretVerifier
  recovery: SecretVerifier
  protectedProjectIds: string[]
  updatedAt: string
}

interface DeleteAuthorization {
  projectId: string
  expiresAt: number
}

const UNLOCK_DURATION_MS = 20 * 60 * 1000
const DELETE_AUTH_DURATION_MS = 60 * 1000

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error)
      else resolve(key as Buffer)
    })
  })
}

function validatePassword(password: string): void {
  if (password.length < 8) throw new Error('密码至少需要 8 个字符')
  if (password.length > 128) throw new Error('密码不能超过 128 个字符')
}

function generateRecoveryKey(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = crypto.randomBytes(32)
  let bits = 0
  let value = 0
  let encoded = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      encoded += alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) encoded += alphabet[(value << (5 - bits)) & 31]
  return encoded.match(/.{1,4}/g)!.join('-')
}

function normalizeRecoveryKey(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

export class SecurityManager {
  private readonly configFile: string
  private config?: SecurityConfig
  private unlockExpiresAt = 0
  private readonly deleteTokens = new Map<string, DeleteAuthorization>()
  private readonly listeners = new Set<() => void>()

  constructor(systemDirectory: string) {
    this.configFile = path.join(systemDirectory, 'security.json')
    this.config = this.readConfig()
  }

  onChanged(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try { listener() } catch { /* renderer may have closed */ }
    }
  }

  private readConfig(): SecurityConfig | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configFile, 'utf8')) as SecurityConfig
      if (parsed.version !== 1 || !parsed.password?.salt || !parsed.recovery?.salt || !Array.isArray(parsed.protectedProjectIds)) return undefined
      return parsed
    } catch {
      return undefined
    }
  }

  private writeConfig(config: SecurityConfig): void {
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true })
    const temp = `${this.configFile}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(config, null, 2), 'utf8')
    fs.renameSync(temp, this.configFile)
    this.config = config
  }

  private async createVerifier(secret: string): Promise<SecretVerifier> {
    const salt = crypto.randomBytes(16)
    return { salt: salt.toString('base64'), hash: (await scryptAsync(secret, salt)).toString('base64') }
  }

  private async verify(secret: string, verifier: SecretVerifier): Promise<boolean> {
    try {
      const expected = Buffer.from(verifier.hash, 'base64')
      const actual = await scryptAsync(secret, Buffer.from(verifier.salt, 'base64'))
      return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
    } catch {
      return false
    }
  }

  private isLeaseActive(): boolean {
    if (!this.config?.enabled || !this.unlockExpiresAt) return false
    if (Date.now() >= this.unlockExpiresAt) {
      this.unlockExpiresAt = 0
      return false
    }
    return true
  }

  status(): SecurityStatus {
    const configured = Boolean(this.config)
    const enabled = Boolean(this.config?.enabled)
    const unlocked = this.isLeaseActive()
    return {
      configured,
      enabled,
      unlocked,
      unlockExpiresAt: unlocked ? new Date(this.unlockExpiresAt).toISOString() : undefined,
      remainingSeconds: unlocked ? Math.max(0, Math.ceil((this.unlockExpiresAt - Date.now()) / 1000)) : 0,
      protectedProjectIds: enabled ? [...(this.config?.protectedProjectIds ?? [])] : [],
      systemDriverAvailable: false
    }
  }

  isProtected(projectId: string): boolean {
    return Boolean(this.config?.enabled && this.config.protectedProjectIds.includes(projectId))
  }

  isUnlocked(): boolean {
    return this.isLeaseActive()
  }

  private auth(ok: boolean, message?: string): SecurityAuthResult {
    return { ok, message, status: this.status() }
  }

  async enable(password: string): Promise<{ status: SecurityStatus; recoveryKey: string }> {
    if (this.config) throw new Error('安全保护已经配置')
    validatePassword(password)
    const recoveryKey = generateRecoveryKey()
    const config: SecurityConfig = {
      version: 1,
      enabled: true,
      password: await this.createVerifier(password),
      recovery: await this.createVerifier(normalizeRecoveryKey(recoveryKey)),
      protectedProjectIds: [],
      updatedAt: new Date().toISOString()
    }
    this.writeConfig(config)
    this.unlockExpiresAt = 0
    this.changed()
    return { status: this.status(), recoveryKey }
  }

  async unlock(password: string): Promise<SecurityAuthResult> {
    if (!this.config?.enabled) return this.auth(false, '安全保护当前没有启用')
    if (!(await this.verify(password, this.config.password))) return this.auth(false, '密码不正确')
    this.unlockExpiresAt = Date.now() + UNLOCK_DURATION_MS
    this.changed()
    return this.auth(true)
  }

  lock(): SecurityStatus {
    this.unlockExpiresAt = 0
    this.deleteTokens.clear()
    this.changed()
    return this.status()
  }

  async disable(password: string): Promise<SecurityAuthResult> {
    if (!this.config) return this.auth(false, '安全保护尚未配置')
    if (!(await this.verify(password, this.config.password))) return this.auth(false, '密码不正确')
    this.writeConfig({ ...this.config, enabled: false, updatedAt: new Date().toISOString() })
    this.unlockExpiresAt = 0
    this.deleteTokens.clear()
    this.changed()
    return this.auth(true)
  }

  async reenable(password: string): Promise<SecurityAuthResult> {
    if (!this.config) return this.auth(false, '请先首次设置安全保护')
    if (!(await this.verify(password, this.config.password))) return this.auth(false, '密码不正确')
    this.writeConfig({ ...this.config, enabled: true, updatedAt: new Date().toISOString() })
    this.unlockExpiresAt = 0
    this.changed()
    return this.auth(true)
  }

  async reset(recoveryKey: string, newPassword: string): Promise<{ status: SecurityStatus; recoveryKey: string }> {
    if (!this.config) throw new Error('安全保护尚未配置')
    validatePassword(newPassword)
    const normalized = normalizeRecoveryKey(recoveryKey)
    if (!normalized || !(await this.verify(normalized, this.config.recovery))) throw new Error('恢复密钥不正确')
    const nextRecoveryKey = generateRecoveryKey()
    this.writeConfig({
      ...this.config,
      enabled: true,
      password: await this.createVerifier(newPassword),
      recovery: await this.createVerifier(normalizeRecoveryKey(nextRecoveryKey)),
      updatedAt: new Date().toISOString()
    })
    this.unlockExpiresAt = 0
    this.deleteTokens.clear()
    this.changed()
    return { status: this.status(), recoveryKey: nextRecoveryKey }
  }

  async setProjectProtection(projectId: string, protect: boolean, password: string): Promise<SecurityAuthResult> {
    if (!this.config?.enabled) return this.auth(false, '请先开启安全保护')
    if (!(await this.verify(password, this.config.password))) return this.auth(false, '密码不正确')
    const set = new Set(this.config.protectedProjectIds)
    if (protect) set.add(projectId)
    else set.delete(projectId)
    this.writeConfig({ ...this.config, protectedProjectIds: [...set], updatedAt: new Date().toISOString() })
    this.changed()
    return this.auth(true)
  }

  async authorizeDelete(projectId: string, password: string): Promise<{ ok: boolean; message?: string; token?: string }> {
    if (!this.config?.enabled || !this.isProtected(projectId)) return { ok: false, message: '该项目没有启用软件内安全保护' }
    if (!(await this.verify(password, this.config.password))) return { ok: false, message: '删除密码不正确' }
    const token = crypto.randomBytes(24).toString('base64url')
    this.deleteTokens.set(token, { projectId, expiresAt: Date.now() + DELETE_AUTH_DURATION_MS })
    return { ok: true, token }
  }

  consumeDeleteAuthorization(projectId: string, token: string): boolean {
    const authorization = this.deleteTokens.get(token)
    if (!authorization) return false
    this.deleteTokens.delete(token)
    return authorization.projectId === projectId && authorization.expiresAt > Date.now()
  }
}
