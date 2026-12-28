'use strict';
/* =====================================================================
 * היומן של זאק ויפעת — Drive-first couple journal (PWA, no build step)
 *
 * Reliability model (the whole point):
 *   1. Every keystroke is written to localStorage immediately.
 *   2. A background sync merges with Drive and uploads, debounced ~2s,
 *      retrying with backoff until Drive confirms. No Save button.
 *   3. The header always shows the sync state.
 * If CLIENT_ID below is empty, the app runs in local demo mode
 * (localStorage acts as a fake Drive) so the UI can be tried at once.
 * ===================================================================== */

/* ---------------- CONFIG — Zak: fill CLIENT_ID (see README) ---------------- */
const CONFIG = {
  // OAuth 2.0 Web client ID from Google Cloud Console. Empty = demo mode.
  CLIENT_ID: '1052587029026-u1kvmsbvid029s4tna1n6bll6eriq8h2.apps.googleusercontent.com',
  // "Zak & Yifat Journal" folder in Zak's Drive root.
  JOURNAL_FOLDER_ID: '1mVwAhpIPcIwuLfykamOHMgEY3bZYVa9W',
  AUTHORS: {
    zak:   { name: 'זאק',  color: '#f5a623', email: 'zak.encoder@gmail.com' },
    yifat: { name: 'יפעת', color: '#ec4899', email: 'yifaatsh20@gmail.com' },
  },
};
const DEMO_MODE = !CONFIG.CLIENT_ID || CONFIG.CLIENT_ID.includes('YOUR_');
const L = window.JournalLogic;
const $ = (sel) => document.querySelector(sel);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const now = () => Date.now();

/* ---------------- local persistence (the safety net) ---------------- */
const LS = {
  get(k, fallback) {
    try { const v = localStorage.getItem('zyj:' + k); return v ? JSON.parse(v) : fallback; }
    catch { return fallback; }
  },
  set(k, v) {
    try { localStorage.setItem('zyj:' + k, JSON.stringify(v)); }
    catch (e) { toast('אחסון המכשיר מלא — הטקסט האחרון עלול לא להישמר מקומית'); }
  },
  del(k) { localStorage.removeItem('zyj:' + k); },
  keys(prefix) {
    const out = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('zyj:' + prefix)) out.push(k.slice(4));
    }
    return out;
  },
};

/* =====================================================================
 * Stores: same interface for demo (localStorage) and real Drive.
 *   loadIndex/saveIndex, loadEntry(date)/saveEntry(entry),
 *   uploadPhoto(date, file, onProgress) -> {fileId, name},
 *   photoSrc(block) -> URL string for <img>
 * ===================================================================== */

class DemoStore {
  async init() { seedDemoIfNeeded(); }
  async loadIndex() { return LS.get('demo:index', null); }
  async saveIndex(index) { LS.set('demo:index', index); }
  async loadEntry(date) { return LS.get('demo:entry:' + date, null); }
  async saveEntry(entry) { LS.set('demo:entry:' + entry.date, stripTransient(entry)); }
  async uploadPhoto(date, file) {
    // Downscale so demo photos fit in localStorage; real Drive keeps originals.
    const dataUrl = await downscaleToDataUrl(file, 1400, 0.82);
    const fileId = 'demo-' + uid();
    LS.set('demo:photo:' + fileId, dataUrl);
    return { fileId, name: file.name };
  }
  async photoSrc(block) { return LS.get('demo:photo:' + block.fileId, ''); }
}

