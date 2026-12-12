// Service worker: opens the side panel, presses real ("trusted") keys for the page runner
// and names downloaded files.
//
// Flow only accepts a trusted Enter to send a prompt (scripted clicks and scripted key events
// are ignored). An extension can only make trusted input through the
// Chrome debugger, so the debugger is attached for the single key press and detached right
// after. Everything else (typing, uploads, settings, menus) works without it.

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ---------- One trusted key press ----------

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const between = (min, max) => min + Math.random() * (max - min);

const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 },
};

// One key press at a time per tab, so two presses never fight over attach/detach.
const keyChains = new Map();

async function pressKeysNow(tabId, name, times) {
  const key = KEYS[name];
  if (!key) throw new Error(`Unknown key: ${name}`);
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (error) {
    if (!/already attached/i.test(String(error?.message || error))) throw error;
  }
  try {
    for (let i = 0; i < times; i++) {
      const { text, ...rest } = key;
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...rest, ...(text ? { text, unmodifiedText: text } : {}) });
      await wait(between(45, 120));
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', ...rest });
      if (i < times - 1) await wait(between(70, 180));
    }
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

function pressKeys(tabId, name, times = 1) {
  const previous = keyChains.get(tabId) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => pressKeysNow(tabId, name, times));
  keyChains.set(tabId, next);
  return next;
}

// ---------- Downloads with our own file names ----------

// Direct downloads: we know the URL up front.
const nameByUrl = new Map();

// Downloads Flow starts itself (tile menu → size). The runner announces each one right before it
// presses Enter on the size (fb-expect-download → token), then asks how it went
// (fb-download-status) until Chrome has saved the file. An announcement only names a download
// that STARTS inside its own window; when the window passes without one it is dropped, so it can
// never rename a later, unrelated download. A download nobody announced keeps Chrome's name.
// With Flow's downloads blocked by Chrome, no download is ever created, so a first-come queue would keep the names
// waiting and rename downloads the person makes by hand into the run's folder.
const expected = new Map(); // token -> { base, fallbackExt, at, until, downloadId }
let lastToken = 0;
const EXPECT_START_MAX_MS = 10 * 60 * 1000;
const EXPECT_GRACE_MS = 60 * 1000; // an expired, unclaimed token still answers "not-started" this long
const CLAIMED_KEEP_MS = 30 * 60 * 1000;

function pruneExpected(now = Date.now()) {
  for (const [token, e] of expected) {
    const dead = e.downloadId == null ? now > e.until + EXPECT_GRACE_MS : now - e.at > CLAIMED_KEEP_MS;
    if (dead) expected.delete(token);
  }
}

// The oldest announcement still inside its window takes this download (one at a time in practice:
// the runner downloads one file after the other).
function claimExpected(downloadId) {
  pruneExpected();
  const now = Date.now();
  let oldest = null;
  for (const e of expected.values()) {
    if (e.downloadId == null && now <= e.until && (!oldest || e.at < oldest.at)) oldest = e;
  }
  if (oldest) oldest.downloadId = downloadId;
  return oldest;
}

function expectDownload(message) {
  const base = message.base;
  if (typeof base !== 'string' || !base || /(^|\/)\.\.(\/|$)|^[\\/]|^[a-z]:/i.test(base)) {
    return { ok: false, error: 'Bad file name.' };
  }
  pruneExpected();
  const now = Date.now();
  const startMs = Math.max(5000, Math.min(EXPECT_START_MAX_MS, Number(message.startMs) || 60000));
  const token = ++lastToken;
  expected.set(token, { base, fallbackExt: message.fallbackExt, at: now, until: now + startMs, downloadId: null });
  return { ok: true, token };
}

// state: complete | in_progress | interrupted | lost
async function downloadState(id) {
  const [item] = await chrome.downloads.search({ id });
  if (!item) return { ok: true, state: 'lost', error: "the download is gone from Chrome's list" };
  if (item.state === 'complete') {
    if (item.exists === false) return { ok: true, state: 'lost', error: 'the saved file was deleted' };
    return { ok: true, state: 'complete', filename: item.filename, bytes: item.fileSize || item.bytesReceived || 0 };
  }
  if (item.state === 'interrupted') return { ok: true, state: 'interrupted', error: item.error || 'interrupted' };
  return { ok: true, state: 'in_progress', bytes: item.bytesReceived || 0 };
}

