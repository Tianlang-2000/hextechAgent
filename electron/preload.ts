import { contextBridge, ipcRenderer } from 'electron'
import type { AgentState, ConnectionState, DesktopState, HextechAPI, InboxState, ModelCatalog } from '../src/shared'
const api: HextechAPI = {
  getUpdate: () => ipcRenderer.invoke('hextech:update'),
  onUpdate: callback => {
    const listener = (_event: unknown, ...args: Parameters<typeof callback>) => callback(...args)
    ipcRenderer.on('hextech:update', listener)
    return () => ipcRenderer.removeListener('hextech:update', listener)
  },
  getReport: id => ipcRenderer.invoke('hextech:report',id),
  getModels: () => ipcRenderer.invoke('hextech:models'),
  onModels: callback => {
    const listener = (_event:unknown,catalog:ModelCatalog) => callback(catalog)
    ipcRenderer.on('hextech:models',listener)
    return () => ipcRenderer.removeListener('hextech:models',listener)
  },
  getConnection: () => ipcRenderer.invoke('hextech:connection'),
  onConnection: callback => {
    const listener = (_event: unknown,state: ConnectionState) => callback(state)
    ipcRenderer.on('hextech:connection',listener)
    return () => ipcRenderer.removeListener('hextech:connection',listener)
  },
  getState: () => ipcRenderer.invoke('hextech:state'),
  getInbox: () => ipcRenderer.invoke('hextech:inbox'),
  getDesktop: () => ipcRenderer.invoke('hextech:desktop'),
  onDesktop: callback => {
    const listener = (_event: unknown, state: DesktopState) => callback(state)
    ipcRenderer.on('hextech:desktop', listener)
    return () => ipcRenderer.removeListener('hextech:desktop', listener)
  },
  getInboxThreads: id => ipcRenderer.invoke('hextech:inbox-threads', id),
  getCardCommits: id => ipcRenderer.invoke('hextech:inbox-commits', id),
  previewCardGit: (id, kind) => ipcRenderer.invoke('hextech:inbox-git-preview', id, kind),
  onInbox: callback => {
    const listener = (_event: unknown, state: InboxState) => callback(state)
    ipcRenderer.on('hextech:inbox', listener)
    return () => ipcRenderer.removeListener('hextech:inbox', listener)
  },
  onState: callback => {
    const listener = (_event: unknown,state: AgentState) => callback(state)
    ipcRenderer.on('hextech:state',listener)
    return () => ipcRenderer.removeListener('hextech:state',listener)
  },
  action: (action,payload) => ipcRenderer.invoke('hextech:action',action,payload),
  chooseRoot: () => ipcRenderer.invoke('hextech:root'),
}
contextBridge.exposeInMainWorld('hextech',api)
