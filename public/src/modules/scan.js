/**
 * scan.js — document scanning via the home printer, driven by the local server.
 *
 * The server talks to the printer's scanner (eSCL), builds one A4 PDF and files
 * it in Share/Scans. This module only starts the job, polls its state and
 * offers a shortcut into the Share folder. Needs the home network (Power role).
 */

import { CONFIG } from '../config.js';
import { isLocalAvailable, invalidateLocal, authHeaders, getActiveBase } from '../localBridge.js';
import { clearToken } from '../auth.js';

const scanUrl = () => getActiveBase() + CONFIG.LOCAL_SCAN_PATH;

const OPTS_KEY   = 'pwa.scan.opts';
const JOB_KEY    = 'pwa.scan.job';     // sessionStorage: resume polling after a reopen
const POLL_MS    = 1500;
const SHARE_FOLDER = 'Scans';

let opts = { color: 'color', dpi: 200 };
let pollTimer = null;
let running = false;

function loadOpts() {
  try {
    const o = JSON.parse(localStorage.getItem(OPTS_KEY) || '{}');
    if (o.color === 'color' || o.color === 'gray') opts.color = o.color;
    if (o.dpi === 200 || o.dpi === 600) opts.dpi = o.dpi;
  } catch { /* defaults */ }
}

const $ = id => document.getElementById(id);

function setStatus(msg, isError = false) {
  const el = $('scan-status');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('error', isError);
}

function setOffline(offline) {
  $('scan-offline-banner')?.classList.toggle('visible', offline);
  renderControls();
}

function renderControls() {
  document.querySelectorAll('[data-scan-color]').forEach(b =>
    b.classList.toggle('active', b.dataset.scanColor === opts.color));
  document.querySelectorAll('[data-scan-dpi]').forEach(b =>
    b.classList.toggle('active', Number(b.dataset.scanDpi) === opts.dpi));
  const offline = $('scan-offline-banner')?.classList.contains('visible');
  $('scan-start-btn').disabled = running || offline;
}

async function api(path = '', opt = {}) {
  const r = await fetch(scanUrl() + path, {
    credentials: 'omit',
    ...opt,
    headers: { ...authHeaders(), ...(opt.headers || {}) },
  });
  if (r.status === 401) { clearToken(); location.reload(); }
  return r;
}

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

function finish() {
  running = false;
  stopPolling();
  sessionStorage.removeItem(JOB_KEY);
  renderControls();
}

function showResult(meta) {
  $('scan-result-name').textContent = meta.name;
  $('scan-result').hidden = false;
  setStatus('Fertig — als PDF in Share › ' + meta.folder + ' gespeichert.');
}

function sourceText(source, adfLoaded) {
  const s = source ?? (adfLoaded ? 'Feeder' : 'Platen');
  return s === 'Feeder' ? 'Quelle: Einzug (Papier erkannt)' : 'Quelle: Glas';
}

// ── Status / job ──────────────────────────────────────────────────────────────

async function refresh() {
  if (running) return;
  if (!(await isLocalAvailable())) { setOffline(true); return; }
  try {
    const r = await api('/status');
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      setOffline(false);
      $('scan-source').textContent = '';
      setStatus(d.error || ('Fehler (' + r.status + ')'), true);
      return;
    }
    const st = await r.json();
    setOffline(false);
    $('scan-source').textContent = sourceText(null, st.adfLoaded);
    setStatus(st.busy ? 'Scanner ist gerade belegt' : '');
  } catch {
    invalidateLocal();
    setOffline(true);
  }
}

async function poll(jobId) {
  try {
    const r = await api('/' + encodeURIComponent(jobId));
    if (r.status === 404) { finish(); setStatus('Scan nicht mehr vorhanden.', true); return; }
    if (!r.ok) throw new Error('HTTP_' + r.status);
    const job = await r.json();
    $('scan-source').textContent = sourceText(job.source);
    if (job.state === 'scanning') {
      setStatus(job.pages > 0 ? `Scanne … Seite ${job.pages}` : 'Scanne …');
    } else if (job.state === 'done') {
      finish();
      showResult(job.result);
      return;
    } else {
      finish();
      setStatus(job.error || 'Scan fehlgeschlagen.', true);
      return;
    }
  } catch {
    // transient network hiccup: keep polling, the job runs on the server
    setStatus('Verbindung unterbrochen — versuche es erneut …');
  }
  pollTimer = setTimeout(() => poll(jobId), POLL_MS);
}

function track(jobId) {
  running = true;
  sessionStorage.setItem(JOB_KEY, jobId);
  $('scan-result').hidden = true;
  renderControls();
  stopPolling();
  poll(jobId);
}

async function start() {
  if (running) return;
  localStorage.setItem(OPTS_KEY, JSON.stringify(opts));
  $('scan-result').hidden = true;
  running = true;
  renderControls();
  setStatus('Starte Scan …');
  try {
    const r = await api('', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 409) { running = false; renderControls(); setStatus('Scanner ist gerade belegt', true); return; }
    if (!r.ok) { running = false; renderControls(); setStatus(d.error || ('Fehler (' + r.status + ')'), true); return; }
    track(d.jobId);
  } catch {
    invalidateLocal();
    running = false;
    renderControls();
    setStatus('Server nicht erreichbar', true);
  }
}

function openInShare() {
  window.dispatchEvent(new CustomEvent('pwa:share-open', { detail: { folder: SHARE_FOLDER } }));
  window.dispatchEvent(new CustomEvent('pwa:navigate', { detail: 'share' }));
}

// ── Init ──────────────────────────────────────────────────────────────────────

export function initScan() {
  if (!$('page-scan')) return;
  loadOpts();
  renderControls();

  document.querySelectorAll('[data-scan-color]').forEach(b => b.addEventListener('click', () => {
    opts.color = b.dataset.scanColor;
    localStorage.setItem(OPTS_KEY, JSON.stringify(opts));
    renderControls();
  }));
  document.querySelectorAll('[data-scan-dpi]').forEach(b => b.addEventListener('click', () => {
    opts.dpi = Number(b.dataset.scanDpi);
    localStorage.setItem(OPTS_KEY, JSON.stringify(opts));
    renderControls();
  }));
  $('scan-start-btn').addEventListener('click', start);
  $('scan-open-btn').addEventListener('click', openInShare);

  const onOpen = () => {
    const jobId = sessionStorage.getItem(JOB_KEY);
    if (jobId && !running) track(jobId); else refresh();
  };
  window.addEventListener('pwa:page', e => { if (e.detail === 'scan') { invalidateLocal(); onOpen(); } });
  window.addEventListener('pwa:server', () => {
    if (localStorage.getItem('pwa.page') === 'scan') onOpen();
  });
  // Leaving the page pauses polling; reopening resumes it via JOB_KEY.
  window.addEventListener('pwa:page', e => {
    if (e.detail !== 'scan') { stopPolling(); running = false; renderControls(); }
  });
}