// By token (a download Flow starts) or by id (one the extension started).
// Extra states for a token: waiting (inside its window) | not-started (window passed, nothing came).
async function downloadStatus(message) {
  if (message.token != null) {
    const e = expected.get(Number(message.token));
    if (!e) return { ok: true, state: 'lost', error: 'the download announcement is gone (extension restarted?)' };
    if (e.downloadId == null) {
      if (Date.now() <= e.until) return { ok: true, state: 'waiting' };
      expected.delete(Number(message.token));
      return { ok: true, state: 'not-started' };
    }
    const s = await downloadState(e.downloadId);
    if (s.state !== 'in_progress') expected.delete(Number(message.token));
    return s;
  }
  const id = Number(message.id);
  if (!Number.isInteger(id)) return { ok: false, error: 'No download to look at.' };
  return downloadState(id);
}

// Drops an announcement (so it names nothing any more) and, if asked, cancels its download.
async function forgetDownload(message) {
  const token = message.token != null ? Number(message.token) : null;
  const e = token != null ? expected.get(token) : null;
  if (token != null) expected.delete(token);
  const id = message.id != null ? Number(message.id) : e?.downloadId;
  if (message.cancel && Number.isInteger(id)) await chrome.downloads.cancel(id).catch(() => {});
  return { ok: true };
}

// Chrome's "Automatic downloads" setting for Flow: allow | ask | block | unknown. With anything
// but "allow", Chrome may block Flow's own downloads (the 2K files) without a trace.
async function flowDownloadSetting() {
  const api = chrome.contentSettings?.automaticDownloads;
  if (!api) return 'unknown';
  try {
    const { setting } = await api.get({ primaryUrl: 'https://flow.google.com/' });
    return setting || 'unknown';
  } catch {
    return 'unknown';
  }
}

const MIME_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

function isFlowMedia(url) {
  if (!url) return false;
  if (url.startsWith('blob:https://flow.google.com') || url.startsWith('data:')) return true;
  try {
    const host = new URL(url).host;
    return (
      host === 'flow.google.com' ||
      host === 'flow-content.google' ||
      host.endsWith('.googleusercontent.com') ||
      host.endsWith('.googlevideo.com')
    );
  } catch {
    return false;
  }
}

// A data: address can come from any site, so it only counts when the download was started
// from a Flow page. Without this, a file the person saved from another site while a run was
// downloading could get one of the run's names.
function startedByFlow(item) {
  const url = item.finalUrl || item.url || '';
  if (!url.startsWith('data:')) return true;
  try {
    return new URL(item.referrer || '').host === 'flow.google.com';
  } catch {
    return false;
  }
}

function extensionFor(item, fallback) {
  const fromMime = MIME_EXT[(item.mime || '').split(';')[0].trim()];
  if (fromMime) return fromMime;
  const match = /\.([a-z0-9]{2,5})$/i.exec(item.filename || '');
  return match ? match[1].toLowerCase() : fallback;
}

function referrerIsFlow(item) {
  try {
    return new URL(item.referrer || '').host === 'flow.google.com';
  } catch {
    return false;
  }
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  let entry = nameByUrl.get(item.url) || nameByUrl.get(item.finalUrl);
  if (entry) {
    nameByUrl.delete(item.url);
    nameByUrl.delete(item.finalUrl);
  } else if (
    item.byExtensionId !== chrome.runtime.id &&
    ((isFlowMedia(item.finalUrl || item.url) && startedByFlow(item)) || referrerIsFlow(item))
  ) {
    entry = claimExpected(item.id);
  }
  if (!entry) return; // not ours: Chrome keeps its default name
  suggest({ filename: `${entry.base}.${extensionFor(item, entry.fallbackExt)}`, conflictAction: 'uniquify' });
});

async function downloadDirect(url, base, fallbackExt) {
  // Only Flow's own files, into the Downloads folder (never an absolute path or "..").
  if (!isFlowMedia(url)) return { ok: false, error: 'Not a Flow file address.' };
  if (typeof base !== 'string' || !base || /(^|\/)\.\.(\/|$)|^[\\/]|^[a-z]:/i.test(base)) {
    return { ok: false, error: 'Bad file name.' };
  }
  nameByUrl.set(url, { base, fallbackExt });
  try {
    const id = await chrome.downloads.download({ url, saveAs: false, conflictAction: 'uniquify' });
    return { ok: true, id };
  } catch (error) {
    nameByUrl.delete(url);
    return { ok: false, error: String(error?.message || error) };
  }
}