function seedDemoIfNeeded() {
  if (LS.get('demo:seeded', false)) return;
  LS.set('demo:seeded', true);
  let index = L.emptyIndex();
  const samples = [
    ['', 'התחלנו את היום בקפה במרפסת.', 'ואני הוספתי את החלק הזה — ככה רואים מי כתב מה.'],
    ['טיול קצר', 'יצאנו לטייל אחרי הצהריים.', 'היה אוויר נעים והילדים נרדמו בדרך חזרה.'],
    ['בית', 'סידרנו את הסלון סוף סוף.', 'ועכשיו הרבה יותר נעים לשבת כאן בערב.'],
    ['שישי', 'בישלנו יחד ארוחת ערב.', 'יצא טעים במיוחד.'],
    ['אתמול', 'זהו יום לדוגמה במצב הדגמה.', 'כתבו היום רשומה משלכם כדי להמשיך את הרצף.'],
  ];
  samples.forEach(([title, a, b], i) => {
    const date = L.addDays(L.todayISO(), i - samples.length); // ends yesterday
    const t = now() - (samples.length - i) * 86400000;
    const entry = L.emptyEntry(date);
    entry.title = { text: title, author: 'zak', updatedAt: t };
    entry.blocks = [{
      id: uid(), type: 'text', author: 'zak', lastEditor: 'yifat',
      createdAt: t, updatedAt: t,
      runs: [{ text: a + ' ', author: 'zak' }, { text: b, author: 'yifat' }],
    }];
    if (i === samples.length - 2) {
      // A run of photos, to show the Waffle-style grid in demo mode.
      const hues = [32, 200, 130, 340, 265, 18];
      hues.forEach((h, k) => {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600">' +
          '<rect width="600" height="600" fill="hsl(' + h + ',45%,32%)"/>' +
          '<circle cx="' + (150 + k * 60) + '" cy="240" r="90" fill="hsl(' + h + ',70%,55%)"/>' +
          '<rect y="420" width="600" height="180" fill="hsl(' + h + ',40%,22%)"/></svg>';
        const fileId = 'demo-seed-' + k;
        LS.set('demo:photo:' + fileId,
          'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg));
        entry.blocks.push({
          id: uid(), type: 'photo', author: k % 2 ? 'yifat' : 'zak',
          lastEditor: k % 2 ? 'yifat' : 'zak',
          createdAt: t, updatedAt: t, fileId, name: 'demo-' + k + '.svg',
        });
      });
    }
    entry.updatedAt = t;
    LS.set('demo:entry:' + date, entry);
    index = L.applyEntryToIndex(index, entry);
  });
  LS.set('demo:index', index);
}

function downscaleToDataUrl(file, maxDim, quality) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(img.src);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

/** Remove transient fields (uploading placeholders) before persisting remotely. */
function stripTransient(entry) {
  const copy = JSON.parse(JSON.stringify(entry));
  copy.blocks = copy.blocks.filter((b) => !b.uploading);
  copy.blocks.forEach((b) => delete b._file);
  return copy;
}

/* ---------------- Google Drive store ---------------- */

class DriveStore {
  constructor() {
    this.accessToken = null;
    this.folderCache = LS.get('drive:folders', {}); // path -> folderId
    this.photoUrlCache = new Map();
    this.onAuthExpired = null; // set by auth code; returns Promise<token>
  }

  async api(url, opts = {}, retry = true) {
    const res = await fetch(url, {
      ...opts,
      headers: { Authorization: 'Bearer ' + this.accessToken, ...(opts.headers || {}) },
    });
    if (res.status === 401 && retry && this.onAuthExpired) {
      this.accessToken = await this.onAuthExpired();
      return this.api(url, opts, false);
    }
    if (!res.ok) throw new Error('Drive API ' + res.status + ': ' + (await res.text()).slice(0, 200));
    return res;
  }

  async findChild(parentId, name) {
    const q = encodeURIComponent(
      `'${parentId}' in parents and name = '${name.replace(/'/g, "\\'")}' and trashed = false`);
    const res = await this.api(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType)&pageSize=10`);
    const data = await res.json();
    return data.files && data.files[0] ? data.files[0] : null;
  }

  async ensureFolder(parentId, name, cacheKey) {
    if (cacheKey && this.folderCache[cacheKey]) return this.folderCache[cacheKey];
    let folder = await this.findChild(parentId, name);
    if (!folder) {
      const res = await this.api('https://www.googleapis.com/drive/v3/files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name, parents: [parentId],
          mimeType: 'application/vnd.google-apps.folder',
        }),
      });
      folder = await res.json();
    }
    if (cacheKey) { this.folderCache[cacheKey] = folder.id; LS.set('drive:folders', this.folderCache); }
    return folder.id;
  }

  /** Resolve (optionally creating) JOURNAL/YYYY/MM/YYYY-MM-DD. Null if absent. */
  async dayFolder(date, create) {
    const [y, m] = date.split('-');
    let parent = CONFIG.JOURNAL_FOLDER_ID;
    for (const [name, key] of [[y, y], [m, `${y}/${m}`], [date, `${y}/${m}/${date}`]]) {
      if (create) {
        parent = await this.ensureFolder(parent, name, key);
      } else if (this.folderCache[key]) {
        parent = this.folderCache[key];
      } else {
        const found = await this.findChild(parent, name);
        if (!found) return null;
        parent = found.id;
        this.folderCache[key] = parent;
        LS.set('drive:folders', this.folderCache);
      }
    }
    return parent;
  }

  async downloadJson(fileId) {
    const res = await this.api(
      `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    return res.json();
  }

  async uploadJson(parentId, name, obj) {
    const existing = await this.findChild(parentId, name);
    const body = JSON.stringify(obj);
    if (existing) {
      await this.api(
        `https://www.googleapis.com/upload/drive/v3/files/${existing.id}?uploadType=media`,
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
      return existing.id;
    }
    const boundary = 'zyj' + uid();
    const multipart =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify({ name, parents: [parentId], mimeType: 'application/json' }) +
      `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
    const res = await this.api(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: multipart,
      });
    return (await res.json()).id;
  }

  async loadIndex() {
    const f = await this.findChild(CONFIG.JOURNAL_FOLDER_ID, 'index.json');
    return f ? this.downloadJson(f.id) : null;
  }
  async saveIndex(index) {
    await this.uploadJson(CONFIG.JOURNAL_FOLDER_ID, 'index.json', index);
  }
  async loadEntry(date) {
    const folder = await this.dayFolder(date, false);
    if (!folder) return null;
    const f = await this.findChild(folder, 'entry.json');
    return f ? this.downloadJson(f.id) : null;
  }
  async saveEntry(entry) {
    const folder = await this.dayFolder(entry.date, true);
    await this.uploadJson(folder, 'entry.json', stripTransient(entry));
  }

  /** Resumable upload — originals, chunked, survives flaky reception. */
  async uploadPhoto(date, file, onProgress) {
    const folder = await this.dayFolder(date, true);
    const init = await this.api(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Upload-Content-Type': file.type || 'application/octet-stream',
          'X-Upload-Content-Length': String(file.size),
        },
        body: JSON.stringify({ name: file.name, parents: [folder] }),
      });
    const sessionUrl = init.headers.get('Location');
    if (!sessionUrl) throw new Error('Drive did not return an upload session');
    const CHUNK = 4 * 1024 * 1024;
    let offset = 0, result = null;
    while (offset < file.size) {
      const end = Math.min(offset + CHUNK, file.size);
      const res = await fetch(sessionUrl, {
        method: 'PUT',
        headers: { 'Content-Range': `bytes ${offset}-${end - 1}/${file.size}` },
        body: file.slice(offset, end),
      });
      if (res.status === 308) { // resume incomplete: server tells us where it got to
        const range = res.headers.get('Range');
        offset = range ? parseInt(range.split('-')[1], 10) + 1 : end;
      } else if (res.ok) {
        result = await res.json();
        offset = end;
      } else {
        throw new Error('Photo upload failed: ' + res.status);
      }
      if (onProgress) onProgress(Math.round((offset / file.size) * 100));
    }
    if (!result) throw new Error('Photo upload did not complete');
    return { fileId: result.id, name: file.name };
  }

  async photoSrc(block) {
    if (this.photoUrlCache.has(block.fileId)) return this.photoUrlCache.get(block.fileId);
    const res = await this.api(
      `https://www.googleapis.com/drive/v3/files/${block.fileId}?alt=media`);
    const url = URL.createObjectURL(await res.blob());
    this.photoUrlCache.set(block.fileId, url);
    return url;
  }
}

/* =====================================================================
 * App state + sync engine
 * ===================================================================== */

const state = {
  store: DEMO_MODE ? new DemoStore() : new DriveStore(),
  author: LS.get('author', 'zak'),
  date: L.todayISO(),
  entry: null,        // current day, local copy (source of truth on device)
  base: null,         // last synced snapshot of current day (for merging)
  index: L.emptyIndex(),
  dirty: false,       // local changes not yet confirmed by the store
  syncing: false,
  retryDelay: 2000,
  syncTimer: null,
  showColors: LS.get('showColors', true),
  feedShown: 30,
  calMonth: L.todayISO().slice(0, 7), // YYYY-MM
  started: false,
};

function saveLocalEntry() {
  if (state.entry) LS.set('entry:' + state.entry.date, state.entry);
  LS.set('base:' + state.date, state.base);
  LS.set('dirty:' + state.date, state.dirty);
}

function markDirty() {
  state.dirty = true;
  saveLocalEntry();          // keystroke is safe on-device right now
  setSyncStatus('pending');
  scheduleSync(2000);        // …and reaches Drive moments later
  renderStreakChip();
}

function scheduleSync(delay) {
  clearTimeout(state.syncTimer);
  state.syncTimer = setTimeout(syncNow, delay);
}

const syncingDays = new Set();

/**
 * Sync one day (the open day, or a previous day left dirty) plus the index.
 * Works from localStorage snapshots so it is safe after navigating away.
 * Returns true if the merge changed the open day's content.
 */
async function syncDay(date) {
  if (syncingDays.has(date)) return false;
  syncingDays.add(date);
  try {
    const isOpen = date === state.date;
    const local = isOpen ? state.entry : LS.get('entry:' + date, null);
    const base = isOpen ? state.base : LS.get('base:' + date, null);
    if (!local) return false;
    // Merge with whatever is in Drive now (Yifat may have written meanwhile).
    const remote = await state.store.loadEntry(date);
    const merged = L.mergeEntries(local, remote, base);
    const changedByMerge = JSON.stringify(stripTransient(merged)) !==
                           JSON.stringify(stripTransient(local));
    await state.store.saveEntry(merged);
    const newBase = JSON.parse(JSON.stringify(stripTransient(merged)));
    LS.set('entry:' + date, merged);
    LS.set('base:' + date, newBase);
    LS.set('dirty:' + date, false);
    if (isOpen) {
      state.entry = merged;
      state.base = newBase;
      state.dirty = false;
    }
    // Index: merge remote index (freezes, other days) with ours, apply day.
    const remoteIndex = await state.store.loadIndex();
    state.index = L.applyEntryToIndex(
      L.mergeIndex(state.index, remoteIndex), merged);
    await state.store.saveIndex(state.index);
    state.indexDirty = false;
    LS.set('index', state.index);
    return isOpen && changedByMerge;
  } finally {
    syncingDays.delete(date);
  }
}

async function syncNow() {
  if (state.syncing) { scheduleSync(1000); return; }
  if (!state.dirty && !state.indexDirty) { setSyncStatus('ok'); return; }
  if (!navigator.onLine && !DEMO_MODE) { setSyncStatus('offline'); scheduleSync(15000); return; }
  state.syncing = true;
  setSyncStatus('syncing');
  try {
    const changedByMerge = await syncDay(state.date);
    state.retryDelay = 2000;
    setSyncStatus('ok');
    if (changedByMerge) renderEntryPreservingCaret();
    renderStreakChip();
    if (!$('#view-feed').hidden) renderFeed();
    if (!$('#view-calendar').hidden) renderCalendar();
    if (!$('#view-streak').hidden) renderStreak();
  } catch (err) {
    console.warn('sync failed, will retry', err);
    setSyncStatus(navigator.onLine ? 'pending' : 'offline');
    scheduleSync(state.retryDelay);
    state.retryDelay = Math.min(state.retryDelay * 2, 60000);
  } finally {
    state.syncing = false;
  }
}

function setSyncStatus(kind) {
  const el = $('#sync-status');
  const labels = DEMO_MODE
    ? { ok: 'נשמר במכשיר (הדגמה) ✓', pending: 'שומר…', syncing: 'שומר…', offline: 'אופליין' }
    : { ok: 'נשמר ב־Drive ✓', pending: 'ממתין לסנכרון…', syncing: 'מסנכרן ל־Drive…', offline: 'אופליין — יסונכרן כשתחזור הקליטה' };
  el.textContent = labels[kind] || '';
  el.className = 'sync-status ' + (kind === 'ok' ? 'ok' : kind === 'offline' ? 'offline' : 'pending');
}

/** Index overlaid with every locally-held entry, so unsynced days count too. */
function effectiveIndex() {
  let idx = state.index;
  for (const key of LS.keys('entry:')) {
    const e = LS.get(key, null);
    if (e && e.date) idx = L.applyEntryToIndex(idx, e);
  }
  if (state.entry) idx = L.applyEntryToIndex(idx, state.entry);
  return idx;
}

function streakInfo() {
  const idx = effectiveIndex();
  return L.computeStreak(Object.keys(idx.entries), idx.meta.freezes,
    L.todayISO(), idx.meta.longestStreakSeed);
}

/* =====================================================================
 * Entry view
 * ===================================================================== */

const dateFmt = new Intl.DateTimeFormat('he-IL',
  { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const monthFmt = new Intl.DateTimeFormat('he-IL', { month: 'long', year: 'numeric' });

async function openDay(date) {
  // Flush the day we're leaving in the background (locally it is already
  // safe either way; syncDay works from the localStorage snapshot).
  if (state.entry && state.dirty && state.date !== date) {
    saveLocalEntry();
    syncDay(state.date).catch((e) => console.warn('background sync failed', e));
  }
  state.date = date;
  state.entry = LS.get('entry:' + date, null) || L.emptyEntry(date);
  state.base = LS.get('base:' + date, null);
  state.dirty = LS.get('dirty:' + date, false);
  renderEntry();
  setSyncStatus(state.dirty ? 'pending' : 'ok');
  if (state.dirty) scheduleSync(500);

  // Pull the Drive version in the background and merge.
  try {
    const remote = await state.store.loadEntry(date);
    if (state.date !== date || !remote) return;
    const merged = L.mergeEntries(state.entry, remote, state.base);
    const changed = JSON.stringify(stripTransient(merged)) !==
                    JSON.stringify(stripTransient(state.entry));
    state.entry = merged;
    if (!state.dirty) {
      state.base = JSON.parse(JSON.stringify(stripTransient(remote)));
    }
    saveLocalEntry();
    if (changed) renderEntryPreservingCaret();
    if (state.dirty) scheduleSync(500);
  } catch (err) {
    console.warn('could not load remote entry', err);
    if (!DEMO_MODE) setSyncStatus(navigator.onLine ? 'pending' : 'offline');
  }
}

function renderEntry() {
  const d = L.parseISODate(state.date);
  $('#entry-date-label').textContent =
    new Intl.DateTimeFormat('he-IL', { month: 'long', year: 'numeric' }).format(d);
  $('#date-badge-dow').textContent =
    new Intl.DateTimeFormat('en-US', { weekday: 'short' }).format(d).toUpperCase();
  $('#date-badge-dom').textContent = d.getDate();
  $('#date-picker').value = state.date;
  const titleEl = $('#entry-title');
  if (titleEl.value !== state.entry.title.text) titleEl.value = state.entry.title.text;
  // Auto-title: with no manual title the Hebrew weekday shows as the
  // title (styled placeholder, derived at display time — never stored,
  // so it cannot conflict on sync). Typing replaces it; clearing the
  // field brings the weekday back.
  titleEl.placeholder = L.weekdayTitle(state.date);
  titleEl.classList.toggle('auto-title', !state.entry.title.text.trim());
  titleEl.style.color = state.showColors && state.entry.title.author &&
      state.entry.title.text.trim()
    ? CONFIG.AUTHORS[state.entry.title.author].color : '';
  document.body.classList.toggle('show-colors', state.showColors);
  $('#toggle-colors').setAttribute('aria-pressed', String(state.showColors));
  renderLegend();
  renderBlocks();
}

/** Round initial-letter avatar in the author's colour. */
function authorAvatar(id, cls) {
  const a = CONFIG.AUTHORS[id];
  if (!a) return '';
  return `<span class="avatar ${cls || ''}" style="background:${a.color}" ` +
    `title="${a.name}">${a.name[0]}</span>`;
}

function renderLegend() {
  const html = Object.entries(CONFIG.AUTHORS).map(([id, a]) =>
    `<span class="legend-author">${authorAvatar(id)}${a.name}</span>`).join('');
  $('#author-legend').innerHTML = html;
  $('#calendar-legend').innerHTML = html +
    '<span><span class="dot" style="background:#7cc4e8"></span>יום מוקפא ❄</span>';
}

function blockElement(block) {
  const wrap = document.createElement('div');
  wrap.className = 'block' + (block.type === 'photo' ? ' block-photo' : '') +
    (block.conflictOf ? ' conflict' : '');
  wrap.dataset.blockId = block.id;

  if (block.conflictOf) {
    const note = document.createElement('div');
    note.className = 'conflict-note';
    note.textContent = '⚠ גרסה נוספת של אותה פסקה (נכתבה במקביל) — ' +
      'אפשר למזג ידנית ולמחוק את המיותרת. שום טקסט לא נמחק.';
    wrap.appendChild(note);
  }

  if (block.type === 'photo') {
    // Photos normally render inside a grid (see photoGroupElement);
    // blockElement is only reached for a lone/conflict photo.
    wrap.appendChild(photoCell(block, [block]));
  } else {
    const div = document.createElement('div');
    div.className = 'block-text';
    div.contentEditable = 'true';
    div.dir = 'auto';
    div.dataset.placeholder = 'כתבו כאן…';
    div.setAttribute('role', 'textbox');
    div.setAttribute('aria-multiline', 'true');
    fillRuns(div, block.runs);
    wrap.appendChild(div);
  }

  const meta = document.createElement('div');
  meta.className = 'block-meta';
  const author = CONFIG.AUTHORS[block.author];
  const editor = CONFIG.AUTHORS[block.lastEditor];
  let metaText = author ? author.name : '';
  if (editor && block.lastEditor !== block.author) metaText += ' · נערך על ידי ' + editor.name;
  const span = document.createElement('span');
  span.innerHTML = (author ? authorAvatar(block.author) : '') ;
  const nameSpan = document.createElement('span');
  nameSpan.textContent = metaText;
  if (author) nameSpan.style.color = author.color;
  span.appendChild(nameSpan);
  const del = document.createElement('button');
  del.className = 'block-delete';
  del.textContent = 'מחק';
  del.title = 'מחיקת הפסקה';
  del.addEventListener('click', () => deleteBlock(block.id));
  meta.append(span);
  if (block.type !== 'photo') meta.appendChild(del);
  wrap.appendChild(meta);
  return wrap;
}

function fillRuns(div, runs) {
  div.textContent = '';
  (runs || []).forEach((run) => {
    const span = document.createElement('span');
    span.className = 'run run-' + run.author;
    span.textContent = run.text;
    div.appendChild(span);
  });
}

function renderBlocks() {
  const container = $('#blocks');
  container.textContent = '';
  if (!state.entry.blocks.length) {
    const empty = document.createElement('div');
    empty.className = 'entry-empty';
    empty.innerHTML = '<div class="entry-empty-icon">✎</div>' +
      '<p>היום הזה עוד ריק.<br>כתבו משהו קטן, או הוסיפו תמונה — הרצף יודה לכם.</p>';
    container.appendChild(empty);
    return;
  }
  // Consecutive photos collapse into one Waffle-style grid.
  L.groupBlocks(state.entry.blocks).forEach((group) => {
    if (group.type === 'photos') container.appendChild(photoGroupElement(group.blocks));
    else container.appendChild(blockElement(group.block));
  });
}

/** One grid cell for a photo block. `siblings` = the day's photo run. */
function photoCell(block, siblings) {
  const cell = document.createElement('button');
  cell.type = 'button';
  cell.className = 'photo-cell';
  cell.dataset.blockId = block.id;
  cell.setAttribute('aria-label', block.name || 'תמונה');
  const img = document.createElement('img');
  img.alt = block.name || 'תמונה';
  img.loading = 'lazy';
  cell.appendChild(img);
  if (block.uploading) {
    if (block.localPreview) img.src = block.localPreview;
    const p = document.createElement('span');
    p.className = 'photo-progress';
    p.textContent = 'מעלה… ' + (block.progress || 0) + '%';
    cell.appendChild(p);
  } else if (block.fileId) {
    state.store.photoSrc(block)
      .then((src) => { if (src) img.src = src; })
      .catch(() => { cell.classList.add('photo-broken'); img.alt = 'לא ניתן לטעון כרגע'; });
  }
  const author = CONFIG.AUTHORS[block.author];
  if (author) {
    const chip = document.createElement('span');
    chip.className = 'photo-author';
    chip.style.background = author.color;
    chip.textContent = author.name[0];
    chip.title = 'הועלה על ידי ' + author.name;
    cell.appendChild(chip);
  }
  cell.addEventListener('click', (e) => {
    e.stopPropagation();
    openLightbox(siblings, siblings.indexOf(block));
  });
  return cell;
}

/** Waffle-style rounded photo grid for a run of consecutive photos. */
function photoGroupElement(photos) {
  const wrap = document.createElement('div');
  wrap.className = 'block photo-group cols-' + L.photoGridColumns(photos.length) +
    (photos.length === 1 ? ' single' : '');
  photos.forEach((b) => wrap.appendChild(photoCell(b, photos)));
  return wrap;
}

/* ---------------- lightbox ---------------- */

const lightbox = { photos: [], index: 0 };

async function openLightbox(photos, index) {
  const viewable = (photos || []).filter((b) => b.fileId || b.localPreview);
  if (!viewable.length) return;
  lightbox.photos = viewable;
  lightbox.index = Math.max(0, Math.min(index, viewable.length - 1));
  $('#lightbox').hidden = false;
  document.body.classList.add('lb-open');
  await showLightboxPhoto();
}

function closeLightbox() {
  $('#lightbox').hidden = true;
  document.body.classList.remove('lb-open');
  $('#lb-img').removeAttribute('src');
}

async function showLightboxPhoto() {
  const block = lightbox.photos[lightbox.index];
  if (!block) return;
  const img = $('#lb-img');
  img.alt = block.name || 'תמונה';
  img.removeAttribute('src');
  try {
    img.src = block.localPreview || await state.store.photoSrc(block);
  } catch { img.alt = 'לא ניתן לטעון את התמונה כרגע'; }
  $('#lb-counter').textContent =
    (lightbox.index + 1) + ' / ' + lightbox.photos.length;
  const author = CONFIG.AUTHORS[block.author];
  const chip = $('#lb-author');
  chip.innerHTML = author
    ? authorAvatar(block.author) + '<span>הועלה על ידי ' + author.name + '</span>' : '';
  $('#lb-prev').hidden = lightbox.photos.length < 2;
  $('#lb-next').hidden = lightbox.photos.length < 2;
  // Preload neighbours so swiping feels instant.
  [lightbox.index - 1, lightbox.index + 1].forEach((i) => {
    const n = lightbox.photos[i];
    if (n && n.fileId) state.store.photoSrc(n).catch(() => {});
  });
}

function lightboxStep(delta) {
  const n = lightbox.photos.length;
  if (n < 2) return;
  lightbox.index = (lightbox.index + delta + n) % n;
  showLightboxPhoto();
}

function wireLightbox() {
  $('#lb-close').addEventListener('click', closeLightbox);
  $('#lightbox').addEventListener('click', (e) => {
    if (e.target.id === 'lightbox') closeLightbox();
  });
  // RTL: "next" is to the left, like turning a Hebrew page.
  $('#lb-next').addEventListener('click', () => lightboxStep(1));
  $('#lb-prev').addEventListener('click', () => lightboxStep(-1));
  $('#lb-delete').addEventListener('click', () => {
    const block = lightbox.photos[lightbox.index];
    if (!block) return;
    closeLightbox();
    deleteBlock(block.id); // asks for confirmation, tombstones, re-renders
  });
  document.addEventListener('keydown', (e) => {
    if ($('#lightbox').hidden) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowLeft') lightboxStep(1);
    else if (e.key === 'ArrowRight') lightboxStep(-1);
  });
  let touchX = null;
  const lb = $('#lightbox');
  lb.addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; },
    { passive: true });
  lb.addEventListener('touchend', (e) => {
    if (touchX === null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    touchX = null;
    if (Math.abs(dx) < 48) return;
    lightboxStep(dx < 0 ? 1 : -1); // swipe left = next
  }, { passive: true });
}

/** Re-render after a merge without losing the caret mid-sentence. */
function renderEntryPreservingCaret() {
  const active = document.activeElement;
  const wrap = active && active.closest ? active.closest('.block') : null;
  const blockId = wrap ? wrap.dataset.blockId : null;
  const offset = blockId ? caretOffset(active) : null;
  renderEntry();
  if (blockId) {
    const el = document.querySelector(
      `.block[data-block-id="${CSS.escape(blockId)}"] .block-text`);
    if (el) { el.focus(); setCaretOffset(el, offset); }
  }
}

function caretOffset(el) {
  const sel = window.getSelection();
  if (!sel.rangeCount) return 0;
  const range = sel.getRangeAt(0).cloneRange();
  range.selectNodeContents(el);
  range.setEnd(sel.getRangeAt(0).endContainer, sel.getRangeAt(0).endOffset);
  return range.toString().length;
}

function setCaretOffset(el, offset) {
  const sel = window.getSelection();
  const range = document.createRange();
  let remaining = offset;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (remaining <= node.length) {
      range.setStart(node, remaining);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    remaining -= node.length;
  }
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function findBlock(id) { return state.entry.blocks.find((b) => b.id === id); }

function touchBlock(block) {
  block.lastEditor = state.author;
  block.updatedAt = now();
  state.entry.updatedAt = now();
}

function deleteBlock(id) {
  const block = findBlock(id);
  if (!block) return;
  const what = block.type === 'photo' ? 'התמונה' : 'הפסקה';
  if (!confirm(`למחוק את ${what}?`)) return;
  state.entry.blocks = state.entry.blocks.filter((b) => b.id !== id);
  state.entry.deletedBlocks = (state.entry.deletedBlocks || [])
    .filter((t) => t.id !== id)
    .concat([{ id, deletedAt: now() }]);
  state.entry.updatedAt = now();
  markDirty();
  renderBlocks();
}

function addTextBlock(afterId, runs) {
  const block = {
    id: uid(), type: 'text', author: state.author, lastEditor: state.author,
    createdAt: now(), updatedAt: now(), runs: runs || [],
  };
  const idx = afterId ? state.entry.blocks.findIndex((b) => b.id === afterId) : -1;
  if (idx === -1) state.entry.blocks.push(block);
  else state.entry.blocks.splice(idx + 1, 0, block);
  state.entry.updatedAt = now();
  markDirty();
  renderBlocks();
  const el = document.querySelector(
    `.block[data-block-id="${CSS.escape(block.id)}"] .block-text`);
  if (el) { el.focus(); setCaretOffset(el, 0); }
  return block;
}

/* Editor events (delegated; blocks re-render often) */
function wireEditor() {
  const container = $('#blocks');
  let colorTimer = null;

  container.addEventListener('input', (e) => {
    const div = e.target.closest('.block-text');
    if (!div) return;
    const block = findBlock(div.closest('.block').dataset.blockId);
    if (!block) return;
    // contenteditable may inject <br>/<div>; innerText normalises to plain text.
    const text = div.innerText.replace(/\n+$/, '');
    block.runs = L.applyTextEdit(block.runs, text, state.author);
    touchBlock(block);
    markDirty();
    // Refresh author colours after a short pause, preserving the caret.
    clearTimeout(colorTimer);
    colorTimer = setTimeout(() => {
      if (document.activeElement === div) {
        const offset = caretOffset(div);
        fillRuns(div, block.runs);
        setCaretOffset(div, offset);
      } else {
        fillRuns(div, block.runs);
      }
    }, 900);
  });

  container.addEventListener('keydown', (e) => {
    const div = e.target.closest('.block-text');
    if (!div) return;
    const block = findBlock(div.closest('.block').dataset.blockId);
    if (!block) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const offset = caretOffset(div);
      const text = L.runsToText(block.runs);
      const afterRuns = L.sliceRuns(block.runs, offset, text.length);
      block.runs = L.sliceRuns(block.runs, 0, offset);
      touchBlock(block);
      addTextBlock(block.id, afterRuns);
    } else if (e.key === 'Backspace' && caretOffset(div) === 0 &&
               L.runsToText(block.runs).length === 0) {
      e.preventDefault();
      const idx = state.entry.blocks.findIndex((b) => b.id === block.id);
      const prev = state.entry.blocks[idx - 1];
      state.entry.blocks = state.entry.blocks.filter((b) => b.id !== block.id);
      state.entry.deletedBlocks = (state.entry.deletedBlocks || [])
        .concat([{ id: block.id, deletedAt: now() }]);
      state.entry.updatedAt = now();
      markDirty();
      renderBlocks();
      if (prev && prev.type === 'text') {
        const el = document.querySelector(
          `.block[data-block-id="${CSS.escape(prev.id)}"] .block-text`);
        if (el) { el.focus(); setCaretOffset(el, L.runsToText(prev.runs).length); }
      }
    }
  });

  $('#entry-title').addEventListener('input', (e) => {
    state.entry.title = { text: e.target.value, author: state.author, updatedAt: now() };
    state.entry.updatedAt = now();
    e.target.style.color = state.showColors && e.target.value.trim()
      ? CONFIG.AUTHORS[state.author].color : '';
    e.target.classList.toggle('auto-title', !e.target.value.trim());
    markDirty();
  });

  $('#add-paragraph').addEventListener('click', () => {
    const last = state.entry.blocks[state.entry.blocks.length - 1];
    addTextBlock(last ? last.id : null);
  });

  $('#add-photo').addEventListener('click', () => $('#photo-input').click());
  $('#photo-input').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length) addPhotos(files);
  });

  $('#toggle-colors').addEventListener('click', () => {
    state.showColors = !state.showColors;
    LS.set('showColors', state.showColors);
    renderEntry();
  });

  $('#prev-day').addEventListener('click', () => openDay(L.addDays(state.date, -1)));
  $('#next-day').addEventListener('click', () => openDay(L.addDays(state.date, 1)));
  $('#today-btn').addEventListener('click', () => openDay(L.todayISO()));
  $('#date-picker').addEventListener('change', (e) => {
    if (e.target.value) openDay(e.target.value);
  });
}

