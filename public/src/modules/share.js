/**
 * share.js — Allzweck-Dateiablage backed by the local WLAN server.
 *
 * A parallel implementation to photos.js for arbitrary file types up to 100 MB.
 * Key differences from photos:
 *  - Any file type accepted (no MIME filter)
 *  - The on-disk filename is the original upload name (sanitised only against
 *    Windows-illegal chars), so the share folder is usable from File Explorer
 *  - Same 3-level folder model + ⋮ menu for create/delete
 *  - No thumbnails — list view with file icon + name + size
 *  - Filename conflicts trigger a Windows-style modal: Ersetzen / Beide
 *    behalten / Abbrechen
 *  - Each file row has a download button and a ⋮ menu (rename, print, delete)
 */

import { CONFIG } from '../config.js';
import { isLocalAvailable, invalidateLocal, authHeaders, getActiveBase } from '../localBridge.js';
import { clearToken } from '../auth.js';

// Computed lazily — see localBridge.getActiveBase() / probeBase().
const shareUrl   = () => getActiveBase() + CONFIG.LOCAL_SHARE_PATH;
const foldersUrl = () => shareUrl() + '/folders';

const MAX_FOLDER_DEPTH = 3;
const MAX_BYTES        = 100 * 1024 * 1024;

let currentFolder = '';        // "" = root
let folderList    = [];        // [{ path, fileCount }, ...]
let openRowMenu   = null;      // { wrap, btn, list } of the one open row menu

// ── Helpers ───────────────────────────────────────────────────────────────────

function setStatus(msg, isError = false) {
  const el = document.getElementById('share-status');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('error', isError);
}

function setOffline(offline) {
  document.getElementById('share-offline-banner')?.classList.toggle('visible', offline);
}

