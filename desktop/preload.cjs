// The window's only way to Google Drive: window.maelGoogle, the GoogleSignIn contract
// over IPC. Runs sandboxed with context isolation; nothing of Electron is exposed, and
// each call passes on just its own arguments. Tokens stay in the main process (google.cjs).
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'maelGoogle',
  Object.freeze({
    // main.cjs passes this flag when the build has a Google client id.
    available: process.argv.includes('--mael-google-available'),
    account: () => ipcRenderer.invoke('google:account'),
    signIn: (id) => ipcRenderer.invoke('google:sign-in', id),
    signOut: () => ipcRenderer.invoke('google:sign-out'),
    fetch: (id, request) => ipcRenderer.invoke('google:fetch', id, request),
    abort: (id) => ipcRenderer.send('google:abort', id),
  }),
);
