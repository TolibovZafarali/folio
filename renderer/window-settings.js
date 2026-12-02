export function wireWindowSettings(api, notify) {
  const blur = document.getElementById('desktop-blur');
  const opacity = document.getElementById('paper-opacity');
  const output = document.getElementById('opacity-value');
  const hint = document.getElementById('blur-hint');
  const root = document.documentElement;
  const reduced = matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)');
  const storageKey = 'folio.windowAppearance';
  let wantsBlur = true;

  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    wantsBlur = saved?.blur !== false;
    if (Number.isInteger(saved?.paperOpacity) && saved.paperOpacity >= 0 && saved.paperOpacity <= 100) {
      opacity.value = saved.paperOpacity;
    }
  } catch { /* Use the default appearance if preferences are unavailable. */ }

  function save() {
    try { localStorage.setItem(storageKey, JSON.stringify({ blur: wantsBlur, paperOpacity: opacity.valueAsNumber })); }
    catch { notify('The window background will be used for this session, but could not be saved.'); }
  }

  function previewOpacity() {
    const percent = `${opacity.value}%`;
    root.style.setProperty('--paper-opacity', percent);
    opacity.setAttribute('aria-valuetext', percent);
    output.value = percent;
  }

  async function applyBlur() {
    blur.disabled = true;
    let unavailable = '';
    try {
      const { supported } = await api.setDesktopBlur(wantsBlur && !reduced.matches);
      if (!supported) unavailable = 'Desktop blur requires Windows 11 22H2 or later.';
      else if (reduced.matches) unavailable = 'Your system transparency or contrast settings require a solid background.';
    } catch { unavailable = 'Desktop blur is unavailable on this window.'; }
    blur.disabled = Boolean(unavailable);
    blur.checked = wantsBlur && !unavailable;
    opacity.disabled = !blur.checked;
    hint.textContent = unavailable;
    hint.hidden = !unavailable;
    root.classList.toggle('desktop-blur', blur.checked);
  }

  blur.onchange = () => { wantsBlur = blur.checked; save(); applyBlur(); };
  opacity.oninput = previewOpacity;
  opacity.onchange = save;
  reduced.addEventListener('change', applyBlur);
  document.getElementById('window-menu').onclick = () => {
    api.showWindowMenu().catch(() => notify('Couldn’t open the window controls.'));
  };
  previewOpacity();
  return applyBlur();
}