/**
 * Add several photos at once: all placeholders are appended first as
 * consecutive blocks, so they immediately group into one grid; uploads
 * then run one by one (gentler on flaky reception than parallel).
 */
async function addPhotos(files) {
  const blocks = files.map((file) => ({
    id: uid(), type: 'photo', author: state.author, lastEditor: state.author,
    createdAt: now(), updatedAt: now(), fileId: null, name: file.name,
    uploading: true, progress: 0, localPreview: URL.createObjectURL(file),
    _file: file,
  }));
  state.entry.blocks.push(...blocks);
  state.entry.updatedAt = now();
  saveLocalEntry();
  renderBlocks();
  let added = 0;
  for (const block of blocks) {
    const file = block._file;
    delete block._file;
    try {
      const { fileId, name } = await state.store.uploadPhoto(state.date, file, (pct) => {
        block.progress = pct;
        const el = document.querySelector(
          `.photo-cell[data-block-id="${CSS.escape(block.id)}"] .photo-progress`);
        if (el) el.textContent = 'מעלה… ' + pct + '%';
      });
      block.fileId = fileId;
      block.name = name;
      delete block.uploading;
      delete block.progress;
      delete block.localPreview;
      touchBlock(block);
      added++;
    } catch (err) {
      console.warn('photo upload failed', err);
      state.entry.blocks = state.entry.blocks.filter((b) => b.id !== block.id);
    }
    saveLocalEntry();
    renderBlocks();
  }
  if (added) {
    markDirty();
    toast(added === 1 ? 'התמונה נוספה ✓' : added + ' תמונות נוספו ✓');
  }
  if (added < files.length) toast('חלק מהתמונות לא עלו — נסו שוב כשיש קליטה');
}

