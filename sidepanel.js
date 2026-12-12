// Side panel: collects the batch, saves it as "fbRun" in chrome.storage.local,
// tells the Flow tab to start, and shows progress from storage.

const $ = (id) => document.getElementById(id);
const FIELDS = [
  'mode', 'prompts', 'blankLineSplit', 'imageModel', 'imageAspect', 'videoModel', 'videoAspect',
  'resolution', 'duration', 'count', 'maxInFlight', 'delayMin', 'delayMax', 'retries', 'imageUse',
  'quality', 'folder',
];
const STATUS_LABEL = {
  queued: 'waiting',
  submitting: 'sending…',
  generating: 'generating…',
  downloading: 'downloading…',
  done: 'done',
  failed: 'failed',
};

// ---------- form ----------
function readForm() {
  const form = {};
  for (const id of FIELDS) {
    const el = $(id);
    form[id] = el.type === 'checkbox' ? el.checked : el.value;
  }
  return form;
}

function writeForm(form) {
  for (const id of FIELDS) {
    if (!(id in form)) continue;
    const el = $(id);
    if (el.type === 'checkbox') el.checked = !!form[id];
    else el.value = form[id];
  }
}

function parsePrompts(text, blankLineSplit) {
  const parts = blankLineSplit ? text.split(/\n\s*\n/) : text.split('\n');
  return parts.map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function refreshForm() {
  const form = readForm();
  const mode = form.mode;
  $('imageSettings').classList.toggle('hidden', mode !== 'image');
  $('videoSettings').classList.toggle('hidden', mode === 'image');
  $('imagesTitle').textContent = mode === 'video-frames' ? 'Start frames (required)' : 'Reference images (optional)';
  $('imageUseField').classList.toggle('hidden', mode === 'video-frames');
  $('endFramesField').classList.toggle('hidden', mode !== 'video-frames');
  const n = parsePrompts(form.prompts, form.blankLineSplit).length;
  $('promptCount').textContent = `${n} prompt${n === 1 ? '' : 's'}`;
  const starts = $('images').files.length;
  const ends = $('endImages').files.length;
  $('imagesInfo').textContent =
    starts || ends ? `${starts} image(s) selected${mode === 'video-frames' && ends ? `, ${ends} end frame(s)` : ''}` : '';
  chrome.storage.local.set({ fbSettings: form });
}

// ---------- files ----------
function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function hashOf(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function storeFiles(fileList) {
  const ids = [];
  const { fbImages = {} } = await chrome.storage.local.get('fbImages');
  for (const file of fileList) {
    const dataUrl = await readAsDataUrl(file);
    const id = await hashOf(dataUrl); // same picture = same id, so Flow uploads are reused across runs
    fbImages[id] = { name: file.name, type: file.type || 'image/png', dataUrl };
    ids.push(id);
  }
  await chrome.storage.local.set({ fbImages });
  return ids;
}

function pick(ids, i) {
  if (!ids.length) return null;
  if (ids.length === 1) return ids[0];
  return ids[i] ?? null;
}

// ---------- folder ----------
function cleanFolder(raw) {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '');
  const value = (raw || '').trim() || `flow-batch/${stamp}`;
  return value
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.replace(/[<>:"|?*\x00-\x1f]/g, '').replace(/^[.\s]+|[.\s]+$/g, ''))
    .filter(Boolean)
    .join('/');
}

// ---------- Flow tab ----------
async function findFlowTab() {
  const tabs = await chrome.tabs.query({ url: '*://flow.google.com/*' });
  if (!tabs.length) return null;
  const [current] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs.find((t) => t.id === current?.id) || tabs.find((t) => t.active) || tabs[0];
}

async function ping(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'fb-ping' });
  } catch {
    return null;
  }
}

async function startOnFlowTab() {
  const tab = await findFlowTab();
  if (!tab) {
    await chrome.tabs.create({ url: 'https://flow.google.com/' });
    return 'Opened Flow in a new tab; the run starts when the page loads.';
  }
  await chrome.tabs.update(tab.id, { active: true });
  const alive = await ping(tab.id);
  if (alive) {
    await chrome.tabs.sendMessage(tab.id, { type: 'fb-start' });
    return 'Running in the Flow tab. Keep that tab open (it can be in the background).';
  }
  await chrome.tabs.reload(tab.id);
  return 'Reloaded the Flow tab to connect; the run starts when it loads.';
}

