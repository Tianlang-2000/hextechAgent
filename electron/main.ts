import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, screen, shell, Tray, type Rectangle } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { AppUpdater } from './app-updater'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { AgentEngine } from './engine'
import { ConnectionManager } from './connection'
import { DESKTOP_COOLDOWN_MS, TaskInbox } from './inbox'
import { directoryKey, validId } from './inbox-codex'
import { validCommit } from './inbox-git'
import { DesktopCards, type DesktopSurface } from './desktop-cards'
import type { Settings, AgentState, InboxState } from '../src/shared'
process.setSourceMapsEnabled?.(true)
const dirname = path.dirname(fileURLToPath(import.meta.url))
let main: BrowserWindow | null = null
let overlay: BrowserWindow | null = null
let engine: AgentEngine
let connection: ConnectionManager
let inbox: TaskInbox
let desktop: DesktopCards
let tray: Tray | undefined
let quitting = false
let shownFinding = ''
const devURL = process.env.VITE_DEV_SERVER_URL
const smokeTest = process.argv.includes('--smoke-test')
const inboxSmoke = process.argv.includes('--smoke-inbox')
const testing = smokeTest || inboxSmoke
if (process.platform === 'win32') app.setAppUserModelId('com.hextech.agent')
if (!testing && !app.requestSingleInstanceLock()) app.quit()
app.on('second-instance', showMain)
if (testing) {
  app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion')
  const results = path.join(process.cwd(),'test-results')
  mkdirSync(results,{ recursive:true })
  app.setPath('userData', mkdtempSync(path.join(results,'electron-profile-')))
}

function load(window: BrowserWindow, surface = '') {
  if (devURL) return window.loadURL(`${devURL}${surface ? `/#${surface}` : ''}`)
  return window.loadFile(path.join(dirname,'../dist/index.html'), { hash: surface })
}
function iconPath() {
  return app.isPackaged ? path.join(process.resourcesPath, 'brand/icon.png') : path.join(dirname, '../build/icon.png')
}
function webPreferences() {
  return { preload: path.join(dirname,'preload.mjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, ...(testing ? { backgroundThrottling: false } : {}) }
}
function restrictNavigation(window: BrowserWindow) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event,url) => { if (url !== window.webContents.getURL()) event.preventDefault() })
  if (testing) {
    // Smoke tests drive the renderer through DOM events; keep desktop input out of their windows.
    window.setIgnoreMouseEvents(true)
    window.webContents.on('before-input-event', event => event.preventDefault())
  }
}
function createWindow(floating = false) {
  const area = screen.getPrimaryDisplay().workArea
  const window = new BrowserWindow({
    width: Math.min(floating ? 1040 : 1280,area.width), height: Math.min(floating ? 660 : 860,area.height),
    minWidth: floating ? 780 : 980, minHeight: 620,
    ...(floating ? { x: Math.max(area.x,area.x + Math.round((area.width-1040)/2)), y: Math.max(area.y,area.y + area.height-680) } : {}),
    frame: false, transparent: floating, backgroundColor: floating ? '#00000000' : '#0c1014',
    alwaysOnTop: floating, skipTaskbar: floating, show: false,
    icon: iconPath(), webPreferences: webPreferences(),
  })
  restrictNavigation(window)
  window.on('close', event => {
    if (quitting) return
    event.preventDefault()
    window.hide()
  })
  return window
}
function createDesktopWindow(surface: DesktopSurface, bounds: Rectangle) {
  const window = new BrowserWindow({
    ...bounds, transparent: true, backgroundColor: '#00000000', frame: false, show: false,
    alwaysOnTop: true, skipTaskbar: true, resizable: false, movable: false, focusable: surface !== 'reward',
    hasShadow: false, webPreferences: webPreferences(),
  })
  restrictNavigation(window)
  if (surface === 'reward') window.setIgnoreMouseEvents(true)
  return window
}
function showMain() {
  if (!main || quitting) return
  if (main.isMinimized()) main.restore()
  main.show()
  main.focus()
}
function syncDesktop(state = inbox?.state) {
  if (!state || !desktop || !main || quitting) return
  const settings = engine.state.settings
  desktop.sync(state, settings.experience !== 'legacy' && settings.floating, !main.isVisible() || main.isMinimized())
}
function restoreDesktop() {
  main?.hide()
  desktop.restore()
}
async function quit() {
  if (quitting) return
  quitting = true
  tray?.destroy()
  connection.close()
  try { await stopWork() } finally { desktop.dispose(); app.quit() }
}
let updater: AppUpdater
async function installUpdate() {
  if (!app.isPackaged || testing || process.platform !== 'win32' || process.arch !== 'x64' || process.env.PORTABLE_EXECUTABLE_FILE) {
    throw new Error('请在 Windows x64 安装版中更新')
  }
  if (inbox.busyForUpdate || ['thinking', 'executing'].includes(engine.state.status) || connection.state.status === 'login') {
    throw new Error('请等当前任务、登录或同步完成后再安装')
  }
  await updater.install(async file => {
    await stopWork()
    if (quitting) throw new Error('程序正在退出')
    const installer = spawn(file, ['/S', '--updated', '--force-run'], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd: path.dirname(file),
    })
    await once(installer, 'spawn')
    installer.unref()
    await quit()
  })
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(iconPath()).resize({ width: 24, height: 24 }))
  tray.setToolTip('海克斯 Agent')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开海克斯', click: showMain },
    { label: '恢复桌面横条', click: restoreDesktop },
    { label: '隐藏桌面横条', click: () => desktop.hide() },
    { type: 'separator' },
    { label: '检查更新…', click: () => { showMain(); void updater.check(true) } },
    { label: '退出海克斯', click: () => void quit() },
  ]))
  tray.on('click', showMain)
}
async function stopWork() { await Promise.all([engine.stop(), inbox.shutdown()]) }
function showOverlay() {
  if (quitting) return
  if (!overlay) {
    overlay = createWindow(true)
    overlay.once('ready-to-show', () => overlay?.showInactive())
    void load(overlay,'overlay')
  } else overlay.showInactive()
}
function broadcast(state: AgentState) {
  for (const window of [main,overlay]) if (window && !window.isDestroyed()) window.webContents.send('hextech:state',state)
  if (state.settings.experience !== 'legacy') {
    overlay?.hide()
    syncDesktop()
    return
  }
  syncDesktop()
  const identifier = `${state.finding?.id || ''}:${state.status}`
  if (state.settings.floating && (state.status === 'choosing' || state.status === 'followup') && identifier !== shownFinding) {
    shownFinding = identifier
    showOverlay()
  } else if (!['choosing','executing','followup'].includes(state.status) || !state.settings.floating) overlay?.hide()
}