/* =====================================================================
 * Feed / calendar / streak views
 * ===================================================================== */

function authorDots(authors) {
  return '<span class="author-avatars">' +
    (authors || []).map((id) => authorAvatar(id, 'small')).join('') + '</span>';
}

const feedEntryCache = new Map(); // date -> entry (for thumbnails/excerpts)
let feedObserver = null;

function renderFeed() {
  const idx = effectiveIndex();
  const dates = Object.keys(idx.entries).sort().reverse();
  const list = $('#feed-list');
  list.textContent = '';
  $('#feed-empty').hidden = dates.length > 0;
  if (feedObserver) feedObserver.disconnect();
  feedObserver = ('IntersectionObserver' in window)
    ? new IntersectionObserver((hits) => {
        hits.forEach((h) => {
          if (h.isIntersecting) {
            feedObserver.unobserve(h.target);
            hydrateFeedItem(h.target);
          }
        });
      }, { rootMargin: '400px' })
    : null;

  dates.slice(0, state.feedShown).forEach((date) => {
    const s = idx.entries[date];
    const d = L.parseISODate(date);
    const card = document.createElement('article');
    card.className = 'feed-item';
    card.dataset.date = date;
    card.innerHTML =
      `<div class="feed-head">` +
        `<span class="feed-date"><span class="dow"></span><span class="dom"></span></span>` +
        `<span class="feed-main"><span class="feed-title"></span>` +
        `<span class="feed-sub"></span></span>` +
      `</div>` +
      `<div class="feed-photos"></div>` +
      `<p class="feed-excerpt" hidden></p>`;
    card.querySelector('.dow').textContent =
      new Intl.DateTimeFormat('en-US', { weekday: 'short' }).format(d).toUpperCase();
    card.querySelector('.dom').textContent = d.getDate();
    // Auto-title: weekday when no manual title was stored.
    card.querySelector('.feed-title').textContent =
      L.displayTitle(s.title, date);
    card.querySelector('.feed-sub').innerHTML =
      authorDots(s.authors) +
      `<span>${monthFmt.format(d)}</span>` +
      (s.photoCount ? `<span>🖼 ${s.photoCount}</span>` : '');
    card.addEventListener('click', () => { openDay(date); showView('entry'); });
    list.appendChild(card);
    if (feedObserver) feedObserver.observe(card);
    else hydrateFeedItem(card);
  });
  $('#feed-more').hidden = dates.length <= state.feedShown;
}

