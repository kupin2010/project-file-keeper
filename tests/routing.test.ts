import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  isDirectoryInside,
  isLearnableSourceDirectory,
  normalizeDirectoryPath,
  normalizeKeyword,
  suggestKeyword,
  validateKeyword
} from '../src/main/routing'

describe('routing rule helpers', () => {
  it('suggests the shared phrase from the reported file and project names', () => {
    expect(suggestKeyword('流程版20261115晚上.docx', '演讲稿流程版')).toEqual(['流程版'])
  })

  it('normalizes Windows paths and checks descendants', () => {
    const parent = 'F:\\项目资料\\演讲稿版本管理'
    expect(normalizeDirectoryPath(parent.toUpperCase())).toBe(normalizeDirectoryPath(parent))
    expect(isDirectoryInside(path.join(parent, '子目录'), parent)).toBe(true)
    expect(isDirectoryInside('F:\\项目资料\\其他文件夹', parent)).toBe(false)
  })

  it('does not learn broad user locations or temporary directories', () => {
    expect(isLearnableSourceDirectory(path.join(os.homedir(), 'Desktop'))).toBe(false)
    expect(isLearnableSourceDirectory(path.join(os.homedir(), 'Downloads'))).toBe(false)
    expect(isLearnableSourceDirectory(path.join(os.tmpdir(), '浏览器临时目录'))).toBe(false)
    expect(isLearnableSourceDirectory(path.join(os.homedir(), 'Desktop', '演讲稿版本管理'))).toBe(true)
  })

  it('validates keywords after date cleaning and reports generic words', () => {
    expect(normalizeKeyword('流程版_20261230')).toBe('流程版')
    expect(validateKeyword('流程版')).toMatchObject({ value: '流程版', weak: false })
    expect(validateKeyword('最终版')).toMatchObject({ value: '最终版', weak: true })
    expect(() => validateKeyword('20261230')).toThrow()
    expect(() => validateKeyword('版')).toThrow()
  })
})
