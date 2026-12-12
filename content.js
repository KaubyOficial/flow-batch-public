// Runner: lives in the Flow tab. Reads the run from chrome.storage.local ("fbRun"),
// submits prompts one by one, watches the result batches and downloads the files.
// The run survives a page reload: on load, a run marked "running" resumes by itself.
(() => {
  if (window.__fbRunnerLoaded) return;
  window.__fbRunnerLoaded = true;

  const S = FB_SEL;
  const STOP = 'FB_STOPPED';

  // ---------- small helpers ----------
  // Waiting that keeps its pace while the Flow tab is minimized or in the background.
  // Chrome slows timers in a hidden tab (at least 1 s each; after 5 minutes hidden, about one
  // per minute), which made a run crawl: typing alone waits ~100 times per prompt. While the
  // page is hidden, the wait is timed by the extension's background (its timers are not
  // slowed) in pieces of at most 20 s; each piece also keeps the background awake.
  const localSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function sleep(ms) {
    const end = Date.now() + ms;
    for (let left = ms; left > 0; left = end - Date.now()) {
      if (document.visibilityState === 'visible') return localSleep(left);
      const piece = Math.min(left, 20000);
      const result = await chrome.runtime.sendMessage({ type: 'fb-sleep', ms: piece }).catch(() => null);
      if (!result?.ok) await localSleep(Math.min(left, 1000)); // background unreachable: plain timer
    }
  }
  const between = (min, max) => min + Math.random() * (max - min);

  // Pauses that are never the same twice: around `ms`, usually a bit shorter or longer,
  // now and then clearly longer (log-normal, median 1, kept between 0.55× and 2.6×).
  function humanFactor() {
    const u = 1 - Math.random();
    const v = Math.random();
    const gaussian = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    return Math.min(2.6, Math.max(0.55, Math.exp(0.35 * gaussian)));
  }
  const pause = (ms) => sleep(ms * humanFactor());
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const isVisible = (el) => !!el && el.isConnected && el.getBoundingClientRect().width > 0;
  const textLines = (el) => (el?.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const stripEmoji = (s) => (s || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();

  let run = null;
  let stopRequested = false;
  let loopActive = false;
  let nextSubmitAt = 0;
  let expectedTrigger = '';

  function checkStop() {
    if (stopRequested) throw new Error(STOP);
  }

  async function waitFor(fn, timeoutMs, intervalMs = 250) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      checkStop();
      const value = fn();
      if (value) return value;
      await sleep(intervalMs * between(0.7, 1.3));
    }
    return null;
  }

  function send(message) {
    return chrome.runtime.sendMessage(message).catch((error) => ({ ok: false, error: String(error) }));
  }

  // ---------- run state ----------
  async function loadRun() {
    run = (await chrome.storage.local.get('fbRun')).fbRun || null;
  }

  let saveChain = Promise.resolve();
  function saveRun() {
    const snapshot = run;
    saveChain = saveChain.then(() => chrome.storage.local.set({ fbRun: snapshot })).catch(() => {});
    return saveChain;
  }

  function log(message, level = 'info') {
    const line = { t: Date.now(), level, message };
    console[level === 'error' ? 'error' : 'log']('[Flow Batch]', message);
    if (!run) return;
    run.log = [...(run.log || []), line].slice(-400);
    saveRun();
  }

  async function getImage(id) {
    if (!id) return null;
    const { fbImages = {} } = await chrome.storage.local.get('fbImages');
    return fbImages[id] ? { id, ...fbImages[id] } : null;
  }

  async function assetCache() {
    return (await chrome.storage.local.get('fbAssetCache')).fbAssetCache || {};
  }

  async function rememberAsset(imageId, title) {
    const cache = await assetCache();
    cache[imageId] = title;
    await chrome.storage.local.set({ fbAssetCache: cache });
  }

  // ---------- trusted key presses (via background + debugger) ----------
  // Flow only sends a prompt on a trusted Enter. The background attaches the debugger for the
  // key press alone and detaches right after, so it is never attached while the run waits,
  // types, uploads or downloads. No mouse is used anywhere.
  async function trustedKey(key, times = 1) {
    const result = await send({ type: 'fb-key', key, times });
    if (!result?.ok) throw new Error(`Key press failed (${key}): ${result?.error || 'no answer'}`);
  }

  // Put the keyboard focus on `el`; a trusted key then lands on it.
  async function focusOn(el, label) {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.focus();
    await pause(180);
    if (document.activeElement !== el && !el.contains(document.activeElement)) {
      throw new Error(`Could not put the keyboard focus on "${label}".`);
    }
  }

  // Click by script first; only if Flow ignores it, focus the element and press a real Enter.
  async function clickOrEnter(el, label, happened, timeoutMs) {
    if (!isVisible(el)) throw new Error(`Not visible: ${label}`);
    el.click();
    if (await waitFor(happened, timeoutMs, 300)) return;
    if (!isVisible(el)) throw new Error(`"${label}" did not respond.`);
    await focusOn(el, label);
    await trustedKey('Enter');
    if (!(await waitFor(happened, timeoutMs, 300))) throw new Error(`"${label}" did not respond.`);
  }

  // Pointer over a result tile (makes Flow show its menu button and load the video).
  async function scriptHover(el) {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    await pause(150);
    const r = el.getBoundingClientRect();
    const x = r.left + r.width * between(0.35, 0.65);
    const y = r.top + r.height * between(0.35, 0.65);
    const target = document.elementFromPoint(x, y) || el;
    const base = { bubbles: true, composed: true, clientX: x, clientY: y, view: window };
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) {
      const event = type.startsWith('pointer')
        ? new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true })
        : new MouseEvent(type, base);
      target.dispatchEvent(event);
    }
    await pause(350);
  }

  // ---------- page pieces ----------
  const promptBox = () => $(S.promptBox);
  const trigger = () => $(S.settingsTrigger);

  function composer() {
    let el = promptBox();
    while (el && el !== document.body) {
      if (el.querySelector(S.settingsTrigger) && el.querySelector(S.generateButton)) return el;
      el = el.parentElement;
    }
    return null;
  }

  const panes = () => $$(S.overlayPane).filter(isVisible);
  const settingsPane = () => panes().filter((p) => p.querySelector(S.radio)).pop() || null;
  const pickerPane = () => panes().filter((p) => p.querySelector(S.pickerUploadButton)).pop() || null;

  function buttonWithIcon(root, icon) {
    return $$('button', root).find((b) => isVisible(b) && textLines(b)[0] === icon) || null;
  }

  function lastSnackbarText() {
    const bars = $$(S.snackbar).filter(isVisible);
    return bars.length ? textLines(bars[bars.length - 1]).join(' ') : '';
  }

  async function dismissDialogs() {
    for (const dialog of $$(S.dialog).filter(isVisible)) {
      if (dialog.querySelector(S.pickerUploadButton)) continue;
      const buttons = $$('button', dialog).filter((b) => isVisible(b) && !b.disabled && textLines(b).length);
      const target = buttons[buttons.length - 1];
      if (target) {
        log(`Closing Flow popup: "${textLines(dialog)[0] || ''}"`);
        target.click();
        await pause(800);
      }
    }
  }

  // ---------- project ----------
  async function ensureProject() {
    if (promptBox()) return;
    if (!location.pathname.startsWith('/project/')) {
      await dismissDialogs();
      const button = await waitFor(() => $(S.newProjectButton), 15000);
      if (!button) throw new Error('Could not find the "New project" button on the Flow home page.');
      log('Creating a new Flow project');
      await clickOrEnter(button, 'New project', () => promptBox() || location.pathname.startsWith('/project/'), 10000);
    }
    const box = await waitFor(() => promptBox(), 30000, 500);
    if (!box) throw new Error('The Flow prompt box did not appear.');
    await pause(1500);
    await dismissDialogs();
  }

  // ---------- view menu (⚙ at the top right) ----------
  // Once per page load, before the first prompt: batch view, smallest tiles,
  // no sound when the pointer passes over a video, videos keep their audio, tile details shown,
  // prompt cleared after sending. Flow remembers these itself; later runs only check them.
  let viewPrepared = false;

  const viewMenu = () => $$(S.view.panel).filter(isVisible).find((p) => p.querySelector(S.view.toggleRow)) || null;

  async function closeViewMenu() {
    if (!viewMenu()) return;
    const backdrop = $('.cdk-overlay-backdrop');
    if (backdrop) backdrop.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => !viewMenu(), 3000);
    await pause(300);
  }

  async function prepareView() {
    if (viewPrepared) return;
    // The project's top bar can render seconds after the prompt box (seen right
    // after the reload of a retry): look for the ⚙ for a while before giving up.
    const opener = await waitFor(
      () => $$('button').find((b) => isVisible(b) && textLines(b)[0] === S.view.menuIcon),
      20000,
      500,
    );
    if (!opener) throw new Error('The Flow view menu (⚙ at the top right) was not found.');
    opener.click();
    if (!(await waitFor(() => viewMenu(), 4000))) throw new Error('The Flow view menu did not open.');
    await pause(400);
    const changed = [];

    const choose = async (radio, label) => {
      if (!radio) throw new Error(`Option not found in the Flow view menu: ${label}`);
      if (radio.getAttribute('aria-checked') === 'true') return;
      radio.click();
      await pause(500);
      changed.push(label);
    };
    const groups = () => $$(S.view.toggleGroup, viewMenu() || document);
    await choose($$(S.radio, groups()[0]).find((r) => textLines(r)[0] === S.view.batchIcon), 'batch view');
    await choose($$(S.radio, groups()[1] || document.createElement('div'))[0], 'small tiles');

    for (const [icon, wanted, label] of S.view.switches) {
      const row = $$(S.view.toggleRow, viewMenu() || document).find((r) => textLines($('mat-icon', r))[0] === icon);
      const toggle = row && $(S.view.switch, row);
      if (!toggle) {
        log(`Switch not found in the Flow view menu, left as it is: ${label}`, 'warn');
        continue;
      }
      if ((toggle.getAttribute('aria-checked') === 'true') === wanted) continue;
      toggle.click();
      await pause(450);
      if ((toggle.getAttribute('aria-checked') === 'true') !== wanted) throw new Error(`The Flow switch "${label}" did not change.`);
      changed.push(`${label} ${wanted ? 'on' : 'off'}`);
    }
    await closeViewMenu();
    viewPrepared = true;
    log(changed.length ? `Flow view set: ${changed.join(', ')}` : 'Flow view already as needed');
  }

  // ---------- settings ----------
  async function openSettings() {
    if (settingsPane()) return settingsPane();
    trigger().click();
    const pane = await waitFor(() => settingsPane(), 5000);
    if (!pane) throw new Error('The Flow settings panel did not open.');
    return pane;
  }

  async function closeSettings() {
    if (!settingsPane()) return;
    trigger().click();
    await waitFor(() => !settingsPane(), 3000);
  }

  function findRadio(token) {
    const pane = settingsPane();
    if (!pane) return null;
    return (
      $$(S.radio, pane).find((r) => {
        const lines = textLines(r);
        return lines[0] === token || lines[lines.length - 1] === token;
      }) || null
    );
  }

  async function pickRadio(token, label, required = true) {
    const radio = findRadio(token);
    if (!radio) {
      if (required) throw new Error(`Option not found in Flow settings: ${label}`);
      log(`Option not available in Flow settings, skipped: ${label}`, 'warn');
      return;
    }
    if (radio.getAttribute('aria-checked') !== 'true') {
      radio.click();
      await pause(450);
    }
  }

  // Entries of a menu opened from the settings popover (its own overlay, outside the popover).
  function openMenuItems() {
    const pane = settingsPane();
    const list = $$(S.menuItem).filter((i) => isVisible(i) && !(pane && pane.contains(i)));
    return list.length ? list : null;
  }

  // Closes a menu left open without a choice. Angular menus listen for Escape on the menu itself
  // (measured: Escape sent to the document leaves it open).
  async function closeOpenMenu() {
    for (const menu of $$('[role="menu"]').filter(isVisible)) {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    }
    await waitFor(() => !openMenuItems(), 1500);
    await pause(250);
  }

  // The model dropdown is the popover's menu button that is not the aspect-ratio menu. Until
  // it was the only dropdown; then Flow put the aspect menu first, the old "first
  // dropdown" opened the aspect list, and every run stopped with "The model list did not open".
  function modelDropdown(pane) {
    const candidates = $$('button', pane).filter((b) => isVisible(b) && !b.matches(S.aspectMenuTrigger));
    return (
      candidates.find((b) => b.matches(S.menuTrigger) && textLines(b).includes(S.icon.dropdown)) ||
      candidates.find((b) => textLines(b).includes(S.icon.dropdown)) ||
      null
    );
  }

  async function pickModel(name) {
    if (!name) return;
    const dropdown = modelDropdown(settingsPane());
    if (!dropdown) throw new Error('Model dropdown not found in Flow settings.');
    if (stripEmoji(textLines(dropdown)[0]) === name) return;
    dropdown.click();
    const items = await waitFor(openMenuItems, 4000);
    if (!items) throw new Error('The model list did not open.');
    const item = items.find((i) => stripEmoji(textLines(i)[0]) === name);
    if (!item) {
      const available = items.map((i) => stripEmoji(textLines(i)[0])).join(', ');
      await closeOpenMenu();
      throw new Error(`Model "${name}" not offered by Flow. Available: ${available}`);
    }
    item.click();
    await pause(600);
    const now = modelDropdown(settingsPane());
    if (now && stripEmoji(textLines(now)[0]) !== name) throw new Error(`Flow kept the model "${stripEmoji(textLines(now)[0])}" instead of "${name}".`);
  }

  // Video mode shows the aspect ratios as radios; image mode (in newer Flow versions) as a dropdown whose
  // entries read "16:9 | Widescreen".
  async function pickAspect(aspect) {
    if (findRadio(aspect)) return pickRadio(aspect, `aspect ${aspect}`);
    const button = $(S.aspectMenuTrigger, settingsPane() || document);
    if (!button) throw new Error(`Option not found in Flow settings: aspect ${aspect}`);
    if (textLines(button)[0] === aspect) return;
    button.click();
    const items = await waitFor(openMenuItems, 4000);
    if (!items) throw new Error('The aspect ratio list did not open.');
    const item = items.find((i) => textLines(i)[0] === aspect);
    if (!item) {
      const available = items.map((i) => textLines(i)[0]).join(', ');
      await closeOpenMenu();
      throw new Error(`Aspect ${aspect} not offered by Flow. Available: ${available}`);
    }
    item.click();
    await pause(500);
    const now = $(S.aspectMenuTrigger, settingsPane() || document);
    if (now && textLines(now)[0] !== aspect) throw new Error(`Flow kept the aspect ${textLines(now)[0]} instead of ${aspect}.`);
  }

  async function setDuration(seconds) {
    const pane = settingsPane();
    const slider = pane && $(S.rangeInput, pane);
    if (!slider) {
      log('This model has no duration slider; Flow default kept.', 'warn');
      return;
    }
    const min = Number(slider.min || 0);
    const max = Number(slider.max || 12);
    const position = Math.max(min, Math.min(max, seconds - S.durationMinSeconds));
    // What Flow took is what its button shows ("Vídeo · 720p · 8s"), not the input's value: a value
    // set by script moves the input but Flow may ignore it (measured: input at 6 s, Flow 8 s).
    const shownSeconds = () => Number((trigger().innerText.match(/(\d+)\s*s\b/) || [])[1]) || null;
    const wantedSeconds = position + S.durationMinSeconds;
    if ((shownSeconds() ?? Number(slider.value) + S.durationMinSeconds) === wantedSeconds) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(slider, String(position));
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    await pause(400);
    let shown = shownSeconds();
    if (shown !== wantedSeconds && shown !== null) {
      // Fallback: put the input back where Flow is, then move it with real arrow keys, one step per position.
      setter.call(slider, String(shown - S.durationMinSeconds));
      const steps = wantedSeconds - shown;
      await focusOn(slider, 'duration slider');
      await trustedKey(steps > 0 ? 'ArrowRight' : 'ArrowLeft', Math.abs(steps));
      await pause(400);
      shown = shownSeconds();
    }
    if (shown !== null && shown !== wantedSeconds) log(`Duration stayed at ${shown}s (wanted ${wantedSeconds}s).`, 'warn');
  }

  async function configure(settings) {
    log('Applying settings in Flow');
    await openSettings();
    const isVideo = settings.mode !== 'image';
    await pickRadio(isVideo ? S.icon.video : S.icon.image, isVideo ? 'Video' : 'Image');
    await pause(500);
    if (isVideo) {
      await pickRadio(settings.mode === 'video-frames' ? S.icon.frames : S.icon.elements, settings.mode === 'video-frames' ? 'Frames' : 'Elements');
      await pickModel(settings.videoModel);
      await pickAspect(settings.aspect);
      await pickRadio(settings.resolution, `resolution ${settings.resolution}`, false);
      await setDuration(Number(settings.duration));
    } else {
      await pickModel(settings.imageModel);
      await pickAspect(settings.aspect);
    }
    await pickRadio(`x${settings.count}`, `x${settings.count} outputs`);
    await closeSettings();
    await pause(400);

    const agent = $(S.agentChip);
    if (agent && agent.getAttribute('aria-pressed') === 'true') {
      agent.click();
      await pause(400);
    }

    expectedTrigger = norm(trigger().innerText);
    if (!expectedTrigger.includes(`x${settings.count}`)) {
      log(`Settings check: Flow shows "${trigger().innerText.replace(/\n/g, ' ')}"`, 'warn');
    } else {
      log(`Flow settings: ${trigger().innerText.replace(/\n/g, ' · ')}`);
    }
  }

  // ---------- composer ----------
  async function clearComposer() {
    const root = composer();
    if (!root) return;
    const clearButton = buttonWithIcon(root, S.icon.clearPrompt);
    if (clearButton) {
      clearButton.click();
      await pause(500);
    }
    for (let guard = 0; guard < 6; guard++) {
      const remove = $$('button, mat-icon', composer())
        .filter(isVisible)
        .find((el) => textLines(el)[0] === S.icon.removeChip);
      if (!remove) break;
      (remove.closest('button') || remove).click();
      await pause(400);
    }
    const box = promptBox();
    if (box && norm(box.innerText)) {
      box.focus();
      document.execCommand('selectAll');
      document.execCommand('delete');
      await pause(200);
    }
  }

  // Types the prompt a few letters at a time, at an uneven speed, with short stops after
  // some words, the way a person types. Each piece goes in through the browser's own editing
  // command, so the page receives normal (trusted) input events.
  async function typeLikeAPerson(text) {
    let i = 0;
    while (i < text.length) {
      checkStop();
      const piece = text.slice(i, i + 1 + Math.floor(Math.random() * 4));
      i += piece.length;
      document.execCommand('insertText', false, piece);
      let wait = between(30, 85) * piece.length;
      if (/[\s,.;:!?]$/.test(piece) && Math.random() < 0.12) wait += between(250, 900);
      await sleep(wait);
    }
  }

  async function fillPrompt(text) {
    const box = promptBox();
    if (!box) throw new Error('Prompt box not found.');
    box.focus();
    const selection = getSelection();
    selection.selectAllChildren(box);
    selection.collapseToEnd();
    await pause(500);
    await typeLikeAPerson(text);
    await pause(400);
    const typed = norm(box.innerText);
    if (!typed.startsWith(norm(text).slice(0, 40))) throw new Error('The prompt did not go into the Flow prompt box.');
  }

  const chipCount = () => $$(S.filledChip, composer() || document).filter(isVisible).length;

  // Flow serves every uploaded file at flow-content.google/image/<id>?Expires=…; the path is
  // stable, the query is not, so the path is what we remember.
  function assetKey(src) {
    try {
      return src ? new URL(src, location.href).pathname : '';
    } catch {
      return '';
    }
  }
  const isUploaded = (key) => /^\/image\/[\w-]+$/.test(key);

  // The media library gives its items no id, and their picture address changes after a reload,
  // so each upload gets a name of its own (picture name + 8 characters of its content hash)
  // and is found again in the library by that name.
  function uploadName(image) {
    const dot = image.name.lastIndexOf('.');
    const stem = dot > 0 ? image.name.slice(0, dot) : image.name;
    const ext = dot > 0 ? image.name.slice(dot) : '';
    return `${stem}-${String(image.id).slice(0, 8)}${ext}`;
  }
  const assetTitle = (item) => ($(S.pickerAssetTitle, item)?.innerText || '').trim();
  const chipKeys = () =>
    $$(S.filledChip, composer() || document)
      .filter(isVisible)
      .map((chip) => assetKey($('img', chip)?.getAttribute('src') || ''));

  function fileOf(image) {
    const binary = atob(image.dataUrl.split(',')[1] || '');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], uploadName(image), { type: image.type });
  }

  // Uploads by dropping the file on Flow's own drop zone, the same as dragging it in from the
  // desktop. A dropped image becomes a reference ("Elementos") in image/text-video mode and
  // the START frame in frames mode; a second drop replaces the start frame.
  async function dropImage(image) {
    const before = new Set(chipKeys());
    const transfer = new DataTransfer();
    transfer.items.add(fileOf(image));
    const area = $(S.dropArea) || document.elementFromPoint(innerWidth / 2, innerHeight / 3) || document.body;
    const init = { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer };
    const enterAt = { ...init, clientX: innerWidth / 2, clientY: innerHeight / 3 };
    area.dispatchEvent(new DragEvent('dragenter', enterAt));
    area.dispatchEvent(new DragEvent('dragover', enterAt));
    const slot = await waitFor(() => $(S.dropSlot), 4000, 100);
    if (!slot) {
      area.dispatchEvent(new DragEvent('dragleave', init));
      throw new Error('Flow did not show its drop zone (upload method changed?).');
    }
    await pause(300);
    const r = slot.getBoundingClientRect();
    const at = { ...init, clientX: r.left + r.width * between(0.3, 0.7), clientY: r.top + r.height * between(0.3, 0.7) };
    for (const type of ['dragenter', 'dragover', 'drop']) slot.dispatchEvent(new DragEvent(type, at));
    log(`Uploading ${image.name}`);
    const key = await waitFor(() => chipKeys().find((k) => isUploaded(k) && !before.has(k)) || null, 120000, 600);
    if (!key) throw new Error(`Upload of ${image.name} did not finish in 2 minutes.`);
    await rememberAsset(image.id, uploadName(image));
    await pause(400);
    return key;
  }

  async function removeChip(key) {
    const chip = $$(S.filledChip, composer() || document).find((c) => assetKey($('img', c)?.getAttribute('src') || '') === key);
    const remove = chip && $$('button, mat-icon', chip).find((el) => textLines(el)[0] === S.icon.removeChip);
    if (!remove) throw new Error('Could not take the temporary image off the prompt.');
    (remove.closest('button') || remove).click();
    if (!(await waitFor(() => !chipKeys().includes(key), 5000))) throw new Error('The temporary image stayed on the prompt.');
    await pause(400);
  }

  // Attaches an already uploaded file from Flow's media library. Returns false when the
  // library does not show it (deleted, or not loaded), leaving the picker closed.
  async function attachFromLibrary(title, slot, name) {
    const before = chipCount();
    let opener;
    if (slot === 'ingredient') {
      opener = $(S.addMenuTrigger, composer());
    } else {
      const empty = $$(S.frameSlotEmpty, composer()).filter(isVisible);
      opener = slot === 'start' ? (empty.length === 2 ? empty[0] : null) : empty[empty.length - 1];
    }
    if (!opener) throw new Error(`No place to attach the image (${slot}).`);
    opener.click();
    const picker = await waitFor(() => pickerPane(), 6000);
    if (!picker) throw new Error('The Flow media picker did not open.');
    const item = await waitFor(() => $$(S.pickerAssetItem, pickerPane() || picker).find((i) => assetTitle(i) === title) || null, 5000);
    if (!item) {
      $(S.pickerCloseButton, pickerPane() || document)?.click();
      await waitFor(() => !pickerPane(), 3000);
      await pause(300);
      return false;
    }
    log(`Reusing already uploaded ${name}`);
    await pause(400);
    item.click();
    await waitFor(() => item.classList.contains(S.pickerAssetActive), 3000);
    const confirm = await waitFor(() => {
      const button = $(S.pickerConfirmButton, pickerPane() || document);
      return isVisible(button) && !button.disabled ? button : null;
    }, 5000);
    if (!confirm) throw new Error('The "add to prompt" button did not appear in the media picker.');
    await pause(250);
    confirm.click();
    const ok = await waitFor(() => !pickerPane() && chipCount() > before, 8000);
    if (!ok) throw new Error(`The image ${name} was not attached to the prompt.`);
    await pause(400);
    return true;
  }

  // Reference image or start frame: reuse it from the library when it was uploaded before,
  // otherwise drop it in.
  async function attachImage(image, slot) {
    const known = (await assetCache())[image.id] === uploadName(image);
    if (known && (await attachFromLibrary(uploadName(image), slot, image.name))) return;
    await dropImage(image);
  }

  // A drop always lands on the start frame, so an end frame that was never uploaded goes in
  // through the start slot first, comes off again, and is then picked from the library.
  // Call this before the start frame is attached.
  async function uploadEndFrame(image) {
    if ((await assetCache())[image.id] === uploadName(image)) return;
    const key = await dropImage(image);
    await removeChip(key);
  }

  async function attachEndFrame(image) {
    const known = (await assetCache())[image.id] === uploadName(image);
    if (known && (await attachFromLibrary(uploadName(image), 'end', image.name))) return;
    // Remembered but no longer in the library: forget it, so the retry uploads it again.
    const cache = await assetCache();
    delete cache[image.id];
    await chrome.storage.local.set({ fbAssetCache: cache });
    throw new Error(`The end frame ${image.name} is not in the Flow library any more; it will be uploaded again.`);
  }

  // ---------- result batches ----------
  function batchPrompt(batch) {
    return textLines($(S.batchInfo, batch) || batch).map(norm);
  }

  function batchesFor(prompt) {
    const key = norm(prompt);
    return $$(S.batch).filter((b) => batchPrompt(b).includes(key));
  }

  // Newest batches are on top, so ours is the one that was added after the
  // `sameBefore` batches with the same prompt text that already existed.
  function batchOf(job) {
    const same = batchesFor(job.prompt);
    const index = same.length - 1 - job.sameBefore;
    return index >= 0 ? same[index] : null;
  }

  function batchState(batch) {
    const tiles = $$(S.tile, batch);
    const state = { tiles, pending: 0, done: [], failed: 0, failedTiles: [], percent: '' };
    for (const tile of tiles) {
      if ($(S.pendingTile, tile)) {
        state.pending++;
        const pct = $(S.loadingPercent, tile);
        if (pct) state.percent = pct.innerText.trim();
      } else if ($(`${S.imageTile} img[src]`, tile) || $(S.videoTile, tile)) {
        state.done.push(tile);
      } else {
        state.failed++;
        state.failedTiles.push(tile);
      }
    }
    return state;
  }

  // What Flow wrote on a failed tile, e.g. "Falha · Notamos uma atividade incomum…"
  // (icon names such as "warning" or "refresh" left out).
  function failureText(state) {
    const lines = textLines(state.failedTiles[0]).filter((l) => !/^[a-z0-9_]+$/.test(l));
    return lines.join(' · ').slice(0, 140) || 'no output';
  }

  // ---------- downloads ----------
  function slug(text) {
    return (
      (text || '')
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'prompt'
    );
  }

  function fileBase(job, k) {
    const folder = run.settings.folder ? `${run.settings.folder}/` : '';
    const number = String(job.i + 1).padStart(3, '0');
    return `${folder}${number}_${slug(job.prompt)}_${k + 1}`;
  }

  async function videoUrlOf(tile) {
    await scriptHover(tile);
    return waitFor(() => {
      const v = $(`${S.videoTile} video`, tile);
      const src = v && (v.currentSrc || v.src || $('source', v)?.src);
      return src ? src : null;
    }, 8000);
  }

  // A file only counts once Chrome has really saved it (download created AND complete).
  // Seen when Chrome blocks Flow's automatic downloads: prompts were reported
  // "done · 1 file(s)" while no download was ever created; Flow's own toast still said "baixada".
  const DOWNLOAD_START_MS = { upscaledImage: 120000, upscaledVideo: 300000, plain: 45000 };
  const DOWNLOAD_FINISH_MS = 5 * 60 * 1000;
  let menuStalled = false; // a Flow menu download did not start on this page: go direct until Chrome allows it

  function downloadError(code, message) {
    const error = new Error(message);
    error.download = code;
    return error;
  }

  // query: { token } (a download Flow starts) or { id } (one the extension started).
  async function waitUntilSaved(query, label) {
    let startedAt = 0;
    while (true) {
      checkStop();
      const s = await send({ type: 'fb-download-status', ...query });
      const state = s?.ok ? s.state : 'lost';
      if (state === 'complete') return s;
      if (state === 'not-started') throw downloadError('not-started', `no download of ${label} started`);
      if (state === 'in_progress') {
        startedAt = startedAt || Date.now();
        if (Date.now() - startedAt > DOWNLOAD_FINISH_MS) {
          await send({ type: 'fb-download-forget', ...query, cancel: true });
          throw downloadError('stalled', `the download of ${label} did not finish in 5 minutes`);
        }
      } else if (state !== 'waiting') {
        throw downloadError(state, `the download of ${label} ${state === 'interrupted' ? 'was interrupted' : 'was lost'} (${s?.error || 'no answer from the extension'})`);
      }
      await sleep(1000);
    }
  }

  async function flowDownloadSetting() {
    const r = await send({ type: 'fb-download-setting' });
    return r?.ok ? r.setting : 'unknown';
  }

  // Said once per run, at error level, so the side panel (and the pipeline) see it.
  function noteDownloadsBlocked(setting) {
    if (run.downloadsBlockedNoted) return;
    run.downloadsBlockedNoted = true;
    log(
      `Chrome is not saving Flow's own downloads (Chrome "Automatic downloads" for flow.google.com: ${setting}). ` +
        'Allow it in chrome://settings/content/automaticDownloads. Until then the originals are downloaded directly.',
      'error',
    );
  }

  async function closeMenus() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    $('.cdk-overlay-backdrop')?.click();
    await pause(300);
  }

  async function downloadOriginal(job, tile, k) {
    const isVideo = !!$(S.videoTile, tile);
    const url = isVideo ? await videoUrlOf(tile) : $(`${S.imageTile} img`, tile)?.src;
    if (!url) {
      // No direct address (the video did not load on hover): use Flow's own download menu.
      return downloadFromMenu(job, tile, k, 'original');
    }
    const base = fileBase(job, k);
    const result = await send({ type: 'fb-download', url, base, fallbackExt: isVideo ? 'mp4' : 'png' });
    if (!result?.ok) throw new Error(result?.error || 'download refused');
    try {
      await waitUntilSaved({ id: result.id }, `the original of result ${k + 1}`);
    } catch (error) {
      throw error.download ? new Error(`Chrome did not save the file: ${error.message}.`) : error;
    }
    return base;
  }

  const isDisabled = (el) => !el || el.disabled || el.getAttribute('aria-disabled') === 'true';
  const sizeOption = (wanted) => $$(S.menuItem).find((i) => isVisible(i) && wanted.includes(textLines(i)[0])) || null;

  // Picks a size entry of an open download menu (a real Enter on the focused entry) and waits until
  // Chrome has saved the file under our name. Returns { saved } or { failure } (a download error);
  // other errors are thrown.
  async function saveWithOption(option, { wanted, base, isVideo, startMs, k }) {
    const expect = await send({ type: 'fb-expect-download', base, fallbackExt: isVideo ? 'mp4' : 'png', startMs });
    if (!expect?.ok || expect.token == null) {
      throw new Error(`Could not prepare the file name: ${expect?.error || 'no answer from the extension'}`);
    }
    let saved = false;
    try {
      await pause(350);
      await focusOn(option, `download ${wanted[0]}`);
      await trustedKey('Enter');
      await waitUntilSaved({ token: expect.token }, `the ${wanted[0]} file of result ${k + 1}`);
      saved = true;
      return { saved: true };
    } catch (error) {
      if (String(error.message) === STOP || !error.download) throw error;
      return { saved: false, failure: error };
    } finally {
      // the name is never left waiting: it could rename a download that is not this one
      if (!saved) await send({ type: 'fb-download-forget', token: expect.token });
    }
  }

  // Tile menu: ⋮ → Download → size. { missing: true } when the size is absent or disabled.
  async function saveThroughTileMenu(tile, opts) {
    await scriptHover(tile);
    const menuButton =
      $$(S.tileMenuTrigger, tile).find(isVisible) ||
      $$('button', tile).find((b) => isVisible(b) && textLines(b)[0] === S.icon.moreVert);
    if (!menuButton) throw new Error('Tile menu button not found.');
    menuButton.click();
    const downloadItem = await waitFor(
      () => $$(S.menuItem).find((i) => isVisible(i) && textLines(i)[0] === S.icon.download),
      4000,
    );
    if (!downloadItem) {
      await closeMenus();
      throw new Error('"Download" not found in the tile menu.');
    }
    await pause(300);
    downloadItem.click();
    const option = await waitFor(() => sizeOption(opts.wanted), 4000);
    if (isDisabled(option)) {
      await closeMenus();
      return { missing: true };
    }
    try {
      const result = await saveWithOption(option, opts);
      if (!result.saved) await closeMenus();
      return result;
    } catch (error) {
      await closeMenus();
      throw error;
    }
  }

  const mediaPageOpen = () => !!$(S.mediaPage) && location.pathname.includes('/edit/');
  const mediaDownloadButton = () =>
    $$(S.mediaHeaderButtons).find((b) => isVisible(b) && b.matches(S.menuTrigger) && textLines(b)[0] === S.icon.download) || null;

  // Back from the media page to the grid ("Concluir"), on the same page, so the run keeps its state.
  // Menus are closed on the menu itself: an Escape sent to the page closes the media page too
  // (measured), and a history step back from the grid would open it again.
  async function leaveMediaPage() {
    if (!mediaPageOpen()) return;
    await closeOpenMenu();
    if (mediaPageOpen()) {
      const done = $$(S.mediaDoneButton).find(isVisible);
      if (!done) throw new Error('"Concluir" not found on the Flow media page.');
      done.click();
    }
    if (!(await waitFor(() => !mediaPageOpen() && promptBox() && $(S.batch), 10000, 300))) {
      throw new Error('Could not get back from the Flow media page to the results.');
    }
    await pause(600);
  }

  // Media page: a click on the picture opens /project/<id>/edit/<mediaId>; its "Baixar mídia" menu
  // has the same sizes. Always goes back to the grid, whatever happens.
  async function saveThroughMediaPage(tile, opts) {
    const target = $(`${S.imageTile} img`, tile) || $(S.videoTile, tile);
    if (!target) return { saved: false, failure: Object.assign(new Error('the result has no picture to open'), { download: 'media-page' }) };
    try {
      target.scrollIntoView({ block: 'center', inline: 'center' });
      await pause(300);
      target.click();
      const button = await waitFor(() => (mediaPageOpen() ? mediaDownloadButton() : null), 10000, 300);
      if (!button) throw Object.assign(new Error('the media page (with "Baixar mídia") did not open'), { download: 'media-page' });
      await pause(500);
      button.click();
      const option = await waitFor(() => sizeOption(opts.wanted), 4000);
      if (isDisabled(option)) return { missing: true };
      return await saveWithOption(option, opts);
    } catch (error) {
      if (String(error.message) === STOP || !error.download) throw error;
      return { saved: false, failure: error };
    } finally {
      await leaveMediaPage();
    }
  }

  // Download through the tile menu: ⋮ → Download → size. The menus open by script; the size
  // option gets a real Enter (focused), so Flow treats it as a person's choice.
  // The file counts only when Chrome has saved it; an upscaled one that never arrives falls back
  // to the original (direct download, which Chrome's per-site block does not stop).
  async function downloadFromMenu(job, tile, k, quality) {
    const isVideo = !!$(S.videoTile, tile);
    const wanted = quality === 'upscaled' ? (isVideo ? ['1080p'] : ['2K']) : isVideo ? ['720p'] : ['1K'];
    if (quality === 'upscaled' && menuStalled) {
      if ((await flowDownloadSetting()) === 'allow') {
        menuStalled = false;
        log('Chrome now allows Flow\'s downloads; upscaled downloads are back on.');
      } else {
        log(`#${job.i + 1}: result ${k + 1}: Flow's downloads are blocked by Chrome; downloading the original instead.`, 'warn');
        return downloadOriginal(job, tile, k);
      }
    }
    const base = fileBase(job, k);
    const startMs = quality === 'upscaled' ? (isVideo ? DOWNLOAD_START_MS.upscaledVideo : DOWNLOAD_START_MS.upscaledImage) : DOWNLOAD_START_MS.plain;
    const fileOpts = { wanted, base, isVideo, startMs, k };

    let attempt = await saveThroughTileMenu(tile, fileOpts);
    // The size chosen in the tile menu downloaded nothing, while the same
    // size from the media page ("Baixar mídia") did. So when the tile menu starts no download and
    // Chrome is not the one blocking, the media page is tried before giving up on that size.
    if (!attempt.saved && !attempt.missing && attempt.failure?.download === 'not-started' && (await flowDownloadSetting()) !== 'block') {
      log(`#${job.i + 1}: result ${k + 1}: the tile menu started no download; trying the media page.`, 'warn');
      attempt = await saveThroughMediaPage(tile, fileOpts);
      if (!tile.isConnected) {
        // back from the media page Flow may have drawn the grid again
        const batch = batchOf(job);
        tile = (batch && batchState(batch).done[k]) || tile;
      }
    }
    if (attempt.missing) {
      if (quality === 'upscaled') {
        log(`Upscaled ${wanted[0]} not available for result ${k + 1}; downloading the original instead.`, 'warn');
        return downloadOriginal(job, tile, k);
      }
      throw new Error(`"${wanted[0]}" not found in the download menu.`);
    }
    if (attempt.saved) {
      menuStalled = false;
      return base;
    }
    const failure = attempt.failure;
    let message = `Chrome did not save the ${wanted[0]} file: ${failure.message}.`;
    if (failure.download === 'not-started') {
      const setting = await flowDownloadSetting();
      if (setting === 'allow') {
        message = `Chrome did not save the ${wanted[0]} file: Flow started no download in ${Math.round(startMs / 1000)} s.`;
      } else {
        message = `Chrome did not save the file (downloads blocked for flow.google.com? Chrome "Automatic downloads": ${setting}).`;
        menuStalled = true;
        noteDownloadsBlocked(setting);
      }
    }
    if (quality !== 'upscaled') throw new Error(message);
    log(`#${job.i + 1}: ${message} Downloading the original instead.`, 'warn');
    try {
      return await downloadOriginal(job, tile, k);
    } catch (error) {
      if (String(error.message) === STOP) throw error;
      throw new Error(`${message} The original did not save either: ${error.message}`);
    }
  }

  // Returns how many outputs were saved and the last reason one was not.
  async function downloadBatch(job, state) {
    const quality = run.settings.quality;
    const result = { saved: 0, failed: 0, error: '' };
    if (quality === 'none') return result;
    for (let k = 0; k < state.done.length; k++) {
      checkStop();
      try {
        // A visit to the media page can make Flow draw the grid again: then the tile is looked up anew.
        let tile = state.done[k];
        if (!tile.isConnected) {
          const batch = batchOf(job);
          tile = batch ? batchState(batch).done[k] : null;
          if (!tile) throw new Error('The result is no longer on the page.');
        }
        const base = quality === 'upscaled' ? await downloadFromMenu(job, tile, k, 'upscaled') : await downloadOriginal(job, tile, k);
        if (!job.files.includes(base)) job.files.push(base);
        result.saved++;
        await pause(700);
      } catch (error) {
        if (String(error.message) === STOP) throw error;
        result.failed++;
        result.error = error.message;
        log(`#${job.i + 1}: download ${k + 1} failed: ${error.message}`, 'warn');
      }
    }
    return result;
  }

  // Tells the person once, at the start of a run, when Chrome may block Flow's own downloads.
  // Runs on every page load (menuStalled lives in the page); each message is said once per run.
  async function checkDownloadSetting() {
    if (run.settings.quality === 'none') return;
    const setting = await flowDownloadSetting();
    if (setting === 'block') {
      menuStalled = run.settings.quality === 'upscaled';
      noteDownloadsBlocked(setting);
    } else if (setting === 'ask' && !run.downloadAskNoted) {
      run.downloadAskNoted = true;
      log(
        'Chrome "Automatic downloads" for flow.google.com is "ask": after the first file Chrome may block Flow\'s downloads ' +
          'without a trace. Set it to Allow in chrome://settings/content/automaticDownloads.',
        'warn',
      );
    }
  }

  // ---------- the loop ----------
  // Sends the prompt the way a person does: Enter in the prompt box (one trusted key press).
  async function submit(job) {
    const generate = await waitFor(() => {
      const b = $(S.generateButton);
      return b && !b.disabled ? b : null;
    }, 15000);
    if (!generate) throw new Error('The Generate button stayed disabled.');
    job.sameBefore = batchesFor(job.prompt).length;
    const box = promptBox();
    if (!box) throw new Error('Prompt box not found.');
    box.focus();
    const selection = getSelection();
    selection.selectAllChildren(box);
    selection.collapseToEnd();
    await pause(250);
    if (document.activeElement !== box && !box.contains(document.activeElement)) {
      throw new Error('Could not put the keyboard focus on the prompt box.');
    }
    await trustedKey('Enter');
    const appeared = await waitFor(() => batchesFor(job.prompt).length > job.sameBefore, 30000, 500);
    if (!appeared) {
      const toast = lastSnackbarText();
      throw new Error(toast ? `Flow said: ${toast}` : 'Flow did not start the generation (no new result appeared).');
    }
  }

  // Wait before the next prompt: inside the min–max range from the side panel, mostly in its
  // lower half, and now and then (about 1 in 12) a longer break on top, like a person looking
  // at the results.
  // Never closer than MIN_GAP_S, whatever the panel says: prompts sent ~2 s apart got Flow's
  // "unusual activity" refusal (2 of 5 in a test). After such a refusal the gaps of the
  // rest of the run are doubled.
  const MIN_GAP_S = 10;
  function nextGapMs(settings) {
    const min = Math.max(MIN_GAP_S, Number(settings.delayMin) || 0);
    const max = Math.max(min, Number(settings.delayMax) || 0);
    let seconds = min + (max - min) * Math.pow(Math.random(), 1.6);
    if (run?.unusualSeen) seconds *= 2;
    if (Math.random() < 1 / 12) {
      const extra = between(20, 75);
      seconds += extra;
      log(`Short break before the next prompt (${Math.round(seconds)} s)`);
    }
    return seconds * 1000;
  }

  // ---------- retry after a failure ----------
  // A prompt that failed goes back in the queue and, when nothing else is
  // generating, the page is reloaded first (a fresh page clears Flow's "unusual activity"
  // failures). The run survives the reload and goes on by itself. If other prompts are still
  // generating, the page is not reloaded (that would lose track of them); the prompt is just
  // sent again. Each prompt gets at most "Retries if it fails" extra attempts.
  const othersGenerating = (job) =>
    run.jobs.some((j) => j !== job && j.status === 'generating') || $$(S.pendingTile).some(isVisible);

  async function reloadPage() {
    checkStop();
    run.reloads = (run.reloads || 0) + 1;
    await saveRun();
    await pause(800);
    checkStop();
    location.reload();
    await new Promise(() => {}); // the page is going away
  }

  // Returns after marking the job; does not return when the page is reloaded.
  async function retryOrFail(job, reason) {
    const retry = job.attempts <= Number(run.settings.retries || 0);
    job.error = reason;
    job.progress = '';
    if (!retry) {
      job.status = 'failed';
      log(`#${job.i + 1}: ${reason}`, 'error');
      saveRun();
      return;
    }
    job.status = 'queued';
    if (othersGenerating(job)) {
      log(`#${job.i + 1}: ${reason} (will send it again)`, 'warn');
      saveRun();
      return;
    }
    log(`#${job.i + 1}: ${reason}. Reloading the page and trying again (attempt ${job.attempts + 1}).`, 'warn');
    await reloadPage();
  }

  // Flow's "unusual activity" refusal (no credits spent). Sending again at once only feeds it, so:
  // the whole run pauses UNUSUAL_COOLDOWN_S first, the rest of the run goes at half the pace, and a
  // prompt refused this way is sent again at most UNUSUAL_RETRIES time(s); after that it fails with
  // the reason, which the pipeline receives with the prompt's number.
  const UNUSUAL_RETRIES = 1;
  const UNUSUAL_COOLDOWN_S = [120, 240];
  async function unusualActivity(job, text) {
    job.unusual = (job.unusual || 0) + 1;
    run.unusualSeen = true;
    if (job.unusual > UNUSUAL_RETRIES) {
      job.status = 'failed';
      job.progress = '';
      job.error = `Flow refused it as "unusual activity" ${job.unusual} times (no credits spent): ${text}`;
      log(`#${job.i + 1}: ${job.error}`, 'error');
      saveRun();
      return;
    }
    const seconds = Math.round(between(...UNUSUAL_COOLDOWN_S));
    run.coolUntil = Date.now() + seconds * 1000;
    log(`#${job.i + 1}: Flow said "unusual activity"; no prompt is sent for ${seconds} s, then this one goes once more.`, 'warn');
    await saveRun();
    await retryOrFail(job, `Failed in Flow: ${text}`);
  }

  async function processJob(job) {
    job.status = 'submitting';
    job.attempts = (job.attempts || 0) + 1;
    job.error = '';
    saveRun();
    log(`#${job.i + 1}: sending "${job.prompt.slice(0, 70)}"`);
    try {
      await dismissDialogs();
      if (!trigger() || norm(trigger().innerText) !== expectedTrigger) await configure(run.settings);
      await clearComposer();
      const mode = run.settings.mode;
      if (mode === 'video-frames') {
        const start = await getImage(job.start);
        if (!start) throw new Error('This prompt has no start frame image.');
        const end = await getImage(job.end);
        if (end) await uploadEndFrame(end);
        await attachImage(start, 'start');
        if (end) await attachEndFrame(end);
      } else {
        for (const id of job.refs || []) {
          const image = await getImage(id);
          if (image) await attachImage(image, 'ingredient');
        }
      }
      await fillPrompt(job.prompt);
      await pause(1000);
      await submit(job);
      job.status = 'generating';
      job.startedAt = Date.now();
      log(`#${job.i + 1}: generating`);
    } catch (error) {
      if (String(error.message) === STOP) throw error;
      await clearComposer().catch(() => {});
      await pause(3000);
      await retryOrFail(job, error.message);
    }
    nextSubmitAt = Date.now() + nextGapMs(run.settings);
    saveRun();
  }

  async function monitor() {
    const isVideo = run.settings.mode !== 'image';
    const timeout = (isVideo ? 15 : 4) * 60 * 1000;
    for (const job of run.jobs.filter((j) => j.status === 'generating')) {
      const batch = batchOf(job);
      if (!batch) {
        if (Date.now() - job.startedAt > timeout) {
          job.status = 'failed';
          job.error = 'Result disappeared from the page (scrolled away or deleted).';
          log(`#${job.i + 1}: ${job.error}`, 'error');
        }
        continue;
      }
      const state = batchState(batch);
      if (state.pending > 0) {
        if (state.percent && job.progress !== state.percent) {
          job.progress = state.percent;
          saveRun();
        }
        if (Date.now() - job.startedAt > timeout) {
          job.status = 'failed';
          job.error = 'Took too long.';
          log(`#${job.i + 1}: took too long`, 'error');
        }
        continue;
      }
      if (!state.tiles.length) continue;
      // A tile that is neither loading nor showing a picture/video is a failure, or a result whose
      // picture has not loaded yet. It is only believed once it has stayed that way for 4 s, with
      // the batch brought on screen.
      if (state.failed) {
        if (!job.failSeenAt) {
          job.failSeenAt = Date.now();
          batch.scrollIntoView({ block: 'center' });
          continue;
        }
        if (Date.now() - job.failSeenAt < 4000) continue;
      }
      job.failSeenAt = 0;
      if (!state.done.length) {
        const text = failureText(state);
        if (S.unusualActivity.test(text)) await unusualActivity(job, text);
        else await retryOrFail(job, `Failed in Flow: ${text}`);
        continue;
      }
      if (state.failed && S.unusualActivity.test(failureText(state))) run.unusualSeen = true;
      job.status = 'downloading';
      job.progress = '';
      saveRun();
      if (state.failed) log(`#${job.i + 1}: ${state.failed} of ${state.tiles.length} outputs failed in Flow (${failureText(state)})`, 'warn');
      const saved = await downloadBatch(job, state);
      if (saved.failed && !saved.saved) {
        // generated, but no file reached the disk: the pipeline must see it as failed, with the reason
        job.status = 'failed';
        job.error = saved.error;
        log(`#${job.i + 1}: no file saved: ${saved.error}`, 'error');
      } else {
        job.status = 'done';
        job.error = saved.failed ? `${saved.failed} of ${state.done.length} file(s) not saved: ${saved.error}` : '';
        log(`#${job.i + 1}: done (${run.settings.quality === 'none' ? 'no download' : `${saved.saved} file(s) saved`})`);
      }
      saveRun();
    }
  }

  async function mainLoop() {
    if (loopActive) return;
    loopActive = true;
    stopRequested = false;
    try {
      await loadRun();
      if (!run || run.status !== 'running') return;
      for (const job of run.jobs) {
        if (job.status === 'submitting' || job.status === 'downloading') job.status = job.status === 'downloading' ? 'generating' : 'queued';
        job.failSeenAt = 0; // look again after a reload
      }
      const left = run.jobs.filter((j) => j.status === 'queued' || j.status === 'generating').length;
      log(run.reloads ? `Page reloaded; going on (${left} prompt(s) left)` : `Run started: ${run.jobs.length} prompt(s)`);
      const zoom = await send({ type: 'fb-zoom-run' });
      if (!zoom?.ok) log(`Could not zoom the page out: ${zoom?.error || 'no answer'}`, 'warn');
      await ensureProject();
      await prepareView();
      await configure(run.settings);
      await checkDownloadSetting();
      while (true) {
        checkStop();
        await monitor();
        const inFlight = run.jobs.filter((j) => j.status === 'generating').length;
        const next = run.jobs.find((j) => j.status === 'queued');
        if (!next && inFlight === 0) break;
        // run.coolUntil is stored, so a cool-down survives the page reload of a retry
        if (next && inFlight < Number(run.settings.maxInFlight || 1) && Date.now() >= Math.max(nextSubmitAt, run.coolUntil || 0)) {
          await processJob(next);
        }
        await pause(1500);
      }
      run.status = 'done';
      const done = run.jobs.filter((j) => j.status === 'done').length;
      log(`Finished: ${done} of ${run.jobs.length} prompt(s) done.`);
    } catch (error) {
      if (String(error.message) === STOP) {
        if (run) run.status = 'stopped';
        log('Stopped.');
      } else {
        if (run) run.status = 'error';
        log(`Stopped by an error: ${error.message}`, 'error');
      }
    } finally {
      await saveRun();
      loopActive = false;
    }
  }

  // ---------- wiring ----------
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message?.type === 'fb-ping') {
      reply({ ok: true, running: loopActive, inProject: !!promptBox() });
      return false;
    }
    if (message?.type === 'fb-start') {
      mainLoop();
      reply({ ok: true });
      return false;
    }
    if (message?.type === 'fb-stop') {
      stopRequested = true;
      reply({ ok: true });
      return false;
    }
    return false;
  });

  chrome.storage.onChanged.addListener((changes) => {
    const next = changes.fbRun?.newValue;
    if (next && next.status === 'stopped' && loopActive) stopRequested = true;
  });

  // Test harness only: never set in the extension (the page cannot reach this isolated world).
  if (window.__fbExposeForTest) {
    window.__fbTest = {
      configure, clearComposer, fillPrompt, attachImage, uploadEndFrame, attachEndFrame, dropImage, chipKeys,
      submit, nextGapMs, batchesFor, batchState, batchOf, composer, chipCount, dismissDialogs,
      prepareView, failureText, othersGenerating, waitUntilSaved, downloadFromMenu, downloadOriginal, downloadBatch,
      pickModel, pickAspect, modelDropdown, openMenuItems, closeOpenMenu, openSettings, closeSettings,
      saveThroughTileMenu, saveThroughMediaPage, leaveMediaPage, mediaPageOpen, mediaDownloadButton, unusualActivity,
    };
    return;
  }

  // Wake the background: when the pipeline opened Chrome on Flow, this makes the extension ask
  // for the waiting list right away.
  send({ type: 'fb-wake' });

  // Resume a run that was going on before the page reloaded.
  (async () => {
    await loadRun();
    if (run?.status === 'running') {
      await waitFor(() => document.readyState === 'complete', 20000).catch(() => {});
      await pause(2500);
      mainLoop();
    }
  })();
})();
