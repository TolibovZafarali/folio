const koffi = require('koffi');

// GetWindowInfo returns both rectangles in physical screen coordinates, including
// the invisible resize margins that Electron omits from BrowserWindow.getBounds().
const rect = koffi.struct({ left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
const windowInfo = koffi.struct({
  cbSize: 'uint32', rcWindow: rect, rcClient: rect,
  dwStyle: 'uint32', dwExStyle: 'uint32', dwWindowStatus: 'uint32',
  cxWindowBorders: 'uint32', cyWindowBorders: 'uint32', atomWindowType: 'uint16', wCreatorVersion: 'uint16',
});
const getWindowInfo = koffi.load('user32.dll').func('__stdcall', 'GetWindowInfo', 'int32',
  ['uintptr_t', koffi.inout(koffi.pointer(windowInfo))]);

function roundedRegion(left, top, right, bottom, width, height) {
  // Electron takes integer DIPs. Match the 8px CSS perimeter and keep the
  // straight portions of the native resize strips outside the visible border.
  const radius = 8;
  const region = [
    { x: 0, y: top + radius, width, height: bottom - top - 2 * radius },
    { x: left + radius, y: 0, width: right - left - 2 * radius, height },
  ];
  for (let row = 0; row < radius; row++) {
    const dy = radius - row - 0.5;
    const inset = Math.round(radius - Math.sqrt(radius * radius - dy * dy));
    const strip = { x: left + inset, width: right - left - 2 * inset, height: 1 };
    region.push({ ...strip, y: top + row }, { ...strip, y: bottom - row - 1 });
  }
  return region;
}

function attachWindowShape(window, screen) {
  const handle = window.getNativeWindowHandle();
  const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
  let previousGeometry, square;

  function update() {
    if (window.isDestroyed() || window.isMinimized()) return;
    const needsSquare = !window.isNormal() || window.isSnapped();
    if (square !== needsSquare) {
      square = needsSquare;
      window.webContents.send('reader:square-frame', square);
    }
    if (square) {
      if (previousGeometry !== null) {
        previousGeometry = null;
        window.setShape([]);
      }
      return;
    }
    const info = { cbSize: koffi.sizeof(windowInfo) };
    if (!getWindowInfo(hwnd, info)) return;
    const { rcWindow: outer, rcClient: client } = info;
    const scale = screen.getDisplayMatching(window.getBounds()).scaleFactor;
    const left = Math.floor((client.left - outer.left) / scale);
    const top = Math.floor((client.top - outer.top) / scale);
    const right = Math.ceil((client.right - outer.left) / scale);
    const bottom = Math.ceil((client.bottom - outer.top) / scale);
    const width = Math.ceil((outer.right - outer.left) / scale);
    const height = Math.ceil((outer.bottom - outer.top) / scale);
    if (right - left < 16 || bottom - top < 16) return;
    const geometry = [left, top, right, bottom, width, height, scale].join(',');
    if (previousGeometry === geometry) return;
    previousGeometry = geometry;
    window.setShape(roundedRegion(left, top, right, bottom, width, height));
  }

  // State notifications can arrive inside WM_SIZE, before the HWND has
  // finished changing state. Read the settled geometry again on the next turn.
  let pending;
  function afterStateChange() {
    if (!pending) pending = setImmediate(() => { pending = null; update(); });
  }
  window.on('resize', update);
  window.on('move', afterStateChange);
  for (const event of ['show', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen', 'resized', 'moved']) {
    window.on(event, afterStateChange);
  }
  window.webContents.on('dom-ready', () => window.webContents.send('reader:square-frame', square));
  screen.on('display-metrics-changed', afterStateChange);
  window.once('closed', () => {
    clearImmediate(pending);
    screen.removeListener('display-metrics-changed', afterStateChange);
  });
  update();
}

module.exports = { attachWindowShape };