// ---------- Page zoom during a run ----------
// The Flow tab is zoomed out to 50% while a run is going, so more results fit
// on screen (Flow only keeps the part of the page near the screen loaded). When the run ends,
// the zoom the person had before (not a fixed 100%) comes back.
// Chrome keeps zoom per site, so this applies to every Flow tab.
const RUN_ZOOM = 0.5;
const sameZoom = (a, b) => Math.abs(a - b) < 0.001;

async function zoomForRun(tabId) {
  const current = await chrome.tabs.getZoom(tabId);
  if (sameZoom(current, RUN_ZOOM)) return;
  const { fbZoomBefore } = await chrome.storage.local.get('fbZoomBefore');
  if (typeof fbZoomBefore !== 'number') await chrome.storage.local.set({ fbZoomBefore: current });
  await chrome.tabs.setZoom(tabId, RUN_ZOOM);
}

async function restoreZoom() {
  const { fbZoomBefore } = await chrome.storage.local.get('fbZoomBefore');
  if (typeof fbZoomBefore !== 'number') return;
  const [tab] = await chrome.tabs.query({ url: '*://flow.google.com/*' });
  if (!tab) return; // no Flow tab open: kept, and put back when the next run ends
  await chrome.tabs.setZoom(tab.id, fbZoomBefore);
  await chrome.storage.local.remove('fbZoomBefore');
}

// The run ends (done, stopped or error) wherever that happens: page runner or side panel.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.fbRun) return;
  const before = changes.fbRun.oldValue?.status;
  const after = changes.fbRun.newValue?.status;
  if (before === 'running' && after !== 'running') restoreZoom().catch(() => {});
});

// ---------- Messages from the page runner and the side panel ----------

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const tabId = sender.tab?.id;
  const run = async () => {
    switch (message.type) {
      case 'fb-key':
        await pressKeys(tabId, message.key, Math.max(1, Math.min(20, Number(message.times) || 1)));
        return { ok: true };
      case 'fb-download':
        return downloadDirect(message.url, message.base, message.fallbackExt);
      case 'fb-zoom-run':
        await zoomForRun(tabId);
        return { ok: true };
      case 'fb-sleep':
        // Timed here because the hidden Flow tab's own timers are slowed by Chrome.
        await wait(Math.max(0, Math.min(20000, Number(message.ms) || 0)));
        return { ok: true };
      case 'fb-wake':
        // the Flow page loaded (maybe Chrome was just opened by the pipeline): look for work now
        ensurePipelineAlarm();
        pipelineTick();
        return { ok: true };
      case 'fb-expect-download':
        return expectDownload(message);
      case 'fb-download-status':
        return downloadStatus(message);
      case 'fb-download-forget':
        return forgetDownload(message);
      case 'fb-download-setting':
        return { ok: true, setting: await flowDownloadSetting() };
      default:
        return undefined;
    }
  };
  if (!String(message?.type).startsWith('fb-') || ['fb-start', 'fb-stop', 'fb-ping'].includes(message.type)) {
    return false;
  }
  run()
    .then((result) => reply(result))
    .catch((error) => reply({ ok: false, error: String(error?.message || error) }));
  return true;
});

// ---------- Pipeline mode (optional, local server) ----------
// A local pipeline server (capcut-director) can write prompt lists (images, then videos, then the
// lists that redo what failed). With "Take lists from the pipeline" on (the default), this
// background asks the pipeline's local panel API every ~30 s for the next list, runs it exactly
// as if it had been pasted in the side panel, and tells the pipeline how it ended. Nobody has to
// paste anything. A run started by hand in the side panel always wins: the pipeline waits.
// With the box off, the background still checks in every ~30 s, saying "paused": the pipeline then
// never hands a list and never opens Chrome on Flow to wake us (silence used to look like "Chrome is
// closed", so the panel opened Flow every 20 min while the person had paused it).
// The API only answers this PC (loopback) and only with the X-Flow-Batch header.

const PIPELINE_BASES = ['http://127.0.0.1:5295', 'http://localhost:5295'];
const PIPELINE_ALARM = 'fb-pipeline';
const VERSION = chrome.runtime.getManifest().version;

