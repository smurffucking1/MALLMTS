'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('claudeMulti', {
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  providerSave: (id, input) => ipcRenderer.invoke('providers:save', id, input),
  providerRemove: (id) => ipcRenderer.invoke('providers:remove', id),
  providerModels: (id) => ipcRenderer.invoke('providers:models', id),
  providerTest: (id, model) => ipcRenderer.invoke('providers:test', id, model),
  providerUse: (id, model) => ipcRenderer.invoke('providers:use', id, model),
  prefsSave: (patch) => ipcRenderer.invoke('prefs:save', patch),
  popupMenu: (label, x, y) => ipcRenderer.invoke('ui:popup-menu', label, x, y),
  getState: () => ipcRenderer.invoke('app:get-state'),
  getMemory: () => ipcRenderer.invoke('memory:get'),
  saveMemory: (scope, text) => ipcRenderer.invoke('memory:save', scope, text),
  addAccount: (name, service) => ipcRenderer.invoke('accounts:add', name, service),
  renameAccount: (id, name) => ipcRenderer.invoke('accounts:rename', id, name),
  removeAccount: (id) => ipcRenderer.invoke('accounts:remove', id),
  activateAccount: (id) => ipcRenderer.invoke('accounts:activate', id),
  reloadAccount: (id) => ipcRenderer.invoke('accounts:reload', id),
  setModalOpen: (open) => ipcRenderer.invoke('ui:modal-open', Boolean(open)),
  setShellView: (open) => ipcRenderer.invoke('ui:shell-view', Boolean(open)),
  onAccountOpened: (callback) => subscribe('view:account-opened', callback),
  toggleSidebar: () => ipcRenderer.invoke('ui:toggle-sidebar'),
  openExternal: (url) => ipcRenderer.invoke('ui:open-external', url),
  setTheme: (theme) => ipcRenderer.invoke('ui:set-theme', theme),
  editCommand: (command) => ipcRenderer.invoke('ui:edit-command', command),
  zoom: (percent) => ipcRenderer.invoke('ui:zoom', percent),
  toggleFullscreen: () => ipcRenderer.invoke('ui:toggle-fullscreen'),
  quit: () => ipcRenderer.invoke('app:quit'),
  setAiConfig: (config) => ipcRenderer.invoke('memory:set-ai', config),
  testAiSummary: () => ipcRenderer.invoke('memory:test-ai'),
  scanMemory: () => ipcRenderer.invoke('memory:scan'),
  setBriefRoute: (route) => ipcRenderer.invoke('ai:set-brief-route', route),
  saveConnection: (connection) => ipcRenderer.invoke('ai:save-connection', connection),
  deleteConnection: (id) => ipcRenderer.invoke('ai:delete-connection', id),
  insertMemory: (text) => ipcRenderer.invoke('memory:insert', text),
  extractFacts: () => ipcRenderer.invoke('memory:extract-facts'),
  addFact: (accountId, content) => ipcRenderer.invoke('memory:add-fact', accountId, content),
  removeFact: (accountId, key) => ipcRenderer.invoke('memory:remove-fact', accountId, key),
  clearFacts: (accountId) => ipcRenderer.invoke('memory:clear-facts', accountId),
  exportLogin: (id) => ipcRenderer.invoke('accounts:export-login', id),
  importLogin: (id) => ipcRenderer.invoke('accounts:import-login', id),
  importBrowserStorage: (id, text) => ipcRenderer.invoke('accounts:import-browser-storage', id, text),
  getHandoff: () => ipcRenderer.invoke('handoff:get'),
  setHandoff: (config) => ipcRenderer.invoke('handoff:set', config),
  runHandoff: (id) => ipcRenderer.invoke('handoff:run', id),
  openHandoffFile: (file) => ipcRenderer.invoke('handoff:open-file', file),
  openHandoffFolder: () => ipcRenderer.invoke('handoff:open-folder'),
  clearLimitFlags: () => ipcRenderer.invoke('handoff:clear-limits'),
  clearHandoffHistory: () => ipcRenderer.invoke('handoff:clear-history'),
  onState: (callback) => subscribe('state:update', callback),
  onStatus: (callback) => subscribe('account:status', callback),
  onViewFocus: (callback) => subscribe('view:focus', callback),
  onOpenTools: (callback) => subscribe('ui:open-tools', callback),
  onHandoff: (callback) => subscribe('handoff:update', callback),
});
