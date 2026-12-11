const { contextBridge, ipcRenderer, webUtils } = require('electron')
contextBridge.exposeInMainWorld('animeStudioDesktop', {
  platform: process.platform,
  transcode: (name, data, preset) => ipcRenderer.invoke('as:transcode', { name, data, preset }),
  gpuInfo: () => ipcRenderer.invoke('as:gpu'),
  findMedia: req => ipcRenderer.invoke('as:find-media', req),
  pathForFile: f => { try { return webUtils.getPathForFile(f) } catch { return '' } },
  videolab: (name, data, opts) => ipcRenderer.invoke('as:videolab', { name, data, opts }),
  cancelLab: () => ipcRenderer.invoke('as:videolab-cancel'),
  aiTools: () => ipcRenderer.invoke('as:ai-tools'),
  twixtorRife: payload => ipcRenderer.invoke('as:twixtor-rife', payload),
  labPreview: (name, data, time, model, scale, noise) => ipcRenderer.invoke('as:videolab-preview', { name, data, time, model, scale, noise }),
  ofxScan: force => ipcRenderer.invoke('as:ofx-scan', { force }),
  ofxAddDir: () => ipcRenderer.invoke('as:ofx-add-dir'),
  ofxOpenDir: () => ipcRenderer.invoke('as:ofx-open-dir'),
  ofxRender: req => ipcRenderer.invoke('as:ofx-render', req),
  onLabProgress: cb => {
    const h = (_e, p) => cb(p)
    ipcRenderer.on('as:videolab-progress', h)
    return () => ipcRenderer.removeListener('as:videolab-progress', h)
  },
})