function fmtSize(bytes) {
  if (bytes < 1024)              return bytes + ' B';
  if (bytes < 1024 * 1024)       return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function folderDepth(folder)   { return folder ? folder.split('/').length : 0; }
function parentFolder(folder)  { const i = folder.lastIndexOf('/'); return i < 0 ? '' : folder.slice(0, i); }
function folderLeafName(f)     { const i = f.lastIndexOf('/'); return i < 0 ? f : f.slice(i + 1); }

/** Crude file-icon guess from extension. Falls back to a neutral page icon. */
function fileIconFor(name) {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  if (['jpg','jpeg','png','gif','webp','heic','bmp'].includes(ext))    return '🖼️';
  if (['mp4','mov','mkv','avi','webm'].includes(ext))                  return '🎬';
  if (['mp3','wav','flac','ogg','m4a'].includes(ext))                  return '🎵';
  if (['zip','7z','rar','tar','gz','tgz'].includes(ext))               return '📦';
  if (['pdf'].includes(ext))                                           return '📕';
  if (['doc','docx','odt','rtf'].includes(ext))                        return '📄';
  if (['xls','xlsx','ods','csv'].includes(ext))                        return '📊';
  if (['ppt','pptx','odp','key'].includes(ext))                        return '📽️';
  if (['txt','md','log'].includes(ext))                                return '📝';
  return '📄';
}

async function api(path, opts = {}) {
  const r = await fetch(shareUrl() + path, {
    credentials: 'omit',
    ...opts,
    headers: { ...authHeaders(), ...(opts.headers || {}) },
  });
  if (r.status === 401) { clearToken(); location.reload(); }
  return r; // caller checks .ok — needed because 409 has a useful body
}

async function folderApi(opts = {}, queryOrPath = '') {
  const r = await fetch(foldersUrl() + queryOrPath, {
    credentials: 'omit',
    ...opts,
    headers: { ...authHeaders(), ...(opts.headers || {}) },
  });
  if (r.status === 401) { clearToken(); location.reload(); }
  if (!r.ok) {
    invalidateLocal();
    const detail = await r.json().catch(() => ({}));
    throw new Error(detail.error || ('HTTP_' + r.status));
  }
  return r;
}

// ── Render ────────────────────────────────────────────────────────────────────

function renderHeader() {
  document.getElementById('share-back-btn').hidden = (currentFolder === '');
  document.getElementById('share-breadcrumb').textContent = currentFolder
    ? 'Share › ' + currentFolder.split('/').join(' › ')
    : 'Share';
}

function renderMenu() {
  const newBtn = document.getElementById('share-menu-newfolder');
  const delBtn = document.getElementById('share-menu-delfolder');

  newBtn.hidden = (folderDepth(currentFolder) >= MAX_FOLDER_DEPTH);

  let canDelete = false;
  if (currentFolder !== '') {
    const meta      = folderList.find(f => f.path === currentFolder);
    const hasFiles  = meta ? meta.fileCount > 0 : false;
    const hasChild  = folderList.some(f => f.path.startsWith(currentFolder + '/'));
    canDelete = !hasFiles && !hasChild;
  }
  delBtn.hidden = !canDelete;
}

function renderFolders() {
  const row    = document.getElementById('share-folders');
  const prefix = currentFolder ? currentFolder + '/' : '';
  const kids = folderList.filter(f =>
    f.path.startsWith(prefix) && !f.path.slice(prefix.length).includes('/')
  );

  row.innerHTML = '';
  for (const f of kids) {
    const tile = document.createElement('button');
    tile.className = 'photo-folder-tile';
    tile.dataset.path = f.path;
    // DOM nodes + textContent: folder names are server data, never markup.
    const part = (cls, text) => {
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = text;
      return s;
    };
    tile.append(
      part('photo-folder-icon', '📁'),
      part('photo-folder-name', folderLeafName(f.path)),
      part('photo-folder-count', String(f.fileCount)),
    );
    tile.addEventListener('click', () => enterFolder(f.path));
    row.appendChild(tile);
  }
}

function renderList(items) {
  const list  = document.getElementById('share-list');
  const empty = document.getElementById('share-empty');
  const foldersHasKids = document.getElementById('share-folders').children.length > 0;

  list.innerHTML = '';
  openRowMenu = null;
  empty.style.display = (items.length || foldersHasKids) ? 'none' : 'block';

  for (const meta of items) {
    const row = document.createElement('div');
    row.className = 'share-row';

    // DOM nodes + textContent: file names are server data, never markup.
    const part = (cls, text) => {
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = text;
      return s;
    };
    const name = part('share-name', meta.name);
    name.title = meta.name;
    row.append(part('share-icon', fileIconFor(meta.name)), name, part('share-size', fmtSize(meta.size)));

    const dl = document.createElement('button');
    dl.className = 'photo-dl';
    dl.textContent = '↓';
    dl.title = 'Herunterladen';
    dl.addEventListener('click', () => downloadFile(meta));

    row.append(dl, rowMenu(meta));
    list.appendChild(row);
  }
}

// ── Row (⋮) menu ──────────────────────────────────────────────────────────────

function rowMenu(meta) {
  const wrap = document.createElement('div');
  wrap.className = 'photo-menu share-row-menu';

  const btn = document.createElement('button');
  btn.className = 'photo-menu-btn';
  btn.textContent = '⋮';
  btn.setAttribute('aria-label', 'Aktionen für ' + meta.name);
  btn.setAttribute('aria-haspopup', 'true');
  btn.setAttribute('aria-expanded', 'false');

  const list = document.createElement('div');
  list.className = 'photo-menu-list';
  list.setAttribute('role', 'menu');
  list.hidden = true;

  for (const [action, label, run] of [
    ['rename', 'Umbenennen', renameFile],
    ['print',  'Drucken',    printFile],
    ['delete', 'Löschen',    deleteFile],
  ]) {
    const item = document.createElement('button');
    item.className = 'photo-menu-item';
    item.setAttribute('role', 'menuitem');
    item.dataset.action = action;
    item.textContent = label;
    item.addEventListener('click', () => { closeRowMenu(); run(meta); });
    list.appendChild(item);
  }

  btn.addEventListener('click', () => {
    const wasOpen = openRowMenu?.wrap === wrap;
    closeRowMenu();
    closeMenu();
    if (wasOpen) return;
    list.classList.remove('open-up');
    list.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    openRowMenu = { wrap, btn, list };
    // No room above the bottom tab bar → open upwards.
    const limit = document.querySelector('.tab-bar')?.getBoundingClientRect().top || window.innerHeight;
    if (list.getBoundingClientRect().bottom > limit) list.classList.add('open-up');
  });

  wrap.append(btn, list);
  return wrap;
}

function closeRowMenu() {
  if (!openRowMenu) return;
  openRowMenu.list.hidden = true;
  openRowMenu.btn.setAttribute('aria-expanded', 'false');
  openRowMenu = null;
}

// ── Rename dialog ─────────────────────────────────────────────────────────────

/** [base, extension incl. dot] — the same split the server uses. */
function splitName(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 && !/\s/.test(name.slice(dot)) ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

let renaming = null;   // { meta, busy } while the dialog is open

function renameFile(meta) {
  const [base, ext] = splitName(meta.name);
  renaming = { meta, busy: false };
  const input = document.getElementById('share-rename-input');
  input.value = base;
  document.getElementById('share-rename-ext').textContent = ext;
  document.getElementById('share-rename-error').textContent = '';
  document.getElementById('share-rename-ok').disabled = false;
  document.getElementById('share-rename-dialog').hidden = false;
  document.getElementById('share-rename-backdrop').hidden = false;
  input.focus();
  input.select();
}

function closeRename() {
  renaming = null;
  document.getElementById('share-rename-dialog').hidden = true;
  document.getElementById('share-rename-backdrop').hidden = true;
}

async function submitRename(e) {
  e.preventDefault();
  const current = renaming;
  if (!current || current.busy) return;
  const errorEl = document.getElementById('share-rename-error');
  const okBtn   = document.getElementById('share-rename-ok');
  const name    = document.getElementById('share-rename-input').value.trim();
  if (!name) { errorEl.textContent = 'Bitte einen Namen eingeben.'; return; }
  if (name === splitName(current.meta.name)[0]) { closeRename(); return; }

  current.busy = okBtn.disabled = true;
  errorEl.textContent = '';
  let message = 'Umbenennen fehlgeschlagen.';
  try {
    const r = await api('/' + current.meta.id, {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ name }),
    });
    if (r.ok) {
      if (renaming === current) closeRename();
      setStatus('Datei umbenannt.');
      load();
      return;
    }
    const b = await r.json().catch(() => ({}));
    if (r.status === 409) {
      message = b.error === 'name exists' ? 'Eine Datei mit diesem Namen gibt es bereits.' : (b.error || message);
    } else if (r.status === 404) {
      message = 'Datei nicht mehr vorhanden.';
      load();
    }
  } catch {
    message = 'Server nicht erreichbar.';
  }
  if (renaming !== current) return;   // cancelled meanwhile
  current.busy = okBtn.disabled = false;
  errorEl.textContent = message;
}

