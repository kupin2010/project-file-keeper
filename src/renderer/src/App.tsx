import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  Copy,
  Download,
  ExternalLink,
  File,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderKanban,
  FolderOpen,
  HardDrive,
  History,
  Home,
  Image as ImageIcon,
  Inbox,
  KeyRound,
  Layers3,
  LockKeyhole,
  Palette,
  Pencil,
  Pin,
  Plus,
  Presentation,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UploadCloud,
  X,
  type LucideIcon
} from 'lucide-react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { CATEGORY_NAMES, type AssignmentSuggestions, type CategoryName, type PendingItem, type ProjectDetail, type ProjectSummary, type RecycleEntry, type RoutingRule, type SecurityStatus, type SnapshotDiff, type SnapshotKind, type SnapshotSummary, type StorageInfo } from '../../shared/types'
import { baseName, errorMessage, formatBytes, formatDate, parentPath, pathFromDrop, relativeDate } from './utils'

type Page = 'home' | 'projects' | 'versions' | 'pending' | 'recycle' | 'settings' | 'project'

interface ToastState {
  id: number
  message: string
  tone: 'ok' | 'error' | 'info'
}

interface SecurityUi {
  status: SecurityStatus
  ensureUnlocked: (projectId: string) => Promise<boolean>
  authorizeDeletion: (projectId: string) => Promise<string | null>
  setProjectProtection: (projectId: string, protect: boolean) => Promise<boolean>
}

interface SecretDialogRequest {
  title: string
  description: string
  submitLabel: string
  onSubmit: (password: string) => Promise<string | null>
  resolve: (success: boolean) => void
}

const EMPTY_SECURITY_STATUS: SecurityStatus = {
  configured: false,
  enabled: false,
  unlocked: false,
  remainingSeconds: 0,
  protectedProjectIds: [],
  systemDriverAvailable: false
}

const SecurityContext = createContext<SecurityUi>({
  status: EMPTY_SECURITY_STATUS,
  ensureUnlocked: async () => true,
  authorizeDeletion: async () => null,
  setProjectProtection: async () => false
})

function useSecurity(): SecurityUi { return useContext(SecurityContext) }

const CATEGORY_ICONS: Record<CategoryName, LucideIcon> = {
  演示文稿: Presentation,
  文档: FileText,
  表格: FileSpreadsheet,
  图片: ImageIcon,
  音视频: Film,
  设计稿: Palette,
  压缩包: Archive,
  其他: File
}

const SNAPSHOT_LABELS: Record<SnapshotKind, string> = {
  initial: '初始状态',
  import: '完整导入',
  auto: '自动记录',
  manual: '手动节点',
  safety: '安全保护',
  restore: '恢复记录',
  operation: '整理记录'
}

function categoryIcon(name: string): LucideIcon {
  return CATEGORY_ICONS[name as CategoryName] ?? (name === '完整文件夹' ? LockKeyhole : Folder)
}

function Spinner({ label = '正在读取' }: { label?: string }): ReactNode {
  return <div className="loading-state"><RefreshCw size={20} className="spin" /><span>{label}</span></div>
}

function Empty({ icon: Icon, title, text }: { icon: LucideIcon; title: string; text: string }): ReactNode {
  return <div className="empty-state"><div className="empty-icon"><Icon size={24} /></div><h3>{title}</h3><p>{text}</p></div>
}

function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'green' | 'amber' | 'blue' }): ReactNode {
  return <span className={`badge badge-${tone}`}>{children}</span>
}

function Modal({ title, subtitle, children, onClose, wide = false }: { title: string; subtitle?: string; children: ReactNode; onClose: () => void; wide?: boolean }): ReactNode {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <section className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-head"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" onClick={onClose} aria-label="关闭"><X size={19} /></button></header>
        {children}
      </section>
    </div>
  )
}

function SecretPasswordModal({ request, onResolve }: { request: SecretDialogRequest; onResolve: (success: boolean) => void }): ReactNode {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    if (!password || busy) return
    setBusy(true); setError('')
    try {
      const message = await request.onSubmit(password)
      if (message) setError(message)
      else onResolve(true)
    } catch (caught) { setError(errorMessage(caught)) } finally { setBusy(false) }
  }
  return <Modal title={request.title} subtitle={request.description} onClose={() => onResolve(false)}>
    <label className="field-group"><span className="field-label">安全密码</span><div className="input-wrap password-input"><LockKeyhole size={17} /><input autoFocus type="password" value={password} onChange={event => { setPassword(event.target.value); setError('') }} placeholder="输入总密码" onKeyDown={event => { if (event.key === 'Enter') void submit() }} /></div></label>
    {error && <div className="password-error"><AlertTriangle size={15} />{error}</div>}
    <div className="modal-note warning"><AlertTriangle size={17} /><p>当前是软件内密码保护，只能阻止“项目文件管家”里的未验证操作。密码不会加密文件；资源管理器和其他软件仍可直接打开、修改或删除文件。</p></div>
    <div className="modal-actions"><button className="button button-ghost" onClick={() => onResolve(false)}>取消</button><button className="button button-primary" disabled={!password || busy} onClick={() => void submit()}>{busy ? <RefreshCw size={16} className="spin" /> : <ShieldCheck size={16} />}{request.submitLabel}</button></div>
  </Modal>
}