/** Lazily load a feed day's entry to show its photo grid + text excerpt. */
async function hydrateFeedItem(card) {
  const date = card.dataset.date;
  if (!date || card.dataset.hydrated) return;
  card.dataset.hydrated = '1';
  let entry = feedEntryCache.get(date) || LS.get('entry:' + date, null);
  if (!entry) {
    try { entry = await state.store.loadEntry(date); } catch { entry = null; }
  }
  if (!entry || !card.isConnected) return;
  feedEntryCache.set(date, entry);

  const photos = (entry.blocks || []).filter((b) => b.type === 'photo' && b.fileId);
  if (photos.length) {
    const shown = photos.slice(0, 6);
    const grid = document.createElement('div');
    grid.className = 'photo-group cols-' + L.photoGridColumns(shown.length) +
      (shown.length === 1 ? ' single' : '');
    shown.forEach((b, i) => {
      const cell = photoCell(b, photos);
      if (i === shown.length - 1 && photos.length > shown.length) {
        const more = document.createElement('span');
        more.className = 'photo-more';
        more.textContent = '+' + (photos.length - shown.length);
        cell.appendChild(more);
      }
      grid.appendChild(cell);
    });
    card.querySelector('.feed-photos').appendChild(grid);
  }
  const firstText = (entry.blocks || []).find(
    (b) => b.type === 'text' && L.runsToText(b.runs).trim());
  if (firstText) {
    const ex = card.querySelector('.feed-excerpt');
    ex.textContent = L.runsToText(firstText.runs).trim();
    ex.hidden = false;
  }
}

