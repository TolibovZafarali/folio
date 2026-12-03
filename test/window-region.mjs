import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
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
const regionBounds = gdi32.func('__stdcall', 'GetRgnBox', 'int', ['uintptr_t', koffi.out(koffi.pointer(rect))]);
const createRegion = gdi32.func('uintptr_t __stdcall CreateRectRgn(int left, int top, int right, int bottom)');
const contains = gdi32.func('int __stdcall PtInRegion(uintptr_t region, int x, int y)');
const deleteRegion = gdi32.func('int __stdcall DeleteObject(uintptr_t region)');

export function readWindowRegion(hwnd, cornerSpan = 0) {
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
    const cx = Math.floor((left + right) / 2), cy = Math.floor((top + bottom) / 2);
    const inside = (x, y) => Boolean(contains(region, x, y));
    const bounds = {};
    assert(regionBounds(region, bounds), 'GetRgnBox succeeded');
    // Enumerate the actual contour in each corner, walking inward from its
    // two straight edges. Coordinates also index the reflected bitmap crops.
    const contour = [[left, top, 1, 1], [right, top, -1, 1], [left, bottom, 1, -1], [right, bottom, -1, -1]]
      .map(([ox, oy, sx, sy]) => {
        const indices = [];
        for (let y = 0; y < cornerSpan; y++) {
          for (let x = 0; x < cornerSpan; x++) {
            const px = ox + sx * x, py = oy + sy * y;
            if (inside(px, py) && (!inside(px - sx, py) || !inside(px, py - sy))) indices.push(y * cornerSpan + x);
          }
        }
        return indices;
      });
    return {
      kind, contour, width: right - left + 1, height: bottom - top + 1,
      bounds, clientInWindow: { left, top, right: right + 1, bottom: bottom + 1 }, clientOnScreen: info.client,
      corners: [inside(left, top), inside(right, top), inside(left, bottom), inside(right, bottom)],
      edges: [inside(left, cy), inside(right, cy), inside(cx, top), inside(cx, bottom)],
    };
  } finally {
    if (region) deleteRegion(region);
    dpiContext(previousContext);
  }
}

export function assertRounded(region, state) {
  assert.equal(region.kind, 3, `${state} has a nonrectangular Win32 region`);
  assert.deepEqual(region.bounds, region.clientInWindow, `${state} covers the client without exterior frame rails`);
  assert.deepEqual(region.corners, [false, false, false, false], `${state} clips all four visible corners`);
  assert.deepEqual(region.edges, [true, true, true, true], `${state} reaches all four visible edges`);
}

export async function assertPaintedCorners(application, page, hwnd, state) {
  await page.waitForFunction(() => document.documentElement.classList.contains('rounded-frame'));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const { scale, viewport } = await page.evaluate(() => ({
    scale: devicePixelRatio,
    viewport: { x: 0, y: 0, width: innerWidth, height: innerHeight },
  }));
  const span = Math.ceil(12 * scale); // Includes straight portions beyond the 8 DIP radius.
  const region = readWindowRegion(hwnd, span);
  assertRounded(region, state);
  const capture = await application.evaluate(async ({ BrowserWindow }, { scale, span, viewport }) => {
    // An implicit capture can include blank padding at fractional screen origins.
    const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage(viewport);
    const { width, height } = image.getSize(scale);
    const bytes = image.toBitmap({ scaleFactor: scale });
    const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([right, bottom]) =>
      Array.from({ length: span * span }, (_, index) => {
        const u = index % span, v = Math.floor(index / span);
        const x = right ? width - 1 - u : u, y = bottom ? height - 1 - v : v;
        const offset = 4 * (y * width + x);
        return (bytes[offset] + bytes[offset + 1] + bytes[offset + 2]) / 3;
      }));
    return { width, height, corners };
  }, { scale, span, viewport });
  assert(Math.abs(capture.width - region.width) <= 1 && Math.abs(capture.height - region.height) <= 1,
    `${state} captured the physical client surface`);
  for (const [index, name] of ['upper left', 'upper right', 'lower left', 'lower right'].entries()) {
    const pixels = capture.corners[index], contour = region.contour[index];
    const ink = (pixels[span - 1] + pixels[(span - 1) * span]) / 2;
    const contrast = Math.abs(pixels.at(-1) - ink);
    assert(contrast >= 45, `${state} ${name} shows the border against the adjacent surface`);
    assert(contour.length >= span, `${state} ${name} has a visible native contour`);
    // Every contour pixel must retain visible ink, including the transitions
    // between rows of the binary GDI mask. Allow antialiasing on the inner edge.
    const fades = contour.map(i => Math.abs(pixels[i] - ink) / contrast);
    const worstFade = Math.max(...fades);
    const meanFade = fades.reduce((sum, fade) => sum + fade, 0) / fades.length;
    const weakest = contour[fades.indexOf(worstFade)];
    assert(worstFade < .59, `${state} ${name} outline fades by ${worstFade.toFixed(2)} at pixel ${weakest % span},${Math.floor(weakest / span)} at scale ${scale} (ink ${ink}, measured ${pixels[weakest]}, contrast ${contrast})`);
    assert(meanFade < .13, `${state} ${name} outline fades by ${meanFade.toFixed(2)} on average`);
  }
}

const point = koffi.struct({ x: 'int32', y: 'int32' });
const cursorPosition = user32.func('__stdcall', 'GetPhysicalCursorPos', 'int', [koffi.out(koffi.pointer(point))]);
const moveCursor = user32.func('int __stdcall SetPhysicalCursorPos(int x, int y)');
const windowAtPoint = user32.func('__stdcall', 'WindowFromPhysicalPoint', 'uintptr_t', [point]);
const ancestor = user32.func('uintptr_t __stdcall GetAncestor(uintptr_t hwnd, uint32 flags)');
// MOUSEINPUT is the largest member of the Win32 INPUT union on x86 and x64.
const mouse = koffi.struct({ dx: 'int32', dy: 'int32', data: 'uint32', flags: 'uint32', time: 'uint32', extra: 'uintptr_t' });
const input = koffi.struct({ type: 'uint32', mouse });
const sendInput = user32.func('__stdcall', 'SendInput', 'uint32', ['uint32', koffi.pointer(input), 'int']);

export async function dragWindowEdge(hwnd, x, y, dx, dy) {
  const original = {};
  assert(cursorPosition(original), 'the Windows input desktop is accessible');
  const button = flags => assert.equal(sendInput(1, { type: 0, mouse: { flags } }, koffi.sizeof(input)), 1);
  try {
    assert(moveCursor(x, y));
    await delay(40);
    assert.equal(BigInt(ancestor(windowAtPoint({ x, y }), 2)), BigInt(hwnd), 'the drag begins inside Folio');
    button(0x0002); // MOUSEEVENTF_LEFTDOWN
    try {
      await delay(40);
      for (let step = 1; step <= 4; step++) {
        assert(moveCursor(x + Math.round(dx * step / 4), y + Math.round(dy * step / 4)));
        await delay(20);
      }
    } finally {
      button(0x0004); // MOUSEEVENTF_LEFTUP
      await delay(40);
    }
  } finally {
    moveCursor(original.x, original.y);
  }
}