function App(): ReactNode {
  const [page, setPage] = useState<Page>('home')
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [pending, setPending] = useState<PendingItem[]>([])
  const [storage, setStorage] = useState<StorageInfo | null>(null)
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null)
  const [versionProjectId, setVersionProjectId] = useState<string | null>(null)
  const [newProjectOpen, setNewProjectOpen] = useState(false)
  const [newProjectSources, setNewProjectSources] = useState<string[]>([])
  const [folderDecision, setFolderDecision] = useState<string[] | null>(null)
  const [securityStatus, setSecurityStatus] = useState<SecurityStatus>(EMPTY_SECURITY_STATUS)
  const [secretRequest, setSecretRequest] = useState<SecretDialogRequest | null>(null)
  const [toasts, setToasts] = useState<ToastState[]>([])
  const [dropActive, setDropActive] = useState(false)
  const [loading, setLoading] = useState(true)
  const toastCounter = useRef(0)
  const refreshTimer = useRef<number | null>(null)

  const toast = useCallback((message: string, tone: ToastState['tone'] = 'ok') => {
    const id = ++toastCounter.current
    setToasts(items => [...items, { id, message, tone }])
    window.setTimeout(() => setToasts(items => items.filter(item => item.id !== id)), 4200)
  }, [])

  const refresh = useCallback(async () => {
    try {
      const [nextProjects, nextPending, nextStorage, nextSecurity] = await Promise.all([
        window.projectKeeper.listProjects(),
        window.projectKeeper.listPending(),
        window.projectKeeper.getStorageInfo(),
        window.projectKeeper.getSecurityStatus()
      ])
      setProjects(nextProjects)
      setPending(nextPending)
      setStorage(nextStorage)
      setSecurityStatus(nextSecurity)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    void refresh()
    return window.projectKeeper.onLibraryChanged(() => {
      if (refreshTimer.current) window.clearTimeout(refreshTimer.current)
      refreshTimer.current = window.setTimeout(() => void refresh(), 180)
    })
  }, [refresh])

  useEffect(() => {
    if (!securityStatus.unlocked || !securityStatus.unlockExpiresAt) return
    const timer = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((new Date(securityStatus.unlockExpiresAt!).getTime() - Date.now()) / 1000))
      setSecurityStatus(current => remaining > 0
        ? { ...current, remainingSeconds: remaining }
        : { ...current, unlocked: false, unlockExpiresAt: undefined, remainingSeconds: 0 })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [securityStatus.unlocked, securityStatus.unlockExpiresAt])

  // A native drag can end outside the window (or be cancelled by the shell) without
  // delivering React's onDrop/onDragLeave. Listen at the window boundary as well so
  // the full-window overlay can never remain stuck after the pointer has left.
  useEffect(() => {
    const clearDropOverlay = (): void => setDropActive(false)
    const clearOnWindowLeave = (event: globalThis.DragEvent): void => {
      if (
        !event.relatedTarget &&
        (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight)
      ) clearDropOverlay()
    }
    const clearOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') clearDropOverlay()
    }
    window.addEventListener('dragend', clearDropOverlay)
    window.addEventListener('drop', clearDropOverlay)
    window.addEventListener('dragleave', clearOnWindowLeave)
    window.addEventListener('blur', clearDropOverlay)
    window.addEventListener('keydown', clearOnEscape)
    return () => {
      window.removeEventListener('dragend', clearDropOverlay)
      window.removeEventListener('drop', clearDropOverlay)
      window.removeEventListener('dragleave', clearOnWindowLeave)
      window.removeEventListener('blur', clearDropOverlay)
      window.removeEventListener('keydown', clearOnEscape)
    }
  }, [])

  const navigate = (next: Page): void => {
    setPage(next)
    setDropActive(false)
  }

  const openNewProject = (sources: string[] = []): void => {
    setNewProjectSources(sources)
    setNewProjectOpen(true)
  }

  const openProject = (id: string): void => {
    setActiveProjectId(id)
    setPage('project')
  }

  const openVersions = (id?: string): void => {
    setVersionProjectId(id ?? projects[0]?.id ?? null)
    setPage('versions')
  }

  const requestSecret = (config: Omit<SecretDialogRequest, 'resolve'>): Promise<boolean> => new Promise(resolve => {
    setSecretRequest({ ...config, resolve })
  })

  const ensureUnlocked = async (projectId: string): Promise<boolean> => {
    if (!securityStatus.protectedProjectIds.includes(projectId)) return true
    if (securityStatus.unlocked && securityStatus.unlockExpiresAt && new Date(securityStatus.unlockExpiresAt).getTime() > Date.now()) return true
    return requestSecret({
      title: '验证安全密码',
      description: '验证后 20 分钟内可以查看、打开编辑和恢复全部受保护项目。到期不会自动续期，删除文件时仍会再次要求输入密码。',
      submitLabel: '验证并继续',
      onSubmit: async password => {
        const result = await window.projectKeeper.unlockSecurity(password)
        if (!result.ok) return result.message ?? '密码不正确'
        setSecurityStatus(result.status)
        return null
      }
    })
  }

  const authorizeDeletion = async (projectId: string): Promise<string | null> => {
    let token: string | null = null
    const verified = await requestSecret({
      title: '确认删除受保护文件',
      description: '删除不会使用 20 分钟查看授权。验证成功后只允许当前这一批删除操作。',
      submitLabel: '验证并移入回收站',
      onSubmit: async password => {
        const result = await window.projectKeeper.authorizeProtectedDelete(projectId, password)
        if (!result.ok || !result.token) return result.message ?? '删除密码不正确'
        token = result.token
        return null
      }
    })
    return verified ? token : null
  }

  const setProjectProtection = async (projectId: string, protect: boolean): Promise<boolean> => {
    const verified = await requestSecret({
      title: protect ? '开启项目安全保护' : '关闭项目安全保护',
      description: protect ? '验证总密码后，这个项目在软件内的打开、编辑入口、历史查看和删除将受保护。' : '验证总密码后，这个项目将恢复为普通软件内操作方式，已有文件和版本不会删除。',
      submitLabel: protect ? '验证并开启保护' : '验证并关闭保护',
      onSubmit: async password => {
        const result = await window.projectKeeper.setProjectProtection(projectId, protect, password)
        if (!result.ok) return result.message ?? '密码不正确'
        setSecurityStatus(result.status)
        return null
      }
    })
    if (verified) await refresh()
    return verified
  }

  const handleIncomingPaths = async (paths: string[]): Promise<void> => {
    try {
      const inspected = await window.projectKeeper.inspectDropPaths(paths)
      const folders = inspected.filter(item => item.kind === 'directory').map(item => item.path)
      const files = inspected.filter(item => item.kind === 'file').map(item => item.path)

      if (files.length) {
        const result = await window.projectKeeper.routeIncoming(files)
        if (result.routed.length) {
          const names = result.results.map(item => item.projectName).join('、')
          toast(`已自动归入文件：${names}`)
        }
        if (result.pending.length) {
          toast(`有 ${result.pending.length} 个文件需要确认归档位置`, 'info')
          setPage('pending')
        }
      }

      if (folders.length) {
        const decisions = await window.projectKeeper.previewIncoming(folders)
        const groups = new Map<string, { name: string; paths: string[] }>()
        const unresolved: string[] = []
        for (const decision of decisions) {
          if (!decision.projectId) { unresolved.push(decision.sourcePath); continue }
          const group = groups.get(decision.projectId) ?? { name: decision.projectName ?? '已有项目', paths: [] }
          group.paths.push(decision.sourcePath)
          groups.set(decision.projectId, group)
        }
        for (const [projectId, group] of groups) {
          const result = await window.projectKeeper.addItems(projectId, group.paths, null)
          if (result.added || result.versioned) {
            toast(`文件夹已按识别词自动归入“${group.name}”：新增 ${result.added}，新版本 ${result.versioned}`, 'ok')
          } else if (result.messages.length) toast(result.messages[0], 'info')
        }
        if (unresolved.length) setFolderDecision(unresolved)
      }
      await refresh()
    } catch (error) { toast(errorMessage(error), 'error') }
  }

  const handleRootDrop = async (event: DragEvent): Promise<void> => {
    event.preventDefault()
    setDropActive(false)
    if (page === 'project') return
    const paths = pathFromDrop(event.dataTransfer)
    if (!paths.length) return
    if (page === 'home' || page === 'projects') {
      await handleIncomingPaths(paths)
    }
  }

  let content: ReactNode
  if (loading) content = <Spinner label="正在打开项目文件库" />
  else if (page === 'project' && activeProjectId) {
    content = <ProjectView projectId={activeProjectId} toast={toast} onBack={() => navigate('projects')} onOpenVersions={() => openVersions(activeProjectId)} />
  } else if (page === 'home') {
    content = <HomeView projects={projects} pending={pending} storage={storage} onNew={() => openNewProject()} onProjects={() => navigate('projects')} onVersions={() => openVersions()} onPending={() => navigate('pending')} onSettings={() => navigate('settings')} onOpenProject={openProject} onDropToNew={sources => void handleIncomingPaths(sources)} />
  } else if (page === 'projects') {
    content = <ProjectsView projects={projects} onNew={() => openNewProject()} onOpen={openProject} toast={toast} refresh={refresh} />
  } else if (page === 'versions') {
    content = <VersionsView projects={projects} initialProjectId={versionProjectId} toast={toast} refresh={refresh} />
  } else if (page === 'pending') {
    content = <PendingView items={pending} projects={projects} toast={toast} refresh={refresh} />
  } else if (page === 'recycle') {
    content = <RecycleView projects={projects} toast={toast} refresh={refresh} />
  } else {
    content = <SettingsView storage={storage} toast={toast} refresh={refresh} />
  }

  const titleMap: Record<Page, [string, string]> = {
    home: ['项目总览', '把项目放进来，其余交给时间线'],
    projects: ['我的项目', '真实文件夹、自动分类与完整结构保护'],
    versions: ['版本管理', '每一次保存都有来处，也能回到当时'],
    pending: ['待确认', '只有无法可靠判断的归属才会停在这里'],
    recycle: ['回收站', '移出的内容仍在，随时可以放回项目'],
    settings: ['设置与存储', '查看数据保存位置并调整后台记录方式'],
    project: ['项目文件', '浏览、拖入和找回这个项目的文件']
  }
  const [pageTitle, pageSubtitle] = titleMap[page]

  return (
    <SecurityContext.Provider value={{ status: securityStatus, ensureUnlocked, authorizeDeletion, setProjectProtection }}>
    <div
      className={`app-shell ${dropActive ? 'drop-active' : ''}`}
      onDragEnter={event => { if (Array.from(event.dataTransfer.types).includes('Files') && page !== 'project') { event.preventDefault(); setDropActive(true) } }}
      onDragOver={event => { if (Array.from(event.dataTransfer.types).includes('Files') && page !== 'project') event.preventDefault() }}
      onDragLeave={event => { if (!event.relatedTarget && (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight)) setDropActive(false) }}
      onDragEnd={() => setDropActive(false)}
      onDrop={event => { if (page !== 'project') void handleRootDrop(event) }}
    >
      <aside className="sidebar">
        <div className="brand"><div className="brand-mark"><Layers3 size={22} /></div><div><strong>项目文件管家</strong><span>本地文件与版本</span></div></div>
        <nav className="nav-list" aria-label="主导航">
          <NavItem icon={Home} label="首页" active={page === 'home'} onClick={() => navigate('home')} />
          <NavItem icon={FolderKanban} label="我的项目" active={page === 'projects'} badge={projects.length || undefined} onClick={() => navigate('projects')} />
          <NavItem icon={History} label="版本管理" active={page === 'versions'} onClick={() => openVersions()} />
          <NavItem icon={Inbox} label="待确认" active={page === 'pending'} badge={pending.length || undefined} tone="amber" onClick={() => navigate('pending')} />
        </nav>
        <div className="sidebar-spacer" />
        <div className={`local-status ${securityStatus.enabled && securityStatus.protectedProjectIds.length ? 'security-on' : ''}`}><div className="status-top"><ShieldCheck size={17} /><span>{securityStatus.enabled && securityStatus.protectedProjectIds.length ? securityStatus.unlocked ? `安全已解锁 ${Math.ceil(securityStatus.remainingSeconds / 60)} 分钟` : '软件内安全保护中' : '本机自动记录中'}</span><i /></div><p>{storage ? formatBytes(storage.totalBytes) : '—'} 已使用</p></div>
        <nav className="nav-list nav-secondary">
          <NavItem icon={Trash2} label="回收站" active={page === 'recycle'} onClick={() => navigate('recycle')} />
          <NavItem icon={Settings} label="设置与存储" active={page === 'settings'} onClick={() => navigate('settings')} />
        </nav>
      </aside>
      <div className="workspace">
        {page !== 'project' && <header className="topbar"><div><h1>{pageTitle}</h1><p>{pageSubtitle}</p></div>{page !== 'home' && <button className="button button-primary compact" onClick={() => openNewProject()}><Plus size={17} />新建项目</button>}</header>}
        <main className="main-content">{content}</main>
      </div>
      {dropActive && <div className="global-drop-overlay"><div><UploadCloud size={34} /><strong>{page === 'home' ? '松开以检查文件夹归属' : '松开并检查可以归入哪个项目'}</strong><span>页面只读取路径，原文件和文件夹结构会先保留</span><button className="overlay-cancel" onClick={() => setDropActive(false)}><X size={15} />取消拖放</button></div></div>}
      {newProjectOpen && <NewProjectModal initialSources={newProjectSources} onClose={() => setNewProjectOpen(false)} onCreated={project => { setNewProjectOpen(false); void refresh(); if (project.created) openProject(project.project.id); else toast(`已使用同名项目“${project.project.name}”`) }} toast={toast} />}
      {folderDecision && <FolderDecisionModal folders={folderDecision} projects={projects} onClose={() => setFolderDecision(null)} onFinished={async () => { setFolderDecision(null); await refresh() }} toast={toast} />}
      {secretRequest && <SecretPasswordModal request={secretRequest} onResolve={success => { const current = secretRequest; setSecretRequest(null); current.resolve(success) }} />}
      <div className="toast-stack" aria-live="polite">{toasts.map(item => <div key={item.id} className={`toast toast-${item.tone}`}>{item.tone === 'ok' ? <Check size={17} /> : item.tone === 'error' ? <AlertTriangle size={17} /> : <CircleDot size={17} />}<span>{item.message}</span></div>)}</div>
    </div>
    </SecurityContext.Provider>
  )
}

function NavItem({ icon: Icon, label, active, badge, tone, onClick }: { icon: LucideIcon; label: string; active: boolean; badge?: number; tone?: 'amber'; onClick: () => void }): ReactNode {
  return <button className={`nav-item ${active ? 'active' : ''}`} onClick={onClick}><Icon size={19} /><span>{label}</span>{badge ? <b className={tone === 'amber' ? 'nav-badge amber' : 'nav-badge'}>{badge}</b> : null}</button>
}

function HomeView({ projects, pending, storage, onNew, onProjects, onVersions, onPending, onSettings, onOpenProject, onDropToNew }: {
  projects: ProjectSummary[]
  pending: PendingItem[]
  storage: StorageInfo | null
  onNew: () => void
  onProjects: () => void
  onVersions: () => void
  onPending: () => void
  onSettings: () => void
  onOpenProject: (id: string) => void
  onDropToNew: (sources: string[]) => void
}): ReactNode {
  const recent = projects.slice(0, 3)
  const used = storage?.totalBytes ?? 0
  const capacity = used + (storage?.freeBytes ?? 0)
  const percent = capacity ? Math.max(2, Math.min(100, used / capacity * 100)) : 0
  const [newHover, setNewHover] = useState(false)
  const handleNewDrop = (event: DragEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    setNewHover(false)
    const paths = pathFromDrop(event.dataTransfer)
    if (paths.length) onDropToNew(paths)
  }
  return (
    <div className="home-view">
      <section className="welcome-row">
        <div><span className="eyebrow">LOCAL FIRST · 本地保存</span><h2>项目放进来，<br /><em>变化自己留下。</em></h2><p>散文件自动归类，整体文件夹原样保留。关闭窗口后，它仍在后台记住每一个保存过的版本。</p></div>
        <div className="welcome-art" aria-hidden="true"><div className="paper paper-back" /><div className="paper paper-mid" /><div className="paper paper-front"><PackageMark /></div><div className="orbit orbit-one" /><div className="orbit orbit-two" /></div>
      </section>

      <section className="entry-grid" aria-label="主要入口">
        <button className={`entry-card entry-new ${newHover ? 'is-dragging' : ''}`} onClick={onNew} onDragOver={event => { event.preventDefault(); event.stopPropagation(); setNewHover(true) }} onDragLeave={() => setNewHover(false)} onDrop={handleNewDrop}>
          <div className="entry-icon cream"><Plus size={23} /></div><div><h3>新建项目</h3><p>{newHover ? '松开即可识别项目名' : '输入名称，或把项目文件夹拖到这里'}</p></div><ChevronRight size={20} />
        </button>
        <button className="entry-card" onClick={onProjects}><div className="entry-icon sage"><FolderKanban size={22} /></div><div><h3>我的项目</h3><p>{projects.length ? `${projects.length} 个项目，${projects.reduce((sum, item) => sum + item.fileCount, 0)} 份当前文件` : '还没有项目，从第一份资料开始'}</p></div><ChevronRight size={20} /></button>
        <button className="entry-card" onClick={onVersions}><div className="entry-icon blue"><History size={22} /></div><div><h3>版本管理</h3><p>{storage ? `${storage.snapshotCount} 个时间点可查看和恢复` : '查看变化并回到任意时间点'}</p></div><ChevronRight size={20} /></button>
        <button className={`entry-card ${pending.length ? 'has-alert' : ''}`} onClick={onPending}><div className="entry-icon amber"><Inbox size={22} /></div><div><h3>待确认</h3><p>{pending.length ? `${pending.length} 项等待选择归属或处理重名` : '目前没有需要你决定的事'}</p></div><span className={pending.length ? 'count-pill active' : 'count-pill'}>{pending.length}</span></button>
      </section>

      <section className="home-lower">
        <div className="section-block recent-block"><div className="section-heading"><div><h3>最近项目</h3><span>接着上次的进度</span></div>{projects.length > 0 && <button className="text-button" onClick={onProjects}>查看全部 <ChevronRight size={15} /></button>}</div>
          {recent.length ? <div className="recent-list">{recent.map((project, index) => <button key={project.id} className="recent-row" onClick={() => onOpenProject(project.id)}><div className={`project-glyph tint-${index % 3}`}><FolderOpen size={21} /></div><div className="recent-main"><strong>{project.name}</strong><span>{project.fileCount} 份文件 · {formatBytes(project.totalSize)}</span></div><div className="recent-time"><Clock size={14} /><span>{relativeDate(project.updatedAt)}</span></div><ChevronRight size={17} /></button>)}</div> : <div className="empty-inline"><FolderKanban size={24} /><div><strong>项目库还是空的</strong><span>点击“新建项目”，把你的第一份项目资料放进来。</span></div></div>}
        </div>
        <div className="section-block storage-block"><div className="section-heading"><div><h3>本机存储</h3><span>所有内容都在你选择的位置</span></div><button className="icon-button subtle" onClick={onSettings} aria-label="存储设置"><Settings size={17} /></button></div>
          <div className="storage-figure"><strong>{formatBytes(used)}</strong><span>共 {storage?.projectCount ?? 0} 个项目</span></div><div className="storage-bar"><i style={{ width: `${percent}%` }} /></div><div className="storage-legend"><span><i className="dot project" />项目文件 {formatBytes(storage?.projectsBytes ?? 0)}</span><span><i className="dot vault" />版本库 {formatBytes(storage?.vaultBytes ?? 0)}</span></div><button className="storage-path" onClick={onSettings}><HardDrive size={15} /><span>{storage?.dataRoot ?? '正在读取数据目录…'}</span><ChevronRight size={15} /></button>
        </div>
      </section>
    </div>
  )
}