function renderCalendar() {
  const [y, m] = state.calMonth.split('-').map(Number);
  $('#calendar-title').textContent = monthFmt.format(new Date(y, m - 1, 1));
  const idx = effectiveIndex();
  const freezes = new Set(idx.meta.freezes);
  const first = new Date(y, m - 1, 1);
  const startOffset = first.getDay(); // Sunday-first, like Waffle
  const grid = $('#calendar-grid');
  grid.textContent = '';
  for (let i = 0; i < 42; i++) {
    const d = new Date(y, m - 1, 1 - startOffset + i);
    const iso = L.toISODate(d);
    const summary = idx.entries[iso];
    const btn = document.createElement('button');
    btn.className = 'cal-day' +
      (d.getMonth() !== m - 1 ? ' other-month' : '') +
      (iso === L.todayISO() ? ' today' : '') +
      (summary ? ' has-entry' : '');
    let inner = `<span>${d.getDate()}</span>`;
    if (summary) {
      inner += '<span class="cal-dots">' + (summary.authors || []).map((id) =>
        CONFIG.AUTHORS[id]
          ? `<span class="dot" style="background:${CONFIG.AUTHORS[id].color}"></span>` : ''
      ).join('') + '</span>';
    } else if (freezes.has(iso)) {
      inner += '<span class="cal-freeze">❄</span>';
    } else {
      inner += '<span class="cal-dots"></span>';
    }
    btn.innerHTML = inner;
    btn.addEventListener('click', () => { openDay(iso); showView('entry'); });
    grid.appendChild(btn);
  }
  renderLegend();
}