// ── Actions ───────────────────────────────────────────────────────────────────

async function downloadFile(meta) {
  try {
    const r = await api('/' + meta.id);
    if (!r.ok) throw new Error('HTTP_' + r.status);
    const blob = await r.blob();
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href = url;
    a.download = meta.name;
    // The anchor MUST be in the DOM for click() to trigger a download in
    // Safari/Firefox (Chrome tolerates a detached node). Revoke is deferred so
    // it doesn't cancel the download that the browser starts asynchronously.
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch {
    setStatus('Download fehlgeschlagen.', true);
  }
}

async function printFile(meta) {
  setStatus('Drucke „' + meta.name + '" …');
  try {
    const r = await fetch(getActiveBase() + '/api/print', {
      method:      'POST',
      credentials: 'omit',
      headers:     { 'Content-Type': 'application/json', ...authHeaders() },
      body:        JSON.stringify({ source: 'share', id: meta.id }),
    });
    if (r.ok) { setStatus('An den Drucker gesendet: ' + meta.name); return; }
    const b = await r.json().catch(() => ({}));
    setStatus(b.error || ('Druck fehlgeschlagen (HTTP ' + r.status + ').'), true);
  } catch {
    setStatus('Druck fehlgeschlagen — Server nicht erreichbar.', true);
  }
}

async function deleteFile(meta) {
  if (!confirm(`Datei „${meta.name}" wirklich löschen?`)) return;
  try {
    const r = await api('/' + meta.id, { method: 'DELETE' });
    if (!r.ok) throw new Error('HTTP_' + r.status);
    setStatus('Datei gelöscht.');
    load();
  } catch {
    setStatus('Löschen fehlgeschlagen.', true);
  }
}

/** Uploads one file. On 409 (conflict) returns the existing meta so the caller can prompt the user. */
async function uploadOne(file, onConflict) {
  if (file.size > MAX_BYTES) {
    return { error: `„${file.name}" überschreitet das 100 MB-Limit.` };
  }
  const qs = new URLSearchParams({
    name:       file.name,
    folder:     currentFolder,
    onConflict,
  }).toString();
  const r = await api('?' + qs, {
    method:  'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body:    file,
  });
  if (r.status === 409) {
    const body = await r.json().catch(() => ({}));
    return { conflict: body.existing };
  }
  if (!r.ok) {
    return { error: 'Upload fehlgeschlagen (HTTP ' + r.status + ').' };
  }
  return { ok: true };
}

/** Promise that resolves with the user's choice from the conflict dialog. */
function askConflict(filename) {
  return new Promise(resolve => {
    const dialog   = document.getElementById('share-conflict-dialog');
    const backdrop = document.getElementById('share-conflict-backdrop');
    const msg      = document.getElementById('share-conflict-message');
    msg.textContent = `„${filename}" existiert bereits in diesem Ordner.`;
    dialog.hidden   = false;
    backdrop.hidden = false;

    const pick = choice => {
      dialog.hidden   = true;
      backdrop.hidden = true;
      replaceBtn.removeEventListener('click', onReplace);
      renameBtn .removeEventListener('click', onRename);
      cancelBtn .removeEventListener('click', onCancel);
      backdrop  .removeEventListener('click', onCancel);
      resolve(choice);
    };
    const replaceBtn = document.getElementById('share-conflict-replace');
    const renameBtn  = document.getElementById('share-conflict-rename');
    const cancelBtn  = document.getElementById('share-conflict-cancel');
    const onReplace = () => pick('overwrite');
    const onRename  = () => pick('rename');
    const onCancel  = () => pick(null);
    replaceBtn.addEventListener('click', onReplace);
    renameBtn .addEventListener('click', onRename);
    cancelBtn .addEventListener('click', onCancel);
    backdrop  .addEventListener('click', onCancel);
  });
}

/**
 * Uploads each selected file. Conflicts trigger the modal one-by-one so the
 * user can choose Ersetzen / Beide behalten / Abbrechen per file.
 */
async function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;

  if (!(await isLocalAvailable())) {
    setOffline(true);
    setStatus('Upload nicht möglich — nicht im Heim-WLAN.', true);
    return;
  }

  let done = 0, skipped = 0, errors = 0, blocked = 0, netDown = false;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (/\.json\s*$/i.test(file.name)) { blocked++; continue; }   // the server refuses them too
    setStatus(`Lade hoch… (${i + 1}/${files.length}) ${file.name}`);
    // uploadOne throws on a network error (the server is gone). Catch it so the
    // status never stays on "Lade hoch…"; the remaining files would fail too.
    try {
      let result = await uploadOne(file, 'reject');

      if (result.conflict) {
        const choice = await askConflict(file.name);
        if (choice === null) { skipped++; continue; }
        result = await uploadOne(file, choice);
      }

      if (result.error)    { errors++;  setStatus(result.error, true); continue; }
      if (result.ok)       { done++; }
    } catch {
      errors += files.length - i;
      netDown = true;
      break;
    }
  }

  const parts = [];
  if (done)    parts.push(`${done} hochgeladen`);
  if (skipped) parts.push(`${skipped} übersprungen`);
  if (blocked) parts.push(`${blocked} abgelehnt (.json-Dateien sind nicht erlaubt)`);
  if (errors)  parts.push(`${errors} Fehler`);
  let summary = parts.join(', ');
  if (netDown) summary += (summary ? ' — ' : '') + 'Server nicht erreichbar';
  setStatus(summary ? summary + '.' : '', errors > 0 || blocked > 0);
  load();
}