function PackageMark(): ReactNode {
  return <svg width="110" height="110" viewBox="0 0 110 110" fill="none" aria-hidden="true"><path d="M24 35L55 19L86 35V73L55 91L24 73V35Z" fill="#f6f1e5" stroke="#284c43" strokeWidth="2.2"/><path d="M24 35L55 52L86 35M55 52V91" stroke="#284c43" strokeWidth="2.2"/><path d="M39 27L70 44L70 60" stroke="#d37a4e" strokeWidth="2.2" strokeLinecap="round"/><circle cx="70" cy="63" r="4" fill="#d37a4e"/></svg>
}

function ProjectsView({ projects, onNew, onOpen, toast, refresh }: { projects: ProjectSummary[]; onNew: () => void; onOpen: (id: string) => void; toast: (message: string, tone?: ToastState['tone']) => void; refresh: () => Promise<void> }): ReactNode {
  const security = useSecurity()
  const [query, setQuery] = useState('')
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const filtered = projects.filter(project => project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const dropOnProject = async (event: DragEvent, project: ProjectSummary): Promise<void> => {
    event.preventDefault(); event.stopPropagation(); setDropTarget(null)
    const paths = pathFromDrop(event.dataTransfer)
    if (!paths.length) return
    if (!(await security.ensureUnlocked(project.id))) return
    try {
      const result = await window.projectKeeper.addItems(project.id, paths, null)
      toast(result.added + result.versioned + result.unchanged > 0 ? `已整理到“${project.name}”：新增 ${result.added}，新版本 ${result.versioned}，未变化 ${result.unchanged}` : result.messages[0] ?? '没有可导入的内容')
      await refresh()
    } catch (error) { toast(errorMessage(error), 'error') }
  }
  return (
    <div className="projects-view">
      <div className="toolbar-row"><label className="search-box"><Search size={17} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="按项目名查找" /></label><span className="toolbar-note"><UploadCloud size={15} />把文件拖到项目卡片上，可以直接归入该项目</span></div>
      {filtered.length ? <div className="project-grid">{filtered.map((project, index) => <article key={project.id} className={`project-card ${dropTarget === project.id ? 'drop-target' : ''} ${project.status === 'missing' ? 'missing' : ''}`} onDragOver={event => { if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); setDropTarget(project.id) } }} onDragLeave={() => setDropTarget(null)} onDrop={event => void dropOnProject(event, project)}>
        <button className="project-card-body" onClick={() => onOpen(project.id)}><div className={`project-glyph large tint-${index % 3}`}><FolderOpen size={27} /></div><div className="project-card-copy"><h3>{project.name}{project.protected && <span className="protected-mini"><LockKeyhole size={11} />软件内保护</span>}</h3><p>{project.status === 'missing' ? '原目录暂时不可用' : `${project.fileCount} 份文件 · ${project.versionCount} 个时间点`}</p></div><ChevronRight size={19} /></button>
        <footer><span><Clock size={14} />{relativeDate(project.updatedAt)}</span><span>{formatBytes(project.totalSize)}</span></footer>
      </article>)}</div> : projects.length ? <Empty icon={Search} title="没有找到这个项目" text="换一个关键词试试，日期不会影响项目名的显示。" /> : <Empty icon={FolderKanban} title="从第一份项目开始" text="输入项目名或拖入文件夹，项目库会自动建立真实目录。" />}
      {!projects.length && <div className="empty-action"><button className="button button-primary" onClick={onNew}><Plus size={17} />新建项目</button></div>}
    </div>
  )
}

function NewProjectModal({ initialSources, onClose, onCreated, toast }: {
  initialSources: string[]
  onClose: () => void
  onCreated: (result: Awaited<ReturnType<typeof window.projectKeeper.createProject>>) => void
  toast: (message: string, tone?: ToastState['tone']) => void
}): ReactNode {
  const [rawName, setRawName] = useState('')
  const [cleaned, setCleaned] = useState('')
  const [sources, setSources] = useState(initialSources)
  const [dragOver, setDragOver] = useState(false)
  const [busy, setBusy] = useState(false)

  const inspectAndAdd = useCallback(async (paths: string[]): Promise<void> => {
    const inspected = await window.projectKeeper.inspectDropPaths(paths)
    const valid = inspected.filter(item => item.kind !== 'missing')
    setSources(current => [...new Set([...current, ...valid.map(item => item.path)])])
    if (!rawName && valid.length) {
      const candidate = valid.length === 1 ? valid[0].cleanedName : valid.every(item => item.cleanedName === valid[0].cleanedName) ? valid[0].cleanedName : ''
      if (candidate) setRawName(candidate)
    }
  }, [rawName])

  useEffect(() => { if (initialSources.length) void inspectAndAdd(initialSources) /* initial inspection only */ }, [])
  useEffect(() => {
    let active = true
    void window.projectKeeper.cleanupProjectName(rawName).then(value => { if (active) setCleaned(value) })
    return () => { active = false }
  }, [rawName])

  const acceptDrop = (event: DragEvent): void => {
    event.preventDefault(); event.stopPropagation(); setDragOver(false)
    void inspectAndAdd(pathFromDrop(event.dataTransfer))
  }
  const choose = async (): Promise<void> => { const paths = await window.projectKeeper.chooseFolders(); if (paths.length) await inspectAndAdd(paths) }
  const submit = async (): Promise<void> => {
    if (!cleaned || busy) return
    setBusy(true)
    try {
      const result = await window.projectKeeper.createProject({ name: cleaned, sourcePaths: sources })
      if (result.warnings.length) toast(result.warnings[0], result.created ? 'info' : 'error')
      onCreated(result)
    } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }
  return <Modal title="新建项目" subtitle="名称会先清理日期，原始文件夹里的文件名和结构不会改变。" onClose={onClose}>
    <div className={`new-drop-zone ${dragOver ? 'active' : ''}`} onDragOver={event => { event.preventDefault(); event.stopPropagation(); setDragOver(true) }} onDragLeave={() => setDragOver(false)} onDrop={acceptDrop}>
      <div className="upload-orb"><UploadCloud size={25} /></div><strong>把项目文件夹或资料拖到这里</strong><span>一个整体文件夹会成为项目并完整保留内部结构</span><button className="text-button" onClick={() => void choose()}><FolderOpen size={15} />或者从电脑中选择</button>
    </div>
    {sources.length > 0 && <div className="source-list"><div className="field-label"><span>本次来源</span><button className="text-button quiet" onClick={() => setSources([])}>清空</button></div>{sources.map(source => { const inspectionLabel = pathLeaf(source); return <div className="source-chip" key={source}><FolderOpen size={15} /><span title={source}>{inspectionLabel}</span><button onClick={() => setSources(current => current.filter(item => item !== source))} aria-label="移除"><X size={14} /></button></div> })}</div>}
    <label className="field-group"><span className="field-label">项目名称</span><div className="input-wrap"><Pencil size={17} /><input autoFocus value={rawName} onChange={event => setRawName(event.target.value)} placeholder="输入项目名，例如 华东区投标" onKeyDown={event => { if (event.key === 'Enter') void submit() }} /></div></label>
    {rawName && <div className={`name-preview ${cleaned ? '' : 'invalid'}`}><span>将创建的项目名</span><strong>{cleaned || '需要保留日期以外的文字'}</strong></div>}
    <div className="modal-note"><ShieldCheck size={17} /><p>已有项目会直接打开，不会重复创建。导入采用复制并核对，外部原文件夹继续保留。</p></div>
    <div className="modal-actions"><button className="button button-ghost" onClick={onClose} disabled={busy}>取消</button><button className="button button-primary" onClick={() => void submit()} disabled={!cleaned || busy}>{busy ? <RefreshCw size={17} className="spin" /> : <Plus size={17} />}{busy ? '正在建立并留存初始版本…' : sources.length ? '创建并导入' : '创建空项目'}</button></div>
  </Modal>
}

