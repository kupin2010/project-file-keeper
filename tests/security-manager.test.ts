import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SecurityManager } from '../src/main/security-manager'

let root = ''
let manager: SecurityManager

beforeEach(() => {
  root = fs.mkdtempSync(path.join(process.cwd(), '.test-runtime-security-'))
  manager = new SecurityManager(root)
})

afterEach(() => {
  manager.lock()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('optional user-mode security', () => {
  it('enables a master password, protects projects and issues a fixed 20-minute unlock', async () => {
    expect(manager.status().configured).toBe(false)
    const enabled = await manager.enable('correct horse battery')
    expect(enabled.recoveryKey).toMatch(/^[A-Z2-9]{4}(?:-[A-Z2-9]{4}){12}$/)
    expect(manager.status()).toMatchObject({ configured: true, enabled: true, unlocked: false, systemDriverAvailable: false })
    expect((await manager.setProjectProtection('project-a', true, 'wrong password')).ok).toBe(false)
    expect((await manager.setProjectProtection('project-a', true, 'correct horse battery')).ok).toBe(true)
    expect(manager.isProtected('project-a')).toBe(true)
    expect((await manager.unlock('wrong password')).ok).toBe(false)
    const unlocked = await manager.unlock('correct horse battery')
    expect(unlocked.ok).toBe(true)
    expect(unlocked.status.unlocked).toBe(true)
    expect(unlocked.status.remainingSeconds).toBeGreaterThan(1198)
    expect(unlocked.status.remainingSeconds).toBeLessThanOrEqual(1200)
    manager.lock()
    expect(manager.isUnlocked()).toBe(false)
  })

  it('requires a separate one-use deletion authorization even while viewing is unlocked', async () => {
    await manager.enable('correct horse battery')
    await manager.setProjectProtection('project-a', true, 'correct horse battery')
    await manager.unlock('correct horse battery')
    expect(manager.isUnlocked()).toBe(true)
    expect((await manager.authorizeDelete('project-a', 'wrong password')).ok).toBe(false)
    const first = await manager.authorizeDelete('project-a', 'correct horse battery')
    expect(first.ok && first.token).toBeTruthy()
    expect(manager.consumeDeleteAuthorization('another-project', first.token!)).toBe(false)
    expect(manager.consumeDeleteAuthorization('project-a', first.token!)).toBe(false)
    const second = await manager.authorizeDelete('project-a', 'correct horse battery')
    expect(manager.consumeDeleteAuthorization('project-a', second.token!)).toBe(true)
    expect(manager.consumeDeleteAuthorization('project-a', second.token!)).toBe(false)
  })

  it('keeps configuration while disabled and requires the password to re-enable', async () => {
    await manager.enable('correct horse battery')
    await manager.setProjectProtection('project-a', true, 'correct horse battery')
    expect((await manager.disable('wrong password')).ok).toBe(false)
    expect((await manager.disable('correct horse battery')).ok).toBe(true)
    expect(manager.isProtected('project-a')).toBe(false)
    expect(manager.status()).toMatchObject({ configured: true, enabled: false })
    expect((await manager.reenable('wrong password')).ok).toBe(false)
    expect((await manager.reenable('correct horse battery')).ok).toBe(true)
    expect(manager.isProtected('project-a')).toBe(true)
  })

  it('uses a recovery key once, rotates it, and never stores plaintext secrets', async () => {
    const originalPassword = 'initial password 123'
    const enabled = await manager.enable(originalPassword)
    const stored = fs.readFileSync(path.join(root, 'security.json'), 'utf8')
    expect(stored).not.toContain(originalPassword)
    expect(stored).not.toContain(enabled.recoveryKey)
    await expect(manager.reset('AAAA-BBBB-CCCC-DDDD', 'replacement password')).rejects.toThrow('恢复密钥不正确')
  })

  it('resets with the correct recovery key, revokes old access and invalidates the old key', async () => {
    const enabled = await manager.enable('initial password 123')
    await manager.unlock('initial password 123')
    const reset = await manager.reset(enabled.recoveryKey.toLowerCase(), 'replacement password 456')
    expect(reset.status.unlocked).toBe(false)
    expect(reset.recoveryKey).not.toBe(enabled.recoveryKey)
    expect((await manager.unlock('initial password 123')).ok).toBe(false)
    expect((await manager.unlock('replacement password 456')).ok).toBe(true)
    manager.lock()
    await expect(manager.reset(enabled.recoveryKey, 'third password 789')).rejects.toThrow('恢复密钥不正确')
    const reloaded = new SecurityManager(root)
    expect(reloaded.status()).toMatchObject({ configured: true, enabled: true, unlocked: false })
  })
})