function ensurePipelineAlarm() {
  chrome.alarms.get(PIPELINE_ALARM, (alarm) => {
    if (!alarm) chrome.alarms.create(PIPELINE_ALARM, { periodInMinutes: 0.5, delayInMinutes: 0.1 });
  });
}

async function pipelineCall(path, body) {
  for (const base of PIPELINE_BASES) {
    try {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Flow-Batch': VERSION },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } catch {
      // try the next address
    }
  }
  return null; // panel API not running
}

function cleanPipelineFolder(raw) {
  return String(raw || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.replace(/[<>:"|?*\x00-\x1f]/g, '').replace(/^[.\s]+|[.\s]+$/g, ''))
    .filter((part) => part && part !== '..')
    .join('/');
}

function reportOf(run, estado) {
  const last = [...(run.log || [])].reverse().find((l) => l.level === 'error');
  return {
    pedido: run.pipeline.pedido,
    estado,
    erro: estado === 'done' ? '' : last?.message || '',
    jobs: run.jobs.map((j) => ({ nnn: j.i + 1, status: j.status, error: j.error || '', files: j.files || [] })),
  };
}

async function setPipelineState(state) {
  await chrome.storage.local.set({ fbPipelineState: { ...state, at: Date.now() } });
}

async function findFlowTabBg() {
  const tabs = await chrome.tabs.query({ url: '*://flow.google.com/*' });
  return tabs.find((t) => t.active) || tabs[0] || null;
}

async function pingTab(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'fb-ping' });
  } catch {
    return null;
  }
}

// Starts (or keeps alive) the runner of a "running" run without taking the person's focus: an
// existing Flow tab is used where it is; with none, one opens in the background.
async function keepRunnerGoing() {
  const tab = await findFlowTabBg();
  if (!tab) {
    await chrome.tabs.create({ url: 'https://flow.google.com/', active: false });
    return; // the runner resumes the run by itself when the page loads
  }
  const alive = await pingTab(tab.id);
  if (alive) {
    if (!alive.running) await chrome.tabs.sendMessage(tab.id, { type: 'fb-start' }).catch(() => {});
    await chrome.storage.local.remove('fbDeadPings');
    return;
  }
  if (tab.status !== 'complete') return; // still loading
  const { fbDeadPings = 0 } = await chrome.storage.local.get('fbDeadPings');
  if (fbDeadPings + 1 >= 2) {
    await chrome.storage.local.remove('fbDeadPings');
    await chrome.tabs.reload(tab.id);
  } else {
    await chrome.storage.local.set({ fbDeadPings: fbDeadPings + 1 });
  }
}

