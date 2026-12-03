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
const setRectRgn = gdi32.func('int __stdcall SetRectRgn(uintptr_t region, int left, int top, int right, int bottom)');
const combineRgn = gdi32.func('int __stdcall CombineRgn(uintptr_t dest, uintptr_t first, uintptr_t second, int mode)');
const equalRgn = gdi32.func('int __stdcall EqualRgn(uintptr_t a, uintptr_t b)');
const deleteObject = gdi32.func('int __stdcall DeleteObject(uintptr_t object)');
const getSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int index)');
const getKeyState = user32.func('int16 __stdcall GetAsyncKeyState(int key)');
const releaseCapture = user32.func('int __stdcall ReleaseCapture()');
const postMessage = user32.func('int __stdcall PostMessageW(uintptr_t hwnd, uint32_t message, uintptr_t wParam, intptr_t lParam)');

function fitRegionToClient(hwnd, radius) {
  const info = { cbSize: koffi.sizeof(windowInfo) };
  if (!getWindowInfo(hwnd, info)) return;
  const { rcWindow: outer, rcClient: client } = info;
  if (client.right <= client.left || client.bottom <= client.top) return;

  // SetWindowRgn uses physical pixels relative to the outer window.
  const left = client.left - outer.left, top = client.top - outer.top;
  const right = client.right - outer.left, bottom = client.bottom - outer.top;
  const r = Math.min(radius, (right - left) / 2, (bottom - top) / 2);
  let rounded = createRectRgn(0, 0, 0, 0);
  if (!rounded) return;
  let scratch = 0;
  try {
    scratch = createRectRgn(0, 0, 0, 0);
    if (!scratch) return;
    // Include pixel centers inside the CSS corner circle. Each rectangle
    // fills matching top and bottom rows, plus the space between them.
    let lastInset = -1;
    for (let row = 0; row <= Math.ceil(r); row++) {
      const dy = Math.max(0, r - row - 0.5);
      const inset = Math.ceil(r - Math.sqrt(r * r - dy * dy) - 0.5);
      if (inset === lastInset) continue;
      if (!setRectRgn(scratch, left + inset, top + row, right - inset, bottom - row) ||
          !combineRgn(rounded, rounded, scratch, 2 /* RGN_OR */)) return;
      if (inset === 0) break;
      lastInset = inset;
    }
    if (getWindowRgn(hwnd, scratch) && equalRgn(scratch, rounded)) return;
    // Windows owns the region after SetWindowRgn succeeds.
    if (setWindowRgn(hwnd, rounded, 1)) rounded = 0;
  } finally {
    if (scratch) deleteObject(scratch);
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
        fitRegionToClient(hwnd, 8 * scale);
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
