export type Status = 'idle' | 'watching' | 'thinking' | 'choosing' | 'executing' | 'followup' | 'stopped' | 'quota' | 'error'
export interface Plan { id: string; title: string; subtitle: string; description: string; steps: string[]; effort: string; risk: string }
export interface Finding { id: string; title: string; summary: string; evidence: string[]; evidenceLocations?: (number | null)[]; category: string; plans: Plan[]; source: string; contentHash?: string }
export interface ReportEntry { id: string; title: string; source: string; createdAt: string; mode: Settings['mode']; write: boolean; root: string; file: string }
export interface Analysis { hasIssue: boolean; title: string; summary: string; evidence: string[]; category: string; plans: Plan[] }
export interface Settings { mode: 'demo' | 'codex'; experience?: 'inbox' | 'legacy'; root: string; executable: string; model: string; reasoningEffort?: string; serviceTier?: string; rescanMinutes?: number; dailyLimit?: number; allowWrite: boolean; floating: boolean; onboardingDone?: boolean }
export interface ModelOption { model: string; name: string; description: string; isDefault: boolean; defaultEffort: string; efforts: { id: string; description: string }[]; tiers: { id: string; name: string; description: string }[] }
export interface ModelCatalog { status: 'idle' | 'loading' | 'ready' | 'error'; models: ModelOption[]; error: string }
export interface ConnectionState { status: 'unchecked' | 'checking' | 'ready' | 'signed-out' | 'login' | 'error'; message: string; email: string }
export interface Log { id: number; time: string; text: string; kind: 'info' | 'new' | 'success' | 'error' }
export interface AgentState {
  status: Status; settings: Settings; account: string; quotaRemaining: number | null;
  files: number; rounds: number; solved: number; queued: number; currentFile: string;
  finding: Finding | null; backlog: Finding[]; report: string; reportPath: string; logs: Log[]; error: string;
  reports: ReportEntry[];
}
export interface ThreadMemory {
  threadId: string; name: string; updatedAt: number; coverage: string
  goals: string[]; decisions: string[]; done: string[]; pending: string[]; problems: string[]; opportunities: string[]; rejected: string[]
}
export type IdeaKind = '优化' | '探索' | '联动'
export interface InboxProject {
  memories?: ThreadMemory[]; plannedAt?: number; muted?: IdeaKind[]
 id: string; name: string; root: string; notes: string; inactive?: boolean }
export type CardRoute = 'continue' | 'project' | 'standalone' | 'choose'
export interface CardSource {
  threadId: string; turnId: string; threadName: string; quote: string; updatedAt: number
}
export interface TaskChoice { label: string; prompt: string }
export interface CardWorkspace { projectRoot: string; repository: string; prefix: string; base?: string; removed?: boolean }
export interface CardCommit { cwd: string; sha: string; title: string }
export type GitCardAction = 'apply' | 'undo'
export interface GitPreview {
  kind: GitCardAction; cwd: string; branch: string; before: string; source: string; tree: string;
  files: string[]; conflicts: string[]; blocked?: string; confirmation?: string;
}
export interface CardGit {
  original: CardCommit; applied?: CardCommit; pending?: GitPreview;
  undo?: CardCommit & { source: string; threadId: string; threadCwd: string; history: 'pending' | 'synced' };
}
export interface TaskCard {
  id: string; projectId: string | null; title: string; reason: string; prompt: string;
  idea?: { kind: IdeaKind; score: number; parent?: string; basis: string }
  result?: string; failure?: string; automatic?: boolean
  choices?: TaskChoice[];
  source?: CardSource; route: CardRoute; status: 'ready' | 'later' | 'dismissed' | 'handed-off' | 'resolved';
  updatedAt: number; snoozedUntil?: number; target?: { cwd: string; threadId?: string; openedAt?: number; draft?: string;
    baseline?: string; executionTurn?: string; progress?: 'draft' | 'running' | 'review' | 'failed'; workspace?: CardWorkspace };
  git?: CardGit;
}
export interface ProjectCandidate { root: string; name: string }
export interface ThreadCandidate { id: string; name: string; updatedAt: number; cwd?: string }
export interface InboxState {
  events?: string[]; pausedPlanning?: boolean; executing?: string[]; executionStage?: string
  lastSyncError?: string
  projects: InboxProject[]; cards: TaskCard[]; candidates: ProjectCandidate[];
  status: 'idle' | 'syncing' | 'waiting' | 'error'; message: string; running: boolean;
  updatedAt?: number; quotaRemaining: number | null; dailyCalls: number;
  desktopCooldownUntil?: number;
}
export interface DesktopCard { badge?: string; id: string; title: string; reason: string; project: string; route: CardRoute }
export interface DesktopState {
  cards: DesktopCard[]; projects: { id: string; name: string }[]; expanded: boolean; selecting: boolean; reward: string;
}
export interface UpdateState {
  current: string
  version?: string
  phase: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error'
  received?: number
  total?: number
  error?: string
}
export interface HextechAPI {
  getUpdate(): Promise<UpdateState>
  onUpdate(callback: (state: UpdateState, show: boolean) => void): () => void
  getReport(id: string): Promise<string>;
  getModels(): Promise<ModelCatalog>;
  onModels(callback: (catalog: ModelCatalog) => void): () => void;
  getConnection(): Promise<ConnectionState>;
  onConnection(callback: (state: ConnectionState) => void): () => void;
  getState(): Promise<AgentState>;
  onState(callback: (state: AgentState) => void): () => void;
  action(action: string, payload?: unknown): Promise<void>;
  chooseRoot(): Promise<string | null>;
  getInbox(): Promise<InboxState>;
  onInbox(callback: (state: InboxState) => void): () => void;
  getInboxThreads(id: string): Promise<ThreadCandidate[]>;
  getCardCommits(id: string): Promise<CardCommit[]>;
  previewCardGit(id: string, kind: GitCardAction): Promise<GitPreview>;
  getDesktop(): Promise<DesktopState>;
  onDesktop(callback: (state: DesktopState) => void): () => void;
}
declare global { interface Window { hextech?: HextechAPI } }
