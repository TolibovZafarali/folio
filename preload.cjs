const { contextBridge, ipcRenderer } = require('electron');
let squareFrame, resizeGrips;

function applyWindowFrame() {
  if (squareFrame === undefined || !document.body) return;
  document.documentElement.classList.toggle('square-frame', squareFrame);
  document.documentElement.classList.toggle('rounded-frame', !squareFrame);
  if (!squareFrame && !resizeGrips) {
    resizeGrips = document.createElement('div');
    resizeGrips.className = 'window-resize-grips';
    resizeGrips.setAttribute('aria-hidden', 'true');
    // WMSZ_* values are fixed here in the isolated preload. The native top
    // edge and the caption buttons keep their own hit testing.
    for (const [edge, direction] of Object.entries({ left: 1, right: 2, 'top-left': 4, bottom: 6, 'bottom-left': 7, 'bottom-right': 8 })) {
      const grip = document.createElement('div');
      grip.className = `resize-${edge}`;
      grip.addEventListener('pointerdown', event => {
        if (squareFrame || !event.isTrusted || !event.isPrimary || event.button !== 0 || !(event.buttons & 1)) return;
        event.preventDefault();
        if (grip.hasPointerCapture(event.pointerId)) grip.releasePointerCapture(event.pointerId);
        ipcRenderer.send('reader:start-resize', direction);
      });
      resizeGrips.append(grip);
    }
    document.body.append(resizeGrips);
  }
  if (resizeGrips) resizeGrips.hidden = squareFrame;
}
document.addEventListener('DOMContentLoaded', applyWindowFrame, { once: true });
ipcRenderer.on('reader:square-frame', (_event, square) => {
  if (typeof square !== 'boolean') return;
  squareFrame = square;
  applyWindowFrame();
});
contextBridge.exposeInMainWorld('desktopReader', {
  getLibrary: () => ipcRenderer.invoke('reader:get-library'),
  importBooks: () => ipcRenderer.invoke('reader:import-books'),
  readBook: id => ipcRenderer.invoke('reader:read-book', id),
  saveProgress: progress => ipcRenderer.invoke('reader:save-progress', progress),
  setReadingZoom: value => ipcRenderer.invoke('reader:set-reading-zoom', value),
  removeBook: id => ipcRenderer.invoke('reader:remove-book', id),
  setAlwaysOnTop: value => ipcRenderer.invoke('reader:set-always-on-top', value),
  setDesktopBlur: enabled => ipcRenderer.invoke('reader:set-desktop-blur', enabled),
  getUpdateState: () => ipcRenderer.invoke('reader:get-update-state'),
  checkForUpdates: () => ipcRenderer.invoke('reader:check-updates'),
  installUpdate: () => ipcRenderer.invoke('reader:install-update'),
  onUpdateState: callback => {
    if (typeof callback !== 'function') throw new TypeError('Expected a callback.');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('reader:update-state', listener);
    return () => ipcRenderer.removeListener('reader:update-state', listener);
  },
});