function renderStreak() {
  const idx = effectiveIndex();
  const s = streakInfo();
  $('#streak-current').textContent = s.current;
  $('#streak-longest').textContent = s.longest.toLocaleString('he-IL');
  $('#streak-note').textContent = s.todayCovered
    ? 'היום כבר כתוב — הרצף בטוח ✓'
    : 'עוד לא נכתב היום. הרצף נשמר עד סוף היום.';
  renderStreakChip();

  // Current week strip (Mon..Sun).
  const today = L.todayISO();
  const monday = L.addDays(today, -((L.parseISODate(today).getDay() + 6) % 7));
  const strip = $('#week-strip');
  strip.textContent = '';
  const freezes = new Set(idx.meta.freezes);
  for (let i = 0; i < 7; i++) {
    const iso = L.addDays(monday, i);
    const div = document.createElement('div');
    div.className = 'week-day' +
      (idx.entries[iso] ? ' covered' : freezes.has(iso) ? ' frozen' : '') +
      (iso === today ? ' today' : '');
    div.innerHTML = `<div>${['ב׳','ג׳','ד׳','ה׳','ו׳','ש׳','א׳'][i]}</div>` +
      `<div class="dom">${L.parseISODate(iso).getDate()}</div>` +
      `<div>${idx.entries[iso] ? '✓' : freezes.has(iso) ? '❄' : ''}</div>`;
    strip.appendChild(div);
  }

  // Freeze: protect yesterday if it was missed, otherwise today.
  const yesterday = L.addDays(today, -1);
  const target = (!idx.entries[yesterday] && !freezes.has(yesterday) && s.current === 0)
    ? yesterday
    : (!s.todayCovered ? today : null);
  const btn = $('#freeze-btn');
  if (target && L.canFreeze(idx.meta.freezes, today)) {
    btn.hidden = false;
    btn.textContent = target === today
      ? 'הקפא את הרצף להיום'
      : 'הקפא את הרצף לאתמול (הצלת הרצף)';
    btn.onclick = () => freezeDay(target);
  } else {
    btn.hidden = true;
  }
}