// ── Folder navigation + management ────────────────────────────────────────────

function enterFolder(p)  { currentFolder = p; closeMenu(); load(); }
function exitFolder()    { currentFolder = parentFolder(currentFolder); closeMenu(); load(); }

async function createFolderInteractive() {
  closeMenu();
  if (folderDepth(currentFolder) >= MAX_FOLDER_DEPTH) {
    setStatus(`Maximal ${MAX_FOLDER_DEPTH} Ebenen — hier kein Unterordner möglich.`, true);
    return;
  }
  const raw = prompt('Name für den neuen Ordner:');
  if (raw == null) return;
  const name = raw.trim();
  if (!name) return;
  if (!/^[A-Za-z0-9_ \-äöüÄÖÜß]{1,40}$/.test(name) || name.includes('/')) {
    setStatus('Ungültiger Name — Buchstaben, Zahlen, Leerzeichen, _ und -.', true);
    return;
  }
  const target = currentFolder ? `${currentFolder}/${name}` : name;
  try {
    await folderApi({
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ folder: target }),
    });
    setStatus(`Ordner „${name}" angelegt.`);
    await load();
  } catch (e) {
    setStatus('Anlegen fehlgeschlagen: ' + e.message, true);
  }
}

async function deleteFolderInteractive() {
  closeMenu();
  if (!currentFolder) return;
  if (!confirm(`Ordner „${folderLeafName(currentFolder)}" wirklich löschen?`)) return;
  try {
    await folderApi({ method: 'DELETE' }, '?folder=' + encodeURIComponent(currentFolder));
    setStatus('Ordner gelöscht.');
    currentFolder = parentFolder(currentFolder);
    await load();
  } catch (e) {
    setStatus('Löschen fehlgeschlagen: ' + e.message, true);
  }
}