function FolderDecisionModal({ folders, projects, onClose, onFinished, toast }: {
  folders: string[]
  projects: ProjectSummary[]
  onClose: () => void
  onFinished: () => void | Promise<void>
  toast: (message: string, tone?: ToastState['tone']) => void
}): ReactNode {
  const singleFolder = folders.length === 1 ? folders[0] : null
  const [mode, setMode] = useState<'existing' | 'new' | null>(projects.length ? null : singleFolder ? 'new' : null)
  const [projectId, setProjectId] = useState('')
  const [projectName, setProjectName] = useState('')
  const [keyword, setKeyword] = useState('')
  const [cleanedProjectName, setCleanedProjectName] = useState('')
  const [keywordUsable, setKeywordUsable] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!singleFolder) { setProjectName(''); setCleanedProjectName(''); setKeyword(''); return }
    const rawName = pathLeaf(singleFolder)
    void window.projectKeeper.cleanupProjectName(rawName).then(cleaned => {
      setProjectName(cleaned)
      setKeyword(cleaned)
      setCleanedProjectName(cleaned)
    })
  }, [singleFolder])

  useEffect(() => {
    let active = true
    void window.projectKeeper.cleanupProjectName(projectName).then(value => { if (active) setCleanedProjectName(value) })
    return () => { active = false }
  }, [projectName])

  useEffect(() => {
    let active = true
    void window.projectKeeper.cleanupProjectName(keyword).then(value => {
      if (active) setKeywordUsable(value.replace(/[\s._-]+/g, '').length >= 2)
    })
    return () => { active = false }
  }, [keyword])

  const canSubmit = mode === 'existing' ? Boolean(projectId) : mode === 'new' ? Boolean(singleFolder && cleanedProjectName && keywordUsable) : false
  const submitExisting = async (): Promise<void> => {
    if (!projectId || busy) return
    setBusy(true)
    try {
      const project = projects.find(item => item.id === projectId)
      const result = await window.projectKeeper.addItems(projectId, folders, null)
      if (result.added || result.versioned) {
        toast(`已归并到“${project?.name ?? '所选项目'}”：新增文件夹 ${result.added}，文件夹新版本 ${result.versioned}；内部结构和名称保持不变`)
      } else if (result.unchanged) {
        toast(`“${project?.name ?? '所选项目'}”中已有内容完全相同的文件夹`)
      } else {
        toast(result.messages[0] ?? '没有可以归并的文件夹', 'info')
      }
      await onFinished()
    } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }
  const submitNew = async (): Promise<void> => {
    if (!singleFolder || !cleanedProjectName || !keywordUsable || busy) return
    setBusy(true)
    try {
      const result = await window.projectKeeper.createProject({ name: cleanedProjectName, sourcePaths: [singleFolder] })
      await window.projectKeeper.addRoutingRule(result.project.id, 'keyword', keyword.trim())
      if (result.created) {
        toast(`已用文件夹名新建“${result.project.name}”，并记住文件夹识别词“${keyword.trim()}”；内部结构没有改动`)
      } else {
        toast(`已有同名项目“${result.project.name}”，文件夹已完整归并到该项目，并保存了文件夹识别词`)
      }
      await onFinished()
    } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }

  return <Modal title="这个文件夹要怎么处理？" subtitle="程序没有找到唯一匹配的文件夹关键词。请选择一次，以后符合规则的文件夹会自动归入。" onClose={onClose} wide>
    <div className="folder-decision-list">{folders.map(folder => <div className="decision-folder" key={folder}><div className="decision-folder-icon"><FolderOpen size={19} /></div><span><strong>{pathLeaf(folder)}</strong><small title={folder}>{folder}</small></span></div>)}</div>
    <div className="folder-choice-grid">
      <button className={`folder-choice ${mode === 'existing' ? 'selected' : ''}`} disabled={!projects.length} onClick={() => setMode('existing')}>
        <div className="choice-radio"><i /></div><div className="choice-icon existing"><FolderKanban size={22} /></div><div><strong>归并到已有项目</strong><p>原文件夹不改名、不拆分，整体保存到项目的“完整文件夹”下。同名且内容不同时保存为新版本。</p><small>{projects.length ? '保留原文件夹名称和全部内部结构' : '目前没有已有项目可选'}</small></div>
      </button>
      <button className={`folder-choice ${mode === 'new' ? 'selected' : ''}`} disabled={!singleFolder} onClick={() => setMode('new')}>
        <div className="choice-radio"><i /></div><div className="choice-icon create"><Plus size={22} /></div><div><strong>以文件夹名新建项目</strong><p>清理日期后的文件夹名作为项目名，内部文件、目录名称和层级完全不改；以后名称含识别词的文件夹自动归入。</p><small>{singleFolder ? '新建项目并保存文件夹关键词' : '一次批量拖入多个文件夹时，请逐个新建'}</small></div>
      </button>
    </div>
    {mode === 'existing' && <div className="folder-choice-config"><label className="field-group"><span className="field-label">选择要归并到的项目</span><div className="select-wrap"><select autoFocus value={projectId} onChange={event => setProjectId(event.target.value)}><option value="">选择项目</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></div></label><div className="modal-note"><LockKeyhole size={17} /><p>文件夹会完整保存在所选项目的“完整文件夹 / {folders.length === 1 ? pathLeaf(folders[0]) : '原文件夹名'}”下，程序不会拆分或重排其中的内容。</p></div></div>}
    {mode === 'new' && singleFolder && <div className="folder-choice-config"><div className="folder-new-grid"><label className="field-group"><span className="field-label">新项目名称</span><div className="input-wrap"><Pencil size={16} /><input value={projectName} onChange={event => setProjectName(event.target.value)} placeholder="输入项目名称" /></div>{projectName !== cleanedProjectName && <small className="choice-preview">将创建：{cleanedProjectName || '需要保留日期以外的文字'}</small>}</label><label className="field-group"><span className="field-label">文件夹识别词</span><div className="input-wrap"><Search size={16} /><input value={keyword} onChange={event => setKeyword(event.target.value)} placeholder="例如：演讲稿" maxLength={30} /></div><small className={keywordUsable ? 'choice-preview' : 'choice-preview invalid'}>{keywordUsable ? '以后清理日期后的文件夹名包含这个词，会自动归入此项目' : '至少需要两个日期以外的有效字符'}</small></label></div><div className="modal-note"><LockKeyhole size={17} /><p>新项目直接使用这个文件夹的原始内容，内部不做任何改名、移动或分类。只有以后新拖入的文件夹才按关键词自动归入并记录为版本。</p></div></div>}
    <div className="modal-actions"><button className="button button-ghost" onClick={onClose} disabled={busy}>取消</button><button className="button button-primary" disabled={!canSubmit || busy} onClick={() => void (mode === 'existing' ? submitExisting() : submitNew())}>{busy ? <RefreshCw size={16} className="spin" /> : mode === 'new' ? <Plus size={16} /> : <FolderKanban size={16} />}{busy ? '正在完整保存并记录版本…' : mode === 'new' ? '新建项目并记住关键词' : '归并到所选项目'}</button></div>
  </Modal>
}

function pathLeaf(value: string): string {
  return value.replace(/[\\/]+$/g, '').split(/[\\/]/).pop() ?? value
}

interface DirNode {
  name: string
  path: string
  children: DirNode[]
}

function buildDirectoryTree(entries: ProjectDetail['entries']): DirNode[] {
  const root = new Map<string, DirNode>()
  const byPath = new Map<string, DirNode>()
  for (const entry of entries) {
    const parts = entry.path.split('/').slice(0, -1)
    let relative = ''
    for (const part of parts) {
      relative = relative ? `${relative}/${part}` : part
      if (!byPath.has(relative)) {
        const node: DirNode = { name: part, path: relative, children: [] }
        byPath.set(relative, node)
        const slash = relative.lastIndexOf('/')
        if (slash < 0) root.set(relative, node)
        else byPath.get(relative.slice(0, slash))?.children.push(node)
      }
    }
  }
  const rank = (name: string): number => {
    const index = (CATEGORY_NAMES as readonly string[]).indexOf(name)
    if (index >= 0) return index
    if (name === '完整文件夹') return 50
    return 60
  }
  const sort = (nodes: DirNode[]): void => { nodes.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, 'zh-CN')); nodes.forEach(node => sort(node.children)) }
  const result = [...root.values()]
  sort(result)
  return result
}