async function freezeDay(date) {
  if (!state.index.meta.freezes.includes(date)) {
    state.index.meta.freezes.push(date);
    state.index.meta.freezes.sort();
  }
  state.indexDirty = true;
  LS.set('index', state.index);
  renderStreak();
  toast('הרצף הוקפא ליום ' + dateFmt.format(L.parseISODate(date)) + ' ❄');
  scheduleSync(0);
}

function renderStreakChip() {
  $('#streak-count').textContent = streakInfo().current;
}

/* =====================================================================
 * Navigation / chrome
 * ===================================================================== */

function showView(name) {
  ['entry', 'feed', 'calendar', 'streak'].forEach((v) => {
    $('#view-' + v).hidden = v !== name;
  });
  document.querySelectorAll('#tabbar .tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.view === name);
  });
  if (name === 'feed') renderFeed();
  if (name === 'calendar') renderCalendar();
  if (name === 'streak') renderStreak();
  window.scrollTo(0, 0);
}

function renderAuthorChip() {
  const a = CONFIG.AUTHORS[state.author];
  $('#author-chip').innerHTML = authorAvatar(state.author) + `<span>${a.name}</span>`;
  $('#author-chip').title = DEMO_MODE
    ? 'מצב הדגמה: לחיצה מחליפה כותב, כדי לראות את הצבעים'
    : 'הכותב הנוכחי (לפי חשבון ה־Google)';
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

function wireChrome() {
  document.querySelectorAll('#tabbar .tab').forEach((t) => {
    t.addEventListener('click', () => showView(t.dataset.view));
  });
  $('#streak-chip').addEventListener('click', () => showView('streak'));
  $('#feed-more').addEventListener('click', () => {
    state.feedShown += 30;
    renderFeed();
  });
  $('#prev-month').addEventListener('click', () => shiftMonth(-1));
  $('#next-month').addEventListener('click', () => shiftMonth(1));
  $('#author-chip').addEventListener('click', () => {
    // In demo (or if the Google email is unmapped) allow switching author,
    // so both colours can be tried before Yifat is connected.
    if (DEMO_MODE || state.authorUnmapped) {
      state.author = state.author === 'zak' ? 'yifat' : 'zak';
      LS.set('author', state.author);
      renderAuthorChip();
      toast('עכשיו כותב: ' + CONFIG.AUTHORS[state.author].name);
    }
  });
  window.addEventListener('online', () => { if (state.dirty) scheduleSync(0); });
  window.addEventListener('offline', () => setSyncStatus('offline'));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveLocalEntry();
    else if (state.dirty) scheduleSync(0);
  });
}

function shiftMonth(delta) {
  const [y, m] = state.calMonth.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  state.calMonth = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  renderCalendar();
}

/* =====================================================================
 * Auth (Drive mode) + boot
 * ===================================================================== */

let tokenClient = null;
function initAuth() {
  return new Promise((resolve) => {
    const tryInit = () => {
      if (!window.google || !google.accounts || !google.accounts.oauth2) {
        setTimeout(tryInit, 200);
        return;
      }
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CONFIG.CLIENT_ID,
        scope: 'https://www.googleapis.com/auth/drive ' +
               'https://www.googleapis.com/auth/userinfo.email',
        callback: () => {}, // replaced per-request below
      });
      resolve();
    };
    tryInit();
  });
}

function requestToken(prompt) {
  return new Promise((resolve, reject) => {
    tokenClient.callback = (resp) => {
      if (resp && resp.access_token) resolve(resp.access_token);
      else reject(new Error('OAuth failed: ' + JSON.stringify(resp)));
    };
    tokenClient.error_callback = reject;
    tokenClient.requestAccessToken({ prompt });
  });
}

async function signIn() {
  const btn = $('#signin-btn');
  btn.disabled = true;
  btn.textContent = 'מתחבר…';
  try {
    await initAuth();
    const token = await requestToken(LS.get('signedIn', false) ? '' : 'consent');
    state.store.accessToken = token;
    state.store.onAuthExpired = () => requestToken('');
    // Map the Google account to an author by email.
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: 'Bearer ' + token },
    });
    const info = await res.json();
    const match = Object.entries(CONFIG.AUTHORS)
      .find(([, a]) => a.email && info.email &&
        a.email.toLowerCase() === info.email.toLowerCase());
    if (match) {
      state.author = match[0];
      state.authorUnmapped = false;
    } else {
      state.authorUnmapped = true; // solo phase: keep chosen author, allow switch
    }
    LS.set('author', state.author);
    LS.set('signedIn', true);
    await startApp();
  } catch (err) {
    console.warn('sign-in failed', err);
    btn.disabled = false;
    btn.textContent = 'התחבר עם Google';
    toast('ההתחברות נכשלה. נסו שוב.');
  }
}

async function startApp() {
  if (state.started) return;
  state.started = true;
  $('#signin').hidden = true;
  $('#app').hidden = false;
  $('#tabbar').hidden = false;
  $('#demo-badge').hidden = !DEMO_MODE;

  await state.store.init && state.store.init();
  state.index = LS.get('index', null) || L.emptyIndex();
  renderAuthorChip();
  wireEditor();
  wireChrome();
  wireLightbox();
  await openDay(L.todayISO());
  renderStreakChip();

  // Refresh the index from the store in the background.
  try {
    const remoteIndex = await state.store.loadIndex();
    if (remoteIndex) {
      state.index = L.mergeIndex(state.index, remoteIndex);
      LS.set('index', state.index);
      renderStreakChip();
    }
  } catch (err) { console.warn('index load failed', err); }

  // Any locally dirty days from previous sessions sync in the background.
  LS.keys('dirty:')
    .filter((k) => LS.get(k, false))
    .map((k) => k.slice('dirty:'.length))
    .filter((d) => d !== state.date)
    .forEach((d) => syncDay(d).catch((e) =>
      console.warn('background sync of', d, 'failed; will retry on open', e)));
  if (state.dirty || state.indexDirty) scheduleSync(500);
}

document.addEventListener('DOMContentLoaded', () => {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((e) =>
      console.warn('service worker registration failed', e));
  }
  if (DEMO_MODE) {
    startApp();
  } else {
    $('#signin').hidden = false;
    $('#signin-btn').addEventListener('click', signIn);
    // Returning users: try a silent token first, fall back to the button.
    if (LS.get('signedIn', false)) signIn();
  }
});
