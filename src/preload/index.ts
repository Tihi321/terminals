import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AgentTabRequest, AppState, Result, TerminalsApi, ThemeId } from '../shared/types'
import type { TermStatus } from '../shared/agentStatus'

const inv = (channel: string, ...args: unknown[]): Promise<never> => ipcRenderer.invoke(channel, ...args) as Promise<never>

const api: TerminalsApi = {
  getState: () => inv('state:get'),
  onStateChanged: (cb) => {
    const h = (_: unknown, s: AppState): void => cb(s)
    ipcRenderer.on('state:changed', h)
    return () => ipcRenderer.removeListener('state:changed', h)
  },
  addFolder: () => inv('folders:add'),
  addParentGroup: () => inv('groups:addParent'),
  addGroup: (name, parentId) => inv('groups:addManual', name, parentId),
  moveGroup: (id, parentId) => inv('groups:move', id, parentId),
  removeFolder: (id) => inv('folders:remove', id),
  removeGroup: (id) => inv('groups:remove', id),
  renameFolder: (id, name) => inv('folders:rename', id, name),
  renameGroup: (id, name) => inv('groups:rename', id, name),
  moveFolder: (id, groupId, beforeId) => inv('folders:move', id, groupId, beforeId),
  moveItem: (id, dir) => inv('items:move', id, dir),
  nestItem: (id, dir) => inv('items:nest', id, dir),
  setPinned: (id, pinned) => inv('items:pin', id, pinned),
  setGroupCollapsed: (id, c) => inv('groups:collapsed', id, c),
  setShowHidden: (id, s) => inv('groups:showHidden', id, s),
  setGroupFolder: (id, folder) => inv('groups:setFolder', id, folder),
  setGroupWorkingDir: (id, dir) => inv('groups:setWorkingDir', id, dir),
  createFolder: (parentDir, name, groupId) => inv('fs:createFolder', parentDir, name, groupId),
  copyIntoFolder: (paths, destDir) => inv('fs:copyInto', paths, destDir),
  setChildHidden: (id, path, h) => inv('groups:childHidden', id, path, h),
  select: (id) => inv('state:select', id),
  saveCommand: (cmd) => inv('commands:save', cmd),
  deleteCommand: (id) => inv('commands:delete', id),
  saveSnippet: (s) => inv('snippets:save', s),
  deleteSnippet: (id) => inv('snippets:delete', id),
  reorderCommands: (ids) => inv('commands:reorder', ids),
  reorderSnippets: (ids) => inv('snippets:reorder', ids),
  addFolderPaths: (paths, groupId, beforeId) => inv('folders:addPaths', paths, groupId, beforeId),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  setSettings: (patch) => inv('settings:set', patch),
  initialThemeId: ipcRenderer.sendSync('theme:initial') as ThemeId,
  listShells: () => inv('settings:shells'),
  getLoginItem: () => inv('login:get'),
  setLoginItem: (enabled) => inv('login:set', enabled),
  setUi: (patch) => inv('ui:set', patch),
  pickFolder: () => inv('dialog:pickFolder'),

  openInWindowsTerminal: (p) => inv('shell:openWt', p),
  openInExplorer: (p) => inv('shell:openExplorer', p),
  openInEditor: (p) => inv('shell:openEditor', p),
  openDefault: (p) => inv('shell:openDefault', p),
  revealInExplorer: (p) => inv('shell:reveal', p),
  listDir: (p, ignored) => inv('fs:list', p, ignored),
  readFile: (p) => inv('fs:read', p),
  writeFile: (p, text, mtimeMs, force) => inv('fs:write', p, text, mtimeMs, force),
  pathsExist: (paths) => inv('fs:exists', paths),
  watchDirs: (paths) => ipcRenderer.send('fs:watch', paths),
  onFsChanged: (cb) => {
    const h = (_: unknown, dir: string): void => cb(dir)
    ipcRenderer.on('fs:changed', h)
    return () => ipcRenderer.removeListener('fs:changed', h)
  },

  gitStatus: (f) => inv('git:status', f),
  gitDiff: (f, req) => inv('git:diff', f, req),
  gitStage: (f, paths) => inv('git:stage', f, paths),
  gitUnstage: (f, paths) => inv('git:unstage', f, paths),
  gitDiscard: (f, paths) => inv('git:discard', f, paths),
  gitCommit: (f, msg, tracked) => inv('git:commit', f, msg, tracked),
  gitLog: (f) => inv('git:log', f),
  gitCommitFiles: (f, hash) => inv('git:commitFiles', f, hash),
  gitFetch: (f) => inv('git:fetch', f),
  gitPull: (f) => inv('git:pull', f),
  gitPush: (f, publish) => inv('git:push', f, publish),
  gitBranches: (f) => inv('git:branches', f),
  gitSwitch: (f, name, opts) => inv('git:switch', f, name, opts),
  gitBaseChanges: (f) => inv('git:baseChanges', f),
  setRepoBase: (f, base) => inv('git:setBase', f, base),
  worktreeAdd: (repo, branch, base) => inv('worktree:add', repo, branch, base),
  worktreeStatus: (path) => inv('worktree:status', path),
  worktreeRemove: (path, opts) => inv('worktree:remove', path, opts),

  clipboardRead: () => inv('clipboard:read'),
  clipboardReadForPaste: () => inv('clipboard:readForPaste'),
  clipboardWrite: (text) => inv('clipboard:write', text),
  ptyCreate: (req) => inv('pty:create', req),
  getElevator: () => inv('pty:elevator'),
  ptyWrite: (id, data) => ipcRenderer.send('pty:write', id, data),
  ptyResize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  ptyKill: (id) => ipcRenderer.send('pty:kill', id),
  ptyAttach: (id) => inv('pty:attach', id),
  onAgentOpenTab: (cb) => {
    const h = (_: unknown, req: AgentTabRequest): void => {
      let result: Result
      try {
        result = cb(req)
      } catch (e) {
        result = { ok: false, error: String(e) }
      }
      ipcRenderer.send('agent:openTab:reply', req.reqId, result)
    }
    ipcRenderer.on('agent:openTab', h)
    return () => ipcRenderer.removeListener('agent:openTab', h)
  },
  onAgentCloseTab: (cb) => {
    const h = (_: unknown, id: string): void => cb(id)
    ipcRenderer.on('agent:closeTab', h)
    return () => ipcRenderer.removeListener('agent:closeTab', h)
  },
  onPtyData: (cb) => {
    const h = (_: unknown, id: string, data: string): void => cb(id, data)
    ipcRenderer.on('pty:data', h)
    return () => ipcRenderer.removeListener('pty:data', h)
  },
  onPtyExit: (cb) => {
    const h = (_: unknown, id: string, code: number): void => cb(id, code)
    ipcRenderer.on('pty:exit', h)
    return () => ipcRenderer.removeListener('pty:exit', h)
  },
  onTermStatus: (cb) => {
    const h = (_: unknown, id: string, s: TermStatus | null): void => cb(id, s)
    ipcRenderer.on('term:status', h)
    return () => ipcRenderer.removeListener('term:status', h)
  },
  getTermStatuses: () => inv('term:statuses'),
  termSeen: (id) => ipcRenderer.send('term:seen', id),
  getClaudeHooks: () => inv('hooks:get'),
  installClaudeHooks: () => inv('hooks:install'),
  removeClaudeHooks: () => inv('hooks:remove'),
  testClaudeHooks: () => inv('hooks:test')
}

contextBridge.exposeInMainWorld('api', api)
