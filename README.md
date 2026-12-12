# Flow Batch

Chrome extension that runs a list of prompts on Google Flow (images and video) and downloads the results with predictable file names.

Flow takes one prompt at a time through its page. Flow Batch keeps a queue, fills in Flow's settings, sends the prompts one by one, watches for the results, retries failures and saves the files into a folder inside Downloads. It works through the Flow page you are logged in to; it has no server of its own.

This is an unofficial tool. It is not affiliated with or endorsed by Google.

## Features

- Three modes: image, video from text, and video from an image (start frame, optional end frame).
- One prompt per line, or prompts separated by blank lines so they can span several lines.
- Reference images: one image per prompt in order, one image for every prompt, or all images on every prompt. Uploads are remembered by content and reused instead of uploaded again.
- Model, aspect ratio, resolution, duration and outputs per prompt (1-4) set from the side panel.
- Several prompts generating at the same time (1-6, default 2).
- Download as original (image 1K, video 720p) or upscaled (image 2K, video 1080p), or not at all.
- Retries for failed prompts, up to 5 per prompt by default.
- A run survives a page reload and keeps going with the window minimized or Flow in a background tab.
- Optional pipeline mode that takes job lists from a local server (see below).

## How it works

1. The side panel saves the run (settings, prompts, images) in `chrome.storage.local` and tells the Flow tab to start.
2. A content script in the Flow tab applies the settings, attaches images, types each prompt and sends it.
3. It watches the result groups on the page, retries prompts whose outputs failed, and asks the background worker to download finished files.
4. The background worker names each download `NNN_<prompt>_<k>.<ext>` and puts it under `Downloads/<folder>`. A file counts as saved only when Chrome reports the download as complete.

## Requirements

- Chrome or another Chromium browser with Manifest V3 support and the side panel API.
- A Google account with access to Flow (flow.google.com).

## Getting started

```
git clone https://github.com/KaubyOficial/flow-batch-public.git
```

1. Open `chrome://extensions`, turn on Developer mode, choose Load unpacked and select the cloned folder.
2. Pin the extension and click its icon to open the side panel.
3. Open flow.google.com and sign in. Reload any Flow tab that was already open before the extension was installed.
4. Paste prompts, pick the settings, press Start.

There are no automatic updates for an unpacked extension: after pulling changes, press the reload button for it in `chrome://extensions`.

## Side panel options

- Mode, Prompts, "Prompts are separated by a blank line".
- Image settings and Video settings: model, aspect ratio, resolution, duration. "Keep Flow's current" leaves the model as Flow has it.
- Outputs per prompt, At the same time, Wait between (seconds, minimum and maximum), Retries if it fails.
- Reference images (and End frames in frame mode) and how to use them.
- Download quality and the folder inside Downloads.
- Start, Stop, Retry failed, Clear list. Stop halts the runner; generations already sent keep going inside Flow. Clear also deletes the stored pictures.

## Output naming

Files are saved as `Downloads/<folder>/NNN_<prompt-slug>_<k>.<ext>`: `NNN` is the prompt's position in the list, the slug is the first 40 letters and digits of the prompt, and `k` is the output number. Uploaded images get the name `<name>-<8 characters of the content hash>.<ext>` in Flow's library so they can be found again.

Chrome may block downloads that Flow starts itself (Automatic downloads for flow.google.com). The extension reads that setting, warns at the start of a run and falls back to direct downloads of the originals. To allow them: `chrome://settings/content/automaticDownloads`, then allow flow.google.com.

## Retries and pacing

- A prompt whose outputs all fail, or that could not be sent, goes back in the queue. If nothing else is generating, the page is reloaded first and the run continues by itself.
- If Flow answers with its "unusual activity" refusal (no credits are spent), the run pauses for a few minutes, continues at half the pace and sends that prompt again once. A second refusal marks it failed.
- Waits and typing speed vary randomly. The gap between prompts falls inside the minimum and maximum set in the panel, never below 10 seconds, and about one gap in twelve gets 20-75 extra seconds. Prompts are typed in short pieces at about 15-20 characters per second.
- While a run is going the Flow tab is zoomed to 50% so more results stay loaded on screen. The previous zoom comes back when the run ends.

