import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWorkspacePaths, ensureWorkspace } from '../src/main/app-paths'
import { hashTree, sha256File, treesEqual } from '../src/main/fs-utils'
import { LibraryService } from '../src/main/library-service'

let sandbox = ''
let dataRoot = ''
let sourceRoot = ''
let service: LibraryService

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(process.cwd(), '.test-runtime-'))
  dataRoot = path.join(sandbox, '项目文件管家数据')
  sourceRoot = path.join(sandbox, '外部来源')
  fs.mkdirSync(sourceRoot, { recursive: true })
  const paths = createWorkspacePaths(dataRoot)
  ensureWorkspace(paths)
  service = new LibraryService(paths, { stabilityDelayMs: 1, debounceMs: 60_000, periodicScan: false })
})

afterEach(async () => {
  service.close()
  await new Promise(resolve => setTimeout(resolve, 30))
  fs.rmSync(sandbox, { recursive: true, force: true })
})

describe('project library', () => {
  it('creates a clean physical project folder and classifies loose files', async () => {
    const ppt = path.join(sourceRoot, '路演方案.pptx')
    const image = path.join(sourceRoot, '封面.PNG')
    fs.writeFileSync(ppt, 'presentation')
    fs.writeFileSync(image, 'image')
    const created = await service.createProject({ name: '20261230_华东区投标', sourcePaths: [ppt, image] })
    expect(created.created).toBe(true)
    expect(created.project.name).toBe('华东区投标')
    expect(fs.existsSync(path.join(created.project.path, '演示文稿', '路演方案.pptx'))).toBe(true)
    expect(fs.existsSync(path.join(created.project.path, '图片', '封面.PNG'))).toBe(true)
    expect((await service.getProject(created.project.id)).entries).toHaveLength(2)
  })

  it('copies an entire imported project without changing any relative path or content', async () => {
    const imported = path.join(sourceRoot, '20261230_客户项目')
    fs.mkdirSync(path.join(imported, '原始资料', '混装'), { recursive: true })
    fs.writeFileSync(path.join(imported, '计划.docx'), 'doc')
    fs.writeFileSync(path.join(imported, '原始资料', '混装', '演示.pptx'), 'ppt')
    fs.writeFileSync(path.join(imported, '原始资料', '混装', '图片.png'), 'png')
    const before = await hashTree(imported)
    const result = await service.createProject({ name: path.basename(imported), sourcePaths: [imported] })
    expect(result.project.name).toBe('客户项目')
    const copied = await hashTree(result.project.path)
    expect([...copied.files]).toEqual([...before.files])
    expect(fs.existsSync(path.join(result.project.path, '演示文稿'))).toBe(false)
    expect(fs.existsSync(path.join(result.project.path, '图片'))).toBe(false)
  })

  it('keeps a whole folder intact when adding it to an existing project', async () => {
    const project = (await service.createProject({ name: '现有项目' })).project
    const folder = path.join(sourceRoot, '客户资料')
    fs.mkdirSync(path.join(folder, '子目录'), { recursive: true })
    fs.writeFileSync(path.join(folder, '表格.xlsx'), 'sheet')
    fs.writeFileSync(path.join(folder, '子目录', '方案.pptx'), 'slides')
    const before = await hashTree(folder)
    await service.addItems(project.id, [folder], null)
    const target = path.join(project.path, '完整文件夹', '客户资料')
    expect([...(await hashTree(target)).files]).toEqual([...before.files])
    expect(fs.existsSync(path.join(target, '演示文稿'))).toBe(false)
  })

  it('creates a new protected version for same-name incoming content and restores the old one', async () => {
    const source = path.join(sourceRoot, '方案.docx')
    fs.writeFileSync(source, 'old content')
    const project = (await service.createProject({ name: '版本测试' })).project
    await service.addItems(project.id, [source], null)
    const historyBefore = service.getProject(project.id).entries.find(entry => entry.path === '文档/方案.docx')!
    const initialSnapshot = service.getProject(project.id).project.lastSnapshot!
    fs.writeFileSync(source, 'new content')
    const result = await service.addItems(project.id, [source], null)
    expect(result.versioned).toBe(1)
    const current = service.getProject(project.id).entries.find(entry => entry.path === '文档/方案.docx')!
    expect(current.fileId).toBe(historyBefore.fileId)
    expect(current.hash).not.toBe(historyBefore.hash)
    const history = service.getFileHistory(project.id, current.fileId)
    expect(history.length).toBeGreaterThanOrEqual(2)
    await service.restoreFileVersion(project.id, initialSnapshot.id, '文档/方案.docx')
    expect(fs.readFileSync(path.join(project.path, '文档', '方案.docx'), 'utf8')).toBe('old content')
  })

  it('moves deletes to recycle and restores them without losing history', async () => {
    const source = path.join(sourceRoot, '报价.xlsx')
    fs.writeFileSync(source, 'price')
    const project = (await service.createProject({ name: '回收站测试' })).project
    await service.addItems(project.id, [source], null)
    const deleted = await service.deleteEntries(project.id, ['表格/报价.xlsx'])
    expect(fs.existsSync(path.join(project.path, '表格', '报价.xlsx'))).toBe(false)
    expect((await service.listRecycle()).some(item => item.id === deleted.id)).toBe(true)
    await service.restoreRecycle(deleted.id)
    expect(fs.readFileSync(path.join(project.path, '表格', '报价.xlsx'), 'utf8')).toBe('price')
  })

  it('deduplicates identical content and restores an entire snapshot in place', async () => {
    const source = path.join(sourceRoot, '原始.txt')
    fs.writeFileSync(source, 'same bytes')
    const project = (await service.createProject({ name: '快照测试', sourcePaths: [source] })).project
    const initial = service.getProject(project.id).project.lastSnapshot!
    const file = path.join(project.path, '文档', '原始.txt')
    fs.writeFileSync(file, 'changed bytes')
    fs.writeFileSync(path.join(project.path, '新建.txt'), 'new')
    await service.captureSnapshot(project.id, 'auto')
    const diff = service.planSnapshotRestore(project.id, initial.id)
    expect(diff.replaced).toBe(1)
    expect(diff.removed).toBe(1)
    await service.restoreSnapshot(project.id, initial.id)
    expect(fs.readFileSync(file, 'utf8')).toBe('same bytes')
    expect(fs.existsSync(path.join(project.path, '新建.txt'))).toBe(false)
  })

  it('routes a uniquely matching dated folder and leaves an unknown one pending', async () => {
    const project = (await service.createProject({ name: '华东区投标' })).project
    const matched = path.join(sourceRoot, '20261230_华东区投标')
    fs.mkdirSync(matched)
    fs.writeFileSync(path.join(matched, '需求.docx'), 'req')
    const routed = await service.routeIncoming([matched])
    expect(routed.routed).toEqual([matched])
    expect(fs.existsSync(path.join(project.path, '完整文件夹', '20261230_华东区投标', '需求.docx'))).toBe(true)
    const unknown = path.join(sourceRoot, '没有对应项目.txt')
    fs.writeFileSync(unknown, 'unknown')
    expect((await service.routeIncoming([unknown])).pending).toHaveLength(1)
  })

  it('stores equal blobs once across files and projects', async () => {
    const one = path.join(sourceRoot, '一.txt')
    const two = path.join(sourceRoot, '二.txt')
    fs.writeFileSync(one, 'duplicate')
    fs.writeFileSync(two, 'duplicate')
    await service.createProject({ name: '去重测试', sourcePaths: [one, two] })
    const hash = await sha256File(one)
    const objects = fs.readdirSync(path.join(dataRoot, '版本库', 'objects', hash.slice(0, 2)))
    expect(objects.filter(name => name === hash)).toHaveLength(1)
  })

  it('learns a changed project name from its source folder and a filename keyword', async () => {
    const sourceFolder = path.join(sourceRoot, '演讲稿版本管理')
    fs.mkdirSync(sourceFolder, { recursive: true })
    const firstFile = path.join(sourceFolder, '流程版20261115晚上.docx')
    fs.writeFileSync(firstFile, 'first speech')
    const project = (await service.createProject({ name: '演讲稿流程版' })).project

    const initial = await service.routeIncoming([firstFile])
    expect(initial.pending).toHaveLength(1)
    expect(initial.decisions[0].reason).toBe('unmatched')
    const suggestions = service.getAssignmentSuggestions([firstFile], project.id)
    expect(suggestions.folder?.displayValue).toBe(sourceFolder)
    expect(suggestions.keywordSuggestions).toContain('流程版')

    await service.resolvePendingAsExisting(initial.pending[0].id, project.id, { rememberFolder: true, keywords: ['流程版'] })
    expect(fs.existsSync(path.join(project.path, '文档', '流程版20261115晚上.docx'))).toBe(true)
    expect(service.listRoutingRules(project.id).map(rule => `${rule.kind}:${rule.displayValue}`)).toEqual(expect.arrayContaining(['directory:' + sourceFolder, 'keyword:流程版']))

    const sameFolder = path.join(sourceFolder, '一个完全不同的文件名.docx')
    fs.writeFileSync(sameFolder, 'same folder')
    const fromFolder = await service.routeIncoming([sameFolder])
    expect(fromFolder.pending).toHaveLength(0)
    expect(fromFolder.decisions[0]).toMatchObject({ projectId: project.id, reason: 'directory' })

    const movedElsewhere = path.join(sourceRoot, '流程版第二轮.docx')
    fs.writeFileSync(movedElsewhere, 'moved file')
    const fromKeyword = await service.routeIncoming([movedElsewhere])
    expect(fromKeyword.pending).toHaveLength(0)
    expect(fromKeyword.decisions[0]).toMatchObject({ projectId: project.id, reason: 'keyword', matchedValue: '流程版' })

    const unrelated = path.join(sourceRoot, '完全无关.txt')
    fs.writeFileSync(unrelated, 'unrelated')
    expect((await service.routeIncoming([unrelated])).decisions[0].reason).toBe('unmatched')
  })

  it('keeps ambiguous keywords pending and lets more specific folder rules win', async () => {
    const sourceFolder = path.join(sourceRoot, '演讲稿版本管理')
    fs.mkdirSync(sourceFolder, { recursive: true })
    const first = (await service.createProject({ name: '演讲稿流程版' })).project
    const second = (await service.createProject({ name: '另一份演讲稿' })).project
    const folderRule = service.addRoutingRule(first.id, 'directory', sourceFolder)
    service.addRoutingRule(first.id, 'keyword', '流程版')
    service.addRoutingRule(second.id, 'keyword', '流程版')

    const outside = path.join(sourceRoot, '流程版补充材料.docx')
    fs.writeFileSync(outside, 'ambiguous keyword')
    const ambiguous = await service.routeIncoming([outside])
    expect(ambiguous.pending[0].kind).toBe('ambiguous')
    expect(ambiguous.pending[0].candidateProjects).toHaveLength(2)

    const inside = path.join(sourceFolder, '流程版补充材料.docx')
    fs.writeFileSync(inside, 'specific folder')
    const folderWins = await service.routeIncoming([inside])
    expect(folderWins.decisions[0]).toMatchObject({ projectId: first.id, reason: 'directory' })

    service.setRoutingRuleEnabled(folderRule.id, false)
    const disabledFile = path.join(sourceFolder, '改名后的普通文档.docx')
    fs.writeFileSync(disabledFile, 'no active rule')
    const afterDisable = await service.routeIncoming([disabledFile])
    expect(afterDisable.decisions[0].reason).toBe('unmatched')
  })

  it('routes folders by a saved keyword and stores a changed same-name folder as a new version', async () => {
    const project = (await service.createProject({ name: '演讲稿流程版' })).project
    service.addRoutingRule(project.id, 'keyword', '演讲稿')
    const incoming = path.join(sourceRoot, '演讲稿20261230')
    fs.mkdirSync(path.join(incoming, '原始资料'), { recursive: true })
    fs.writeFileSync(path.join(incoming, '原始资料', '流程演讲稿.docx'), 'version one')

    const preview = service.previewIncoming([incoming])
    expect(preview[0]).toMatchObject({ projectId: project.id, reason: 'keyword', matchedValue: '演讲稿' })
    const first = await service.routeIncoming([incoming])
    expect(first.pending).toHaveLength(0)
    const managedFolder = path.join(project.path, '完整文件夹', '演讲稿20261230')
    expect(await treesEqual(incoming, managedFolder)).toBe(true)
    const firstSnapshot = service.getProject(project.id).project.lastSnapshot!

    fs.writeFileSync(path.join(incoming, '原始资料', '流程演讲稿.docx'), 'version two with updated speech')
    fs.writeFileSync(path.join(incoming, '原始资料', '新增备注.txt'), 'new note')
    const second = await service.routeIncoming([incoming])
    expect(second.results[0]).toMatchObject({ projectId: project.id, projectName: '演讲稿流程版' })
    expect(await treesEqual(incoming, managedFolder)).toBe(true)
    expect(fs.readFileSync(path.join(managedFolder, '原始资料', '流程演讲稿.docx'), 'utf8')).toBe('version two with updated speech')

    const current = service.getProject(project.id)
    const currentFile = current.entries.find(entry => entry.path.endsWith('流程演讲稿.docx'))!
    const history = service.getFileHistory(project.id, currentFile.fileId)
    expect(history.length).toBeGreaterThanOrEqual(2)
    expect(current.snapshots.some(snapshot => snapshot.reason.includes('文件夹') || snapshot.note.includes('文件夹'))).toBe(true)
    const diff = service.planSnapshotRestore(project.id, firstSnapshot.id)
    expect(diff.replaced).toBe(1)
    expect(diff.removed).toBe(1)
  })

  it('creates a project directly from a folder and keeps every internal path unchanged', async () => {
    const incoming = path.join(sourceRoot, '20261230_客户演讲稿')
    fs.mkdirSync(path.join(incoming, '附件', '混装目录'), { recursive: true })
    fs.writeFileSync(path.join(incoming, '附件', '混装目录', '图片.png'), 'image')
    fs.writeFileSync(path.join(incoming, '附件', '混装目录', '演示.pptx'), 'slides')
    const before = await hashTree(incoming)
    const created = await service.createProject({ name: pathLeafForTest(incoming), sourcePaths: [incoming] })
    service.addRoutingRule(created.project.id, 'keyword', '客户演讲稿')

    expect(created.project.name).toBe('客户演讲稿')
    expect(await treesEqual(created.project.path, incoming)).toBe(true)
    expect([...(await hashTree(created.project.path)).files]).toEqual([...before.files])
    const laterFolder = path.join(sourceRoot, '客户演讲稿补充20270102')
    fs.mkdirSync(laterFolder)
    fs.writeFileSync(path.join(laterFolder, '新版.docx'), 'new')
    const routed = await service.routeIncoming([laterFolder])
    expect(routed.decisions[0]).toMatchObject({ projectId: created.project.id, reason: 'keyword' })
    expect(fs.existsSync(path.join(created.project.path, '完整文件夹', '客户演讲稿补充20270102', '新版.docx'))).toBe(true)
  })
})

function pathLeafForTest(value: string): string {
  return path.basename(path.resolve(value))
}
