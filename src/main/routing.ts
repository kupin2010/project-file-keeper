import os from 'node:os'
import path from 'node:path'
import { cleanProjectName } from '../shared/name-cleaner'

/** Windows paths are case-insensitive; stored values are canonical and comparable. */
export function normalizeDirectoryPath(value: string): string {
  return path.resolve(value).normalize('NFC').replace(/[\\/]+$/g, '').toLocaleLowerCase('en-US')
}

export function isDirectoryInside(directory: string, ruleDirectory: string): boolean {
  const relative = path.relative(normalizeDirectoryPath(ruleDirectory), normalizeDirectoryPath(directory))
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function genericDirectories(): string[] {
  const home = os.homedir()
  const directories = [
    home,
    path.dirname(home),
    path.join(home, 'Desktop'),
    path.join(home, 'Documents'),
    path.join(home, 'Downloads'),
    path.join(home, 'Music'),
    path.join(home, 'Pictures'),
    path.join(home, 'Videos'),
    os.tmpdir(),
    process.env.PUBLIC,
    process.env.OneDrive,
    process.env.OneDrive && path.join(process.env.OneDrive, 'Desktop'),
    process.env.OneDrive && path.join(process.env.OneDrive, 'Documents')
  ].filter((value): value is string => Boolean(value))
  return [...new Set(directories.map(normalizeDirectoryPath))]
}

/** Broad locations such as Desktop/Downloads are never mapped wholesale to one project. */
export function isLearnableSourceDirectory(directory: string): boolean {
  const absolute = path.resolve(directory)
  const normalized = normalizeDirectoryPath(absolute)
  if (normalized === normalizeDirectoryPath(path.parse(absolute).root)) return false
  return !genericDirectories().some(generic =>
    normalized === generic || (normalizeDirectoryPath(os.tmpdir()) === generic && isDirectoryInside(normalized, generic))
  )
}

export function compactDisplay(value: string): string {
  return cleanProjectName(value).normalize('NFKC').replace(/[\s._-]+/g, '')
}

export function normalizeKeyword(value: string): string {
  return compactDisplay(value).toLocaleLowerCase('zh-CN')
}

const GENERIC_KEYWORDS = new Set([
  '方案', '项目', '文件', '文档', '资料', '版本', '最终', '最终版', '初稿', '定稿',
  '修改', '副本', '新建', '汇报', '材料', '表格', '演示', '图片', '视频', '合同'
])

export function validateKeyword(value: string): { value: string; displayValue: string; weak: boolean } {
  const displayValue = compactDisplay(value)
  const normalized = normalizeKeyword(displayValue)
  if (normalized.length < 2) throw new Error('文件名识别词至少需要两个有效字符')
  return { value: normalized, displayValue, weak: GENERIC_KEYWORDS.has(normalized) }
}

/** Suggests the longest shared phrase between a file stem and the selected project name. */
export function suggestKeyword(fileName: string, projectName: string): string[] {
  const rawFile = compactDisplay(path.parse(fileName).name)
  const rawProject = compactDisplay(projectName)
  if (rawFile.length < 2 || rawProject.length < 2) return []
  const fileText = rawFile.toLocaleLowerCase('zh-CN')
  const projectText = rawProject.toLocaleLowerCase('zh-CN')
  const rows = Array.from({ length: fileText.length + 1 }, () => new Uint16Array(projectText.length + 1))
  let best = 0
  let end = 0
  for (let i = 1; i <= fileText.length; i += 1) {
    for (let j = 1; j <= projectText.length; j += 1) {
      if (fileText[i - 1] === projectText[j - 1]) {
        rows[i][j] = rows[i - 1][j - 1] + 1
        if (rows[i][j] > best) { best = rows[i][j]; end = i }
      }
    }
  }
  if (best < 2) return []
  const keyword = validateKeyword(rawFile.slice(end - best, end)).displayValue
  return keyword ? [keyword] : []
}

export function parseKeywordInput(values: string[]): string[] {
  return [...new Set(values.flatMap(value => value.split(/[,，;；\r\n]+/)).map(value => value.trim()).filter(Boolean))]
}