function broadcastInbox(state: InboxState) {
  for (const window of [main, overlay]) if (window && !window.isDestroyed()) window.webContents.send('hextech:inbox', state)
  syncDesktop(state)
}

app.whenReady().then(async () => {
  const userDir = app.getPath('userData')
  await mkdir(userDir, { recursive: true })
  const updateDir = path.join(userDir, 'updates')
  const createUpdater = (request: typeof fetch) => new AppUpdater(app.getVersion(), updateDir, request, (state, show) => {
    if (!main || main.isDestroyed() || quitting) return
    main.webContents.send('hextech:update', state, show)
    main.setProgressBar(state.phase === 'downloading' ? (state.total ? (state.received ?? 0) / state.total : 2) : -1)
  })
  updater = createUpdater((url, init) => net.fetch(url.toString(), init))
  if (app.isPackaged && !testing) {
    const cached = path.join(updateDir, `Hextech-Agent-Setup-${app.getVersion()}-x64.exe`)
    setTimeout(() => void rm(cached, { force: true }).catch(() => {}), 30000).unref()
  }
  ipcMain.handle('hextech:update', () => updater.state)
  const demoRoot = path.join(userDir,'demo-workspace')
  await mkdir(demoRoot, { recursive: true })
  for (const [name,text] of Object.entries({
    'launch-plan.md': '# 产品发布计划\n\n本周完成桌面 demo 与 Codex 联调。\nTODO: 补上验收标准、负责人和回退策略。\n',
    'example.ts': "export async function loadTasks() {\n  const response = await fetch('/api/tasks')\n  return response.json()\n}\n",
  })) { try { await readFile(path.join(demoRoot,name)) } catch { await writeFile(path.join(demoRoot,name),text) } }
  const defaults: Settings = { mode: 'demo', experience: 'inbox', root: demoRoot, executable: '', model: '', reasoningEffort:'', serviceTier:'', allowWrite: false, floating: true, onboardingDone: false }
  let saved: Partial<Settings> = {}
  try { saved = JSON.parse(await readFile(path.join(userDir,'settings.json'),'utf8')) } catch { /* First launch. */ }
  engine = new AgentEngine({ ...defaults, ...saved, ...(testing ? { mode: 'demo' as const, experience: smokeTest ? 'legacy' as const : 'inbox' as const, root: demoRoot, floating: true, onboardingDone: false } : {}), allowWrite: false },path.join(userDir,'reports'),broadcast)
  let clockOffset = 0
  desktop = new DesktopCards(createDesktopWindow, load, () => Date.now() + clockOffset)
  inbox = new TaskInbox(userDir, () => engine.state.settings, broadcastInbox, async (url, draft) => {
    if (!app.getApplicationNameForProtocol('codex://threads/new')) throw new Error('没有找到可打开会话的 Codex 桌面应用')
    await shell.openExternal(url)
    if (draft) clipboard.writeText(draft)
  })
  const legacyRoot = saved.mode === 'codex' && typeof saved.root === 'string' &&
    ![app.getPath('desktop'), demoRoot].some(root => directoryKey(root) === directoryKey(saved.root!)) ? saved.root : undefined
  await inbox.load()
  connection = new ConnectionManager(state => {
    for (const window of [main, overlay]) if (window && !window.isDestroyed()) window.webContents.send('hextech:connection', state)
  }, url => shell.openExternal(url))
  connection.onCatalog = catalog => {
    for(const window of [main,overlay]) if(window&&!window.isDestroyed()) window.webContents.send('hextech:models',catalog)
  }
  ipcMain.handle('hextech:models',()=>connection.catalog)
  ipcMain.handle('hextech:connection', () => connection.state)
  ipcMain.handle('hextech:state', () => engine.state)
  ipcMain.handle('hextech:inbox', () => inbox.state)
  ipcMain.handle('hextech:desktop', () => desktop.state)
  ipcMain.handle('hextech:inbox-threads', (_event, id: unknown) => {
    if (!validId(id)) throw new Error('无效卡牌')
    return inbox.threadsForCard(id)
  })
  ipcMain.handle('hextech:inbox-commits', (_event, id: unknown) => {
    if (!validId(id)) throw new Error('无效卡牌')
    return inbox.cardCommits(id)
  })
  ipcMain.handle('hextech:inbox-git-preview', (_event, id: unknown, kind: unknown) => {
    if (!validId(id) || (kind !== 'apply' && kind !== 'undo')) throw new Error('无效 Git 操作')
    return inbox.previewCardGit(id, kind)
  })
  ipcMain.handle('hextech:report', (_event,id:unknown) => {
    if (typeof id !== 'string') throw new Error('无效报告')
    return engine.readReport(id)
  })
  if (engine.state.settings.experience === 'legacy') await engine.refreshReports()
  ipcMain.handle('hextech:root', async () => {
    const result = await dialog.showOpenDialog(main!, { title: '选择要持续巡检的目录', properties: ['openDirectory'] })
    return result.canceled ? null : result.filePaths[0]
  })
  ipcMain.handle('hextech:action', async (event,action: string,payload: any) => {
    const requireId = (id: unknown) => {
      if (!validId(id)) throw new Error('无效的项目或卡牌')
      return id
    }
    if (updater.state.phase === 'installing') throw new Error('正在安装更新')
    if (['check-updates', 'download-update', 'cancel-update', 'install-update'].includes(action) &&
      (event.sender !== main?.webContents || event.senderFrame !== main.webContents.mainFrame)) throw new Error('请从主窗口更新')
    const legacy = engine.state.settings.experience === 'legacy'
    if (!legacy && ['start', 'choose', 'next', 'deeper', 'reports-refresh', 'report', 'folder'].includes(action)) throw new Error('请先启用文件巡检模式')
    if (legacy && action.startsWith('inbox-')) throw new Error('请先关闭文件巡检模式')
    switch(action) {
      case 'check-updates': await updater.check(true); break
      case 'download-update': void updater.download(); break
      case 'cancel-update': updater.cancel(); break
      case 'install-update': await installUpdate(); break
      case 'desktop-toggle':
        if (desktop.isSender('summon', event.sender.id) || desktop.isSender('deck', event.sender.id)) desktop.toggle()
        break
      case 'desktop-hide':
        if (desktop.isSender('summon', event.sender.id)) desktop.hide()
        break
      case 'desktop-select': {
        if (!desktop.isSender('deck', event.sender.id)) throw new Error('请从桌面卡牌选择')
        const projectId = payload?.projectId === undefined ? undefined : requireId(payload.projectId)
        const card = desktop.begin(requireId(payload?.id))
        try {
          let write = false
          if (engine.state.settings.mode !== 'demo') {
            const answer = await dialog.showMessageBox({
              type: 'question', title: '执行卡牌', message: card.title,
              detail: card.prompt + '\n\n将直接调用 Codex 并使用额度。写入仅限任务工作区，执行时禁止联网。',
              buttons: ['取消', '只读执行', '允许写入并执行'], defaultId: 0, cancelId: 0,
            })
            if (answer.response === 0) { desktop.finish(); break }
            write = answer.response === 2
          }
          await inbox.handoff(card.id, card.prompt, projectId, payload?.standalone === true, true, false, true, write)
          desktop.finish(card.title)
        } catch (error) {
          desktop.finish()
          throw error
        }
        break
      }
      case 'inbox-demo': await inbox.showDemo(); break
      case 'inbox-start': await inbox.start(); break
      case 'inbox-stop': await inbox.stop(); break
      case 'inbox-sync': await inbox.sync(); break
      case 'inbox-discover': await inbox.discoverProjects(); break
      case 'inbox-add': {
        const selected = typeof payload === 'string' && inbox.state.candidates.find(item => item.root === payload)
        if (selected) await inbox.addProject(selected.root)
        else if (payload === undefined) {
          const result = await dialog.showOpenDialog(main!, { title: '添加 Codex 项目目录', properties: ['openDirectory'] })
          if (!result.canceled && result.filePaths[0]) await inbox.addProject(result.filePaths[0])
        } else throw new Error('请选择列表中的 Codex 项目')
        break
      }
      case 'inbox-remove': await inbox.removeProject(requireId(payload)); break
      case 'inbox-notes': {
        if (typeof payload?.text !== 'string') throw new Error('无效笔记')
        await inbox.saveNotes(requireId(payload.id), payload.text)
        break
      }
      case 'inbox-standalone': {
        if (typeof payload !== 'string') throw new Error('无效任务')
        await inbox.addTask(payload)
        break
      }
      case 'inbox-add-project-task': {
        if (typeof payload?.prompt !== 'string') throw new Error('无效任务')
        await inbox.addTask(payload.prompt, requireId(payload.projectId))
        break
      }
      case 'inbox-disposition': {
        if (!['ready', 'later', 'dismissed', 'resolved'].includes(payload?.status)) throw new Error('无效卡牌状态')
        await inbox.disposition(requireId(payload.id), payload.status)
        break
      }
      case 'inbox-source': await inbox.openSource(requireId(payload)); break
      case 'inbox-target': await inbox.openTarget(requireId(payload)); break
      case 'inbox-bind': await inbox.bindThread(requireId(payload?.id), requireId(payload?.threadId)); break
      case 'inbox-bind-commit': {
        if (!validCommit(payload?.sha) || typeof payload?.cwd !== 'string') throw new Error('无效 Git 提交')
        await inbox.bindCommit(requireId(payload.id), payload.sha, payload.cwd)
        break
      }
      case 'inbox-cleanup':
        await inbox.cleanupWorktree(requireId(payload), async (root, branch) => {
          const result = await dialog.showMessageBox(main!, {
            type: 'warning', buttons: ['取消', '移除独立工作区'], defaultId: 0, cancelId: 0,
            message: '确认移除这张卡的独立工作区？',
            detail: `将删除目录 ${root}，保留分支 ${branch} 和所有提交。原会话将失去工作目录，这张卡将无法再操作 Git。请先关闭使用该目录的程序。`,
          })
          return result.response === 1
        })
        break
      case 'inbox-git-confirm': await inbox.confirmCardGit(requireId(payload?.id), requireId(payload?.confirmation)); break
      case 'inbox-git-recover': await inbox.recoverCardGit(requireId(payload)); break
      case 'inbox-git-history': await inbox.retryCardHistory(requireId(payload)); break
      case 'inbox-memory-source': {
        const threadId = requireId(payload)
        if (!inbox.state.projects.some(p => p.memories?.some(item => item.threadId === threadId))) throw new Error('找不到会话')
        await shell.openExternal('codex://threads/' + threadId)
        break
      }
      case 'inbox-refresh-ideas':
        await inbox.sync(payload === 'all' ? 'all' : requireId(payload)); break
      case 'inbox-planning': await inbox.planningPreference(payload === true); break
      case 'inbox-mute': await inbox.muteIdea(requireId(payload?.id), payload?.muted === true); break
      case 'inbox-cancel-task': await inbox.cancelExecution(requireId(payload)); break
      case 'inbox-handoff': {
        if (event.sender !== main?.webContents) throw new Error('请从主窗口确认执行')
        if (typeof payload?.prompt !== 'string') throw new Error('无效任务')
        await inbox.handoff(requireId(payload.id), payload.prompt, payload.projectId === undefined ? undefined : requireId(payload.projectId), payload.standalone === true, false, payload.direct === true, payload.execute === true, payload.write === true)
        break
      }
      case 'inbox-folder': {
        const key = requireId(payload)
        const root = inbox.state.projects.find(project => project.id === key)?.root ?? inbox.state.cards.find(card => card.id === key)?.target?.cwd
        if (!root) throw new Error('工作目录暂不可用')
        const error = await shell.openPath(root)
        if (error) throw new Error(error)
        break
      }
      case 'start':
        if (engine.state.settings.experience !== 'legacy' || !engine.state.settings.root) throw new Error('请先选择巡检目录')
        await engine.start()
        break
      case 'stop': await engine.stop(); break
      case 'connection-check': await connection.check(engine.state.settings.executable); break
      case 'models-refresh': await connection.refreshModels(engine.state.settings.executable); break
      case 'login': await connection.login(engine.state.settings.executable); break
      case 'cancel-login': await connection.cancel(); break
      case 'choose': if (typeof payload !== 'string') throw new Error('无效方案'); await engine.choose(payload); break
      case 'next': await engine.next(false); break
      case 'deeper': await engine.next(true); break
      case 'reports-refresh': await engine.refreshReports(); break
      case 'settings': {
        const clean: Partial<Settings> = {}
        for (const key of ['root','executable','model','reasoningEffort','serviceTier'] as const) if (typeof payload?.[key] === 'string') clean[key] = payload[key]
        for (const key of ['allowWrite','floating'] as const) if (typeof payload?.[key] === 'boolean') clean[key] = payload[key]
        if ([0,5,15,60].includes(payload?.rescanMinutes)) clean.rescanMinutes = payload.rescanMinutes
        if (Number.isInteger(payload?.dailyLimit) && payload.dailyLimit >= 0 && payload.dailyLimit <= 1000) clean.dailyLimit = payload.dailyLimit
        if (typeof payload?.onboardingDone === 'boolean') clean.onboardingDone = payload.onboardingDone
        if (payload?.experience === 'inbox' || payload?.experience === 'legacy') clean.experience = payload.experience
        if (payload?.mode === 'demo' || payload?.mode === 'codex') {
          clean.mode = payload.mode
          if (payload.mode !== engine.state.settings.mode) clean.root = payload.mode === 'demo' ? demoRoot : (legacyRoot ?? '')
        }
        const changedExecutable=clean.executable!==undefined&&clean.executable!==engine.state.settings.executable
        const changedView = (clean.mode !== undefined && clean.mode !== engine.state.settings.mode) ||
          (clean.experience !== undefined && clean.experience !== engine.state.settings.experience)
        if ((changedView || changedExecutable) && inbox.state.executing?.length) throw new Error('请先等待或停止正在执行的卡牌')
        if (changedView || changedExecutable) {
          await stopWork()
          overlay?.hide()
        }
        if ((clean.experience ?? engine.state.settings.experience) !== 'legacy') clean.allowWrite = false
        await engine.configure(clean)
        if (changedView) inbox.resetMode()
        if (engine.state.settings.experience === 'legacy') await engine.refreshReports()
        if(changedExecutable)connection.invalidate()
        await writeFile(path.join(userDir,'settings.json'),JSON.stringify(engine.state.settings,null,2),'utf8')
        break
      }
      case 'report': {
        const file = typeof payload === 'string' ? engine.reportFile(payload) : engine.state.reportPath
        if (file) { const error = await shell.openPath(file); if(error) throw new Error(error) }
        break
      }
      case 'folder': await shell.openPath(engine.state.settings.root); break
      case 'minimize': main?.minimize(); break
      case 'hide-overlay': overlay?.hide(); break
      case 'show-overlay': if (overlay) overlay.show(); break
      case 'close': main?.hide(); break
      default: throw new Error('未知操作')
    }
  })
  main = createWindow()
  main.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F12' && !input.isAutoRepeat) {
      event.preventDefault()
      main?.webContents.toggleDevTools()
    }
  })
  createTray()
  const onVisibilityChange = () => syncDesktop()
  main.on('show', onVisibilityChange)
  main.on('hide', onVisibilityChange)
  main.on('minimize', onVisibilityChange)
  main.on('restore', onVisibilityChange)
  screen.on('display-metrics-changed', () => desktop.render())
  screen.on('display-removed', () => desktop.render())
  main.once('ready-to-show', () => main?.show())
  await load(main)
  if (app.isPackaged && !testing) void updater.check(false)
  if (inboxSmoke) {
    try {
      const until = Date.now() + 20_000
      const page = main.webContents
      const frame = (window: BrowserWindow) => window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))')
      const waitUntil = async (description: string, predicate: () => boolean | Promise<boolean>) => {
        while (!(await predicate())) {
          if (Date.now() > until) throw new Error(`Card inbox smoke timed out: ${description}`)
          await new Promise(resolve => setTimeout(resolve, 80))
        }
      }
      const waitFor = (expression: string) => waitUntil(expression, () => page.executeJavaScript(expression))
      const windowFor = (surface: DesktopSurface) => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith(`#${surface}`))
      const capture = async (window: BrowserWindow, file: string) => {
        await frame(window)
        await writeFile(path.join(process.cwd(), 'test-results', file), (await window.webContents.capturePage()).toPNG())
      }
      await waitFor('Boolean(document.querySelector("[data-testid=welcome-demo]"))')
      await page.executeJavaScript('document.querySelector("[data-testid=welcome-demo]").click()')
      await waitFor('document.querySelectorAll("[data-testid=task-card]").length === 2')
      await capture(main, 'inbox.png')
      await page.executeJavaScript('document.querySelector("[data-testid=task-edit]").click()')
      await waitFor('document.querySelector("#handoff-draft")?.value.length > 0')
      await capture(main, 'inbox-handoff.png')
      await page.executeJavaScript('document.querySelector("[data-testid=task-handoff]").click()')
      await waitFor('document.querySelectorAll("[data-testid=task-card]").length === 1')
      if (!inbox.state.cards.some(card => card.status === 'handed-off' && card.target?.threadId)) throw new Error('Demo did not route the card to the source thread')
      if (windowFor('summon')?.isVisible()) throw new Error('Desktop bar should stay hidden while the dashboard is visible')
      for (const title of ['整理项目说明', '复查最近的测试结果', '补写一份发布摘要', '归档本周的工作笔记']) await inbox.addTask(title)
      await page.executeJavaScript('document.querySelector(".close-window").click()')
      await waitUntil('close to tray', () => !main!.isVisible() && !tray!.isDestroyed() && Boolean(windowFor('summon')?.isVisible()))
      const summon = windowFor('summon')!
      const clickBar = () => summon.webContents.executeJavaScript('document.querySelector("[data-testid=summon-bar]").click()')
      if (windowFor('deck')?.isVisible()) throw new Error('The bar opened cards without a click')
      await capture(summon, 'desktop-card-bar.png')
      await clickBar()
      await waitUntil('render three cards', async () => {
        const deck = windowFor('deck')
        return Boolean(deck?.isVisible() && await deck.webContents.executeJavaScript('document.querySelectorAll("[data-testid=desktop-card]").length === 3'))
      })
      const deck = windowFor('deck')!
      await deck.webContents.executeJavaScript('Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))')
      await capture(deck, 'desktop-card-deck.png')
      await clickBar()
      await waitUntil('collapse while retaining bar', () => !deck.isVisible() && summon.isVisible())
      await clickBar()
      await waitUntil('expand before hiding', () => deck.isVisible())
      await summon.webContents.executeJavaScript('document.querySelector("[data-testid=summon-bar]").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }))')
      await waitUntil('right click hides both surfaces', () => !summon.isVisible() && !deck.isVisible())
      restoreDesktop()
      await waitUntil('restore via tray command', () => summon.isVisible() && !deck.isVisible())
      await clickBar()
      await waitUntil('reopen cards', () => deck.isVisible())
      await deck.webContents.executeJavaScript('document.querySelector("[data-testid=desktop-card]").click()')
      await waitUntil('select and animate', async () => {
        const reward = windowFor('reward')
        return Boolean(!summon.isVisible() && !deck.isVisible() && reward?.isVisible() &&
          await reward.webContents.executeJavaScript('Boolean(document.querySelector("[data-testid=desktop-reward]"))'))
      })
      await capture(windowFor('reward')!, 'desktop-card-reward.png')
      const deadline = inbox.state.desktopCooldownUntil!
      const chosen = inbox.state.cards.find(card => card.status === 'handed-off' && card.route === 'standalone')
      if (!chosen || deadline !== chosen.updatedAt + DESKTOP_COOLDOWN_MS) throw new Error('Desktop selection did not start a ten-minute cooldown')
      await waitUntil('reward animation disappears', () => !windowFor('reward')?.isVisible())
      clockOffset = deadline - Date.now() - 5000
      desktop.render()
      if (summon.isVisible()) throw new Error('The bar returned before the cooldown finished')
      clockOffset = deadline - Date.now() - 120
      desktop.render()
      await waitUntil('timer brings back the collapsed bar', () => summon.isVisible() && !deck.isVisible())
      for (const card of inbox.state.cards.filter(item => item.status === 'ready')) await inbox.disposition(card.id, 'dismissed')
      await waitUntil('no cards leaves desktop clear', () => !summon.isVisible() && !deck.isVisible())
      await inbox.addTask('整理新的交付事项')
      await waitUntil('new work wakes the bar', () => summon.isVisible() && !deck.isVisible())
      tray!.emit('click')
      await waitUntil('restore dashboard from tray', () => main!.isVisible() && !summon.isVisible())
      await page.executeJavaScript("window.hextech.action('settings', { experience: 'legacy' })")
      await waitFor('Boolean(document.querySelector(".monitor-left"))')
      if (engine.state.status !== 'stopped') throw new Error('Switching modes started inspection')
      await page.executeJavaScript("window.hextech.action('settings', { experience: 'inbox' })")
      await waitFor('Boolean(document.querySelector("[data-testid=task-card]"))')
      if (engine.state.settings.allowWrite || engine.state.status !== 'stopped') throw new Error('Inspection remained enabled')
      // Exercise the real IPC and download UI without installing anything or contacting GitHub.
      const bytes = 'update smoke fixture'
      updater = createUpdater(async url => {
        if (String(url).endsWith('.atom')) return new Response('<feed><link href="https://github.com/Tianlang-2000/hextechAgent/releases/tag/v99.0.0"/></feed>')
        if (String(url).endsWith('.txt')) return new Response(createHash('sha256').update(bytes).digest('hex') + '  Hextech-Agent-Setup-99.0.0-x64.exe')
        return new Response(bytes)
      })
      await page.executeJavaScript("window.hextech.action('check-updates')")
      await waitFor('document.querySelector(".update-dialog .run-button")?.textContent.includes("下载更新")')
      await page.executeJavaScript('document.querySelector(".update-dialog .run-button").click()')
      await waitFor('document.querySelector(".update-dialog .run-button")?.textContent.includes("安装并重启")')
      await capture(main, 'update-ready.png')
      quitting = true
      await stopWork()
      app.exit(0)
    } catch (error) {
      console.error(error)
      quitting = true
      await stopWork()
      app.exit(1)
    }
  }
  if (smokeTest) {
    try {
      const outputDir = path.join(process.cwd(),'test-results')
      await mkdir(outputDir,{ recursive:true })
      await new Promise(resolve => setTimeout(resolve, 700))
      const welcome = await main.webContents.executeJavaScript('Boolean(document.querySelector("[data-testid=welcome-demo]"))')
      if (!welcome) throw new Error('First-launch welcome screen missing')
      await writeFile(path.join(outputDir,'welcome.png'),(await main.webContents.capturePage()).toPNG())
      await main.webContents.executeJavaScript('document.querySelector("[data-testid=welcome-demo]").click()')
      const wait = async (predicate: () => boolean) => {
        const until = Date.now()+20000
        while (!predicate()) { if (Date.now()>until) throw new Error(`Smoke test timed out: ${engine.state.status}`); await new Promise(resolve=>setTimeout(resolve,100)) }
      }
      await wait(()=>engine.state.status==='choosing')
      await new Promise(resolve=>setTimeout(resolve,700))
      if (!await main.webContents.executeJavaScript('Boolean(window.hextech) && document.querySelectorAll(".plan-card").length === 3')) throw new Error('Renderer bridge or three-card layout failed')
      await writeFile(path.join(outputDir,'dashboard.png'),(await main.webContents.capturePage()).toPNG())
      await wait(()=>!!overlay && !overlay.webContents.isLoading())
      await new Promise(resolve=>setTimeout(resolve,500))
      await writeFile(path.join(outputDir,'overlay.png'),(await overlay!.webContents.capturePage()).toPNG())
      await main.webContents.executeJavaScript('document.querySelectorAll(".plan-card")[1].click()')
      await wait(()=>engine.state.status==='followup')
      const reportWritten = !!engine.state.reportPath
      if (!reportWritten) throw new Error('Chosen plan did not generate a report')
      const followupDeadline=Date.now()+10000
      while (!await main.webContents.executeJavaScript('document.querySelectorAll(".followup-card").length === 2')) {
        if (Date.now()>followupDeadline) throw new Error('Two-card followup layout failed')
        await new Promise(resolve=>setTimeout(resolve,100))
      }
      await writeFile(path.join(outputDir,'followup.png'),(await main.webContents.capturePage()).toPNG())
      await writeFile(path.join(demoRoot,'new-task.md'),'# 新任务\nTODO: 确定下周交付负责人。')
      await wait(()=>engine.state.logs.some(log=>log.text.includes('new-task.md')) && engine.state.backlog.some(item=>item.source==='new-task.md'))
      await engine.stop()
      await connection.refreshModels('')
      if (!['ready','signed-out'].includes(connection.state.status)) throw new Error(`Bundled connection component failed: ${connection.state.message}`)
      const selected=connection.catalog.models.find(model=>model.efforts.length>0)
      if(connection.catalog.status!=='ready'||!selected)throw new Error('Model catalog was not available')
      const preferences={model:selected.model,reasoningEffort:selected.efforts.at(-1)!.id,serviceTier:selected.tiers[0]?.id||'default'}
      await main.webContents.executeJavaScript('document.querySelector("[data-testid=settings-open]").click()')
      await new Promise(resolve=>setTimeout(resolve,100))
      const displayed = await main.webContents.executeJavaScript("Array.from(document.querySelector('[data-testid=model-select]').options, option => option.value)")
      if (connection.catalog.models.some(item => !displayed.includes(item.model))) throw new Error('Model selector is missing catalog entries')
      await main.webContents.executeJavaScript(`(() => {const element=document.querySelector('[data-testid=model-select]');element.value=${JSON.stringify(preferences.model)};element.dispatchEvent(new Event('change',{bubbles:true}));})()`)
      await new Promise(resolve=>setTimeout(resolve,100))
      await main.webContents.executeJavaScript(`(() => {for(const [testid,value] of ${JSON.stringify([['effort-select',preferences.reasoningEffort],['speed-select',preferences.serviceTier]])}){const element=document.querySelector('[data-testid='+testid+']');element.value=value;element.dispatchEvent(new Event('change',{bubbles:true}));}})()`)
      await new Promise(resolve=>setTimeout(resolve,100))
      await main.webContents.executeJavaScript('document.querySelector("[data-testid=settings-save]").click()')
      await wait(()=>engine.state.settings.model===preferences.model&&engine.state.settings.reasoningEffort===preferences.reasoningEffort&&engine.state.settings.serviceTier===preferences.serviceTier)
      const saveDeadline=Date.now()+5000
      while(await main.webContents.executeJavaScript('Boolean(document.querySelector("[data-testid=model-select]"))')) {
        if(Date.now()>saveDeadline)throw new Error('Settings dialog did not close after saving')
        await new Promise(resolve=>setTimeout(resolve,50))
      }
      const stored=JSON.parse(await readFile(path.join(userDir,'settings.json'),'utf8'))
      if(stored.model!==preferences.model||stored.reasoningEffort!==preferences.reasoningEffort||stored.serviceTier!==preferences.serviceTier)throw new Error('Generation preferences were not persisted')
      await main.webContents.executeJavaScript('document.querySelector("[data-testid=settings-open]").click()')
      await new Promise(resolve=>setTimeout(resolve,100))
      const values=await main.webContents.executeJavaScript("['model-select','effort-select','speed-select'].map(testid=>document.querySelector('[data-testid='+testid+']').value)")
      if(JSON.stringify(values)!==JSON.stringify([preferences.model,preferences.reasoningEffort,preferences.serviceTier]))throw new Error('Generation selections did not survive reopening settings')
      main.show(); main.focus()
      await new Promise(resolve=>setTimeout(resolve,300))
      await writeFile(path.join(outputDir,'generation-settings.png'),(await main.webContents.capturePage()).toPNG())
      const rounds = engine.state.rounds
      await new Promise(resolve=>setTimeout(resolve,1600))
      if (engine.state.rounds!==rounds || engine.state.status!=='stopped') throw new Error('Stop failed')
      await writeFile(path.join(outputDir,'smoke.json'),JSON.stringify({ passed:true,version:app.getVersion(),welcomeVerified:welcome,bundledConnectionVerified:app.isPackaged,generationPreferencesVerified:true,rounds,files:engine.state.files,reportWritten,newTaskPrioritized:true,stopped:true },null,2))
      quitting = true; app.quit()
    } catch(error) { console.error(error); quitting = true; await engine.stop(); app.exit(1) }
  }
}).catch(error => { console.error(error); app.exit(1) })
app.on('before-quit', () => {
  updater?.cancel()
  quitting = true
  desktop?.dispose()
  if (tray && !tray.isDestroyed()) tray.destroy()
  connection?.close()
  if (engine && inbox) void stopWork()
})
