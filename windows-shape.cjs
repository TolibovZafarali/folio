const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const gdi32 = koffi.load('gdi32.dll');
const rect = koffi.struct({ left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
const windowInfo = koffi.struct({
  cbSize: 'uint32', rcWindow: rect, rcClient: rect,
  dwStyle: 'uint32', dwExStyle: 'uint32', dwWindowStatus: 'uint32',
  cxWindowBorders: 'uint32', cyWindowBorders: 'uint32', atomWindowType: 'uint16', wCreatorVersion: 'uint16',
});
const getWindowInfo = user32.func('__stdcall', 'GetWindowInfo', 'int32',
  ['uintptr_t', koffi.inout(koffi.pointer(windowInfo))]);
const getWindowRgn = user32.func('int __stdcall GetWindowRgn(uintptr_t hwnd, uintptr_t region)');
const setWindowRgn = user32.func('int __stdcall SetWindowRgn(uintptr_t hwnd, uintptr_t region, int redraw)');
const createRectRgn = gdi32.func('uintptr_t __stdcall CreateRectRgn(int left, int top, int right, int bottom)');
const createRoundRectRgn = gdi32.func('uintptr_t __stdcall CreateRoundRectRgn(int left, int top, int right, int bottom, int ellipseWidth, int ellipseHeight)');
const equalRgn = gdi32.func('int __stdcall EqualRgn(uintptr_t a, uintptr_t b)');
const deleteObject = gdi32.func('int __stdcall DeleteObject(uintptr_t object)');
const getSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int index)');
const getKeyState = user32.func('int16 __stdcall GetAsyncKeyState(int key)');
const releaseCapture = user32.func('int __stdcall ReleaseCapture()');
const postMessage = user32.func('int __stdcall PostMessageW(uintptr_t hwnd, uint32_t message, uintptr_t wParam, intptr_t lParam)');

function fitRegionToClient(hwnd, diameter) {
  const info = { cbSize: koffi.sizeof(windowInfo) };
  if (!getWindowInfo(hwnd, info)) return;
  const { rcWindow: outer, rcClient: client } = info;
  if (client.right <= client.left || client.bottom <= client.top) return;

  // Both rectangles are in physical screen pixels. GDI's rounded primitive
  // omits its rightmost column and bottom row; include the entire CSS perimeter.
  let rounded = createRoundRectRgn(client.left - outer.left, client.top - outer.top,
    client.right - outer.left + 1, client.bottom - outer.top + 1, diameter, diameter);
  if (!rounded) return;
  const current = createRectRgn(0, 0, 0, 0);
  try {
    if (current && getWindowRgn(hwnd, current) && equalRgn(current, rounded)) return;
    // Windows owns the region after SetWindowRgn succeeds.
    if (setWindowRgn(hwnd, rounded, 1)) rounded = 0;
  } finally {
    if (current) deleteObject(current);
    if (rounded) deleteObject(rounded);
  }
}

function attachWindowShape(window, screen) {
  const handle = window.getNativeWindowHandle();
  const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
  let square, applying = false;
  function update() {
    if (applying || window.isDestroyed() || window.isMinimized()) return;
    applying = true;
    try {
      const needsSquare = !window.isNormal() || window.isSnapped();
      if (square !== needsSquare) {
        square = needsSquare;
        if (square) window.setShape([]);
        window.webContents.send('reader:square-frame', square);
      }
      if (!square) {
        const scale = screen.getDisplayMatching(window.getBounds()).scaleFactor;
        fitRegionToClient(hwnd, Math.round(16 * scale));
      }
    } finally { applying = false; }
  }

  // Chromium can reset the GDI region at the end of WM_SIZE. Reconcile it
  // after native sizing completes, including when restoring the same size.
  let pending;
  function afterStateChange() {
    if (!pending) pending = setImmediate(() => { pending = null; update(); });
  }
  window.hookWindowMessage(0x0005 /* WM_SIZE */, afterStateChange);
  window.on('resize', update);
  for (const event of ['move', 'show', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen', 'resized', 'moved']) {
    window.on(event, afterStateChange);
  }
  window.webContents.on('dom-ready', () => window.webContents.send('reader:square-frame', square));
  screen.on('display-metrics-changed', afterStateChange);
  window.once('closed', () => {
    clearImmediate(pending);
    screen.removeListener('display-metrics-changed', afterStateChange);
  });
  update();

  return function startResize(direction) {
    if (!Number.isInteger(direction) || direction < 1 || direction > 8 ||
        !window.isNormal() || !window.isResizable() || window.isSnapped()) return;
    const primaryButton = getSystemMetrics(23 /* SM_SWAPBUTTON */) ? 2 : 1;
    if (!(getKeyState(primaryButton) & 0x8000)) return;
    releaseCapture();
    postMessage(hwnd, 0x0112 /* WM_SYSCOMMAND */, 0xf000 /* SC_SIZE */ | direction, 0);
  };
}

module.exports = { attachWindowShape };