function ProjectView({ projectId, toast, onBack, onOpenVersions }: { projectId: string; toast: (message: string, tone?: ToastState['tone']) => void; onBack: () => void; onOpenVersions: () => void }): ReactNode {
  const security = useSecurity()
  const [detail, setDetail] = useState<ProjectDetail | null>(null)
  const [selectedDir, setSelectedDir] = useState<string | null>(null)
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null)
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [externalOver, setExternalOver] = useState(false)
  const [milestoneOpen, setMilestoneOpen] = useState(false)
  const [routingOpen, setRoutingOpen] = useState(false)
  const [history, setHistory] = useState<Awaited<ReturnType<typeof window.projectKeeper.getFileHistory>>>([])

  const load = useCallback(async () => {
    try {
      const next = await window.projectKeeper.getProject(projectId)
      setDetail(next)
      setSelectedPaths(current => new Set([...current].filter(value => next.entries.some(entry => entry.path === value))))
      if (selectedFileId && !next.entries.some(entry => entry.fileId === selectedFileId)) setSelectedFileId(null)
    } catch (error) { toast(errorMessage(error), 'error') }
  }, [projectId, selectedFileId, toast])

  useEffect(() => { void load() }, [load])
  useEffect(() => window.projectKeeper.onLibraryChanged(() => void load()), [load])
  useEffect(() => {
    if (!selectedFileId || (detail?.project.protected && !security.status.unlocked)) { setHistory([]); return }
    void window.projectKeeper.getFileHistory(projectId, selectedFileId).then(setHistory).catch(error => toast(errorMessage(error), 'error'))
  }, [projectId, selectedFileId, detail?.snapshots.length, detail?.project.protected, security.status.unlocked, toast])

  useEffect(() => {
    const clearDrop = (): void => setExternalOver(false)
    const clearOnLeave = (event: globalThis.DragEvent): void => {
      if (
        !event.relatedTarget &&
        (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight)
      ) clearDrop()
    }
    const clearOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') clearDrop()
    }
    window.addEventListener('dragend', clearDrop)
    window.addEventListener('drop', clearDrop)
    window.addEventListener('dragleave', clearOnLeave)
    window.addEventListener('blur', clearDrop)
    window.addEventListener('keydown', clearOnEscape)
    return () => {
      window.removeEventListener('dragend', clearDrop)
      window.removeEventListener('drop', clearDrop)
      window.removeEventListener('dragleave', clearOnLeave)
      window.removeEventListener('blur', clearDrop)
      window.removeEventListener('keydown', clearOnEscape)
    }
  }, [])

  if (!detail) return <div className="project-view"><Spinner label="正在读取项目文件" /></div>
  const { project, entries, snapshots } = detail
  const protectedAndLocked = Boolean(project.protected) && !security.status.unlocked
  const tree = buildDirectoryTree(entries)
  const selectedEntry = entries.find(entry => entry.fileId === selectedFileId) ?? null
  const visibleEntries = entries.filter(entry => {
    const inDirectory = !selectedDir || entry.path === selectedDir || entry.path.startsWith(`${selectedDir}/`)
    const matches = !query.trim() || baseName(entry.path).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    return inDirectory && matches
  })

  const processExternal = async (paths: string[], target: string | null): Promise<void> => {
    if (!paths.length || busy) return
    if (!(await security.ensureUnlocked(projectId))) return
    setBusy(true)
    try {
      const result = await window.projectKeeper.addItems(projectId, paths, target)
      toast(result.added + result.versioned + result.unchanged > 0 ? `处理完成：新增 ${result.added} 项，保存新版本 ${result.versioned} 项，未变化 ${result.unchanged} 项` : result.messages[0] ?? '没有可导入的内容', result.messages.length && !result.added ? 'info' : 'ok')
      await load()
    } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false); setExternalOver(false) }
  }

  const acceptPageDrop = (event: DragEvent): void => {
    if (!Array.from(event.dataTransfer.types).includes('Files')) return
    event.preventDefault()
    void processExternal(pathFromDrop(event.dataTransfer), null)
  }

  const deleteSelected = async (): Promise<void> => {
    const paths = [...selectedPaths]
    if (!paths.length || !window.confirm(`将选中的 ${paths.length} 项移入回收站？版本历史会继续保留，之后可以放回。`)) return
    let deleteToken: string | null = null
    if (project.protected) {
      deleteToken = await security.authorizeDeletion(projectId)
      if (!deleteToken) return
    }
    setBusy(true)
    try {
      if (deleteToken) await window.projectKeeper.deleteEntriesProtected(projectId, paths, deleteToken)
      else await window.projectKeeper.deleteEntries(projectId, paths)
      setSelectedPaths(new Set())
      toast(`已移入回收站：${paths.length} 项`)
      await load()
    } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }

  const rename = async (entry: ProjectDetail['entries'][number]): Promise<void> => {
    if (!(await security.ensureUnlocked(projectId))) return
    const next = window.prompt('输入新的文件名称（只修改当前名称）', baseName(entry.path))
    if (!next || next === baseName(entry.path)) return
    try { await window.projectKeeper.renameEntry(projectId, entry.path, next); toast('文件已改名，旧名称仍在历史中'); await load() } catch (error) { toast(errorMessage(error), 'error') }
  }

  const moveTo = async (entryPath: string, target: string): Promise<void> => {
    if (!entryPath || parentPath(entryPath) === target) return
    if (!(await security.ensureUnlocked(projectId))) return
    setBusy(true)
    try { await window.projectKeeper.moveEntry(projectId, entryPath, target); toast('文件已移动'); await load() } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }

  const restoreVersion = async (version: typeof history[number]): Promise<void> => {
    if (!(await security.ensureUnlocked(projectId))) return
    if (!window.confirm(`把“${baseName(version.path)}”恢复为 ${formatDate(version.createdAt)} 的内容？\n当前文件会先保存为一个安全版本。`)) return
    setBusy(true)
    try {
      await window.projectKeeper.restoreFileVersion(projectId, version.snapshotId, version.path)
      toast('历史内容已取回到项目中，本次恢复也已记入时间线')
      await load()
    } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }

  return (
    <div className={`project-page ${externalOver ? 'external-over' : ''}`} onDragOver={event => { if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); setExternalOver(true) } }} onDragLeave={event => { if (!event.relatedTarget && (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight)) setExternalOver(false) }} onDragEnd={() => setExternalOver(false)} onDrop={acceptPageDrop}>
      <header className="project-header"><button className="icon-button back-button" onClick={onBack} aria-label="返回项目列表"><ArrowLeft size={19} /></button><div className="project-title"><div className="project-glyph tint-0"><FolderOpen size={22} /></div><div><h1>{project.name}</h1><p title={project.path}>{project.path}</p></div>{project.protected && <Badge tone={security.status.unlocked ? 'amber' : 'green'}><LockKeyhole size={11} />{security.status.unlocked ? '软件内保护 · 已解锁' : '软件内保护 · 已锁定'}</Badge>}</div><div className="project-actions">{(project.protected || security.status.enabled) && <button className={`button compact ${project.protected ? 'button-protected' : 'button-ghost'}`} onClick={() => void security.setProjectProtection(projectId, !project.protected).then(async changed => { if (changed) { toast(project.protected ? '已关闭软件内保护，项目和版本均保留' : '已开启软件内保护，验证后可查看与操作'); await load() } })}><LockKeyhole size={16} />{project.protected ? '关闭项目保护' : '保护本项目'}</button>}<button className="button button-ghost compact" onClick={() => void security.ensureUnlocked(projectId).then(unlocked => { if (unlocked) return window.projectKeeper.revealEntry(projectId) }).catch(error => toast(errorMessage(error), 'error'))}><ExternalLink size={16} />打开所在位置</button><button className="button button-ghost compact" onClick={() => setRoutingOpen(true)}><SlidersHorizontal size={16} />自动归入规则</button><button className="button button-ghost compact" onClick={onOpenVersions}><History size={16} />完整时间线</button><button className="button button-primary compact" onClick={() => setMilestoneOpen(true)}><Save size={16} />保存重要版本</button></div></header>
      <div className="project-stats"><div><span>当前文件</span><strong>{project.fileCount}</strong></div><div><span>项目大小</span><strong>{formatBytes(project.totalSize)}</strong></div><div><span>历史时间点</span><strong>{project.versionCount}</strong></div><div className="stat-wide"><span>最近记录</span><strong>{project.lastSnapshot ? relativeDate(project.lastSnapshot.createdAt) : '等待首个版本'}</strong></div><span className="auto-indicator"><i />后台自动记录中</span></div>
      <div className="explorer-shell">
        <aside className="folder-pane"><div className="pane-title"><span>项目目录</span><Badge tone="green">真实文件</Badge></div><button className={`folder-root ${selectedDir === null ? 'active' : ''}`} onClick={() => setSelectedDir(null)} onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); event.stopPropagation(); const internal = event.dataTransfer.getData('application/x-projectkeeper-entry'); if (internal) void moveTo(internal, ''); else void processExternal(pathFromDrop(event.dataTransfer), null) }}><Layers3 size={17} /><span>全部文件</span><small>{entries.length}</small></button>
          <div className="folder-tree">{tree.length ? tree.map(node => <FolderNode key={node.path} node={node} selected={selectedDir} onSelect={setSelectedDir} onExternalDrop={(paths, target) => void processExternal(paths, target)} onInternalDrop={path => void moveTo(path, node.path)} />) : <p className="tree-empty">拖入散文件后，会按类型生成目录。</p>}</div>
          <div className="folder-pane-note"><LockKeyhole size={15} /><p><strong>完整文件夹</strong>保持原目录结构，不参与自动分类。</p></div>
        </aside>
        <section className="files-pane"><div className="files-toolbar"><div><h2>{selectedDir ?? '全部文件'}</h2><span>{visibleEntries.length} 项{selectedDir ? ` · 位于 ${selectedDir}` : ' · 按类型自动整理'}</span></div><label className="search-box compact"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="查找当前项目" /></label></div>
          {selectedPaths.size > 0 && <div className="selection-bar"><span>已选择 {selectedPaths.size} 项</span><button className="text-button danger" onClick={() => void deleteSelected()}><Trash2 size={15} />移入回收站</button><button className="text-button" onClick={() => setSelectedPaths(new Set())}>取消选择</button></div>}
          {visibleEntries.length ? <div className="file-table-wrap"><table className="file-table"><thead><tr><th className="check-col"><input type="checkbox" checked={visibleEntries.every(entry => selectedPaths.has(entry.path))} onChange={event => setSelectedPaths(event.target.checked ? new Set(visibleEntries.map(entry => entry.path)) : new Set())} /></th><th>名称</th><th>位置</th><th>大小</th><th>修改时间</th><th /></tr></thead><tbody>{visibleEntries.map(entry => { const Icon = categoryIcon(entry.path.split('/')[0]); const checked = selectedPaths.has(entry.path); const openEntry = async (): Promise<void> => { if (await security.ensureUnlocked(projectId)) await window.projectKeeper.openFile(projectId, entry.path).catch(error => toast(errorMessage(error), 'error')) }; return <tr key={entry.path} draggable={!protectedAndLocked} onDragStart={event => { event.dataTransfer.setData('application/x-projectkeeper-entry', entry.path); event.dataTransfer.effectAllowed = 'move' }} className={`${selectedFileId === entry.fileId ? 'selected' : ''} ${checked ? 'checked' : ''}`} onClick={() => setSelectedFileId(entry.fileId)} onDoubleClick={() => void openEntry()}><td className="check-col" onClick={event => event.stopPropagation()}><input type="checkbox" checked={checked} onChange={event => { setSelectedPaths(current => { const next = new Set(current); if (event.target.checked) next.add(entry.path); else next.delete(entry.path); return next }) }} /></td><td><div className="file-name"><span className={`file-type-icon type-${entry.path.split('/')[0]}`}><Icon size={17} /></span><strong title={entry.path}>{baseName(entry.path)}</strong></div></td><td><span className="path-cell">{parentPath(entry.path) || '项目根目录'}</span></td><td>{protectedAndLocked ? <span className="locked-value"><LockKeyhole size={12} />需解锁</span> : formatBytes(entry.size)}</td><td>{protectedAndLocked ? '—' : formatDate(new Date(entry.mtimeMs).toISOString())}</td><td><div className="row-actions"><button title="打开" onClick={event => { event.stopPropagation(); void openEntry() }}><ExternalLink size={15} /></button><button title="改名" onClick={event => { event.stopPropagation(); void rename(entry) }}><Pencil size={15} /></button></div></td></tr> })}</tbody></table></div> : <Empty icon={UploadCloud} title={entries.length ? '这个位置没有匹配的文件' : '把资料拖进窗口'} text={entries.length ? '清除搜索，或者选择左侧的“全部文件”。' : '散文件自动按类型归档；整个文件夹会完整放入“完整文件夹”。'} />}
          <footer className="files-footer"><span><ShieldCheck size={15} />拖放只整理副本到项目库，覆盖前会先保留旧版本</span><span>{busy ? <><RefreshCw size={14} className="spin" />正在处理文件…</> : '拖动文件行到左侧目录可移动'}</span></footer>
        </section>
        <aside className="version-pane">{selectedEntry ? <><div className="version-file-head"><div className={`file-type-icon large type-${selectedEntry.path.split('/')[0]}`}>{(() => { const Icon = categoryIcon(selectedEntry.path.split('/')[0]); return <Icon size={22} /> })()}</div><div><h3>{baseName(selectedEntry.path)}</h3><p>{parentPath(selectedEntry.path)}</p></div><button className="icon-button subtle" onClick={() => setSelectedFileId(null)}><X size={16} /></button></div><div className="file-facts"><div><span>当前大小</span><strong>{formatBytes(selectedEntry.size)}</strong></div><div><span>历史版本</span><strong>{history.length}</strong></div></div><div className="version-list-head"><h4>文件时间线</h4><Clock size={15} /></div><div className="file-history">{history.map(version => <div className={`history-item ${version.isCurrent ? 'current' : ''}`} key={`${version.snapshotId}-${version.path}`}><div className="history-rail"><i /> </div><div className="history-copy"><div><strong>{version.isCurrent ? '当前内容' : SNAPSHOT_LABELS[version.kind]}</strong>{version.pinned && <Pin size={13} />}</div><time>{formatDate(version.createdAt)}</time><p>{version.note || version.reason || '后台自动留存'}</p><span>{formatBytes(version.size)} · {version.hash.slice(0, 8)}</span><div className="history-actions"><button onClick={() => void window.projectKeeper.restoreFileCopyTo(projectId, version.snapshotId, version.path).then(path => toast(`已另存到：${path}`)).catch(error => { if (!errorMessage(error).includes('取消')) toast(errorMessage(error), 'error') })}><Copy size={14} />另存</button>{!version.isCurrent && <button onClick={() => void restoreVersion(version)}><RotateCcw size={14} />恢复此版</button>}</div></div></div>)}</div></> : <div className="version-placeholder"><div className="placeholder-art"><History size={27} /></div><h3>每份文件都有自己的时间线</h3><p>选择中间的一份文件，查看它保存过的内容、改动说明和可恢复的时间点。</p><div className="tip-line"><ShieldCheck size={16} /><span>恢复旧内容前会自动保存当前状态</span></div><div className="tip-line"><LockKeyhole size={16} /><span>完整文件夹只记录变化，不整理内部文件</span></div></div>}</aside>
      </div>
      {externalOver && <div className="project-drop-overlay"><div><UploadCloud size={30} /><strong>松开以归入“{project.name}”</strong><span>散文件自动分类；整体文件夹原样保存</span><button className="overlay-cancel" onClick={() => setExternalOver(false)}><X size={15} />取消拖放</button></div></div>}
      {milestoneOpen && <MilestoneModal projectId={projectId} onClose={() => setMilestoneOpen(false)} onSaved={async () => { setMilestoneOpen(false); toast('重要版本已保存并固定在时间线上'); await load() }} toast={toast} />}
      {routingOpen && <RoutingRulesModal projectId={projectId} projectName={project.name} toast={toast} onClose={() => setRoutingOpen(false)} />}
    </div>
  )
}

