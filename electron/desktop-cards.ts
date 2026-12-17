import { BrowserWindow, screen, type Rectangle } from 'electron'
import type { DesktopState, InboxState, TaskCard } from '../src/shared'

export type DesktopSurface = 'summon' | 'deck' | 'reward'
export const DESKTOP_CARD_LIMIT = 3
const REWARD_MS = 1300

function centered(area: Rectangle, width: number, height: number, bottom: number): Rectangle {
  return { width, height, x: area.x + Math.round((area.width - width) / 2), y: area.y + area.height - height - bottom }
}

export class DesktopCards {
  private inbox?: InboxState
  private background = false
  private enabled = false
  private hidden = false
  private expanded = false
  private selecting = false
  private offered: string[] = []
  private reward = ''
  private disposed = false
  private timer?: ReturnType<typeof setTimeout>
  private effect?: ReturnType<typeof setTimeout>
  private readonly windows = new Map<DesktopSurface, BrowserWindow>()
  private readonly loaded = new Set<DesktopSurface>()

  constructor(
    private create: (surface: DesktopSurface, bounds: Rectangle) => BrowserWindow,
    private load: (window: BrowserWindow, surface: DesktopSurface) => Promise<void>,
    private now = Date.now,
  ) {}

  private get eligible() {
    return Boolean(this.enabled && this.background && !this.hidden &&
      (this.inbox?.desktopCooldownUntil ?? 0) <= this.now() && this.readyCards.length)
  }

  private get readyCards() { return this.inbox?.cards.filter(card => card.status === 'ready') ?? [] }
  private get cards() {
    if (!this.expanded) return this.readyCards.slice(0, DESKTOP_CARD_LIMIT)
    const ready = new Map(this.readyCards.map(card => [card.id, card]))
    return this.offered.flatMap(id => {
      const card = ready.get(id)
      return card ? [card] : []
    })
  }

  get state(): DesktopState {
    const projects = this.inbox?.projects.map(({ id, name }) => ({ id, name })) ?? []
    const names = new Map(projects.map(({ id, name }) => [id, name]))
    return {
      projects, expanded: this.expanded, selecting: this.selecting, reward: this.reward,
      cards: this.cards.map(({ id, title, reason, route, projectId, idea }) => ({
        badge: idea ? idea.kind + (idea.score >= 90 ? ' · 棱彩' : idea.score >= 75 ? ' · 金色' : ' · 银色') : undefined,
        id, title, reason,
        route: (route === 'continue' || route === 'project') && (!projectId || !names.has(projectId)) ? 'choose' : route,
        project: projectId ? names.get(projectId) ?? '原项目' : '独立任务',
      })),
    }
  }

  isSender(surface: DesktopSurface, id: number) { return this.windows.get(surface)?.webContents.id === id }

  sync(inbox: InboxState, enabled: boolean, background: boolean) {
    this.inbox = inbox
    this.enabled = enabled
    this.background = background
    this.render()
  }

  toggle() {
    if (!this.eligible || this.selecting) return
    this.expanded = !this.expanded
    this.offered = this.expanded ? this.readyCards.slice(0, DESKTOP_CARD_LIMIT).map(card => card.id) : []
    this.render()
  }

  hide() {
    this.hidden = true
    this.render()
  }

  restore() {
    this.hidden = false
    this.render()
  }

  begin(id: string): TaskCard {
    const card = this.cards.find(item => item.id === id)
    if (!this.eligible || !this.expanded || this.selecting || !card) throw new Error('这张卡牌当前不可选')
    this.selecting = true
    this.render()
    return card
  }

  finish(title?: string) {
    this.selecting = false
    if (title) {
      this.expanded = false
      this.offered = []
      this.reward = title
      clearTimeout(this.effect)
    }
    this.render()
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    clearTimeout(this.effect)
    for (const window of this.windows.values()) if (!window.isDestroyed()) window.destroy()
    this.windows.clear()
  }

  render() {
    if (this.disposed) return
    clearTimeout(this.timer)
    const remaining = (this.inbox?.desktopCooldownUntil ?? 0) - this.now()
    if (this.enabled && this.background && !this.hidden && remaining > 0) this.timer = setTimeout(() => this.render(), remaining)
    const eligible = this.eligible
    if (!eligible || (this.expanded && !this.cards.length)) {
      this.expanded = false
      this.offered = []
    }
    this.present('summon', eligible)
    this.present('deck', eligible && this.expanded)
    this.present('reward', Boolean(this.reward))
    for (const window of this.windows.values()) if (!window.isDestroyed()) window.webContents.send('hextech:desktop', this.state)
  }

  private bounds(surface: DesktopSurface): Rectangle {
    const area = screen.getPrimaryDisplay().workArea
    const barBottom = Math.min(84, Math.round(area.height * .12))
    if (surface === 'summon') return centered(area, Math.min(464, area.width), 54, barBottom)
    if (surface === 'deck') return centered(area, Math.min(this.cards.length * 272, area.width - 16), Math.min(260, area.height - barBottom - 70), barBottom + 64)
    const width = Math.min(352, area.width)
    const height = 116
    return { x: area.x + area.width - width - 16, y: area.y + area.height - height - 16, width, height }
  }

  private present(surface: DesktopSurface, visible: boolean) {
    const window = this.windows.get(surface)
    if (!visible) { window?.hide(); return }
    if (!window) {
      const created = this.create(surface, this.bounds(surface))
      this.windows.set(surface, created)
      void this.load(created, surface).then(() => {
        if (created.isDestroyed()) return
        this.loaded.add(surface)
        this.render()
      }).catch(error => {
        this.windows.delete(surface)
        if (!created.isDestroyed()) created.destroy()
        if (surface === 'reward') this.reward = ''
        console.error('桌面卡牌窗口加载失败', error)
      })
      return
    }
    if (!this.loaded.has(surface)) return
    const bounds = this.bounds(surface)
    const old = window.getBounds()
    if (bounds.x !== old.x || bounds.y !== old.y || bounds.width !== old.width || bounds.height !== old.height) window.setBounds(bounds)
    if (window.isVisible()) return
    window.showInactive()
    if (surface === 'reward') this.effect = setTimeout(() => {
      this.reward = ''
      this.render()
    }, REWARD_MS)
  }
}
