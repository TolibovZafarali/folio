import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm, access } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL('../', import.meta.url));
const fixturePDF = fileURLToPath(new URL('./fixtures/orwellanimalfarm.pdf', import.meta.url));

test('Windows 10 clips the native window corners through resize, maximize and restore', {
  skip: process.platform !== 'win32' && 'requires a native Windows window',
  timeout: 90_000,
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'folio-window-region-'));
  const profile = path.join(directory, 'profile');
  const wrapper = path.join(directory, 'launch.cjs');
  let application;
  try {
    await mkdir(profile);
    // Exercise the Windows 10 code path on newer Windows CI hosts as well.
    await writeFile(wrapper, `require('node:os').release = () => '10.0.19045';
      require('electron').app.setPath('userData', ${JSON.stringify(profile)});
      require(${JSON.stringify(path.join(desktop, 'main.cjs'))});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    application = await electron.launch({ executablePath: require('electron'), args: [wrapper], env });
    const page = await application.firstWindow();
    await page.locator('#welcome').waitFor();
    const windowHandle = () => application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE().toString());
    const hwnd = await windowHandle();
    const { readWindowRegion, assertRounded, assertPaintedCorners, dragWindowEdge } = await import('./window-region.mjs');
    function checkRounded(state) {
      const region = readWindowRegion(hwnd);
      assertRounded(region, state);
      return [region.width, region.height];
    }
    const normalSize = checkRounded('normal window');
    await assertPaintedCorners(application, page, hwnd, 'normal window');
    // Odd DIP dimensions exercise rounding when the host uses fractional scaling.
    await application.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setSize(451, 403);
      window.center();
      window.setAlwaysOnTop(true);
      window.focus();
      await new Promise(resolve => setImmediate(resolve));
    });
    const resized = checkRounded('resized window');
    await assertPaintedCorners(application, page, hwnd, 'resized window');
    assert.notDeepEqual(resized, normalSize, 'the native client area resized');
    await page.waitForFunction(() => navigator.windowControlsOverlay.visible);
    const layout = await page.evaluate(() => {
      const title = document.querySelector('.titlebar').getBoundingClientRect();
      const body = document.querySelector('.app-body').getBoundingClientRect();
      const overlay = navigator.windowControlsOverlay.getTitlebarAreaRect();
      return {
        width: innerWidth, height: innerHeight, scale: devicePixelRatio, titleHeight: title.height,
        title: [title.left, title.top, title.right], content: [body.left, body.top, body.right, body.bottom],
        overlayWidth: overlay.width, overlayHeight: overlay.height,
      };
    });
    assert.deepEqual(layout.title, [0, 0, layout.width]);
    assert.deepEqual(layout.content, [0, layout.titleHeight, layout.width, layout.height]);
    assert(layout.overlayWidth > 0 && layout.overlayWidth < layout.width, 'native caption buttons retain their space');
    assert(layout.overlayHeight > 0 && Math.abs(layout.overlayHeight - layout.titleHeight) <= 2);
    assert(Math.abs(resized[0] - layout.width * layout.scale) <= 1, 'the renderer fills the physical client width');
    assert(Math.abs(resized[1] - layout.height * layout.scale) <= 1, 'the renderer fills the physical client height');

    for (const [horizontal, vertical, deltaX, deltaY] of [
      ['left', 'center', 24, 0], ['right', 'center', 24, 0], ['center', 'bottom', 0, 24],
      ['right', 'bottom', -24, -24], ['left', 'top', -24, -24],
    ]) {
      const before = readWindowRegion(hwnd).clientOnScreen;
      const diagonal = deltaX && deltaY;
      const inset = Math.round((diagonal ? 4 : 2) * layout.scale);
      const startX = { left: before.left + inset, right: before.right - 1 - inset, center: Math.floor((before.left + before.right) / 2) };
      const startY = { top: before.top + inset, bottom: before.bottom - 1 - inset, center: Math.floor((before.top + before.bottom) / 2) };
      const dx = Math.round(deltaX * layout.scale), dy = Math.round(deltaY * layout.scale);
      await dragWindowEdge(hwnd, startX[horizontal], startY[vertical], dx, dy);
      const region = readWindowRegion(hwnd);
      const state = `dragging the ${horizontal}/${vertical} edge`;
      assertRounded(region, state);
      for (const side of ['top', 'bottom', 'left', 'right']) {
        const expected = side === horizontal ? dx : side === vertical ? dy : 0;
        const actual = region.clientOnScreen[side] - before[side];
        // Windows can quantize a drag to the nearest DIP on scaled displays.
        assert(Math.abs(actual - expected) <= Math.ceil(2 * layout.scale), `${state} moved ${side} by ${actual}px, expected ${expected}px`);
      }
    }
    const beforeMaximize = checkRounded('after interactive resizing');
    await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return new Promise(resolve => { window.once('maximize', () => setImmediate(resolve)); window.maximize(); });
    });
    const maximized = readWindowRegion(hwnd);
    await page.waitForFunction(() => getComputedStyle(document.body, '::after').borderTopLeftRadius === '0px');
    // GetWindowRgn returns zero for the default unclipped window. Some window
    // managers install an explicit region when the window is maximized.
    if (maximized.kind !== 0) {
      assert.deepEqual(maximized.corners, [true, true, true, true], 'maximized corners are square');
      assert.deepEqual(maximized.edges, [true, true, true, true], 'maximized edges fill the client area');
    }
    await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return new Promise(resolve => { window.once('unmaximize', () => setImmediate(resolve)); window.unmaximize(); });
    });
    assert.deepEqual(checkRounded('restored window'), beforeMaximize, 'restore retains the interactively resized bounds');
    await assertPaintedCorners(application, page, hwnd, 'restored window');
    for (const scale of [1.25, 1.5]) {
      await t.test(`painted Windows corners at ${scale * 100}%`, async scaled => {
        await application.close();
        application = await electron.launch({ executablePath: require('electron'), args: [`--force-device-scale-factor=${scale}`, wrapper], env });
        const scaledPage = await application.firstWindow();
        await scaledPage.locator('#welcome').waitFor();
        const displayScale = await application.evaluate(({ BrowserWindow, screen }) =>
          screen.getDisplayMatching(BrowserWindow.getAllWindows()[0].getBounds()).scaleFactor);
        if (displayScale !== scale || await scaledPage.evaluate(() => devicePixelRatio) !== scale) {
          scaled.skip(`Windows did not expose ${scale * 100}% to both Electron and the renderer`);
          return;
        }
        await assertPaintedCorners(application, scaledPage, await windowHandle(), `${scale * 100}% window`);
      });
    }
  } finally {
    if (application) await application.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function waitForPage(page, number) {
  await page.waitForFunction(expected => {
    const reader = document.querySelector('#reader');
    return reader?.getAttribute('aria-busy') === 'false' && document.querySelector('#text-page')?.dataset.page === String(expected);
  }, number);
}

async function setShelf(page, open) {
  const shelf = page.locator('#shelf');
  if (await shelf.evaluate(element => !element.hidden) !== open) {
    if (open) await page.getByRole('button', { name: 'Show bookshelf', exact: true }).click();
    else await page.locator('#close-shelf').click();
    if (await page.locator('#reader').isVisible()) {
      await page.waitForFunction(() => document.querySelector('#reader').getAttribute('aria-busy') === 'false');
    }
  }
  await shelf.waitFor({ state: open ? 'visible' : 'hidden' });
}

test('the native app imports, shows update states, pins, resizes and restores its copied PDF after restart', { timeout: 120_000 }, async () => {
  await access(path.join(desktop, 'ui', 'index.html'));
  const directory = await mkdtemp(path.join(tmpdir(), 'folio-electron-test-'));
  const profile = path.join(directory, 'profile');
  const original = path.join(directory, 'Animal Farm.pdf');
  await mkdir(profile);
  await copyFile(fixturePDF, original);
  // Keep tests completely separate from any real library. This wrapper calls
  // Electron's public API before production main code, without adding app hooks.
  const wrapper = path.join(directory, 'launch.cjs');
  await writeFile(wrapper, `const { app } = require('electron');\napp.setPath('userData', ${JSON.stringify(profile)});\nrequire(${JSON.stringify(path.join(desktop, 'main.cjs'))});\n`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const args = [wrapper];
  if (process.platform === 'linux') args.unshift('--no-sandbox', '--ozone-platform=headless', '--disable-gpu', '--ozone-override-screen-size=1440,1000');
  let application;
  const launch = async () => {
    application = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 });
    assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), profile);
    const page = await application.firstWindow();
    page.setDefaultTimeout(20_000);
    return page;
  };
  try {
    let page = await launch();
    await page.locator('#welcome').waitFor();
    assert.equal(await page.locator('#window-caption').innerText(), 'Reader');
    if (process.platform === 'win32') {
      await page.waitForFunction(() => navigator.windowControlsOverlay.visible);
      assert(await page.locator('.titlebar-content').evaluate(element => {
        const area = navigator.windowControlsOverlay.getTitlebarAreaRect();
        return area.width < innerWidth && element.getBoundingClientRect().right <= area.right + 1;
      }), 'the title leaves room for the system caption buttons');
    }
    // An unpackaged app must report that updates are unavailable, through the
    // actual renderer -> preload -> main command bridge, without doing network I/O.
    await setShelf(page, true);
    const blur = page.getByRole('checkbox', { name: 'Blur desktop behind Folio' });
    const paper = page.getByRole('slider', { name: 'Paper opacity' });
    const supportsAcrylic = process.platform === 'win32' && Number(release().split('.')[2]) >= 22621;
    const expectBlur = supportsAcrylic && await page.evaluate(() =>
      !matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)').matches);
    await page.waitForFunction(() => !document.getElementById('desktop-blur').disabled || !document.getElementById('blur-hint').hidden);
    assert.equal(await blur.isChecked(), expectBlur);
    assert.equal(await paper.isEnabled(), expectBlur);
    if (expectBlur) {
      await paper.press('Home');
      await paper.press('ArrowRight');
      assert.equal(await page.locator('#opacity-value').textContent(), '5%');
      await blur.uncheck();
      await page.waitForFunction(() => !document.documentElement.classList.contains('desktop-blur'));
    }
    await page.getByRole('button', { name: 'Check for updates', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#update-message')?.textContent.includes('installed Windows app'));
    assert(await page.locator('#update-banner').isVisible());
    assert(await page.locator('#update-action').isHidden());
    await page.getByRole('button', { name: 'Dismiss update message' }).click();
    await application.evaluate(({ dialog }, filename) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] });
    }, original);
    await page.getByRole('button', { name: 'Open book', exact: true }).click();
    await waitForPage(page, 1);
    assert.match(await page.locator('#text-content').textContent(), /Manor Farm/);
    assert.equal(await page.locator('#book-title').textContent(), 'Animal Farm');
    assert.equal(await page.locator('#window-caption').innerText(), 'Animal Farm');
    assert.equal(await page.title(), 'Animal Farm — Folio Reader');
    await page.locator('#shelf').waitFor({ state: 'hidden' });
    assert(await page.locator('.document-heading').isHidden());
    const readingArea = () => page.locator('#viewport').evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const titleBottom = document.querySelector('.titlebar').getBoundingClientRect().bottom;
      return { x: bounds.x, y: bounds.y, width: bounds.width, bottom: bounds.bottom, titleBottom, windowWidth: innerWidth, windowHeight: innerHeight };
    });
    let area = await readingArea();
    assert(area.titleBottom >= 30 && area.titleBottom <= 45, 'the title bar stays compact');
    assert.deepEqual([area.x, area.y, area.width, area.bottom], [0, area.titleBottom, area.windowWidth, area.windowHeight], 'the book fills the space below the title bar');
    await page.locator('#viewport').evaluate(element => { element.scrollTop = 150; });
    const readingScroll = await page.locator('#viewport').evaluate(element => element.scrollTop);
    await page.keyboard.press('Escape');
    assert(await page.locator('#shelf').isVisible());
    assert.equal(await page.locator('#main').evaluate(element => element.inert), true);
    assert.deepEqual(await readingArea(), area, 'opening the panel must not resize or reflow the book');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#text-page').getAttribute('data-page'), '1');
    await page.keyboard.press('Escape');
    await page.locator('#shelf').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#viewport').evaluate(element => element.scrollTop), readingScroll, 'closing settings preserves the reading position');
    await page.keyboard.press('Escape');
    const backdrop = await page.locator('#shelf-backdrop').boundingBox();
    await page.locator('#shelf-backdrop').click({ position: { x: backdrop.width - 8, y: 200 } });
    await page.locator('#shelf').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#main').evaluate(element => element.inert), false);

    for (const id of ['text-view', 'pdf-view', 'pin', 'import', 'remove', 'zoom-in']) {
      assert(await page.locator(`#${id}`).isHidden(), `${id} stays out of the reading page`);
    }
    assert(await page.locator('#previous').isDisabled());
    await page.locator('#next').scrollIntoViewIfNeeded();
    const layout = await page.evaluate(() => ({
      end: document.querySelector('#text-page').getBoundingClientRect().bottom,
      next: document.querySelector('#next').getBoundingClientRect().top,
    }));
    assert(layout.next >= layout.end, 'Next page follows the book content');
    if (process.env.FOLIO_TEST_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.FOLIO_TEST_SCREENSHOTS, 'folio-page-bottom.png') });
    await page.getByRole('button', { name: 'Next page', exact: true }).click();
    await waitForPage(page, 2);
    assert.equal(await page.locator('#viewport').evaluate(element => element.scrollTop), 0);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'text-page');
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      await page.keyboard.press(key);
      await waitForPage(page, 2);
    }
    await page.getByRole('button', { name: 'Previous page', exact: true }).click();
    await waitForPage(page, 1);
    await setShelf(page, true);
    const font = page.getByLabel('Book font', { exact: true });
    const families = new Set();
    for (const choice of ['sans', 'serif', 'book', 'mono']) {
      await font.selectOption(choice);
      families.add(await page.locator('#text-content').evaluate(element => getComputedStyle(element).fontFamily));
      assert.match(await page.locator('#text-content').textContent(), /Manor Farm/);
    }
    assert.equal(families.size, 4, 'each font choice changes the reading font');
    await font.press('ArrowRight');
    await waitForPage(page, 1); // Native select navigation must not turn the book page.
    await font.selectOption('serif');
    if (process.env.FOLIO_TEST_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.FOLIO_TEST_SCREENSHOTS, 'folio-reading-settings.png') });
    await setShelf(page, false);

    if (process.env.FOLIO_TEST_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.FOLIO_TEST_SCREENSHOTS, 'folio-desktop-reader.png') });
    await page.getByLabel('Page', { exact: true }).fill('7');
    await page.getByLabel('Page', { exact: true }).press('Enter');
    await waitForPage(page, 7);
    await setShelf(page, true);
    await page.getByRole('button', { name: 'PDF', exact: true }).click();
    assert(await page.getByLabel('Book font', { exact: true }).isDisabled());
    await setShelf(page, false);
    assert(await page.locator('#canvas').isVisible());
    const hasInk = await page.locator('#canvas').evaluate(canvas => {
      const bytes = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < bytes.length; i += 4) if (bytes[i + 3] && bytes[i] < 160 && bytes[i + 1] < 160 && bytes[i + 2] < 160) return true;
      return false;
    });
    assert(hasInk, 'the PDF canvas should contain the actual page');
    assert.equal(await page.locator('#canvas').evaluate(canvas => canvas.getContext('2d').getImageData(0, 0, 1, 1).data[3]), 0,
      'unpainted PDF paper lets the window background through');
    await setShelf(page, true);
    await page.getByRole('button', { name: 'Keep on top', exact: true }).click();
    await setShelf(page, false);
    await page.waitForFunction(() => document.querySelector('#pin')?.getAttribute('aria-pressed') === 'true');
    // Ozone's headless platform has no window manager and reports false here.
    // Windows CI verifies real native pinning; Linux still verifies persistence.
    if (process.platform !== 'linux') assert(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isAlwaysOnTop()));
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 25, y: 30, width: 420, height: 580 }));
    await page.waitForFunction(() => innerWidth <= 420);
    await page.waitForTimeout(300);
    await waitForPage(page, 7);
    await setShelf(page, true);
    await page.getByRole('button', { name: 'Text', exact: true }).click();
    await setShelf(page, false);
    // Exercise the real main-to-preload notification path without downloading
    // or installing an invented release. Controller tests cover installation.
    const currentUpdateState = await page.evaluate(() => window.desktopReader.getUpdateState());
    const announceUpdate = state => application.evaluate(({ BrowserWindow }, update) => {
      BrowserWindow.getAllWindows()[0].webContents.send('reader:update-state', update);
    }, { ...currentUpdateState, availableVersion: '9.9.9', ...state });
    await announceUpdate({ status: 'available' });
    await page.locator('#update-banner').waitFor();
    assert.match(await page.locator('#update-message').textContent(), /9\.9\.9/);
    assert(await page.getByRole('button', { name: 'Update and restart', exact: true }).isEnabled());
    await page.getByRole('button', { name: 'Dismiss update message' }).click();
    await announceUpdate({ status: 'available' });
    await page.locator('#update-banner').waitFor({ state: 'hidden' });
    await setShelf(page, true);
    await page.getByRole('button', { name: 'Check for updates', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#update-message')?.textContent.includes('installed Windows app'));
    assert(await page.locator('#update-banner').isVisible(), 'manual checking should reveal the result again');
    await setShelf(page, false);
    await announceUpdate({ status: 'downloading', percent: 42.4 });
    await page.waitForFunction(() => document.querySelector('#update-message')?.textContent.includes('42%'));
    assert(await page.locator('#check-updates').isDisabled());
    assert(await page.locator('#update-action').isDisabled());
    assert(await page.getByRole('button', { name: 'Dismiss update message' }).isHidden());
    await page.getByRole('button', { name: 'Previous page', exact: true }).click();
    await waitForPage(page, 6);
    await page.getByRole('button', { name: 'Next page', exact: true }).click();
    await waitForPage(page, 7);
    const updateError = 'The update could not be verified. Check for updates and try again.';
    await announceUpdate({ status: 'error', message: updateError });
    await page.getByRole('button', { name: 'Try again', exact: true }).waitFor();
    assert.equal(await page.locator('#update-message').textContent(), updateError);
    assert(await page.getByRole('button', { name: 'Try again', exact: true }).isEnabled());
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ width: 360, height: 580 }));
    await page.waitForFunction(() => innerWidth <= 360);
    await page.waitForTimeout(300);
    await waitForPage(page, 7);
    assert(await page.locator('#update-banner').evaluate(element => element.scrollWidth <= element.clientWidth), 'update banner should fit the minimum window width');
    assert(await page.locator('.page-navigation').evaluate(element => element.scrollWidth <= element.clientWidth), 'page controls should fit the minimum window width');
    await setShelf(page, true);
    assert(await page.locator('#reading-font').evaluate(element => element.getBoundingClientRect().right <= innerWidth), 'font chooser fits the minimum window width');
    await setShelf(page, false);
    if (process.env.FOLIO_TEST_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.FOLIO_TEST_SCREENSHOTS, 'folio-desktop-update-error.png') });
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#update-message')?.textContent.includes('installed Windows app'));
    await page.getByRole('button', { name: 'Dismiss update message' }).click();
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 25, y: 30, width: 420, height: 580 }));
    await page.waitForFunction(() => innerWidth <= 420 && innerWidth > 360);
    await page.waitForTimeout(300);
    await waitForPage(page, 7);
    area = await readingArea();
    assert.deepEqual([area.x, area.y, area.width, area.bottom], [0, area.titleBottom, area.windowWidth, area.windowHeight], 'the compact reader fits below the title bar');
    if (process.env.FOLIO_TEST_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.FOLIO_TEST_SCREENSHOTS, 'folio-desktop-small.png') });
    await page.locator('#next').scrollIntoViewIfNeeded();
    if (process.env.FOLIO_TEST_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.FOLIO_TEST_SCREENSHOTS, 'folio-page-bottom-small.png') });
    await page.getByLabel('Page', { exact: true }).fill('71');
    await page.getByLabel('Page', { exact: true }).press('Enter');
    await waitForPage(page, 71);
    assert(await page.locator('#next').isDisabled());
    await page.getByLabel('Page', { exact: true }).fill('7');
    await page.getByLabel('Page', { exact: true }).press('Enter');
    await waitForPage(page, 7);
    await setShelf(page, true);
    await page.locator('#zoom-in').click();
    await page.reload();
    await waitForPage(page, 7);
    assert.equal(await page.locator('#zoom-reset').textContent(), '115%');
    assert.equal(await page.locator('#text-content').evaluate(el => getComputedStyle(el).fontSize), '17.25px');
    const nativeBounds = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getNormalBounds());
    assert.equal(nativeBounds.width, 420);
    assert.equal(nativeBounds.height, 580);
    // application.close() uses the real quit path and waits for the main process.
    await application.close(); application = null;
    const saved = JSON.parse(await readFile(path.join(profile, 'library.json'), 'utf8'));
    assert.equal(saved.books[0].page, 7);
    assert.equal(saved.books[0].totalPages, 71);
    assert.equal(saved.alwaysOnTop, true);
    assert.equal(saved.readingZoom, 1.15);
    assert.equal(saved.windowBounds.width, 420);
    assert.equal(saved.windowBounds.height, 580);
    await rm(original);

    page = await launch();
    await waitForPage(page, 7);
    assert.equal(await page.locator('#zoom-reset').textContent(), '115%');
    assert.equal(await page.locator('#text-content').evaluate(el => getComputedStyle(el).fontSize), '17.25px');
    if (expectBlur) {
      assert.equal(await page.locator('#paper-opacity').inputValue(), '5');
      assert.equal(await page.locator('#desktop-blur').isChecked(), false);
    }
    assert.equal(await page.getByLabel('Page', { exact: true }).inputValue(), '7');
    assert.equal(await page.getByLabel('Book font', { exact: true }).inputValue(), 'serif');
    assert.match(await page.locator('#text-content').evaluate(element => getComputedStyle(element).fontFamily), /Georgia/);
    assert.equal(await page.locator('#book-title').textContent(), 'Animal Farm');
    assert.match(await page.locator('#save-status').textContent(), /saved/);
    assert.equal(await page.locator('#pin').getAttribute('aria-pressed'), 'true');
    const restored = await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return { bounds: window.getNormalBounds(), pinned: window.isAlwaysOnTop() };
    });
    assert.equal(restored.bounds.width, 420);
    assert.equal(restored.bounds.height, 580);
    if (process.platform !== 'linux') assert(restored.pinned);
    await page.getByRole('button', { name: 'Show bookshelf', exact: true }).click();
    assert.match(await page.locator('#books').textContent(), /Animal Farm/);
    assert.match(await page.locator('#books').textContent(), /Page 7 of 71/);
  } finally {
    if (application) await application.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('EPUB chapters, images, fonts and scroll position survive restart without running book scripts', { timeout: 120_000 }, async () => {
  const { createEpub } = await import('./fixtures/epub-fixture.mjs');
  const directory = await mkdtemp(path.join(tmpdir(), 'folio-epub-test-'));
  const profile = path.join(directory, 'profile');
  const original = path.join(directory, 'Quiet Garden.epub');
  await mkdir(profile); await writeFile(original, createEpub());
  const wrapper = path.join(directory, 'launch.cjs');
  await writeFile(wrapper, `const { app } = require('electron');\napp.setPath('userData', ${JSON.stringify(profile)});\nrequire(${JSON.stringify(path.join(desktop, 'main.cjs'))});\n`);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const args = [wrapper];
  if (process.platform === 'linux') args.unshift('--no-sandbox', '--ozone-platform=headless', '--disable-gpu');
  let application;
  const launch = async () => {
    application = await electron.launch({ executablePath: require('electron'), args, env });
    const page = await application.firstWindow(); page.setDefaultTimeout(20000); return page;
  };
  async function assertFormatting(page) {
    const style = (text, property) => page.getByText(text, { exact: true }).evaluate((el, key) => getComputedStyle(el).getPropertyValue(key), property);
    for (const text of ['Semantic italic', 'Styled italic', 'Inherited italic', 'Embedded stylesheet']) assert.equal(await style(text, 'font-style'), 'italic', text);
    for (const text of ['Semantic bold', 'Styled bold', 'Cascade paragraph']) assert.equal(await style(text, 'font-weight'), '700', text);
    assert.equal(await style('Styled small caps', 'font-variant-caps'), 'small-caps');
    for (const text of ['Semantic underline', 'Styled underline']) assert.equal(await style(text, 'text-decoration-line'), 'underline');
    for (const text of ['Semantic strike', 'Styled strike']) assert.equal(await style(text, 'text-decoration-line'), 'line-through');
    for (const prefix of ['Semantic', 'Styled']) {
      assert.equal(await style(`${prefix} superscript`, 'vertical-align'), 'super');
      assert.equal(await style(`${prefix} subscript`, 'vertical-align'), 'sub');
    }
    assert.equal(await style('Indented aligned paragraph', 'text-indent'), '30px');
    assert.equal(await style('Indented aligned paragraph', 'margin-left'), '15px');
    assert.equal(await style('Indented aligned paragraph', 'text-align'), 'center');
    assert.equal(await style('Hanging paragraph', 'text-indent'), '-15px');
    assert.equal(await style('Hanging paragraph', 'padding-left'), '15px');
    assert.equal(await style('Legacy alignment', 'text-align'), 'right');
    assert.equal(await style('Screen media rule', 'text-align'), 'right');
    assert.equal(await style('Print-only rule', 'font-style'), 'normal');
    assert.equal(await style('Inline shorthand', 'font-style'), 'italic');
    assert.equal(await style('Inline shorthand', 'font-weight'), '700');
    assert.equal(await style('Inline shorthand', 'font-variant-caps'), 'small-caps');
    assert.equal(await style('Inline shorthand', 'text-decoration-line'), 'underline line-through');
    const family = await page.locator('#text-content').evaluate(el => getComputedStyle(el).fontFamily);
    assert.equal(await style('Cascade paragraph', 'font-family'), family);
    assert.equal(await style('Inline shorthand', 'font-family'), family);
    assert.equal(await style('Styled italic', 'background-image'), 'none');
    assert.equal(await page.locator('#text-content [id], #text-content style, #text-content link').count(), 0);
    assert(await page.locator('#reader').isVisible());
  }
  try {
    let page = await launch();
    const externalRequests = [];
    page.on('request', request => { if (/^https?:/.test(request.url())) externalRequests.push(request.url()); });
    await page.locator('#welcome').waitFor();
    await application.evaluate(({ dialog }, filename) => {
      dialog.showOpenDialog = async (_window, options) => {
        if (!options.filters.some(filter => filter.extensions.includes('epub'))) throw new Error('EPUB missing from file picker');
        return { canceled: false, filePaths: [filename] };
      };
    }, original);
    await page.locator('#welcome-import').click();
    await waitForPage(page, 1);
    assert.match(await page.locator('#text-content').textContent(), /Morning in the garden/);
    assert.equal(await page.getByLabel('Chapter', { exact: true }).inputValue(), '1');
    assert(await page.getByRole('button', { name: 'Previous chapter', exact: true }).isDisabled());
    assert(await page.locator('#text-content img').evaluate(img => img.complete && img.naturalWidth > 0));
    assert.equal(await page.evaluate(() => window.epubExecuted), undefined);
    assert.equal(await page.locator('#text-content script, #text-content iframe, #text-content [onclick]').count(), 0);
    assert.deepEqual(externalRequests, []);
    await page.getByText('Read the evening chapter', { exact: true }).click();
    await waitForPage(page, 2);
    assert.match(await page.locator('#text-content').textContent(), /Evening in the garden/);
    await assertFormatting(page);
    assert(await page.locator('#viewport').evaluate(el => el.scrollTop > 0));
    await page.keyboard.press('Escape');
    assert(await page.locator('#view-settings').isHidden());
    for (const font of ['sans', 'serif', 'mono', 'book']) {
      await page.getByLabel('Book font', { exact: true }).selectOption(font);
      await assertFormatting(page);
    }
    assert.deepEqual(externalRequests, [], 'book CSS cannot fetch remote styles, images or fonts');
    await page.keyboard.press('Escape');
    await page.locator('#viewport').evaluate(async el => {
      const scrolled = new Promise(resolve => el.addEventListener('scroll', resolve, { once: true }));
      el.scrollTop = (el.scrollHeight - el.clientHeight) * .45;
      await scrolled;
    });
    await page.waitForFunction(() => document.getElementById('save-status').textContent === 'Your place is saved');
    const savedFraction = await page.evaluate(async () => (await window.desktopReader.getLibrary()).books[0].scrollProgress);
    assert(Math.abs(savedFraction - .45) < .02, 'the scrolled position is saved before closing the app');
    if (process.env.FOLIO_TEST_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.FOLIO_TEST_SCREENSHOTS, 'folio-epub-reader.png') });
    await application.close(); application = null; await rm(original);
    page = await launch();
    await waitForPage(page, 2);
    assert.equal(await page.getByLabel('Book font', { exact: true }).inputValue(), 'book');
    const restored = await page.locator('#viewport').evaluate(el => el.scrollTop / (el.scrollHeight - el.clientHeight));
    assert(Math.abs(restored - .45) < .03, 'EPUB restores the position inside the chapter');
    await assertFormatting(page);
    const persisted = await page.evaluate(async () => (await window.desktopReader.getLibrary()).books[0].scrollProgress);
    assert(Math.abs(persisted - .45) < .03, 'startup layout does not overwrite the saved place');
    assert(await page.getByRole('button', { name: 'Next chapter', exact: true }).isDisabled());
    await page.getByRole('button', { name: 'Previous chapter', exact: true }).click();
    await waitForPage(page, 1);
    assert.match(await page.locator('#text-content').textContent(), /Morning in the garden/);
    await page.getByRole('button', { name: 'Next chapter', exact: true }).click();
    await waitForPage(page, 2);
    assert.equal(await page.locator('#viewport').evaluate(el => el.scrollTop), 0);
    const protectedFile = path.join(directory, 'Protected.epub');
    await writeFile(protectedFile, createEpub({ 'META-INF/encryption.xml': new TextEncoder().encode('<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></EncryptedData></encryption>') }));
    await application.evaluate(({ dialog }, filename) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] });
    }, protectedFile);
    await page.keyboard.press('Control+o');
    await page.waitForFunction(() => document.querySelector('#loading').textContent.includes('DRM-free'));
    assert(await page.locator('#text-page').isHidden());
    await page.keyboard.press('Escape');
    await page.locator('.book-open').filter({ hasText: 'Quiet Garden' }).click();
    await waitForPage(page, 2);
    assert.match(await page.locator('#text-content').textContent(), /Evening in the garden/);
  } finally {
    if (application) await application.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
