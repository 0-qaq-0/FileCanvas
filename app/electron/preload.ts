import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { FileCanvasApi } from '../src/domain/types';
const api: FileCanvasApi = {
  applyChanges: (project, planId) => ipcRenderer.invoke('fc:apply', project, planId),
  operationStatus: (projectId) => ipcRenderer.invoke('fc:operation-status', projectId),
  prepareRefresh: (project) => ipcRenderer.invoke('fc:refresh', project),
  onOperationProgress: (callback) => {
    const listener = (_event: unknown, progress: import('../src/domain/types').OperationProgress) =>
      callback(progress);
    ipcRenderer.on('fc:operation-progress', listener);
    return () => ipcRenderer.removeListener('fc:operation-progress', listener);
  },
  undoDisk: (projectId, current) => ipcRenderer.invoke('fc:undo-disk', projectId, current),
  diskUndoAvailable: (projectId) => ipcRenderer.invoke('fc:disk-undo-available', projectId),
  openFile: (path) => ipcRenderer.invoke('fc:open-file', path),
  revealFile: (path) => ipcRenderer.invoke('fc:reveal-file', path),
  fileAiAccess: (enabled) => ipcRenderer.invoke('fc:file-ai-access', enabled),
  explainFile: (project, id, refresh) =>
    ipcRenderer.invoke('fc:file-explain', project, id, refresh),
  followupFile: (project, id, question) =>
    ipcRenderer.invoke('fc:file-followup', project, id, question),
  readContent: (path) => ipcRenderer.invoke('fc:content', path),
  aiSettings: () => ipcRenderer.invoke('fc:ai-settings'),
  saveAiSettings: (settings) => ipcRenderer.invoke('fc:ai-save', settings),
  testAi: () => ipcRenderer.invoke('fc:ai-test'),
  buildIndex: () => ipcRenderer.invoke('fc:ai-index'),
  indexStatus: () => ipcRenderer.invoke('fc:ai-index-status'),
  prepareAi: (project, ids, question) =>
    ipcRenderer.invoke('fc:ai-prepare', project, ids, question),
  askAi: (project, ids, question, organize, context, history) =>
    ipcRenderer.invoke('fc:ai-ask', project, ids, question, organize, context, history),
  openRoot: (columns) => ipcRenderer.invoke('fc:open-root', columns),
  knownFolders: () => ipcRenderer.invoke('fc:known-folders'),
  openKnown: (id, columns) => ipcRenderer.invoke('fc:open-known', id, columns),
  // Only a File the user really dropped has a path; the page itself never handles the path.
  openDropped: (file, columns) =>
    ipcRenderer.invoke('fc:open-dropped', webUtils.getPathForFile(file), columns),
  saveImage: (rect) => ipcRenderer.invoke('fc:save-image', rect),
  listDirectory: (path) => ipcRenderer.invoke('fc:list', path),
  search: (query) => ipcRenderer.invoke('fc:search', query),
  importPaths: (paths, room) => ipcRenderer.invoke('fc:import', paths, room),
  save: (project) => ipcRenderer.invoke('fc:save', project),
  projects: () => ipcRenderer.invoke('fc:projects'),
  deleteProject: (id) => ipcRenderer.invoke('fc:delete-project', id),
  appInfo: () => ipcRenderer.invoke('fc:app-info'),
  revealLogs: () => ipcRenderer.invoke('fc:reveal-logs'),
  load: (id) => ipcRenderer.invoke('fc:load', id),
  restore: () => ipcRenderer.invoke('fc:restore'),
  preview: (project) => ipcRenderer.invoke('fc:preview', project),
  openDemo: (columns?: number) => ipcRenderer.invoke('fc:open-demo', columns),
  loadRules: () => ipcRenderer.invoke('fc:rules-load'),
  saveRules: (rules) => ipcRenderer.invoke('fc:rules-save', rules),
  loadPreferences: () => ipcRenderer.invoke('fc:prefs-load'),
  savePreferences: (preferences) => ipcRenderer.invoke('fc:prefs-save', preferences),
  groupFiles: (files) => ipcRenderer.invoke('fc:group-files', files),
  exportGroup: (project, id) => ipcRenderer.invoke('fc:export-group', project, id),
  exportSelection: (project, ids) => ipcRenderer.invoke('fc:export-selection', project, ids),
  copyGroup: (project, id) => ipcRenderer.invoke('fc:copy-group', project, id),
  missingGroupFiles: (files) => ipcRenderer.invoke('fc:missing-group-files', files),
  exportPlan: (project) => ipcRenderer.invoke('fc:export-plan', project),
  revealExport: () => ipcRenderer.invoke('fc:reveal-export'),
  revealRoot: () => ipcRenderer.invoke('fc:reveal-root'),
  onCloseRequested: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('fc:close-requested', listener);
    ipcRenderer.send('fc:renderer-ready');
    return () => ipcRenderer.removeListener('fc:close-requested', listener);
  },
  finishClose: (saved, saveFailed) => ipcRenderer.send('fc:finish-close', saved, saveFailed),
};
contextBridge.exposeInMainWorld('fileCanvas', api);