async function startPipelineRun(order) {
  const { fbSettings = {} } = await chrome.storage.local.get('fbSettings');
  const a = order.ajustes || {};
  const num = (v, d) => (v !== undefined && v !== null && String(v) !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
  const delayMin = Math.max(0, num(fbSettings.delayMin, 10));
  const settings = {
    mode: a.mode,
    imageModel: a.imageModel || '',
    videoModel: a.videoModel || '',
    aspect: a.aspect || '16:9',
    resolution: a.resolution || '720p',
    duration: Math.max(3, Math.min(15, num(a.duration, 8))),
    count: Math.max(1, Math.min(4, num(a.count, 1))),
    // in flight: what the pipeline sends, then the side panel's saved value, then 2; delay/retries: the side panel's
    maxInFlight: Math.max(1, Math.min(6, num(a.maxInFlight, num(fbSettings.maxInFlight, 2)))),
    delayMin,
    delayMax: Math.max(delayMin, num(fbSettings.delayMax, 25)),
    retries: Math.max(0, Math.min(5, num(fbSettings.retries, 5))),
    quality: a.quality || 'original',
    folder: cleanPipelineFolder(order.pasta),
  };
  // job.i + 1 is the number in the file name: it stays the number of the prompt in the pipeline list
  const jobs = order.prompts.map((p) => ({
    i: Number(p.nnn) - 1, prompt: p.prompt, status: 'queued', attempts: 0, files: [], error: '', sameBefore: 0,
  }));
  const now = Date.now();
  const run = {
    id: now, status: 'running', createdAt: now, settings, jobs,
    log: [{ t: now, level: 'info', message: `From the pipeline: ${order.projeto} - list ${order.lista} - ${jobs.length} prompt(s)` }],
    pipeline: { pedido: order.pedido, projeto: order.projeto, lista: order.lista },
  };
  await chrome.storage.local.set({ fbRun: run });
  await chrome.storage.local.remove(['fbPipelineDone', 'fbPipelineReport']);
  await pipelineCall('/api/flow/relatorio', reportOf(run, 'rodando'));
  await keepRunnerGoing();
}

let pipelineTicking = false;
async function pipelineTick() {
  if (pipelineTicking) return;
  pipelineTicking = true;
  try {
    const { fbAuto = true, fbRun, fbPipelineReport, fbPipelineDone } = await chrome.storage.local.get([
      'fbAuto', 'fbRun', 'fbPipelineReport', 'fbPipelineDone',
    ]);
    if (!fbAuto) {
      const r = await pipelineCall('/api/flow/proxima', {
        versao: VERSION, pausado: true, ocupado: fbRun?.status === 'running', run: fbRun?.status === 'running' ? 'manual' : '',
      });
      return setPipelineState({ online: !!r, paused: true });
    }

    // 1. a final report that did not get through yet goes first
    if (fbPipelineReport) {
      const r = await pipelineCall('/api/flow/relatorio', fbPipelineReport);
      if (!r) return setPipelineState({ online: false });
      if (r.ok || r.status === 400) await chrome.storage.local.remove('fbPipelineReport');
      else return setPipelineState({ online: true, error: r.data?.erro || `HTTP ${r.status}` });
    }

    // 2. a run is going: keep it going, report progress of the pipeline run, say we are busy
    if (fbRun?.status === 'running') {
      if (fbRun.pipeline) {
        await pipelineCall('/api/flow/relatorio', reportOf(fbRun, 'rodando'));
        await keepRunnerGoing();
      }
      const r = await pipelineCall('/api/flow/proxima', { versao: VERSION, ocupado: true, run: fbRun.pipeline?.pedido || 'manual' });
      return setPipelineState({
        online: !!r, busy: true, lista: fbRun.pipeline ? `${fbRun.pipeline.projeto} - ${fbRun.pipeline.lista}` : 'manual run',
      });
    }

    // 3. the pipeline run just ended: tell the pipeline (kept until it gets through)
    if (fbRun?.pipeline && fbPipelineDone !== fbRun.pipeline.pedido) {
      const estado = fbRun.status === 'done' ? 'done' : fbRun.status === 'stopped' ? 'stopped' : 'error';
      const report = reportOf(fbRun, estado);
      await chrome.storage.local.set({ fbPipelineDone: fbRun.pipeline.pedido, fbPipelineReport: report });
      const r = await pipelineCall('/api/flow/relatorio', report);
      if (!r) return setPipelineState({ online: false });
      if (r.ok || r.status === 400) await chrome.storage.local.remove('fbPipelineReport');
      else return setPipelineState({ online: true, error: r.data?.erro || `HTTP ${r.status}` });
    }

    // 4. free: ask for the next list
    const r = await pipelineCall('/api/flow/proxima', { versao: VERSION, ocupado: false });
    if (!r) return setPipelineState({ online: false });
    if (!r.ok) return setPipelineState({ online: true, error: r.data?.erro || `HTTP ${r.status}` });
    const order = r.data?.pedido;
    if (!order || !Array.isArray(order.prompts) || !order.prompts.length) return setPipelineState({ online: true, busy: false });
    await setPipelineState({ online: true, busy: true, lista: `${order.projeto} - ${order.lista}` });
    await startPipelineRun(order);
  } catch (error) {
    await setPipelineState({ online: false, error: String(error?.message || error) }).catch(() => {});
  } finally {
    pipelineTicking = false;
  }
}

ensurePipelineAlarm();
chrome.runtime.onStartup.addListener(() => { ensurePipelineAlarm(); pipelineTick(); });
chrome.runtime.onInstalled.addListener(() => { ensurePipelineAlarm(); pipelineTick(); });
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === PIPELINE_ALARM) pipelineTick(); });
// a run that ends (any way) is reported right away; switching the mode on or off tells the pipeline right away
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const ended = changes.fbRun && changes.fbRun.oldValue?.status === 'running' && changes.fbRun.newValue?.status !== 'running';
  if (ended || changes.fbAuto) setTimeout(pipelineTick, 1500);
});
