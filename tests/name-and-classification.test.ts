import { describe, expect, it } from 'vitest'
import { classifyFileName } from '../src/shared/classification'
import { cleanProjectName, normalizedName, safeWindowsName } from '../src/shared/name-cleaner'

describe('project name cleaning', () => {
  it.each([
    ['20261230_华东区投标', '华东区投标'],
    ['华东区投标_2026-12-30', '华东区投标'],
    ['2026.12.30客户方案终版', '客户方案终版'],
    ['客户20261230方案', '客户方案'],
    ['方案_2026_12_30_终版', '方案_终版'],
    ['客户方案V2', '客户方案V2']
  ])('cleans %s', (input, expected) => {
    expect(cleanProjectName(input)).toBe(expected)
  })

  it('keeps invalid calendar numbers and separators used by real words', () => {
    expect(cleanProjectName('项目20261301')).toBe('项目20261301')
    expect(cleanProjectName('华东区投标')).toBe('华东区投标')
    expect(cleanProjectName('20260230_保留')).toBe('20260230_保留')
  })

  it('returns an empty candidate when the entire name is a date', () => {
    expect(cleanProjectName('20261230')).toBe('')
  })

  it('normalizes aliases and protects reserved Windows names', () => {
    expect(normalizedName('华东区_投标')).toBe(normalizedName('华东区投标'))
    expect(safeWindowsName('CON')).toBe('_CON')
    expect(safeWindowsName('方案:终版')).toBe('方案_终版')
  })
})

describe('file classification', () => {
  it.each([
    ['方案.pptx', '演示文稿'],
    ['报价.XLSX', '表格'],
    ['合同.pdf', '文档'],
    ['封面.PSD', '设计稿'],
    ['成片.mp4', '音视频'],
    ['资料.7z', '压缩包'],
    ['数据.xyz', '其他'],
    ['没有扩展名', '其他']
  ])('classifies %s as %s', (name, expected) => {
    expect(classifyFileName(name)).toBe(expected)
  })
})