async function updateTabState() {
  const tab = await findFlowTab();
  const pill = $('tabState');
  if (!tab) {
    pill.textContent = 'no Flow tab';
    pill.className = 'pill';
    return;
  }
  const alive = await ping(tab.id);
  pill.textContent = alive ? (alive.running ? 'running' : 'Flow tab ready') : 'Flow tab (reload needed)';
  pill.className = `pill ${alive ? 'ok' : 'bad'}`;
}

// ---------- actions ----------
function say(text) {
  $('message').textContent = text;
}

async function start() {
  const form = readForm();
  const prompts = parsePrompts(form.prompts, form.blankLineSplit);
  if (!prompts.length) return say('Add at least one prompt.');
  const { fbRun } = await chrome.storage.local.get('fbRun');
  if (fbRun?.status === 'running') return say('A run is already going. Stop it first.');

  $('start').disabled = true;
  say('Preparing…');
  try {
    const imageIds = await storeFiles($('images').files);
    const endIds = form.mode === 'video-frames' ? await storeFiles($('endImages').files) : [];
    if (form.mode === 'video-frames') {
      if (!imageIds.length) throw new Error('Video from image needs at least one start frame image.');
      if (imageIds.length > 1 && imageIds.length < prompts.length) {
        throw new Error(`You chose ${imageIds.length} start frames for ${prompts.length} prompts. Use 1 (for all) or one per prompt.`);
      }
    }

    const jobs = prompts.map((prompt, i) => {
      const job = { i, prompt, status: 'queued', attempts: 0, files: [], error: '', sameBefore: 0 };
      if (form.mode === 'video-frames') {
        job.start = pick(imageIds, i);
        job.end = pick(endIds, i);
      } else if (imageIds.length) {
        job.refs = form.imageUse === 'all' ? imageIds : [pick(imageIds, i)].filter(Boolean);
      }
      return job;
    });

    const isVideo = form.mode !== 'image';
    const settings = {
      mode: form.mode,
      imageModel: form.imageModel,
      videoModel: form.videoModel,
      aspect: isVideo ? form.videoAspect : form.imageAspect,
      resolution: form.resolution,
      duration: Math.max(3, Math.min(15, Number(form.duration) || 8)),
      count: Number(form.count),
      maxInFlight: Math.max(1, Math.min(6, Number(form.maxInFlight) || 1)),
      delayMin: Math.max(0, Number(form.delayMin) || 0),
      delayMax: Math.max(Number(form.delayMin) || 0, Number(form.delayMax) || 0),
      retries: Math.max(0, Math.min(5, Number(form.retries) || 0)),
      quality: form.quality,
      folder: cleanFolder(form.folder),
    };

    const run = { id: Date.now(), status: 'running', createdAt: Date.now(), settings, jobs, log: [] };
    await chrome.storage.local.set({ fbRun: run });
    say(await startOnFlowTab());
  } catch (error) {
    say(error.message);
  } finally {
    render();
  }
}

async function stop() {
  const { fbRun } = await chrome.storage.local.get('fbRun');
  if (fbRun) {
    fbRun.status = 'stopped';
    await chrome.storage.local.set({ fbRun });
  }
  for (const tab of await chrome.tabs.query({ url: '*://flow.google.com/*' })) {
    chrome.tabs.sendMessage(tab.id, { type: 'fb-stop' }).catch(() => {});
  }
  say('Stopping. Generations already sent keep going inside Flow.');
}

async function retryFailed() {
  const { fbRun } = await chrome.storage.local.get('fbRun');
  if (!fbRun) return say('Nothing to retry.');
  if (fbRun.status === 'running') return say('Wait for the run to finish or stop it first.');
  const failed = fbRun.jobs.filter((j) => j.status === 'failed' || j.status === 'queued' || j.status === 'submitting');
  if (!failed.length) return say('No failed prompts.');
  for (const job of failed) Object.assign(job, { status: 'queued', attempts: 0, error: '' });
  fbRun.status = 'running';
  await chrome.storage.local.set({ fbRun });
  say(await startOnFlowTab());
}