function FolderNode({ node, selected, onSelect, onExternalDrop, onInternalDrop, depth = 0 }: { node: DirNode; selected: string | null; onSelect: (path: string) => void; onExternalDrop: (paths: string[], target: string) => void; onInternalDrop: (path: string) => void; depth?: number }): ReactNode {
  const [expanded, setExpanded] = useState(depth < 2)
  const [over, setOver] = useState(false)
  const Icon = categoryIcon(node.name)
  const hasChildren = node.children.length > 0
  return <div className="tree-node"><div className={`tree-row ${selected === node.path ? 'active' : ''} ${over ? 'drop-over' : ''}`} style={{ paddingLeft: 10 + depth * 17 }} onClick={() => onSelect(node.path)} onDragOver={event => { event.preventDefault(); event.stopPropagation(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={event => { event.preventDefault(); event.stopPropagation(); setOver(false); const internal = event.dataTransfer.getData('application/x-projectkeeper-entry'); if (internal) onInternalDrop(internal); else onExternalDrop(pathFromDrop(event.dataTransfer), node.path) }}>
    <button className={`tree-toggle ${hasChildren ? '' : 'invisible'}`} onClick={event => { event.stopPropagation(); setExpanded(value => !value) }}>{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button><Icon size={16} /><span>{node.name}</span>{node.name === COMPLETE_FOLDER_NAME && <LockKeyhole size={12} className="lock-mini" />}</div>{hasChildren && expanded && node.children.map(child => <FolderNode key={child.path} node={child} selected={selected} onSelect={onSelect} onExternalDrop={onExternalDrop} onInternalDrop={path => onInternalDrop(path)} depth={depth + 1} />)}</div>
}

const COMPLETE_FOLDER_NAME = '完整文件夹'

function MilestoneModal({ projectId, onClose, onSaved, toast }: { projectId: string; onClose: () => void; onSaved: () => void | Promise<void>; toast: (message: string, tone?: ToastState['tone']) => void }): ReactNode {
  const [note, setNote] = useState('')
  const [pinned, setPinned] = useState(true)
  const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try { await window.projectKeeper.saveMilestone(projectId, note, pinned); await onSaved() } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }
  return <Modal title="保存一个重要版本" subtitle="给现在的项目状态留下一句说明，之后更容易在时间线上找到它。" onClose={onClose}><label className="field-group"><span className="field-label">版本说明</span><div className="textarea-wrap"><textarea autoFocus rows={3} value={note} onChange={event => setNote(event.target.value)} placeholder="例如：提交客户前的版本" /></div></label><label className="check-row"><input type="checkbox" checked={pinned} onChange={event => setPinned(event.target.checked)} /><span><strong>固定这个版本</strong><small>固定在时间线上，第一版不会自动清理任何历史内容。</small></span></label><div className="modal-actions"><button className="button button-ghost" onClick={onClose}>取消</button><button className="button button-primary" disabled={busy} onClick={() => void submit()}>{busy ? <RefreshCw size={16} className="spin" /> : <Pin size={16} />}保存到时间线</button></div></Modal>
}

function RoutingRulesModal({ projectId, projectName, toast, onClose }: { projectId: string; projectName: string; toast: (message: string, tone?: ToastState['tone']) => void; onClose: () => void }): ReactNode {
  const [rules, setRules] = useState<RoutingRule[]>([])
  const [keyword, setKeyword] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    try { setRules(await window.projectKeeper.listRoutingRules(projectId)) } catch (error) { toast(errorMessage(error), 'error') } finally { setLoading(false) }
  }, [projectId, toast])
  useEffect(() => { void load() }, [load])

  const addKeyword = async (): Promise<void> => {
    if (!keyword.trim() || busy) return
    setBusy(true)
    try { await window.projectKeeper.addRoutingRule(projectId, 'keyword', keyword.trim()); setKeyword(''); toast('文件名识别词已添加'); await load() } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }
  const addFolder = async (): Promise<void> => {
    if (busy) return
    const paths = await window.projectKeeper.chooseFolders()
    if (!paths.length) return
    setBusy(true)
    let added = 0
    try {
      for (const folder of paths) { await window.projectKeeper.addRoutingRule(projectId, 'directory', folder); added += 1 }
      toast(added > 1 ? `已记住 ${added} 个来源文件夹` : '来源文件夹已记住')
      await load()
    } catch (error) { toast(errorMessage(error), 'error'); await load() } finally { setBusy(false) }
  }
  const toggle = async (rule: RoutingRule): Promise<void> => {
    try { await window.projectKeeper.setRoutingRuleEnabled(rule.id, !rule.enabled); await load() } catch (error) { toast(errorMessage(error), 'error') }
  }
  const remove = async (rule: RoutingRule): Promise<void> => {
    try { await window.projectKeeper.removeRoutingRule(rule.id); toast('规则已删除，已归档的文件和版本没有变化'); await load() } catch (error) { toast(errorMessage(error), 'error') }
  }
  const directories = rules.filter(rule => rule.kind === 'directory')
  const keywords = rules.filter(rule => rule.kind === 'keyword')
  return <Modal title="自动归入规则" subtitle={`主页收到文件时，根据这些线索自动归入“${projectName}”。直接拖到项目卡片或项目页面时不需要规则。`} onClose={onClose} wide>
    <div className="routing-rule-section"><div className="rule-section-head"><div><Folder size={18} /><span><strong>来源文件夹</strong><small>文件仍在这个文件夹或其子目录中时自动归入。</small></span></div><button className="button button-ghost compact" disabled={busy} onClick={() => void addFolder()}><Plus size={15} />选择文件夹</button></div>
      {directories.length ? <div className="rule-list">{directories.map(rule => <div className={`rule-row ${rule.enabled ? '' : 'disabled'}`} key={rule.id}><div className="rule-kind-icon folder"><FolderOpen size={16} /></div><span title={rule.displayValue}><strong>{rule.displayValue}</strong><small>{rule.enabled ? '自动归入已开启' : '已停用'}</small></span><label className="switch" title={rule.enabled ? '停用规则' : '启用规则'}><input type="checkbox" checked={rule.enabled} onChange={() => void toggle(rule)} /><i /></label><button className="icon-button rule-delete" onClick={() => void remove(rule)} aria-label="删除来源文件夹规则"><Trash2 size={15} /></button></div>)}</div> : <div className="rule-empty">还没有记住来源文件夹。到“待确认”确认一个文件时，可以直接勾选记住。</div>}
    </div>
    <div className="routing-rule-section"><div className="rule-section-head"><div><FileText size={18} /><span><strong>文件和文件夹名识别词</strong><small>清理日期后的文件名或整个文件夹名称包含识别词时自动归入。</small></span></div></div><div className="keyword-add-row"><input value={keyword} onChange={event => setKeyword(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') void addKeyword() }} placeholder="例如：流程版或演讲稿" maxLength={30} /><button className="button button-primary compact" disabled={!keyword.trim() || busy} onClick={() => void addKeyword()}><Plus size={15} />添加识别词</button></div><p className="keyword-guideline">至少两个有效字符。不要只填“方案”“最终版”“文档”等常见词；如果同一个词对应多个项目，内容会停在待确认。</p>
      {keywords.length ? <div className="keyword-chips">{keywords.map(rule => <div className={`keyword-chip ${rule.enabled ? '' : 'disabled'}`} key={rule.id}><CircleDot size={13} /><span>{rule.displayValue}</span><button onClick={() => void toggle(rule)} title={rule.enabled ? '停用' : '启用'}>{rule.enabled ? '停用' : '启用'}</button><button onClick={() => void remove(rule)} aria-label="删除识别词"><X size={14} /></button></div>)}</div> : <div className="rule-empty">还没有文件名识别词。</div>}
    </div>
    <div className="modal-note"><ShieldCheck size={17} /><p>规则只改变以后从主页投递时的归属，不移动已归档文件，也不修改版本历史。停用或删除规则不会影响现有项目内容。</p></div>
    <div className="modal-actions"><button className="button button-primary" onClick={onClose}>完成</button></div>
  </Modal>
}

function VersionsView({ projects, initialProjectId, toast, refresh }: { projects: ProjectSummary[]; initialProjectId: string | null; toast: (message: string, tone?: ToastState['tone']) => void; refresh: () => Promise<void> }): ReactNode {
  const security = useSecurity()
  const [selectedId, setSelectedId] = useState<string | null>(initialProjectId ?? projects[0]?.id ?? null)
  const [detail, setDetail] = useState<ProjectDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [milestoneOpen, setMilestoneOpen] = useState(false)
  const [review, setReview] = useState<{ snapshot: SnapshotSummary; diff: SnapshotDiff } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (selectedId && projects.some(project => project.id === selectedId)) return
    setSelectedId(initialProjectId && projects.some(project => project.id === initialProjectId) ? initialProjectId : projects[0]?.id ?? null)
  }, [projects, initialProjectId, selectedId])

  const loadDetail = useCallback(async () => {
    if (!selectedId) { setDetail(null); return }
    setLoading(true)
    try { setDetail(await window.projectKeeper.getProject(selectedId)) } catch (error) { toast(errorMessage(error), 'error') } finally { setLoading(false) }
  }, [selectedId, toast])
  useEffect(() => { void loadDetail() }, [loadDetail])
  useEffect(() => window.projectKeeper.onLibraryChanged(() => void loadDetail()), [loadDetail])

  const inspectSnapshot = async (snapshot: SnapshotSummary): Promise<void> => {
    if (!selectedId) return
    if (!(await security.ensureUnlocked(selectedId))) return
    try {
      const diff = await window.projectKeeper.planSnapshotRestore(selectedId, snapshot.id)
      setReview({ snapshot, diff })
    } catch (error) { toast(errorMessage(error), 'error') }
  }
  const restoreInPlace = async (): Promise<void> => {
    if (!selectedId || !review || busy) return
    if (!window.confirm(`把整个项目恢复到 ${formatDate(review.snapshot.createdAt)}？\n将新增 ${review.diff.added} 项、替换 ${review.diff.replaced} 项、移出 ${review.diff.removed} 项。\n恢复前会先保存当前完整状态。`)) return
    setBusy(true)
    try {
      await window.projectKeeper.restoreSnapshot(selectedId, review.snapshot.id)
      toast('项目已恢复到所选时间点，恢复前状态也完整保留在时间线上')
      setReview(null); await loadDetail(); await refresh()
    } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }
  const restoreAsCopy = async (): Promise<void> => {
    if (!selectedId || !review || busy) return
    setBusy(true)
    try {
      const result = await window.projectKeeper.restoreSnapshotTo(selectedId, review.snapshot.id)
      toast(`已恢复 ${result.restored} 份文件到：${result.destination}`)
      setReview(null); await refresh()
    } catch (error) { if (!errorMessage(error).includes('取消')) toast(errorMessage(error), 'error') } finally { setBusy(false) }
  }

  return (
    <div className="versions-layout">
      <aside className="version-projects"><div className="side-section-title"><span>选择项目</span><small>{projects.length}</small></div><div className="version-project-list">{projects.map(project => <button key={project.id} className={selectedId === project.id ? 'active' : ''} onClick={() => setSelectedId(project.id)}><div className="mini-folder"><FolderOpen size={17} /></div><span><strong>{project.name}</strong><small>{project.versionCount} 个时间点 · {relativeDate(project.updatedAt)}</small></span><ChevronRight size={15} /></button>)}</div>{!projects.length && <p className="side-empty">建立项目后，这里会出现完整的时间线。</p>}</aside>
      <section className="timeline-pane">{loading && !detail ? <Spinner label="正在读取版本时间线" /> : detail ? <>
        <header className="timeline-head"><div><span className="eyebrow">PROJECT TIMELINE</span><h2>{detail.project.name}</h2><p>{detail.project.fileCount} 份当前文件 · 全部 {detail.project.versionCount} 个时间点</p></div><button className="button button-primary compact" onClick={() => setMilestoneOpen(true)}><Pin size={16} />保存重要版本</button></header>
        <div className="timeline-list">{detail.snapshots.map((snapshot, index) => { const current = index === 0; return <article key={snapshot.id} className={`timeline-card ${snapshot.pinned ? 'pinned' : ''} ${current ? 'latest' : ''}`}>
          <div className="timeline-marker"><i>{snapshot.pinned ? <Pin size={13} /> : current ? <CircleDot size={13} /> : null}</i></div>
          <div className="timeline-card-body"><header><div><div className="timeline-tags"><Badge tone={snapshot.kind === 'manual' ? 'amber' : snapshot.kind === 'auto' ? 'blue' : 'green'}>{SNAPSHOT_LABELS[snapshot.kind]}</Badge>{current && <Badge tone="green">当前状态</Badge>}{snapshot.pinned && <Badge tone="amber"><Pin size={11} />已固定</Badge>}</div><h3>{snapshot.note || snapshot.reason || '后台自动保留'}</h3></div><time>{formatDate(snapshot.createdAt)}</time></header><p className="timeline-meta"><span><File size={14} />{snapshot.entryCount} 份文件</span><span><HardDrive size={14} />{formatBytes(snapshot.totalSize)}</span><span><Clock size={14} />{relativeDate(snapshot.createdAt)}</span></p><div className="timeline-actions"><button className="button button-ghost compact" onClick={() => void inspectSnapshot(snapshot)}><Search size={15} />查看变化与恢复</button></div></div>
        </article>})}</div>
      </> : <Empty icon={History} title="选择一个项目查看时间线" text="每个保存节点都能展开为文件变化和恢复操作。" />}</section>
      {milestoneOpen && selectedId && <MilestoneModal projectId={selectedId} onClose={() => setMilestoneOpen(false)} onSaved={async () => { setMilestoneOpen(false); toast('重要版本已保存到时间线'); await loadDetail(); await refresh() }} toast={toast} />}
      {review && <SnapshotReview snapshot={review.snapshot} diff={review.diff} busy={busy} onClose={() => setReview(null)} onRestore={() => void restoreInPlace()} onCopy={() => void restoreAsCopy()} />}
    </div>
  )
}

function SnapshotReview({ snapshot, diff, busy, onClose, onRestore, onCopy }: { snapshot: SnapshotSummary; diff: SnapshotDiff; busy: boolean; onClose: () => void; onRestore: () => void; onCopy: () => void }): ReactNode {
  const hasChanges = diff.added + diff.replaced + diff.removed > 0
  return <Modal title="查看这个时间点" subtitle={`${formatDate(snapshot.createdAt)} · ${snapshot.note || snapshot.reason || SNAPSHOT_LABELS[snapshot.kind]}`} onClose={onClose} wide>
    <div className="diff-summary"><div className="diff-stat add"><strong>+{diff.added}</strong><span>新增</span></div><div className="diff-stat replace"><strong>~{diff.replaced}</strong><span>替换</span></div><div className="diff-stat remove"><strong>−{diff.removed}</strong><span>移出工作目录</span></div><div className="diff-stat same"><strong>{diff.unchanged}</strong><span>没有变化</span></div></div>
    {diff.items.length ? <div className="diff-list"><div className="diff-list-head"><span>相对当前状态的变化</span><small>共 {diff.items.length} 项</small></div>{diff.items.slice(0, 200).map(item => <div className={`diff-row diff-${item.action}`} key={`${item.action}-${item.path}`}><Badge tone={item.action === 'add' ? 'green' : item.action === 'replace' ? 'amber' : 'neutral'}>{item.action === 'add' ? '新增' : item.action === 'replace' ? '替换' : '移出'}</Badge><span title={item.path}>{item.path}</span><small>{item.action === 'replace' ? `${formatBytes(item.oldSize ?? 0)} → ${formatBytes(item.newSize ?? 0)}` : formatBytes(item.newSize ?? item.oldSize ?? 0)}</small></div>)}{diff.items.length > 200 && <div className="diff-more">还有 {diff.items.length - 200} 项，将在恢复时一并处理。</div>}</div> : <div className="no-diff"><Check size={21} /><div><strong>文件内容与当前状态一致</strong><span>仍然可以把这一时刻另存为一个完整恢复副本。</span></div></div>}
    <div className="modal-note warning"><ShieldCheck size={17} /><p>恢复到当前项目前，会先保存此刻的完整状态。被移出的文件进入项目回收站，因此恢复操作本身也可以撤回。</p></div>
    <div className="modal-actions"><button className="button button-ghost" onClick={onClose} disabled={busy}>取消</button><button className="button button-ghost" onClick={onCopy} disabled={busy}><Copy size={16} />另存整个恢复副本</button><button className="button button-primary" onClick={onRestore} disabled={busy || !hasChanges}>{busy ? <RefreshCw size={16} className="spin" /> : <RotateCcw size={16} />}恢复到当前项目</button></div>
  </Modal>
}

function PendingView({ items, projects, toast, refresh }: { items: PendingItem[]; projects: ProjectSummary[]; toast: (message: string, tone?: ToastState['tone']) => void; refresh: () => Promise<void> }): ReactNode {
  if (!items.length) return <Empty icon={Check} title="没有等待确认的内容" text="名称唯一时文件会自动归入项目；遇到多个候选或完整文件夹重名时才会停在这里。" />
  return <div className="pending-list">{items.map(item => <PendingCard key={item.id} item={item} projects={projects} toast={toast} refresh={refresh} />)}</div>
}

function PendingCard({ item, projects, toast, refresh }: { item: PendingItem; projects: ProjectSummary[]; toast: (message: string, tone?: ToastState['tone']) => void; refresh: () => Promise<void> }): ReactNode {
  const [projectId, setProjectId] = useState(item.candidateProjects[0]?.id ?? '')
  const [name, setName] = useState(item.suggestedName)
  const [busy, setBusy] = useState(false)
  const [suggestions, setSuggestions] = useState<AssignmentSuggestions | null>(null)
  const [rememberFolder, setRememberFolder] = useState(false)
  const [rememberKeyword, setRememberKeyword] = useState(false)
  const [keyword, setKeyword] = useState('')
  const sourceKey = item.sourcePaths.join('\n')
  const finish = async (work: () => Promise<unknown>, message: string): Promise<void> => { setBusy(true); try { await work(); toast(message); await refresh() } catch (error) { toast(errorMessage(error), 'error') } finally { setBusy(false) } }
  useEffect(() => {
    if (item.kind === 'folder_conflict' || !projectId) {
      setSuggestions(null); setRememberFolder(false); setRememberKeyword(false); setKeyword('')
      return
    }
    let active = true
    void window.projectKeeper.getAssignmentSuggestions(item.sourcePaths, projectId).then(result => {
      if (!active) return
      setSuggestions(result)
      setRememberFolder(Boolean(result.folder))
      const suggestion = result.keywordSuggestions[0] ?? ''
      setKeyword(suggestion)
      setRememberKeyword(Boolean(suggestion))
    }).catch(error => {
      if (active) toast(errorMessage(error), 'error')
    })
    return () => { active = false }
  }, [item.id, item.kind, sourceKey, projectId, toast])

  const confirmExisting = async (): Promise<void> => {
    const keywords = rememberKeyword && keyword.trim() ? [keyword.trim()] : []
    const remembersFolder = rememberFolder && Boolean(suggestions?.folder)
    const note = remembersFolder || keywords.length ? '，并记住了以后自动归入的规则' : ''
    await finish(
      () => window.projectKeeper.resolvePendingAsExisting(item.id, projectId, { rememberFolder: remembersFolder, keywords }),
      `来源已归入所选项目${note}`
    )
  }

  return <article className="pending-card"><div className="pending-icon"><AlertTriangle size={21} /></div><div className="pending-main"><header><div><Badge tone="amber">{item.kind === 'folder_conflict' ? '文件夹重名' : item.kind === 'ambiguous' ? '多个候选' : '未匹配项目'}</Badge><time>{relativeDate(item.createdAt)}</time></div><h3>{item.sourcePaths.map(pathLeaf).join('、')}</h3><p>{item.message}</p><code title={item.sourcePaths.join('\n')}>{item.sourcePaths.join('；')}</code></header>{item.kind === 'folder_conflict' ? <div className="pending-actions"><span>原内容没有改动。可以在项目中手动改名后再拖入，或者先略过这一项。</span><button className="button button-ghost compact" disabled={busy} onClick={() => void finish(() => window.projectKeeper.dismissPending(item.id), '已从待确认中移除，来源文件没有变化')}>略过并移除待办</button></div> : <div className="pending-decision"><div className="decision-box"><strong>归入已有项目</strong><div className="inline-form"><select value={projectId} onChange={event => setProjectId(event.target.value)}><option value="">选择项目</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select><button className="button button-primary compact" disabled={!projectId || busy} onClick={() => void confirmExisting()}>确认归入</button></div>
    {projectId && suggestions && <div className="remember-panel"><div className="remember-heading"><ShieldCheck size={16} /><div><strong>以后自动归入这个项目</strong><span>只记住这次确认的线索，之后可以在项目里修改或删除。</span></div></div>
      {suggestions.folder ? <label className="rule-learn-row"><input type="checkbox" checked={rememberFolder} onChange={event => setRememberFolder(event.target.checked)} /><span><strong>记住来源文件夹</strong><small title={suggestions.folder.displayValue}>{suggestions.folder.displayValue}</small></span></label> : <div className="rule-learn-unavailable"><Folder size={15} /><span>这是桌面、下载等通用位置，不适合记住整个文件夹。可以改用下面的文件名识别词。</span></div>}
      <div className="rule-learn-row keyword-row"><input type="checkbox" checked={rememberKeyword} onChange={event => { setRememberKeyword(event.target.checked); if (!event.target.checked) setKeyword('') }} /><span><strong>记住文件名识别词</strong><small>以后文件名里包含这个词时，自动归入“{projects.find(project => project.id === projectId)?.name}”。</small></span></div>{rememberKeyword && <div className="keyword-edit"><input value={keyword} onChange={event => setKeyword(event.target.value)} placeholder="例如：流程版" maxLength={30} /><span>至少两个有效字符，避免使用“最终版”“方案”等常见词。</span></div>}
    </div>}
  </div><div className="decision-or"><span>或者</span></div><div className="decision-box"><strong>用这个名称新建项目</strong><div className="inline-form"><input value={name} onChange={event => setName(event.target.value)} placeholder="项目名称" /><button className="button button-ghost compact" disabled={!name.trim() || busy} onClick={() => void finish(() => window.projectKeeper.resolvePendingAsNew(item.id, name), '新项目已创建并完成导入')}>创建并归入</button></div></div></div>}</div></article>
}

function RecycleView({ toast, refresh }: { projects: ProjectSummary[]; toast: (message: string, tone?: ToastState['tone']) => void; refresh: () => Promise<void> }): ReactNode {
  const security = useSecurity()
  const [entries, setEntries] = useState<RecycleEntry[]>([])
  const [loading, setLoading] = useState(true)
  const load = useCallback(async () => { try { setEntries(await window.projectKeeper.listRecycle()) } catch (error) { toast(errorMessage(error), 'error') } finally { setLoading(false) } }, [toast])
  useEffect(() => { void load(); return window.projectKeeper.onLibraryChanged(() => void load()) }, [load])
  const restore = async (entry: RecycleEntry): Promise<void> => {
    if (!window.confirm(`把 ${entry.items.length} 项内容放回“${entry.projectName}”原来的位置？\n如果原位置现在有同名文件，工具会保留回收站内容并停止恢复。`)) return
    if (!(await security.ensureUnlocked(entry.projectId))) return
    try { await window.projectKeeper.restoreRecycle(entry.id); toast('已放回项目'); await Promise.all([load(), refresh()]) } catch (error) { toast(errorMessage(error), 'error') }
  }
  if (loading) return <Spinner label="正在读取回收站" />
  if (!entries.length) return <div className="recycle-intro"><Empty icon={Trash2} title="回收站是空的" text="从项目里移出的文件会暂存在这里，同时版本库继续保留它们的内容。" /></div>
  return <div className="recycle-view"><div className="info-strip"><ShieldCheck size={18} /><span>回收站内容仍占用本机空间。放回项目后会重新生成一个时间点，版本历史不会断裂。</span></div><div className="recycle-list">{entries.map(entry => <article key={entry.id} className="recycle-card"><div className="recycle-icon"><Trash2 size={20} /></div><div><header><strong>{entry.projectName}</strong><time>{formatDate(entry.createdAt)}</time></header><p>{entry.items.map(pathLeaf).join('、')}</p><span>{entry.items.length} 项 · {formatBytes(entry.bytes)}</span></div><button className="button button-ghost compact" onClick={() => void restore(entry)}><RotateCcw size={16} />放回项目</button></article>)}</div></div>
}

function SettingsView({ storage, toast, refresh }: { storage: StorageInfo | null; toast: (message: string, tone?: ToastState['tone']) => void; refresh: () => Promise<void> }): ReactNode {
  if (!storage) return <Spinner label="正在统计存储空间" />
  const update = async (patch: Parameters<typeof window.projectKeeper.updateSettings>[0], message: string): Promise<void> => { try { await window.projectKeeper.updateSettings(patch); toast(message); await refresh() } catch (error) { toast(errorMessage(error), 'error') } }
  const bars = [
    { name: '项目工作文件', value: storage.projectsBytes, tone: 'project' },
    { name: '版本库（按内容去重）', value: storage.vaultBytes, tone: 'vault' },
    { name: '回收站', value: storage.recycleBytes, tone: 'recycle' }
  ]
  const max = Math.max(...bars.map(item => item.value), 1)
  return <div className="settings-grid"><section className="settings-card storage-card"><div className="settings-card-head"><div className="settings-icon lime"><HardDrive size={21} /></div><div><h2>数据保存位置</h2><p>项目文件、版本库、回收站和日志都保存在这里。</p></div></div><button className="data-path-box" onClick={() => void window.projectKeeper.openDataRoot().catch(error => toast(errorMessage(error), 'error'))}><FolderOpen size={19} /><span><strong>{storage.dataRoot}</strong><small>点击在资源管理器中打开</small></span><ExternalLink size={16} /></button><div className="storage-breakdown">{bars.map(item => <div className="breakdown-row" key={item.name}><div><span><i className={`dot ${item.tone}`} />{item.name}</span><strong>{formatBytes(item.value)}</strong></div><div className="mini-bar"><i className={item.tone} style={{ width: `${Math.max(2, item.value / max * 100)}%` }} /></div></div>)}</div><div className="storage-totals"><div><span>合计占用</span><strong>{formatBytes(storage.totalBytes)}</strong></div><div><span>磁盘剩余</span><strong>{formatBytes(storage.freeBytes)}</strong></div><div><span>去重后内容</span><strong>{storage.blobCount} 份</strong></div></div></section>
    <section className="settings-card"><div className="settings-card-head"><div className="settings-icon blue"><History size={21} /></div><div><h2>后台版本记录</h2><p>关闭主窗口后，应用在系统托盘中继续工作。</p></div></div><label className="setting-row"><span><strong>自动保存版本</strong><small>文件写入稳定后，把这一批修改合成一个时间点。</small></span><input type="checkbox" checked={storage.settings.autoSnapshot} onChange={event => void update({ autoSnapshot: event.target.checked }, event.target.checked ? '已开启自动版本记录' : '已暂停自动版本记录')} /></label><label className="setting-row"><span><strong>定期完整核对</strong><small>补上应用退出或文件监听遗漏期间发生的变化。</small></span><select value={storage.settings.scanIntervalMinutes} onChange={event => void update({ scanIntervalMinutes: Number(event.target.value) }, '定期核对间隔已更新')}><option value={5}>每 5 分钟</option><option value={10}>每 10 分钟</option><option value={30}>每 30 分钟</option><option value={60}>每小时</option></select></label><label className="setting-row"><span><strong>登录 Windows 后启动</strong><small>让项目在开机后也能持续记录；关闭时仍可手动打开。</small></span><input type="checkbox" checked={storage.settings.startOnLogin} onChange={event => void update({ startOnLogin: event.target.checked }, event.target.checked ? '已设置为登录后启动' : '已关闭登录后启动')} /></label><div className="settings-note"><LockKeyhole size={16} /><p>第一版保留全部历史，不自动删除旧版本。相同内容只保存一份，关闭窗口不会停止记录。</p></div></section>
    <SecuritySettingsCard toast={toast} refresh={refresh} />
  </div>
}

function SecuritySettingsCard({ toast, refresh }: { toast: (message: string, tone?: ToastState['tone']) => void; refresh: () => Promise<void> }): ReactNode {
  const security = useSecurity()
  const [dialog, setDialog] = useState<'enable' | 'disable' | 'reenable' | 'reset' | null>(null)
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null)
  const status = security.status
  const lockNow = async (): Promise<void> => { await window.projectKeeper.lockSecurity(); toast('已立即锁定全部受保护项目'); await refresh() }
  return <section className="settings-card security-card"><div className="settings-card-head"><div className="settings-icon shield"><ShieldCheck size={21} /></div><div><h2>软件内密码保护 <Badge tone={status.enabled ? 'green' : 'neutral'}>{status.configured ? status.enabled ? '已启用' : '已停用' : '可选功能'}</Badge></h2><p>总密码保护所有选中的项目；验证一次后 20 分钟内免重复查看密码。</p></div></div>
    <div className="security-warning"><AlertTriangle size={18} /><div><strong>当前只保护“项目文件管家”内的操作</strong><p>文件仍是普通明文文件。资源管理器和其他软件可以直接打开、修改或删除；本功能不会加密文件，也不会拦截软件外的删除。系统级保护需要正式签名的驱动程序。</p></div></div>
    {!status.configured ? <div className="security-empty"><div><strong>还没有设置安全密码</strong><span>开启后生成一次性恢复密钥，并可为单个项目启用软件内保护。</span></div><button className="button button-primary" onClick={() => setDialog('enable')}><LockKeyhole size={16} />开启并设置密码</button></div> : <>
      <div className="security-state-grid"><div><span>保护状态</span><strong>{status.enabled ? '已启用' : '已停用'}</strong></div><div><span>受保护项目</span><strong>{status.protectedProjectIds.length}</strong></div><div><span>查看与编辑</span><strong>{status.unlocked ? `已解锁 · ${Math.ceil(status.remainingSeconds / 60)} 分钟` : '已锁定'}</strong></div></div>
      <div className="security-actions">{status.enabled && <button className="button button-primary compact" disabled={!status.unlocked} onClick={() => void lockNow()}><LockKeyhole size={15} />立即锁定</button>}{status.enabled ? <button className="button button-ghost compact" onClick={() => setDialog('disable')}>停用全部保护</button> : <button className="button button-primary compact" onClick={() => setDialog('reenable')}>重新启用保护</button>}<button className="text-button" onClick={() => setDialog('reset')}>忘记密码？使用恢复密钥</button></div>
    </>}
    <div className="settings-note"><LockKeyhole size={16} /><p>删除受保护项目里的文件始终需要重新输入总密码，不使用 20 分钟查看授权。Windows 锁屏、注销或应用退出后会撤销当前解锁状态。</p></div>
    {dialog === 'enable' && <CreateSecurityModal onClose={() => setDialog(null)} onDone={result => { setDialog(null); setRecoveryKey(result.recoveryKey); void refresh() }} />}
    {dialog === 'disable' && <PasswordActionModal title="停用全部保护" description="验证后会暂停全部项目的软件内保护，现有文件、版本、密码和恢复密钥验证信息都会保留。" submitLabel="验证并停用" onSubmit={async password => { const result = await window.projectKeeper.disableSecurity(password); return result.ok ? null : result.message ?? '密码不正确' }} onClose={() => setDialog(null)} onDone={() => { setDialog(null); void refresh() }} />}
    {dialog === 'reenable' && <PasswordActionModal title="重新启用安全保护" description="验证总密码后恢复之前选中的受保护项目。" submitLabel="验证并启用" onSubmit={async password => { const result = await window.projectKeeper.reenableSecurity(password); return result.ok ? null : result.message ?? '密码不正确' }} onClose={() => setDialog(null)} onDone={() => { setDialog(null); void refresh() }} />}
    {dialog === 'reset' && <ResetSecurityModal onClose={() => setDialog(null)} onDone={result => { setDialog(null); setRecoveryKey(result.recoveryKey); void refresh() }} />}
    {recoveryKey && <RecoveryKeyModal recoveryKey={recoveryKey} onClose={() => setRecoveryKey(null)} />}
  </section>
}

