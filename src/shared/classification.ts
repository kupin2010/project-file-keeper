import type { CategoryName } from './types'

const GROUPS: Record<Exclude<CategoryName, '其他'>, string[]> = {
  演示文稿: ['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'pot', 'potx', 'odp', 'key'],
  文档: ['doc', 'docx', 'docm', 'dot', 'dotx', 'odt', 'rtf', 'txt', 'md', 'pdf', 'xps', 'ofd'],
  表格: ['xls', 'xlsx', 'xlsm', 'xlsb', 'csv', 'tsv', 'ods', 'et'],
  图片: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'heic', 'heif', 'svg', 'ico', 'avif'],
  音视频: ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'mp4', 'mkv', 'avi', 'mov', 'wmv', 'webm', 'm4v', 'flv'],
  设计稿: ['psd', 'psb', 'ai', 'eps', 'indd', 'idml', 'sketch', 'fig', 'xd', 'cdr', 'dwg', 'dxf', '3ds', 'max', 'blend', 'obj', 'fbx', 'stl'],
  压缩包: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'iso']
}

const EXTENSION_TO_CATEGORY = new Map<string, CategoryName>()
for (const [category, extensions] of Object.entries(GROUPS)) {
  for (const extension of extensions) EXTENSION_TO_CATEGORY.set(extension, category as CategoryName)
}

export function classifyFileName(name: string): CategoryName {
  const dot = name.lastIndexOf('.')
  if (dot < 1 || dot === name.length - 1) return '其他'
  return EXTENSION_TO_CATEGORY.get(name.slice(dot + 1).toLowerCase()) ?? '其他'
}

export const COMPLETE_FOLDER_NAME = '完整文件夹'