// ── Kebab (⋮) menu ────────────────────────────────────────────────────────────

function toggleMenu() {
  const list = document.getElementById('share-menu-list');
  const btn  = document.getElementById('share-menu-btn');
  const open = list.hidden;
  list.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
}
function closeMenu() {
  const list = document.getElementById('share-menu-list');
  const btn  = document.getElementById('share-menu-btn');
  if (!list.hidden) { list.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
}

// ── Load ──────────────────────────────────────────────────────────────────────

async function load() {
  renderHeader();
  if (!(await isLocalAvailable())) {
    setOffline(true);
    folderList = [];
    renderFolders();
    renderList([]);
    renderMenu();
    return;
  }
  setOffline(false);
  try {
    const [foldersResp, itemsResp] = await Promise.all([
      folderApi({ method: 'GET' }),
      api('?folder=' + encodeURIComponent(currentFolder)),
    ]);
    if (!itemsResp.ok) throw new Error('HTTP_' + itemsResp.status);
    folderList   = await foldersResp.json();
    const items  = await itemsResp.json();
    renderFolders();
    renderList(items);
    renderMenu();
  } catch {
    setOffline(true);
    folderList = [];
    renderFolders();
    renderList([]);
    renderMenu();
  }
}

// ── Init ──────────────────────────────────────────────────────────────────────

export function initShare() {
  const input = document.getElementById('share-input');

  document.getElementById('share-upload-btn').addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    uploadFiles(input.files);
    input.value = '';
  });

  document.getElementById('share-back-btn').addEventListener('click', exitFolder);

  document.getElementById('share-menu-btn').addEventListener('click', e => {
    e.stopPropagation();
    closeRowMenu();
    toggleMenu();
  });
  document.getElementById('share-menu-newfolder').addEventListener('click', createFolderInteractive);
  document.getElementById('share-menu-delfolder').addEventListener('click', deleteFolderInteractive);

  document.addEventListener('click', e => {
    if (!e.target.closest('#share-menu')) closeMenu();
    if (openRowMenu && !openRowMenu.wrap.contains(e.target)) closeRowMenu();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (renaming) { closeRename(); return; }
    if (openRowMenu) { const { btn } = openRowMenu; closeRowMenu(); btn.focus(); }
  });

  document.getElementById('share-rename-dialog').addEventListener('submit', submitRename);
  document.getElementById('share-rename-cancel').addEventListener('click', closeRename);
  document.getElementById('share-rename-backdrop').addEventListener('click', closeRename);

  window.addEventListener('pwa:page', e => {
    closeRowMenu();
    closeRename();
    if (e.detail === 'share') { invalidateLocal(); load(); }
  });

  window.addEventListener('online', () => { invalidateLocal(); load(); });

  // Scan: "In Share öffnen" jumps to a folder; the page switch then triggers load().
  window.addEventListener('pwa:share-open', e => {
    if (typeof e.detail?.folder === 'string') currentFolder = e.detail.folder;
  });
}