function CreateSecurityModal({ onClose, onDone }: { onClose: () => void; onDone: (result: { status: SecurityStatus; recoveryKey: string }) => void }): ReactNode {
  const [password, setPassword] = useState(''); const [confirm, setConfirm] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    if (password.length < 8) { setError('密码至少需要 8 个字符'); return }
    if (password !== confirm) { setError('两次输入的密码不一致'); return }
    setBusy(true); setError('')
    try { onDone(await window.projectKeeper.enableSecurity(password)) } catch (caught) { setError(errorMessage(caught)) } finally { setBusy(false) }
  }
  return <Modal title="设置软件内安全密码" subtitle="一个总密码管理所有受保护项目。请先确认这项功能的保护范围。" onClose={onClose}><div className="modal-note warning"><AlertTriangle size={17} /><p>这不是文件加密或系统级访问控制。资源管理器和其他软件仍能直接访问文件，但“项目文件管家”内的查看、恢复和删除会先验证密码。</p></div><label className="field-group"><span className="field-label">总密码（至少 8 个字符）</span><div className="input-wrap"><LockKeyhole size={16} /><input autoFocus type="password" value={password} onChange={event => { setPassword(event.target.value); setError('') }} /></div></label><label className="field-group"><span className="field-label">再次输入密码</span><div className="input-wrap"><Check size={16} /><input type="password" value={confirm} onChange={event => { setConfirm(event.target.value); setError('') }} onKeyDown={event => { if (event.key === 'Enter') void submit() }} /></div></label>{error && <div className="password-error"><AlertTriangle size={15} />{error}</div>}<div className="modal-actions"><button className="button button-ghost" onClick={onClose}>取消</button><button className="button button-primary" disabled={!password || !confirm || busy} onClick={() => void submit()}>{busy ? <RefreshCw size={16} className="spin" /> : <ShieldCheck size={16} />}开启保护并生成恢复密钥</button></div></Modal>
}