## Running in the background

Chrome slows timers on hidden pages. While the Flow page is hidden, each wait is timed by the extension's background worker in pieces of at most 20 seconds, so a minimized window does not stall the run. Flow's own check for finished results is slowed too, so a result can appear up to about a minute late.

## Pipeline mode (optional)

With "Take lists from the capcut-director pipeline automatically" on (the default), the background worker polls a local HTTP server every 30 seconds at `http://127.0.0.1:5295` (also `http://localhost:5295`), using the `chrome.alarms` API. If nothing answers, nothing happens. A run started by hand always takes priority. Turning the box off stops the polling of work; the worker keeps checking in with `pausado: true` so the server knows it is paused.

Every request is `POST` with JSON and the header `X-Flow-Batch: <extension version>`.

- `POST /api/flow/proxima` with `{ "versao", "ocupado", "pausado"?, "run"? }`. The reply is `{ "pedido": null }` when there is nothing to do, or a job:
  `{ "pedido": { "pedido", "projeto", "lista", "pasta", "ajustes": { "mode", "imageModel", "videoModel", "aspect", "resolution", "duration", "count", "maxInFlight", "quality" }, "prompts": [ { "nnn", "prompt" } ] } }`.
  `nnn` is the number used in the file name; `pasta` is the folder inside Downloads.
- `POST /api/flow/relatorio` with `{ "pedido", "estado", "erro", "jobs": [ { "nnn", "status", "error", "files" } ] }`. `estado` is `rodando`, `done`, `stopped` or `error`. A final report is kept and resent until the server accepts it.

The server is not part of this repository.

## Permissions

- `storage`, `unlimitedStorage`: the run, settings and reference pictures stay in the browser's local storage.
- `tabs`, `sidePanel`, `alarms`: find or open the Flow tab, show the side panel, poll the optional pipeline.
- `downloads`: start downloads and name the files. Only Flow's own file addresses are accepted, and only inside Downloads (no `..` or absolute paths).
- `contentSettings`: read, never change, Chrome's "Automatic downloads" setting for Flow.
- `debugger`: Flow does not send a prompt on a scripted click or key event, only on a real key press, and an extension can only produce one through the Chrome DevTools protocol. The background worker attaches the debugger to the Flow tab for a single key press (Enter to send a prompt or choose a download size, arrow keys for the duration slider, and as a fallback for "New project"), then detaches at once. It is never attached while a run waits. Chrome shows its "is debugging this browser" bar for about a second at each press, and shows a warning about the debugger permission at install.
- Host access: `flow.google.com`, Flow's media hosts (`flow-content.google`, `*.googleusercontent.com`, `*.googlevideo.com`) and the local pipeline address above. Nothing is sent to any other server and no code is downloaded at run time.

## Project structure

```
manifest.json    extension manifest (MV3)
background.js    service worker: trusted key presses, download naming, zoom, pipeline polling
content.js       runner in the Flow tab: settings, prompts, uploads, results, retries
selectors.js     every selector and icon name of Flow's page the runner depends on
sidepanel.html   side panel markup
sidepanel.css    side panel styles
sidepanel.js     side panel logic
```

## Limitations

- Unofficial and not affiliated with Google. It drives Flow's web page, so any change to that page can break it. When that happens `selectors.js` is the file to update.
- The page layout was mapped with the Portuguese Flow interface. Selectors use class names and icon names rather than visible text, so other interface languages should work, but only Portuguese has been tested. Flow's "unusual activity" refusal is recognised in Portuguese, English, Spanish, German, French, Italian and Dutch.
- Flow credits and quotas still apply; video generation spends credits. The extension does not change them.
- Automating a web service may conflict with its terms. You are responsible for following Google's terms of use and Flow's usage policies for your account.
- Models offered by Flow change over time. An unknown model is refused with the list Flow shows. Models without resolution or duration options skip those settings with a warning.
- No automated tests are included.
