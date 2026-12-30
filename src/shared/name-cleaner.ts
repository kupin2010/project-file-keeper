const DATE_PATTERN = /(?<!\d)((?:19|20)\d{2})([-_.]?)(0[1-9]|1[0-2])\2(0[1-9]|[12]\d|3[01])(?!\d)/g

function isValidDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** Removes calendar dates while leaving project numbers, version numbers and surrounding wording intact. */
export function cleanProjectName(raw: string): string {
  let value = raw.normalize('NFC').trim()
  value = value.replace(DATE_PATTERN, (_match, y: string, _separator: string, m: string, d: string) => {
    return isValidDate(Number(y), Number(m), Number(d)) ? '' : _match
  })
  value = value
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s*([_\-.])+\s*/g, '$1')
    .replace(/([_.-])\1+/g, '$1')
    .replace(/^[\s._-]+|[\s._-]+$/g, '')
    .replace(/\s{2,}/g, ' ')
  return value
}

export function normalizedName(value: string): string {
  return cleanProjectName(value)
    .normalize('NFKC')
    .toLocaleLowerCase('zh-CN')
    .replace(/[\s._-]+/g, '')
}

export function safeWindowsName(value: string): string {
  let result = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
  if (!result) result = '未命名项目'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(result)) result = `_${result}`
  return result
}