function PasswordActionModal({ title, description, submitLabel, onSubmit, onClose, onDone }: { title: string; description: string; submitLabel: string; onSubmit: (password: string) => Promise<string | null>; onClose: () => void; onDone: () => void }): ReactNode {
  const [password, setPassword] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => { if (!password || busy) return; setBusy(true); setError(''); try { const message = await onSubmit(password); if (message) setError(message); else onDone() } catch (caught) { setError(errorMessage(caught)) } finally { setBusy(false) } }
  return <Modal title={title} subtitle={description} onClose={onClose}><label className="field-group"><span className="field-label">总密码</span><div className="input-wrap password-input"><LockKeyhole size={16} /><input autoFocus type="password" value={password} onChange={event => { setPassword(event.target.value); setError('') }} onKeyDown={event => { if (event.key === 'Enter') void submit() }} /></div></label>{error && <div className="password-error"><AlertTriangle size={15} />{error}</div>}<div className="modal-actions"><button className="button button-ghost" onClick={onClose}>取消</button><button className="button button-primary" disabled={!password || busy} onClick={() => void submit()}>{busy ? <RefreshCw size={16} className="spin" /> : <Check size={16} />}{submitLabel}</button></div></Modal>
}

function ResetSecurityModal({ onClose, onDone }: { onClose: () => void; onDone: (result: { status: SecurityStatus; recoveryKey: string }) => void }): ReactNode {
  const [recovery, setRecovery] = useState(''); const [password, setPassword] = useState(''); const [confirm, setConfirm] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    if (password.length < 8) { setError('新密码至少需要 8 个字符'); return }
    if (password !== confirm) { setError('两次输入的新密码不一致'); return }
    setBusy(true); setError('')
    try { onDone(await window.projectKeeper.resetSecurityPassword(recovery, password)) } catch (caught) { setError(errorMessage(caught)) } finally { setBusy(false) }
  }
  return <Modal title="使用一次性恢复密钥" subtitle="恢复密钥只能成功使用一次。重设密码后旧密钥立即失效，并会生成新的恢复密钥。" onClose={onClose}><label className="field-group"><span className="field-label">恢复密钥</span><div className="textarea-wrap"><textarea rows={2} value={recovery} onChange={event => { setRecovery(event.target.value); setError('') }} placeholder="XXXX-XXXX-XXXX-…" /></div></label><label className="field-group"><span className="field-label">新密码（至少 8 个字符）</span><div className="input-wrap"><LockKeyhole size={16} /><input type="password" value={password} onChange={event => { setPassword(event.target.value); setError('') }} /></div></label><label className="field-group"><span className="field-label">再次输入新密码</span><div className="input-wrap"><Check size={16} /><input type="password" value={confirm} onChange={event => { setConfirm(event.target.value); setError('') }} /></div></label>{error && <div className="password-error"><AlertTriangle size={15} />{error}</div>}<div className="modal-actions"><button className="button button-ghost" onClick={onClose}>取消</button><button className="button button-primary" disabled={!recovery.trim() || !password || !confirm || busy} onClick={() => void submit()}>{busy ? <RefreshCw size={16} className="spin" /> : <KeyRound size={16} />}验证并重设密码</button></div></Modal>
}

function RecoveryKeyModal({ recoveryKey, onClose }: { recoveryKey: string; onClose: () => void }): ReactNode {
  const [copied, setCopied] = useState(false)
  const copy = async (): Promise<void> => { try { await navigator.clipboard.writeText(recoveryKey); setCopied(true) } catch { setCopied(false) } }
  return <Modal title="保存一次性恢复密钥" subtitle="忘记总密码时，只有这串密钥可以重设密码。" onClose={onClose}><div className="recovery-key-box"><LockKeyhole size={22} /><code>{recoveryKey}</code></div><div className="modal-note warning"><AlertTriangle size={17} /><p>请现在抄写或保存到离线位置。关闭后不会再次完整显示，电脑上只保存验证值；密钥丢失且密码忘记后无法通过软件恢复访问。成功使用一次后旧密钥也会失效。</p></div><div className="modal-actions"><button className="button button-ghost" onClick={() => void copy()}><Copy size={15} />{copied ? '已复制' : '复制密钥'}</button><button className="button button-primary" onClick={onClose}><Check size={16} />我已保存，关闭</button></div></Modal>
}

export default App