async function clearList() {
  const { fbRun } = await chrome.storage.local.get('fbRun');
  if (fbRun?.status === 'running') return say('Stop the run first.');
  // The pictures picked for the run stay inside Chrome until cleared. "fbAssetCache" (only the
  // names they got in Flow's library) is kept, so the same picture is still reused from Flow next time.
  await chrome.storage.local.remove(['fbRun', 'fbImages']);
  say('List and stored pictures cleared.');
  render();
}

// ---------- progress ----------
async function render() {
  const { fbRun } = await chrome.storage.local.get('fbRun');
  const list = $('jobs');
  list.textContent = '';
  $('log').textContent = '';
  $('summary').textContent = '';
  $('start').disabled = fbRun?.status === 'running';
  $('stop').disabled = fbRun?.status !== 'running';
  if (!fbRun) return;

  const counts = {};
  for (const job of fbRun.jobs) {
    counts[job.status] = (counts[job.status] || 0) + 1;
    const li = document.createElement('li');
    li.className = job.status;
    const p = document.createElement('span');
    p.className = 'p';
    p.textContent = job.prompt;
    p.title = job.prompt;
    const s = document.createElement('span');
    s.className = 's';
    let status = STATUS_LABEL[job.status] || job.status;
    if (job.progress) status += ` ${job.progress}`;
    if (job.files?.length) status += ` · ${job.files.length} file(s)`;
    if (job.error) status += ` · ${job.error}`;
    s.textContent = status;
    li.append(p, s);
    list.append(li);
  }
  const done = counts.done || 0;
  const failed = counts.failed || 0;
  $('summary').textContent = `${done}/${fbRun.jobs.length} done${failed ? ` · ${failed} failed` : ''} · ${fbRun.status} · folder: Downloads/${fbRun.settings.folder}`;
  $('log').textContent = (fbRun.log || [])
    .map((l) => `${new Date(l.t).toLocaleTimeString()} ${l.level === 'info' ? '' : `[${l.level}] `}${l.message}`)
    .reverse()
    .join('\n');
}

// ---------- pipeline mode ----------
async function renderPipeline() {
  const { fbAuto = true, fbPipelineState: st } = await chrome.storage.local.get(['fbAuto', 'fbPipelineState']);
  $('auto').checked = !!fbAuto;
  let text = 'Off: lists only run when you paste them here. The pipeline knows it is paused and will not open Flow by itself.';
  if (!fbAuto && st?.paused && !st.online) text = 'Off: lists only run when you paste them here. (The capcut-director panel is not running.)';
  if (fbAuto) {
    if (!st) text = 'Waiting for the first check…';
    else if (!st.online) text = 'The capcut-director panel is not running on this PC: nothing to take.';
    else if (st.error) text = `Pipeline answered with an error: ${st.error}`;
    else if (st.busy) text = `Running: ${st.lista || 'a list'}.`;
    else text = 'Connected. No list waiting right now.';
    if (st?.at) text += ` (checked ${new Date(st.at).toLocaleTimeString()})`;
  }
  $('pipelineState').textContent = text;
}

// ---------- boot ----------
(async () => {
  const { fbSettings } = await chrome.storage.local.get('fbSettings');
  if (fbSettings) writeForm(fbSettings);
  refreshForm();
  render();
  renderPipeline();
  updateTabState();
})();

for (const id of FIELDS) $(id).addEventListener('input', refreshForm);
for (const id of FIELDS) $(id).addEventListener('change', refreshForm);
$('images').addEventListener('change', refreshForm);
$('endImages').addEventListener('change', refreshForm);
$('start').addEventListener('click', start);
$('stop').addEventListener('click', stop);
$('retryFailed').addEventListener('click', retryFailed);
$('clear').addEventListener('click', clearList);
chrome.storage.onChanged.addListener((changes) => {
  if (changes.fbRun) render();
  if (changes.fbAuto || changes.fbPipelineState) renderPipeline();
});
$('auto').addEventListener('change', () => chrome.storage.local.set({ fbAuto: $('auto').checked }));
setInterval(updateTabState, 5000);
