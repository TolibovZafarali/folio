import assert from 'node:assert/strict';
import koffi from 'koffi';

// Loaded only by Windows tests. Inspect the actual HWND in the test process.
const user32 = koffi.load('user32.dll');
const gdi32 = koffi.load('gdi32.dll');
const rect = koffi.struct({ left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
const infoType = koffi.struct('TestWindowInfo', {
  cbSize: 'uint32', window: rect, client: rect, style: 'uint32', exStyle: 'uint32',
  status: 'uint32', borderX: 'uint32', borderY: 'uint32', windowType: 'uint16', creatorVersion: 'uint16',
});
const getInfo = user32.func('int __stdcall GetWindowInfo(uintptr_t hwnd, _Inout_ TestWindowInfo *info)');
const dpiContext = user32.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)');
const getRegion = user32.func('int __stdcall GetWindowRgn(uintptr_t hwnd, uintptr_t region)');
const createRegion = gdi32.func('uintptr_t __stdcall CreateRectRgn(int left, int top, int right, int bottom)');
const contains = gdi32.func('int __stdcall PtInRegion(uintptr_t region, int x, int y)');
const deleteRegion = gdi32.func('int __stdcall DeleteObject(uintptr_t region)');

export function readWindowRegion(hwnd) {
  // GetWindowInfo and the GDI region must use the same physical pixels, even
  // when the test's node.exe and Electron have different default DPI contexts.
  const previousContext = dpiContext(-4); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
  assert(previousContext, 'the test can query per-monitor physical coordinates');
  let region;
  try {
    const info = { cbSize: koffi.sizeof(infoType) };
    assert(getInfo(BigInt(hwnd), info), 'GetWindowInfo succeeded');
    region = createRegion(0, 0, 0, 0);
    assert(region, 'CreateRectRgn succeeded');
    const kind = getRegion(BigInt(hwnd), region);
    const left = info.client.left - info.window.left;
    const top = info.client.top - info.window.top;
    const right = info.client.right - info.window.left - 1;
    const bottom = info.client.bottom - info.window.top - 1;
    const outerRight = info.window.right - info.window.left - 1;
    const outerBottom = info.window.bottom - info.window.top - 1;
    const cx = Math.floor((left + right) / 2), cy = Math.floor((top + bottom) / 2);
    const inside = (x, y) => Boolean(contains(region, x, y));
    return {
      kind, width: right - left + 1, height: bottom - top + 1,
      corners: [inside(left, top), inside(right, top), inside(left, bottom), inside(right, bottom)],
      edges: [inside(left, cy), inside(right, cy), inside(cx, top), inside(cx, bottom)],
      resizeBands: [inside(0, cy), inside(outerRight, cy), inside(cx, 0), inside(cx, outerBottom)],
    };
  } finally {
    if (region) deleteRegion(region);
    dpiContext(previousContext);
  }
}

export function assertRounded(region, state) {
  assert.equal(region.kind, 3, `${state} has a nonrectangular Win32 region`);
  assert.deepEqual(region.corners, [false, false, false, false], `${state} clips all four visible corners`);
  assert.deepEqual(region.edges, [true, true, true, true], `${state} reaches all four visible edges`);
  assert.deepEqual(region.resizeBands, [true, true, true, true], `${state} retains the native resize margins`);
}
