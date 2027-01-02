'use strict';
/* =====================================================================
 * היומן של זאק ויפעת — Drive-first couple journal (PWA, no build step)
 *
 * Reliability model (the whole point):
 *   1. Every keystroke is written to localStorage immediately.
 *   2. A background sync merges with Drive and uploads ~350ms after a
 *      typing pause (at least every ~1.2s while typing continuously),
 *      retrying with backoff until Drive confirms. No Save button.
 *   3. While a day is open and the tab is visible, the day is polled
 *      adaptively (700ms while either side is typing, 2s idle; cheap
 *      revision check first) so Zak and Yifat see each other in ~1-2s
 *      via Drive — on phone or computer alike.
 *   4. When both devices have the same day open, a WebRTC data channel
 *      connects them directly (signaling through small files in the
 *      Drive journal folder, no third-party server) and typing appears
 *      sub-second. Drive remains the source of truth; the channel is
 *      only a fast lane, with silent fallback to the Drive lane.
 *      Merges are three-way and deterministic (logic.js).
 *   5. The header always shows the sync state.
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
 *   entryRevision(date)/indexRevision() -> cheap change token or null,
 *   cachedEntryRevision(date)/cachedIndexRevision() -> last known token,
 *   uploadPhoto(date, file, onProgress) -> {fileId, name},
 *   photoSrc(block) -> URL string for <img>
 * ===================================================================== */

function revisionHash(obj) {
  if (!obj) return null;
  const s = JSON.stringify(obj);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return 'h' + h.toString(36) + ':' + s.length;
}


/* =====================================================================
 * Persistent thumbnail cache (Zak: "למה כל פעם התמונות הקטנות
 * נטענות מחדש?"). Root cause was: calendar/feed downloaded the
 * FULL original photo every session and kept it only in an
 * in-memory Map. Now thumbnails are downscaled once (~320px covers,
 * ~720px entry grid) and persist in IndexedDB on this device, keyed
 * by Drive fileId + size bucket, LRU-evicted under a byte cap.
 * Revisiting calendar/feed/entry = zero network, instant decode.
 * Cache never leaves the device; sign-out clears it.
 * ===================================================================== */
const ThumbCache = (() => {
  const DB_NAME = 'zyj-thumbs';
  const STORE = 'thumbs';
  const CAP_BYTES = 150 * 1024 * 1024; // ~thousands of small thumbs
  const CAP_COUNT = 6000;
  const MEM_CAP = 400;                 // object URLs held in memory
  const mem = new Map();               // key -> object URL (LRU order)
  const inflight = new Map();          // key -> Promise<url>
  let dbPromise = null;
  let statsCache = null;               // {count, bytes} for diagnostics

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!window.indexedDB) { resolve(null); return; }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    return dbPromise;
  }

  function tx(mode, fn) {
    return openDb().then((db) => {
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const t = db.transaction(STORE, mode);
          const store = t.objectStore(STORE);
          const out = fn(store);
          t.oncomplete = () => resolve(out && out._value);
          t.onerror = () => resolve(null);
          t.onabort = () => resolve(null);
        } catch { resolve(null); }
      });
    });
  }

  async function idbGet(key) {
    const rec = await tx('readonly', (store) => {
      const box = {};
      const req = store.get(key);
      req.onsuccess = () => { box._value = req.result || null; };
      return box;
    });
    if (rec && rec.blob) {
      // Refresh LRU timestamp occasionally (not on every hit).
      if (Date.now() - (rec.lastAccess || 0) > 86400000) {
        rec.lastAccess = Date.now();
        tx('readwrite', (store) => { store.put(rec); });
      }
      return rec;
    }
    return null;
  }

  async function idbPut(rec) {
    await tx('readwrite', (store) => { store.put(rec); });
    statsCache = null;
    evictIfNeeded(rec.key).catch(() => {});
  }

  async function allMeta() {
    const rows = await tx('readonly', (store) => {
      const box = {};
      const req = store.getAll();
      req.onsuccess = () => { box._value = req.result || []; };
      return box;
    });
    return (rows || []).map((r) => ({
      key: r.key, size: r.size || (r.blob && r.blob.size) || 0,
      lastAccess: r.lastAccess || 0,
    }));
  }

  async function evictIfNeeded(keepKey) {
    const meta = await allMeta();
    const evict = L.planThumbEviction(meta, CAP_BYTES, CAP_COUNT, keepKey);
    if (!evict.length) return;
    await tx('readwrite', (store) => {
      evict.forEach((k) => store.delete(k));
    });
    evict.forEach((k) => {
      const url = mem.get(k);
      if (url) { URL.revokeObjectURL(url); mem.delete(k); }
    });
    statsCache = null;
  }

  function memPut(key, url) {
    if (mem.has(key)) mem.delete(key);
    mem.set(key, url);
    while (mem.size > MEM_CAP) {
      const oldest = mem.keys().next().value;
      if (oldest === key) break;
      URL.revokeObjectURL(mem.get(oldest));
      mem.delete(oldest);
    }
    return url;
  }

  /** Downscale an image blob to maxDim JPEG. Null when undecodable. */
  async function downscaleBlob(blob, maxDim) {
    try {
      const bmp = await createImageBitmap(blob);
      const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
      if (scale >= 1 && blob.size < 250 * 1024) return blob;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      canvas.getContext('2d').drawImage(bmp, 0, 0,
        canvas.width, canvas.height);
      if (bmp.close) bmp.close();
      return await new Promise((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.82));
    } catch { return null; }
  }

  return {
    /**
     * Cache-first thumbnail URL. `fetchBlob` runs only on a miss and
     * should return the smallest source available (Drive
     * thumbnailLink or the original); we downscale + persist here.
     */
    async src(fileId, px, fetchBlob) {
      const key = L.thumbCacheKey(fileId, px);
      const hit = mem.get(key);
      if (hit) { mem.delete(key); mem.set(key, hit); return hit; }
      if (inflight.has(key)) return inflight.get(key);
      const job = (async () => {
        const rec = await idbGet(key);
        if (rec) return memPut(key, URL.createObjectURL(rec.blob));
        const blob = await fetchBlob();
        if (!blob) return '';
        const small = await downscaleBlob(blob, L.thumbSizeBucket(px));
        const keep = small || blob;
        const url = memPut(key, URL.createObjectURL(keep));
        idbPut({ key, blob: keep, size: keep.size,
          lastAccess: Date.now() }).catch(() => {});
        return url;
      })();
      inflight.set(key, job);
      try { return await job; }
      finally { inflight.delete(key); }
    },
    /** Synchronous memory hit (instant paint, no await) or null. */
    peek(fileId, px) {
      return mem.get(L.thumbCacheKey(fileId, px)) || null;
    },
    async stats() {
      if (statsCache) return statsCache;
      const meta = await allMeta();
      statsCache = {
        count: meta.length,
        bytes: meta.reduce((n, r) => n + r.size, 0),
      };
      return statsCache;
    },
    async clear() {
      mem.forEach((url) => URL.revokeObjectURL(url));
      mem.clear();
      statsCache = null;
      await tx('readwrite', (store) => { store.clear(); });
    },
  };
})();


class DemoStore {
  async init() { seedDemoIfNeeded(); }
  async loadIndex() { return LS.get('demo:index', null); }
  async saveIndex(index) { LS.set('demo:index', index); }
  async loadSearchIndex() { return LS.get('demo:search-index', null); }
  async saveSearchIndex(index) { LS.set('demo:search-index', index); }
  async searchIndexRevision() {
    return revisionHash(LS.get('demo:search-index', null));
  }
  cachedSearchIndexRevision() {
    return revisionHash(LS.get('demo:search-index', null));
  }
  async loadEntry(date) { return LS.get('demo:entry:' + date, null); }
  async saveEntry(entry) { LS.set('demo:entry:' + entry.date, stripTransient(entry)); }
  async entryRevision(date) { return revisionHash(LS.get('demo:entry:' + date, null)); }
  async indexRevision() { return revisionHash(LS.get('demo:index', null)); }
  cachedEntryRevision(date) { return revisionHash(LS.get('demo:entry:' + date, null)); }
  cachedIndexRevision() { return revisionHash(LS.get('demo:index', null)); }
  async uploadPhoto(date, file) {
    // Downscale so demo photos fit in localStorage; real Drive keeps originals.
    const dataUrl = await downscaleToDataUrl(file, 1400, 0.82);
    const fileId = 'demo-' + uid();
    LS.set('demo:photo:' + fileId, dataUrl);
    return { fileId, name: file.name };
  }
  async photoSrc(block) { return LS.get('demo:photo:' + block.fileId, ''); }
  async thumbSrc(block) { return this.photoSrc(block); }
  async mediaSrc(block) { return this.photoSrc(block); }
  async uploadMedia(date, file) {
    // Demo voice notes live as data URLs (short clips only, localStorage).
    const dataUrl = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
    const fileId = 'demo-' + uid();
    LS.set('demo:photo:' + fileId, dataUrl);
    return { fileId, name: file.name };
  }
  // No P2P signaling in demo mode (single device, localStorage only).
  async listSignals() { return []; }
  async writeSignal() {}
  async deleteSignal() {}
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
  copy.blocks.forEach((b) => { delete b._file; delete b.localPosterPreview; });
  return copy;
}

/* ---------------- Google Drive store ---------------- */

class DriveStore {
  constructor() {
    this.accessToken = null;
    this.folderCache = LS.get('drive:folders', {}); // path -> folderId
    this.photoUrlCache = new Map();
    // fileId + revision per entry/index, so polling is one metadata
    // request and unchanged files are never re-downloaded.
    // Persisted across reloads: first poll/sync after boot must not
    // spend round-trips rediscovering files we already know.
    this.entryFiles = LS.get('drive:entryFiles', {}); // date -> {id, revision}
    this.indexFile = LS.get('drive:indexFile', null); // {id, revision}
    this.searchIndexFile = LS.get('drive:searchIndexFile', null);
    this.signalFiles = LS.get('drive:signalFiles', {});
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
    if (!res.ok) {
      const body = (await res.text()).slice(0, 500);
      const err = new Error('Drive API ' + res.status + ': ' + body.slice(0, 200));
      err.status = res.status;
      err.body = body;
      throw err;
    }
    return res;
  }

  /** List a folder's children by parent id. No name search anywhere:
   * Drive's name index lags behind creation (a just-written signal/
   * entry file can be invisible to name queries for seconds), while a
   * parent listing is consistent immediately. Match names locally. */
  async listChildren(parentId) {
    const q = encodeURIComponent(L.driveChildrenQuery(parentId));
    const res = await this.api(
      'https://www.googleapis.com/drive/v3/files?q=' + q +
      '&fields=files(id,name,mimeType,modifiedTime,md5Checksum,headRevisionId,size)' +
      '&pageSize=1000');
    const data = await res.json();
    return data.files || [];
  }
  async findChild(parentId, name) {
    const files = await this.listChildren(parentId);
    return files.find((f) => f.name === name) || null;
  }
  rememberEntryFile(date) {
    LS.set('drive:entryFiles', this.entryFiles);
  }
  rememberIndexFile() { LS.set('drive:indexFile', this.indexFile); }
  rememberSearchIndexFile() {
    LS.set('drive:searchIndexFile', this.searchIndexFile);
  }

  revisionOf(meta) {
    if (!meta) return null;
    return meta.headRevisionId || meta.md5Checksum ||
      (meta.modifiedTime ? meta.modifiedTime + ':' + (meta.size || '') : null) ||
      meta.id;
  }

  async fileMeta(fileId) {
    try {
      const res = await this.api(
        `https://www.googleapis.com/drive/v3/files/${fileId}` +
        '?fields=id,name,modifiedTime,md5Checksum,headRevisionId,size,trashed');
      const meta = await res.json();
      return meta.trashed ? null : meta;
    } catch (err) {
      if (String(err.message).includes('404')) return null;
      throw err;
    }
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

  /** Create or replace a JSON file. Returns {id, revision}. */
  async uploadJson(parentId, name, obj, knownFile) {
    const existing = knownFile && knownFile.id
      ? knownFile : await this.findChild(parentId, name);
    const body = JSON.stringify(obj);
    const fields = 'fields=id,modifiedTime,md5Checksum,headRevisionId,size';
    let meta;
    if (existing) {
      const res = await this.api(
        `https://www.googleapis.com/upload/drive/v3/files/${existing.id}` +
        `?uploadType=media&${fields}`,
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
      meta = await res.json().catch(() => ({ id: existing.id }));
    } else {
      const boundary = 'zyj' + uid();
      const multipart =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
        JSON.stringify({ name, parents: [parentId], mimeType: 'application/json' }) +
        `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
      const res = await this.api(
        `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&${fields}`, {
          method: 'POST',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body: multipart,
        });
      meta = await res.json();
    }
    return { id: meta.id, revision: this.revisionOf(meta) };
  }

  async locateEntryFile(date) {
    const cached = this.entryFiles[date];
    if (cached && cached.id) {
      const meta = await this.fileMeta(cached.id);
      if (meta) {
        this.entryFiles[date] = { id: meta.id, revision: this.revisionOf(meta) };
        this.rememberEntryFile(date);
        return this.entryFiles[date];
      }
      delete this.entryFiles[date];
    }
    const folder = await this.dayFolder(date, false);
    if (!folder) return null;
    const f = await this.findChild(folder, 'entry.json');
    if (!f) return null;
    this.entryFiles[date] = { id: f.id, revision: this.revisionOf(f) };
    this.rememberEntryFile(date);
    return this.entryFiles[date];
  }

  async locateIndexFile() {
    if (this.indexFile && this.indexFile.id) {
      const meta = await this.fileMeta(this.indexFile.id);
      if (meta) {
        this.indexFile = { id: meta.id, revision: this.revisionOf(meta) };
        this.rememberIndexFile();
        return this.indexFile;
      }
      this.indexFile = null;
    }
    const f = await this.findChild(CONFIG.JOURNAL_FOLDER_ID, 'index.json');
    if (!f) return null;
    this.indexFile = { id: f.id, revision: this.revisionOf(f) };
    this.rememberIndexFile();
    return this.indexFile;
  }

  async entryRevision(date) {
    const f = await this.locateEntryFile(date);
    return f ? f.revision : null;
  }
  async indexRevision() {
    const f = await this.locateIndexFile();
    return f ? f.revision : null;
  }
  cachedEntryRevision(date) {
    const f = this.entryFiles[date];
    return f ? f.revision : null;
  }
  cachedIndexRevision() { return this.indexFile ? this.indexFile.revision : null; }

  async loadIndex(knownRevision) {
    if (knownRevision && this.indexFile && this.indexFile.id) {
      const data = await this.downloadJson(this.indexFile.id);
      this.indexFile.revision = knownRevision;
      return data;
    }
    const f = await this.locateIndexFile();
    return f ? this.downloadJson(f.id) : null;
  }
  async saveIndex(index) {
    this.indexFile = await this.uploadJson(
      CONFIG.JOURNAL_FOLDER_ID, 'index.json', index, this.indexFile);
    this.rememberIndexFile();
  }
  async locateSearchIndexFile() {
    if (this.searchIndexFile && this.searchIndexFile.id) {
      const meta = await this.fileMeta(this.searchIndexFile.id);
      if (meta) {
        this.searchIndexFile = { id: meta.id, revision: this.revisionOf(meta) };
        this.rememberSearchIndexFile();
        return this.searchIndexFile;
      }
      this.searchIndexFile = null;
    }
    const f = await this.findChild(
      CONFIG.JOURNAL_FOLDER_ID, 'search-index.json');
    if (!f) return null;
    this.searchIndexFile = { id: f.id, revision: this.revisionOf(f) };
    this.rememberSearchIndexFile();
    return this.searchIndexFile;
  }
  async searchIndexRevision() {
    const f = await this.locateSearchIndexFile();
    return f ? f.revision : null;
  }
  cachedSearchIndexRevision() {
    return this.searchIndexFile ? this.searchIndexFile.revision : null;
  }
  async loadSearchIndex(knownRevision) {
    if (knownRevision && this.searchIndexFile && this.searchIndexFile.id) {
      const data = await this.downloadJson(this.searchIndexFile.id);
      this.searchIndexFile.revision = knownRevision;
      return data;
    }
    const f = await this.locateSearchIndexFile();
    return f ? this.downloadJson(f.id) : null;
  }
  async saveSearchIndex(index) {
    this.searchIndexFile = await this.uploadJson(
      CONFIG.JOURNAL_FOLDER_ID, 'search-index.json', index,
      this.searchIndexFile);
    this.rememberSearchIndexFile();
  }
  async loadEntry(date, knownRevision) {
    const cached = this.entryFiles[date];
    if (knownRevision && cached && cached.id) {
      const data = await this.downloadJson(cached.id);
      cached.revision = knownRevision;
      return data;
    }
    const f = await this.locateEntryFile(date);
    return f ? this.downloadJson(f.id) : null;
  }
  async saveEntry(entry) {
    const folder = await this.dayFolder(entry.date, true);
    this.entryFiles[entry.date] = await this.uploadJson(
      folder, 'entry.json', stripTransient(entry), this.entryFiles[entry.date]);
    this.rememberEntryFile(entry.date);
  }

  /* ---- WebRTC signaling files (presence/ subfolder) ----
   * One small JSON per device: presence + SDP offer/answer + ICE
   * candidates. They live inside the private journal folder, contain
   * no journal text, and expire by timestamp; each device deletes its
   * own file when it leaves the day. */
  async signalFolder(create) {
    if (create) return this.ensureFolder(CONFIG.JOURNAL_FOLDER_ID, 'presence', 'presence');
    if (this.folderCache.presence) return this.folderCache.presence;
    const found = await this.findChild(CONFIG.JOURNAL_FOLDER_ID, 'presence');
    if (!found) return null;
    this.folderCache.presence = found.id;
    LS.set('drive:folders', this.folderCache);
    return found.id;
  }
  async listSignals() {
    let folder = await this.signalFolder(false);
    if (!folder) return [];
    let files;
    try {
      files = await this.listChildren(folder);
    } catch (err) {
      // Cached presence folder id went stale (trashed/recreated):
      // forget it and rediscover once instead of failing forever.
      if (!String(err.message).includes('404')) throw err;
      delete this.folderCache.presence;
      LS.set('drive:folders', this.folderCache);
      folder = await this.signalFolder(false);
      if (!folder) return [];
      files = await this.listChildren(folder);
    }
    const signals = files.filter((f) => f.name.startsWith('signal-'));
    // Cache ids so our own signal writes PATCH directly, never a
    // name search; download peers in parallel, not one by one.
    signals.forEach((f) => {
      if (!this.signalFiles[f.name] || !this.signalFiles[f.name].id) {
        this.signalFiles[f.name] = { id: f.id, revision: this.revisionOf(f) };
      }
    });
    LS.set('drive:signalFiles', this.signalFiles);
    const out = await Promise.all(signals.map(async (f) => {
      try { return { name: f.name, data: await this.downloadJson(f.id) }; }
      catch (e) { return null; } // half-written/foreign file: ignore
    }));
    return out.filter(Boolean);
  }
  async writeSignal(name, obj) {
    const folder = await this.signalFolder(true);
    this.signalFiles[name] = await this.uploadJson(
      folder, name, obj, this.signalFiles[name]);
    LS.set('drive:signalFiles', this.signalFiles);
  }
  async deleteSignal(name) {
    const folder = await this.signalFolder(false);
    if (!folder) return;
    const known = this.signalFiles && this.signalFiles[name];
    const f = known && known.id ? known : await this.findChild(folder, name);
    if (!f) return;
    // Trash rather than permanent delete: works for the folder editor
    // even when the file is owned by the other account.
    await this.api(`https://www.googleapis.com/drive/v3/files/${f.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
    delete this.signalFiles[name];
    LS.set('drive:signalFiles', this.signalFiles);
  }

  /** Resumable upload — originals, chunked, survives flaky reception.
   *  Used for photos and voice notes alike (any file type). */
  async uploadPhoto(date, file, onProgress) {
    return this.uploadMedia(date, file, onProgress);
  }
  async uploadMedia(date, file, onProgress) {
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
    if (!result) throw new Error('Upload did not complete');
    return { fileId: result.id, name: file.name };
  }

  async photoSrc(block, opts) {
    // opts.thumb = display px: persistent downscaled cache, zero
    // network on revisit. No opts = full original (lightbox/video).
    if (opts && opts.thumb) return this.thumbSrc(block, opts.thumb);
    if (this.photoUrlCache.has(block.fileId)) return this.photoUrlCache.get(block.fileId);
    const res = await this.api(
      `https://www.googleapis.com/drive/v3/files/${block.fileId}?alt=media`);
    const url = URL.createObjectURL(await res.blob());
    this.photoUrlCache.set(block.fileId, url);
    return url;
  }

  /** Persistent thumbnail (IndexedDB): Drive's own thumbnailLink
   *  first (small download), original+downscale as fallback. */
  async thumbSrc(block, px) {
    return ThumbCache.src(block.fileId, px || 320, async () => {
      try {
        const metaRes = await this.api(
          `https://www.googleapis.com/drive/v3/files/${block.fileId}` +
          '?fields=thumbnailLink');
        const meta = await metaRes.json();
        if (meta.thumbnailLink) {
          const sized = meta.thumbnailLink.replace(/=s\d+$/, '=s' +
            L.thumbSizeBucket(px || 320));
          const r = await this.api(sized);
          const blob = await r.blob();
          if (blob && blob.size) return blob;
        }
      } catch { /* fall through to the original */ }
      const res = await this.api(
        `https://www.googleapis.com/drive/v3/files/${block.fileId}?alt=media`);
      return res.blob();
    });
  }
  async mediaSrc(block) { return this.photoSrc(block); }
}

/* =====================================================================
 * App state + sync engine
 * ===================================================================== */

const state = {
  store: DEMO_MODE ? new DemoStore() : new DriveStore(),
  author: LS.get('author', 'zak'),
  date: L.todayISO(),
  entry: null,        // current day, local copy (source of truth on device)
  base: null,         // last snapshot shared with Drive (merge ancestor)
  index: L.emptyIndex(),
  dirty: false,       // local changes not yet confirmed by the store
  dirtySince: 0,      // when the current dirty streak began (sync cap)
  syncing: false,
  syncQueued: false,  // a sync was requested while one was in flight
  retryDelay: 2000,
  syncTimer: null,
  showColors: LS.get('showColors', true),
  feedShown: 30,
  feedQuery: '',
  searchIndex: L.sanitizeSearchIndex(LS.get('searchIndex', null)),
  searchIndexDirty: false,
  searchIndexRevision: null,
  remoteSearchIndexCache: null,
  searchIndexSyncTimer: null,
  searchSort: LS.get('searchSort', 'relevance'),
  searchBackfill: { running: false, done: 0, total: 0 }, 
  calMonth: L.todayISO().slice(0, 7), // YYYY-MM
  started: false,
  // Co-editing: last revision seen per day + index, polling state.
  entryRevisions: {}, // date -> revision token last merged/uploaded
  indexRevision: null,
  pollTimer: null,
  pollInFlight: false,
  pollFailures: 0,
  lastIndexPollAt: 0,
  presenceTimer: null,
  pendingRemote: null, // remote entry held back during IME composition
  // Fast-lane activity tracking (adaptive cadence, logic.js).
  lastLocalEditAt: 0,
  lastRemoteEditAt: 0,
  presenceUntil: 0,
  quotaBackoffUntil: 0,
  nextPollAt: 0,
  // WebRTC direct channel (null in demo / before start).
  p2p: null,
  p2pLive: false,
  p2pPeerAuthor: null,
  p2pSendTimer: null,
  connState: DEMO_MODE ? 'drive' : 'searching', // searching|connecting|p2p|drive
  indexSyncTimer: null,
  // Diagnostics Zak can read back (mode + round-trip timings).
  diag: { uploadMs: null, downloadMs: null, lastSyncMs: null,
    pickerOpenMs: null },
  // Remote caret + typing indicator.
  localCaret: null,
  remoteCaret: null,       // {author, caret, at}
  typingAuthor: null,
  typingUntil: 0,
  presenceActivity: null,  // last remote edit {author, updatedAt}
  presenceBroadcastTimer: null,
  lastPresenceBroadcastAt: 0,
  entryLoadedFor: null, // date whose remote load finished (empty-past/skeleton)
  loadingDate: null,    // date currently loading with nothing cached
};

function saveLocalEntry() {
  if (state.entry) LS.set('entry:' + state.entry.date, state.entry);
  LS.set('base:' + state.date, state.base);
  LS.set('dirty:' + state.date, state.dirty);
}

function markDirty() {
  if (!state.dirty) state.dirtySince = now();
  state.dirty = true;
  state.lastLocalEditAt = now();
  feedEntryCache.delete(state.date); // feed thumbs/excerpt must not go stale
  saveLocalEntry();          // keystroke is safe on-device right now
  setSyncStatus('pending');
  p2pSendSoon();             // …appears on the other device at once (P2P)
  broadcastPresenceSoon();   // caret + "מקליד/ה…" on the other device
  scheduleSyncSoon();        // …and reaches Drive within ~a second
  acceleratePoll();          // …while we watch Drive closely for theirs
  renderStreakChip();
  celebrateStreakIfFirstToday();
}

/**
 * Co-editing cadence: upload ~350ms after a typing pause, but never let
 * continuous typing starve the sync — at most ~1.2s from the first
 * unsynced keystroke, so the other device (phone or computer) sees the
 * text in ~1-2s via Drive, and sub-second when the P2P lane is live.
 * Quota errors slow this down again (see noteQuotaError).
 */
function scheduleSyncSoon() {
  scheduleSync(L.uploadDelayMs({
    now: now(), dirtySince: state.dirtySince,
    quotaBackoffUntil: state.quotaBackoffUntil,
  }));
}

/** Drive said "slow down": stop the aggressive cadence for a minute. */
function notePossibleQuotaError(err) {
  if (L.isQuotaError(err)) {
    state.quotaBackoffUntil = now() + 60000;
    console.warn('Drive quota/rate limit; fast lane paused for 60s');
  }
}

/** A little joy: the moment today's entry first exists, the flame pulses. */
function celebrateStreakIfFirstToday() {
  const today = L.todayISO();
  if (state.date !== today || state.celebratedDate === today) return;
  if (!L.entryHasContent(state.entry)) return;
  state.celebratedDate = today;
  const s = streakInfo();
  const milestone = L.streakMilestone(s.current);
  if (milestone) {
    toast('🎉 ' + milestone + ' ימים ברצף! איזה הישג');
    confettiBurst();
    if (navigator.vibrate) navigator.vibrate([30, 60, 30, 60, 80]);
  } else {
    toast('🔥 הרצף נשמר להיום — ' + s.current + ' ימים ברצף');
    if (navigator.vibrate) navigator.vibrate([20, 40, 20]);
  }
  const chip = $('#streak-chip');
  chip.classList.remove('celebrate');
  void chip.offsetWidth; // restart the animation
  chip.classList.add('celebrate');
}

function scheduleSync(delay) {
  clearTimeout(state.syncTimer);
  state.syncTimer = setTimeout(syncNow, delay);
}

const syncingDays = new Set();

/**
 * Sync one day (the open day, or a previous day left dirty) plus the index.
 * Works from localStorage snapshots so it is safe after navigating away.
 * Before uploading it re-reads Drive (skipping the download when the
 * revision is unchanged) and three-way merges, so a simultaneous edit
 * from the other device is folded in, never overwritten. Uploads happen
 * only when the merge actually differs from what Drive already has.
 * Returns {changed, prevEntry} for the open day, for caret-aware render.
 */
async function syncDay(date) {
  if (syncingDays.has(date)) return { changed: false };
  syncingDays.add(date);
  try {
    const isOpen = date === state.date;
    const local = isOpen ? state.entry : LS.get('entry:' + date, null);
    const base = isOpen ? state.base : LS.get('base:' + date, null);
    if (!local) return { changed: false };
    const localUpdatedAt = local.updatedAt;
    const prevEntry = isOpen
      ? JSON.parse(JSON.stringify(stripTransient(local))) : null;

    // Remote: download only if the revision moved since we last merged.
    let remote = null;
    const rev = await state.store.entryRevision(date);
    if (rev && rev === state.entryRevisions[date] && base) {
      remote = base;
    } else {
      remote = await state.store.loadEntry(date, rev);
      state.entryRevisions[date] = state.store.cachedEntryRevision(date);
    }
    const activity = isOpen ? L.remoteActivity(base, remote, state.author, true) : null;
    const merged = L.mergeEntries(local, remote, base);
    const changedByMerge = !L.entriesEqual(merged, local);
    const needsUpload = !L.entriesEqual(merged, remote);
    if (needsUpload) {
      const upStart = performance.now();
      await state.store.saveEntry(merged);
      state.diag.uploadMs = performance.now() - upStart;
      state.entryRevisions[date] = state.store.cachedEntryRevision(date);
    }
    const newBase = JSON.parse(JSON.stringify(stripTransient(merged)));
    // Did the user keep typing in this day while the sync was in flight?
    // Then the newest keystrokes are not in what we just saved: stay dirty
    // and sync again, instead of clearing the flag and losing them.
    const stillOpen = date === state.date && state.entry === local;
    const editedDuringSync = stillOpen && local.updatedAt !== localUpdatedAt;
    LS.set('entry:' + date, editedDuringSync ? local : merged);
    LS.set('base:' + date, newBase);
    LS.set('dirty:' + date, editedDuringSync);
    // Only touch the open day if it is STILL the open day. A background
    // sync of a day the user has since navigated away from must never
    // clobber the newly opened day's state (found in testing 2026-12-28:
    // write, quickly switch day, sync completes -> wrong entry in state).
    if (stillOpen) {
      if (editedDuringSync) {
        // Keystrokes landed while uploading: fold them over the saved
        // snapshot instead of replacing the entry and dropping them.
        state.entry = L.mergeEntries(local, newBase, base);
        state.dirty = !L.entriesEqual(state.entry, newBase);
        LS.set('entry:' + date, state.entry);
        LS.set('dirty:' + date, state.dirty);
        if (state.dirty) scheduleSyncSoon();
      } else {
        state.entry = merged;
        state.dirty = false;
        state.dirtySince = 0;
      }
      state.base = newBase;
      if (activity) showPresence(activity);
    }
    // Index is DEFERRED (~5s, syncIndex below): the entry upload is
    // what the other device waits for, and it must never queue behind
    // an index download+upload round-trip. Apply locally now so
    // streak/feed are right on this device; upload shortly after.
    state.index = L.applyEntryToIndex(state.index, merged);
    state.indexDirty = true;
    LS.set('index', state.index);
    scheduleIndexSync(5000);
    noteEntryForSearch(merged);
    return { changed: stillOpen && changedByMerge, prevEntry };
  } finally {
    syncingDays.delete(date);
  }
}

let indexSyncing = false;
function scheduleIndexSync(delay) {
  clearTimeout(state.indexSyncTimer);
  state.indexSyncTimer = setTimeout(() => {
    syncIndex().catch((e) => console.warn('index sync failed', e));
  }, delay === undefined ? 5000 : delay);
}
/** Deferred index sync: merge remote (freezes, other days), upload
 *  only if changed. Runs ~5s after entry syncs, never blocking them. */
async function syncIndex() {
  if (indexSyncing || !state.indexDirty) return;
  if (!navigator.onLine && !DEMO_MODE) { scheduleIndexSync(15000); return; }
  indexSyncing = true;
  try {
    const iRev = await state.store.indexRevision();
    let remoteIndex;
    if (iRev && iRev === state.indexRevision && state.remoteIndexCache) {
      remoteIndex = state.remoteIndexCache;
    } else {
      remoteIndex = await state.store.loadIndex(iRev);
      state.remoteIndexCache = remoteIndex;
    }
    state.indexRevision = state.store.cachedIndexRevision();
    const mergedIndex = L.mergeIndex(state.index, remoteIndex);
    state.index = mergedIndex;
    if (JSON.stringify(mergedIndex) !== JSON.stringify(remoteIndex)) {
      await state.store.saveIndex(mergedIndex);
      state.indexRevision = state.store.cachedIndexRevision();
      state.remoteIndexCache = mergedIndex;
    }
    state.indexDirty = false;
    LS.set('index', state.index);
    renderStreakChip();
  } catch (err) {
    notePossibleQuotaError(err);
    scheduleIndexSync(15000); // entry lane unaffected; retry later
  } finally {
    indexSyncing = false;
  }
}

/* ---- smart search index: local copy + search-index.json in Drive ----
 * Full-text docs live in search-index.json inside the private journal
 * folder (same trust boundary as entry.json files) and in a local
 * copy, so search is instant and works offline. No backend, no API
 * key, no cloud AI: ranking runs on this device (logic.js). Updates
 * are debounced behind entry sync and never block writing. */

function noteEntryForSearch(entry) {
  if (!entry || !entry.date) return;
  const before = JSON.stringify(state.searchIndex.entries[entry.date] || null);
  state.searchIndex = L.applyEntryToSearchIndex(state.searchIndex, entry, now());
  const after = JSON.stringify(state.searchIndex.entries[entry.date] || null);
  if (before === after) return;
  LS.set('searchIndex', state.searchIndex);
  state.searchIndexDirty = true;
  scheduleSearchIndexSync(5000);
  renderSearchStatus();
}

function scheduleSearchIndexSync(delay) {
  clearTimeout(state.searchIndexSyncTimer);
  state.searchIndexSyncTimer = setTimeout(() => {
    syncSearchIndex().catch((e) =>
      console.warn('search index sync failed', e));
  }, delay === undefined ? 5000 : delay);
}

let searchIndexSyncing = false;
async function syncSearchIndex() {
  if (searchIndexSyncing || !state.searchIndexDirty) return;
  if (!navigator.onLine && !DEMO_MODE) {
    scheduleSearchIndexSync(20000);
    return;
  }
  searchIndexSyncing = true;
  try {
    const rev = await state.store.searchIndexRevision();
    let remote;
    if (rev && rev === state.searchIndexRevision &&
        state.remoteSearchIndexCache) {
      remote = state.remoteSearchIndexCache;
    } else {
      remote = await state.store.loadSearchIndex(rev);
      state.remoteSearchIndexCache = remote;
    }
    state.searchIndexRevision = state.store.cachedSearchIndexRevision();
    const merged = L.mergeSearchIndex(state.searchIndex, remote);
    state.searchIndex = merged;
    LS.set('searchIndex', merged);
    if (JSON.stringify(merged) !==
        JSON.stringify(L.sanitizeSearchIndex(remote))) {
      await state.store.saveSearchIndex(merged);
      state.searchIndexRevision = state.store.cachedSearchIndexRevision();
      state.remoteSearchIndexCache = merged;
    }
    state.searchIndexDirty = false;
  } catch (err) {
    notePossibleQuotaError(err);
    scheduleSearchIndexSync(20000); // search stays local meanwhile
  } finally {
    searchIndexSyncing = false;
  }
}

/** Pull the shared search index once at boot (background, best-effort). */
async function loadRemoteSearchIndex() {
  try {
    const remote = await state.store.loadSearchIndex();
    state.searchIndexRevision = state.store.cachedSearchIndexRevision();
    state.remoteSearchIndexCache = remote;
    if (remote) {
      state.searchIndex = L.mergeSearchIndex(state.searchIndex, remote);
      LS.set('searchIndex', state.searchIndex);
    }
    // Anything already on this device joins the index for free.
    LS.keys('entry:').forEach((k) => {
      const e = LS.get(k, null);
      if (e && e.date) {
        state.searchIndex =
          L.applyEntryToSearchIndex(state.searchIndex, e, now());
      }
    });
    LS.set('searchIndex', state.searchIndex);
    renderSearchStatus();
    if (!$('#view-feed').hidden && state.feedQuery) renderFeed();
  } catch (err) {
    console.warn('search index load failed (local copy still works)', err);
  }
}

/**
 * Progressive backfill: fetch entry.json files for days not yet in the
 * search index, newest first, a few at a time with pauses — quota
 * friendly, invisible, and it stops when the tab is hidden/offline or
 * Drive pushes back. Feed hydration also feeds the index lazily.
 */
async function backfillSearchIndex() {
  if (state.searchBackfill.running) return;
  if (!navigator.onLine && !DEMO_MODE) return;
  const summaries = effectiveIndex().entries;
  const missing = L.planSearchBackfill(summaries, state.searchIndex, 100000);
  if (!missing.length) { renderSearchStatus(); return; }
  state.searchBackfill = { running: true, done: 0, total: missing.length };
  renderSearchStatus();
  try {
    for (const date of missing) {
      if (document.hidden || (!navigator.onLine && !DEMO_MODE)) break;
      if (now() < state.quotaBackoffUntil) break;
      try {
        const entry = await state.store.loadEntry(date);
        if (entry) {
          feedEntryCache.set(date, entry);
          noteEntryForSearch(entry);
        } else {
          // Summary without a file (deleted elsewhere): tombstone it so
          // backfill does not retry forever.
          state.searchIndex.entries[date] = {
            date, deleted: true, updatedAt: summaries[date].updatedAt || 0,
            indexedAt: now(),
          };
          LS.set('searchIndex', state.searchIndex);
          state.searchIndexDirty = true;
          scheduleSearchIndexSync(5000);
        }
      } catch (err) {
        notePossibleQuotaError(err);
        break; // try again on a later visit to the feed
      }
      state.searchBackfill.done++;
      renderSearchStatus();
      // Gentle pace: ~4 entries/sec max, well under Drive quotas.
      await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    state.searchBackfill.running = false;
    renderSearchStatus();
    if (!$('#view-feed').hidden && state.feedQuery) renderFeed();
  }
}

function renderSearchStatus() {
  const el = document.getElementById('search-status');
  if (!el) return;
  const summaries = effectiveIndex().entries;
  const total = Object.keys(summaries).length;
  const docs = state.searchIndex.entries;
  const indexed = Object.keys(summaries).filter(
    (d) => docs[d] && !docs[d].deleted).length;
  const bf = state.searchBackfill;
  if (bf.running) {
    el.textContent = 'בונה אינדקס חיפוש… ' + indexed + '/' + total +
      ' רשומות (ברקע, בלי להפריע)';
  } else if (total && indexed < total) {
    el.textContent = 'אינדקס חיפוש: ' + indexed + '/' + total +
      ' רשומות · השאר יתווספו ברקע';
  } else if (total) {
    el.textContent = 'חיפוש חכם במכשיר · ' + total +
      ' רשומות באינדקס · בלי שרת ובלי ענן AI';
  } else {
    el.textContent = 'חיפוש חכם במכשיר · מילים, נושאים ותאריכים';
  }
}

async function syncNow() {
  if (state.syncing) { state.syncQueued = true; return; }
  const plan = L.syncPlan({ dirty: state.dirty, indexDirty: state.indexDirty });
  if (!plan.length) { setSyncStatus('ok'); return; }
  if (!navigator.onLine && !DEMO_MODE) { setSyncStatus('offline'); scheduleSync(15000); return; }
  if (!state.dirty) { scheduleIndexSync(0); return; } // index-only change
  state.syncing = true;
  setSyncStatus('syncing');
  const syncStart = performance.now();
  try {
    const { changed, prevEntry } = await syncDay(state.date);
    state.diag.lastSyncMs = performance.now() - syncStart;
    state.retryDelay = 2000;
    setSyncStatus(state.dirty ? 'pending' : 'ok');
    if (changed) renderEntryPreservingCaret(prevEntry);
    renderStreakChip();
    if (!$('#view-feed').hidden) renderFeed();
    if (!$('#view-calendar').hidden) renderCalendar();
    if (!$('#view-streak').hidden) renderStreak();
  } catch (err) {
    console.warn('sync failed, will retry', err);
    notePossibleQuotaError(err);
    setSyncStatus(navigator.onLine ? 'pending' : 'offline');
    scheduleSync(state.retryDelay);
    state.retryDelay = Math.min(state.retryDelay * 2, 60000);
  } finally {
    state.syncing = false;
    if (state.syncQueued) {
      state.syncQueued = false;
      if (state.dirty) scheduleSync(100);
    }
  }
}

/* ---------------- co-editing: polling + presence ---------------- */

const INDEX_POLL_MS = 15000; // index (streak/feed) poll cadence
// Open-day entry poll cadence is adaptive (logic.js pollIntervalMs):
// 400ms while either side typed in the last 30s, 2s idle, >=3s with
// backoff on quota/errors, relaxed while the P2P lane is live.

/**
 * Fold a freshly downloaded remote entry into the open day: three-way
 * merge against base, local unsynced typing preserved, caret adjusted
 * by the remote edit (renderEntryPreservingCaret), presence shown when
 * the other author wrote. If the merge produced something Drive does
 * not have yet (both typed), upload it promptly so both converge.
 */
function applyRemoteEntry(remote, revision) {
  const date = state.date;
  if (!remote || remote.date !== date) return false;
  // Never yank text from under an IME composition; apply right after.
  const composing = document.querySelector('.block-text[data-composing]');
  if (composing) {
    state.pendingRemote = { remote, revision };
    return false;
  }
  const prevEntry = JSON.parse(JSON.stringify(stripTransient(state.entry)));
  const activity = L.remoteActivity(state.base, remote, state.author, true);
  const merged = L.mergeEntries(state.entry, remote, state.base);
  const changed = !L.entriesEqual(merged, state.entry);
  const needsUpload = !L.entriesEqual(merged, remote);
  state.entry = merged;
  state.base = JSON.parse(JSON.stringify(stripTransient(remote)));
  if (revision !== undefined) state.entryRevisions[date] = revision;
  state.dirty = needsUpload;
  if (needsUpload && !state.dirtySince) state.dirtySince = now();
  if (!needsUpload) state.dirtySince = 0;
  if (date === L.todayISO() && L.entryHasContent(state.entry)) {
    state.celebratedDate = date;
  }
  saveLocalEntry();
  feedEntryCache.delete(date);
  if (changed) renderEntryPreservingCaret(prevEntry);
  if (activity) {
    state.lastRemoteEditAt = now();
    noteRemoteTyping(activity.author);
    showPresence(activity);
  }
  renderStreakChip();
  if (changed) maybeMarkRead();
  if (needsUpload) scheduleSync(100);
  if (changed) p2pSendSoon(); // relay the merge to the other device
  else if (!state.syncing) setSyncStatus('ok');
  return changed;
}

const AUTHOR_VERB = { zak: 'כותב', yifat: 'כותבת' };
const AUTHOR_TYPING = { zak: 'מקליד', yifat: 'מקלידה' };

/** Other side is typing right now (explicit flag / fresh remote edit). */
function noteRemoteTyping(author) {
  if (!author || !CONFIG.AUTHORS[author]) return;
  state.typingAuthor = author;
  state.typingUntil = now() + 4000;
  renderPresencePill();
  clearTimeout(state.typingTimer);
  state.typingTimer = setTimeout(renderPresencePill, 4100);
}

/**
 * One pill, clear priority: "יפעת מקלידה…" while she types, then the
 * connection state (מחפש…/מתחבר…/מחובר ישירות ⚡/מסונכרן דרך Drive),
 * then a fading "נערך לפני רגע" note.
 */
function renderPresencePill() {
  const el = $('#presence');
  if (!el) return;
  let authorId = null, text = null, live = false;
  if (state.typingAuthor && now() < state.typingUntil) {
    authorId = state.typingAuthor;
    const names = {};
    Object.entries(CONFIG.AUTHORS).forEach(([id, a]) => { names[id] = a.name; });
    text = L.typingLabel(authorId, state.author, names);
  } else if (state.connState === 'p2p') {
    authorId = state.p2pPeerAuthor; text = 'מחובר ישירות ⚡'; live = true;
  } else if (state.connState === 'connecting') {
    authorId = state.p2pPeerAuthor; text = 'מתחבר ישירות…';
  } else if (state.connState === 'searching') {
    text = 'מחפש את המכשיר השני…';
  } else if (state.connState === 'drive') {
    text = 'מסונכרן דרך Drive';
  } else if (state.presenceActivity) {
    const a = state.presenceActivity;
    authorId = a.author;
    const ageMs = now() - (a.updatedAt || 0);
    text = ageMs < 120000
      ? 'נערך לפני רגע על ידי ' + L.caretFlagLabel(a.author, state.author,
          { zak: CONFIG.AUTHORS.zak.name, yifat: CONFIG.AUTHORS.yifat.name })
      : 'נערך לפני ' + Math.round(ageMs / 60000) + ' דקות על ידי ' +
        L.caretFlagLabel(a.author, state.author,
          { zak: CONFIG.AUTHORS.zak.name, yifat: CONFIG.AUTHORS.yifat.name });
  }
  if (!text) { el.hidden = true; return; }
  el.innerHTML = authorId ? authorAvatar(authorId, 'small') : '';
  const span = document.createElement('span');
  span.textContent = text;
  el.appendChild(span);
  el.hidden = false;
  el.classList.remove('fading');
  el.classList.toggle('p2p-live', live);
  renderDiagnostics();
}

function showP2PLivePill() { renderPresencePill(); }

/** Remote edit arrived: remember it, pill shows typing/edited state. */
function showPresence(activity) {
  state.presenceUntil = now() + 30000;
  if (activity && CONFIG.AUTHORS[activity.author]) {
    state.presenceActivity = activity;
  }
  renderPresencePill();
}

/** Diagnostics line (streak view): mode + timings Zak can read back. */
function renderDiagnostics() {
  const el = $('#sync-diagnostics');
  if (!el) return;
  el.textContent = L.formatDiagnostics({
    mode: state.connState,
    pollMs: pollDelay(),
    uploadMs: state.diag.uploadMs,
    downloadMs: state.diag.downloadMs,
    pickerOpenMs: state.diag.pickerOpenMs !== null
      ? state.diag.pickerOpenMs : LS.get('googlePhotosLastOpenMs', null),
    pickerError: LS.get('googlePhotosLastError', null),
  });
  ThumbCache.stats().then((st) => {
    if (st && st.count && el.isConnected) {
      el.textContent += ' · מטמון תמונות: ' + st.count +
        ' (' + (st.bytes / 1048576).toFixed(1) + 'MB)';
    }
  }).catch(() => {});
}

/* ---------------- remote caret ---------------- */

/** Where is my caret right now? {blockId, offset} or {title, offset}. */
function currentLocalCaret() {
  const active = document.activeElement;
  if (active && active.id === 'entry-title') {
    return { title: true, offset: active.selectionStart || 0 };
  }
  const wrap = active && active.closest ? active.closest('.block') : null;
  if (wrap && active.classList.contains('block-text')) {
    return { blockId: wrap.dataset.blockId, offset: caretOffset(active) };
  }
  // Focus left the writing area: no caret to show on the other side
  // (a stale caret would hover as a ghost where I no longer am).
  return null;
}

function localPresence() {
  return {
    caret: currentLocalCaret(),
    typing: now() - state.lastLocalEditAt < 4000,
    ts: now(),
  };
}

/**
 * Broadcast caret+typing: instantly over P2P (throttled 150ms), and
 * via the signal file on the Drive lane (throttled ~800ms — a Drive
 * write per keystroke would be quota abuse; poll cadence covers it).
 */
function broadcastPresenceSoon() {
  if (!state.p2p || DEMO_MODE) return;
  const wait = state.p2p.isLive() ? 150 : 800;
  const since = now() - state.lastPresenceBroadcastAt;
  clearTimeout(state.presenceBroadcastTimer);
  state.presenceBroadcastTimer = setTimeout(() => {
    if (!state.p2p) return;
    state.lastPresenceBroadcastAt = now();
    const presence = localPresence();
    state.localCaret = presence.caret;
    if (state.p2p.isLive()) state.p2p.sendPresence(presence);
    else state.p2p.refreshSignal().catch(() => {});
  }, Math.max(0, wait - since));
}

/** Presence arrived from the other device (P2P or signal file). */
function applyRemotePresence(presence, author) {
  if (!presence) {
    state.remoteCaret = null;
    renderRemoteCaret();
    return;
  }
  // Stale signal-file presence must not overwrite fresher P2P caret.
  if (presence.ts && state.lastPresenceTs &&
      presence.ts < state.lastPresenceTs) return;
  if (presence.ts) state.lastPresenceTs = presence.ts;
  if (presence.typing && author) noteRemoteTyping(author);
  else if (author && state.typingAuthor === author) {
    state.typingAuthor = null; // stopped typing: pill clears at once
    state.typingUntil = 0;
    renderPresencePill();
  }
  if (!presence.caret && author && state.remoteCaret &&
      state.remoteCaret.author === author) {
    state.remoteCaret = null; // left the editor: caret clears at once
    renderRemoteCaret();
  }
  if (presence.caret && author) {
    state.remoteCaret = { author, caret: presence.caret, at: now() };
    renderRemoteCaret();
    clearTimeout(state.remoteCaretTimer);
    state.remoteCaretTimer = setTimeout(() => {
      state.remoteCaret = null;
      renderRemoteCaret();
    }, 10000); // fade after ~10s idle
  }
}

/**
 * Draw the other author's caret inline at their exact typing position:
 * a coloured bar (line height) + name flag, overlaid inside
 * #editor-body. Position comes from a Range at block+offset
 * (getClientRects, last rect at wrap boundaries); the flag flips and
 * clamps so it never clips at the screen edge — the bug in Zak's
 * 2026-12-28 screenshot, where the pink flag was cut off at the left.
 */
let caretRafPending = false;
function scheduleRemoteCaretRender() {
  if (caretRafPending) return;
  caretRafPending = true;
  requestAnimationFrame(() => {
    caretRafPending = false;
    renderRemoteCaret();
  });
}

function renderRemoteCaret() {
  const el = $('#remote-caret');
  const host = $('#editor-body');
  if (!el || !host) return;
  const rc = state.remoteCaret;
  if (!rc || !CONFIG.AUTHORS[rc.author] || $('#view-entry').hidden) {
    el.hidden = true;
    return;
  }
  if (el.parentElement !== host) host.appendChild(el);
  const flag = el.querySelector('.remote-caret-flag');
  flag.textContent = L.caretFlagLabel(rc.author, state.author,
    { zak: CONFIG.AUTHORS.zak.name, yifat: CONFIG.AUTHORS.yifat.name });
  el.className = 'remote-caret caret-' + rc.author;

  const hostRect = host.getBoundingClientRect();
  let rect = null; // viewport coords of the caret line position

  if (rc.caret.title) {
    const titleEl = $('#entry-title');
    const inputRect = titleEl.getBoundingClientRect();
    // Measure text up to the caret; RTL input is right-aligned.
    const cs = getComputedStyle(titleEl);
    const canvas = renderRemoteCaret.canvas ||
      (renderRemoteCaret.canvas = document.createElement('canvas'));
    const ctx = canvas.getContext('2d');
    ctx.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
    const textW = ctx.measureText(
      titleEl.value.slice(0, rc.caret.offset)).width;
    rect = {
      left: L.titleCaretLeft({
        inputLeft: inputRect.left, inputRight: inputRect.right,
        padRight: parseFloat(cs.paddingRight) || 0,
        padLeft: parseFloat(cs.paddingLeft) || 0,
        textWidth: textW, scrollLeft: titleEl.scrollLeft || 0,
      }),
      top: inputRect.top + 8,
      height: Math.max(18, inputRect.height - 16),
    };
  } else {
    const wrap = document.querySelector(
      `.block[data-block-id="${CSS.escape(rc.caret.blockId)}"]`);
    const div = wrap && wrap.querySelector('.block-text');
    if (!div) { el.hidden = true; return; }
    const range = document.createRange();
    const nodes = [];
    const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) nodes.push(node);
    const loc = L.locateTextOffset(nodes.map((n) => n.length),
      rc.caret.offset);
    if (loc) {
      range.setStart(nodes[loc.index], loc.offset);
      range.collapse(true);
    } else { range.selectNodeContents(div); range.collapse(false); }
    rect = L.pickCaretRect(range.getClientRects(), null, {
      atEnd: rc.caret.offset >= div.textContent.length,
    });
    if (!rect) {
      // Empty paragraph / no rects: caret sits at the writing start
      // (right edge in RTL) of the block's first line.
      const d = div.getBoundingClientRect();
      const cs = getComputedStyle(div);
      const lineH = parseFloat(cs.lineHeight) || 28;
      rect = {
        left: d.right - (parseFloat(cs.paddingRight) || 0) - 2,
        top: d.top + (parseFloat(cs.paddingTop) || 0),
        height: lineH,
      };
    }
  }

  el.hidden = false;
  // Flag placement needs its real width: measure after unhiding, then
  // flip/clamp inside the container (never clipped at the edge).
  const pos = L.caretOverlayPosition(rect, hostRect, flag.offsetWidth);
  el.style.left = pos.left + 'px';
  el.style.top = pos.top + 'px';
  el.style.height = pos.height + 'px';
  flag.style.left = pos.flagLeft + 'px';
  flag.classList.toggle('flip', pos.flip);
  // Near the top of the editor the flag would cover the presence pill:
  // drop it below the caret line instead.
  flag.classList.toggle('below', pos.below);
}

function pollDelay() {
  return L.pollIntervalMs({
    now: now(),
    lastLocalEditAt: state.lastLocalEditAt,
    lastRemoteEditAt: state.lastRemoteEditAt,
    presenceUntil: state.presenceUntil,
    failures: state.pollFailures,
    quotaBackoffUntil: state.quotaBackoffUntil,
    p2pLive: state.p2pLive,
  });
}

function schedulePoll(delay) {
  clearTimeout(state.pollTimer);
  if (!state.started) return;
  const d = delay === undefined ? pollDelay() : delay;
  state.nextPollAt = now() + d;
  state.pollTimer = setTimeout(pollTick, d);
}

/** Typing just happened: don't wait out a slow poll timer. */
function acceleratePoll() {
  if (!state.started || document.hidden) return;
  if (state.nextPollAt - now() > L.POLL_ACTIVE_MS) schedulePoll(L.POLL_ACTIVE_MS);
}

function startPolling() { schedulePoll(500); }
function stopPolling() { clearTimeout(state.pollTimer); state.pollTimer = null; }

async function pollTick() {
  // Battery/quota sanity: no polling hidden, offline, or before sign-in.
  if (!state.started || document.hidden) return; // visibilitychange restarts
  if (!navigator.onLine && !DEMO_MODE) { schedulePoll(15000); return; }
  if (state.pollInFlight || state.syncing || syncingDays.has(state.date)) {
    schedulePoll(200);
    return;
  }
  state.pollInFlight = true;
  try {
    // Open day, entry view only: cheap revision check, download on change.
    if (!$('#view-entry').hidden && state.entry) {
      const date = state.date;
      const pollStart = performance.now();
      const rev = await state.store.entryRevision(date);
      if (date === state.date && rev !== state.entryRevisions[date]) {
        if (rev === null) {
          state.entryRevisions[date] = null;
        } else {
          const remote = await state.store.loadEntry(date, rev);
          state.diag.downloadMs = performance.now() - pollStart;
          renderDiagnostics();
          if (date === state.date && remote) {
            applyRemoteEntry(remote, state.store.cachedEntryRevision(date));
          }
        }
      }
    }
    // Index, less often: streak/feed freshness when the other writes.
    if (now() - state.lastIndexPollAt >= INDEX_POLL_MS) {
      state.lastIndexPollAt = now();
      const rev = await state.store.indexRevision();
      if (rev !== state.indexRevision) {
        const remoteIndex = await state.store.loadIndex(rev);
        state.remoteIndexCache = remoteIndex;
        state.indexRevision = state.store.cachedIndexRevision();
        if (remoteIndex) {
          const before = JSON.stringify(state.index);
          state.index = L.mergeIndex(state.index, remoteIndex);
          if (JSON.stringify(state.index) !== before) {
            LS.set('index', state.index);
            renderStreakChip();
            const y = window.scrollY;
            if (!$('#view-feed').hidden) renderFeed();
            if (!$('#view-calendar').hidden) renderCalendar();
            if (!$('#view-streak').hidden) renderStreak();
            window.scrollTo(0, y);
          }
        }
      }
    }
    state.pollFailures = 0;
  } catch (err) {
    console.warn('poll failed; backing off', err);
    notePossibleQuotaError(err);
    state.pollFailures = Math.min(state.pollFailures + 1, 5);
  } finally {
    state.pollInFlight = false;
    schedulePoll();
  }
}

/* ---------------- WebRTC direct channel (fast lane) ----------------
 * Same behaviour on phone and computer (Chrome/Safari/Firefox), and
 * for phone<->computer, computer<->computer, or two devices of the
 * same author: whoever has the same day open connects directly.
 * Signaling rides small files in the Drive journal folder; journal
 * text itself travels only device-to-device (DTLS-encrypted) and to
 * Drive. Public STUN only helps the devices find a route to each
 * other — no journal data passes through it. No TURN server: if the
 * network blocks a direct route, the Drive fast lane carries on. */

function deviceId() {
  let id = LS.get('deviceId', null);
  if (!id) { id = uid(); LS.set('deviceId', id); }
  return id;
}

function p2pSupported() {
  return !DEMO_MODE && typeof RTCPeerConnection !== 'undefined';
}

function stopP2P() {
  clearTimeout(state.p2pSendTimer);
  if (state.p2p) { state.p2p.stop(); state.p2p = null; }
  state.p2pLive = false;
  state.p2pPeerAuthor = null;
  state.remoteCaret = null;
  renderRemoteCaret();
  renderPresencePill();
}

/** (Re)start the direct channel for the currently open day/author. */
function restartP2P() {
  stopP2P();
  if (!p2pSupported() || !state.started || document.hidden) return;
  if (!$('#view-entry') || $('#view-entry').hidden) return;
  const date = state.date;
  state.p2p = L.createSignalingSession({
    author: state.author,
    deviceId: deviceId(),
    date,
    store: state.store,
    createPeerConnection: () => new RTCPeerConnection({
      // Two STUN endpoints + candidate pool: faster route discovery,
      // incl. Safari iOS. STUN only finds the route; no data via it.
      iceServers: [{ urls: ['stun:stun.l.google.com:19302',
                             'stun:stun1.l.google.com:19302'] }],
      iceCandidatePoolSize: 2,
      bundlePolicy: 'max-bundle',
    }),
    getPresence: () => localPresence(),
    onPresence: (presence, author) => {
      if (state.date === date) applyRemotePresence(presence, author);
    },
    getEntry: () => (state.date === date ? stripTransient(state.entry) : null),
    onEntry: (entry, fromAuthor) => {
      if (state.date === date) applyP2PEntry(entry, fromAuthor);
    },
    onState: (p2pState, peerAuthor) => {
      if (state.date !== date) return;
      state.p2pLive = p2pState === 'live';
      state.p2pPeerAuthor = peerAuthor;
      state.connState = p2pState === 'live' ? 'p2p'
        : p2pState === 'connecting' ? 'connecting'
        : p2pState === 'fallback' ? 'drive' : 'searching';
      renderPresencePill();
      if (state.p2pLive) {
        broadcastPresenceSoon(); // caret appears on the other side at once
        schedulePoll(); // Drive poll can relax while P2P carries typing
      } else {
        acceleratePoll(); // back to watching Drive closely
      }
    },
  });
  state.p2p.start().catch((e) => console.warn('p2p start failed', e));
}

/** Send the current entry over the direct channel, debounced ~60ms
 *  so a burst of keystrokes becomes a handful of small messages. */
function p2pSendSoon() {
  if (!state.p2p || !state.p2p.isLive()) return;
  clearTimeout(state.p2pSendTimer);
  state.p2pSendTimer = setTimeout(() => {
    if (state.p2p && state.entry) {
      state.p2p.sendEntry(stripTransient(state.entry));
    }
  }, 60);
}

/**
 * Entry snapshot arrived directly from the other device. Merge it
 * exactly like a Drive remote (three-way vs the last Drive-shared
 * base, caret preserved), but keep `base` pointing at Drive: the
 * merged result still uploads to Drive for persistence, and the
 * no-op-upload skip means the two devices don't echo each other.
 */
function applyP2PEntry(remote, fromAuthor) {
  if (!remote || remote.date !== state.date) return;
  const composing = document.querySelector('.block-text[data-composing]');
  if (composing) {
    state.pendingRemote = { remote, revision: undefined, viaP2P: true, fromAuthor };
    return;
  }
  const prevEntry = JSON.parse(JSON.stringify(stripTransient(state.entry)));
  const activity = L.remoteActivity(state.base, remote, state.author, true) ||
    (fromAuthor
      ? { author: fromAuthor, updatedAt: remote.updatedAt || now() } : null);
  const merged = L.mergeEntries(state.entry, remote, state.base);
  const changed = !L.entriesEqual(merged, state.entry);
  state.entry = merged;
  const needsUpload = !state.base || !L.entriesEqual(merged, state.base);
  if (needsUpload) {
    if (!state.dirty) state.dirtySince = now();
    state.dirty = true;
  }
  if (state.date === L.todayISO() && L.entryHasContent(state.entry)) {
    state.celebratedDate = state.date;
  }
  saveLocalEntry();
  feedEntryCache.delete(state.date);
  if (changed) renderEntryPreservingCaret(prevEntry);
  if (activity && changed) {
    state.lastRemoteEditAt = now();
    noteRemoteTyping(activity.author);
    showPresence(activity);
  }
  renderStreakChip();
  if (changed) maybeMarkRead();
  if (needsUpload) scheduleSyncSoon();
  if (changed) { p2pSendSoon(); renderRemoteCaret(); } // relay + caret follows text
}

function setSyncStatus(kind) {
  const el = $('#sync-status');
  const labels = DEMO_MODE
    ? { ok: 'נשמר במכשיר (הדגמה) ✓', pending: 'שומר…', syncing: 'שומר…', offline: 'אופליין' }
    : { ok: 'נשמר ב־Drive ✓', pending: 'ממתין לסנכרון…', syncing: 'מסנכרן ל־Drive…',
        offline: 'אופליין — יסונכרן כשתחזור הקליטה',
        auth: 'צריך להתחבר מחדש ל־Drive — לחצו כאן' };
  el.textContent = kind === 'ok' && !DEMO_MODE
    ? L.formatSyncOk(state.diag.lastSyncMs)
    : (labels[kind] || '');
  renderDiagnostics();
  el.className = 'sync-status ' + (kind === 'ok' ? 'ok'
    : kind === 'offline' || kind === 'auth' ? 'offline' : 'pending');
  el.style.cursor = kind === 'auth' ? 'pointer' : '';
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
  // Instant jump: render from memory/localStorage cache first; the
  // Drive copy merges in behind it. Skeleton only when truly uncached.
  const cachedEntry = entryMemCache.get(date) || LS.get('entry:' + date, null);
  state.entry = cachedEntry || L.emptyEntry(date);
  state.entryLoadedFor = cachedEntry ? date : null;
  state.loadingDate = cachedEntry ? null : date;
  touchEntryCache(date);
  // Already written today? No celebration for merely reopening it.
  if (date === L.todayISO() && L.entryHasContent(state.entry)) {
    state.celebratedDate = date;
  }
  state.base = LS.get('base:' + date, null);
  state.dirty = LS.get('dirty:' + date, false);
  state.dirtySince = state.dirty ? now() : 0;
  state.pendingRemote = null;
  renderEntry();
  setSyncStatus(state.dirty ? 'pending' : 'ok');
  if (state.dirty) scheduleSync(500);
  schedulePoll(500); // co-editing poll follows the open day
  restartP2P();      // direct channel follows the open day too

  // Pull the Drive version in the background and merge (same path as
  // polling, so presence/caret handling are identical).
  try {
    const remote = await state.store.loadEntry(date);
    if (state.date !== date) return;
    state.entryLoadedFor = date;
    state.loadingDate = null;
    if (remote) {
      entryMemCache.set(date, remote);
      applyRemoteEntry(remote, state.store.cachedEntryRevision(date));
      entryMemCache.set(date, state.entry);
    } else {
      state.entryRevisions[date] = null;
      entryMemCache.set(date, state.entry);
      renderEntry(); // empty-past state / skeleton off
    }
  } catch (err) {
    console.warn('could not load remote entry', err);
    if (state.date === date) { state.loadingDate = null; renderEntry(); }
    if (!DEMO_MODE) setSyncStatus(navigator.onLine ? 'pending' : 'offline');
  }
  if (state.date === date) {
    maybeMarkRead();
    prefetchNeighbors(date); // ±1/±7 ready before Zak swipes/jumps
  }
}

let anniversaryCelebratedFor = null;
function renderAnniversaryBanner() {
  const banner = $('#anniversary-banner');
  const info = L.anniversaryInfo(state.date);
  if (!info) { banner.hidden = true; return; }
  banner.hidden = false;
  banner.textContent = '❤️ היום ' + info.count + ' חודשים יחד ❤️';
  banner.title = L.formatHebrewDate(state.date);
  if (state.date === L.todayISO() &&
      anniversaryCelebratedFor !== state.date) {
    anniversaryCelebratedFor = state.date;
    confettiBurst();
    if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
  }
}

let kidsCelebratedFor = null;
function renderKidsBanner() {
  const banner = $('#kids-banner');
  const milestones = L.kidMilestones(state.date);
  if (!milestones.length) { banner.hidden = true; return; }
  banner.hidden = false;
  banner.textContent = milestones.map((a) => a.isBirthDay
    ? '🎉 ' + a.label
    : a.isBirthday
      ? '🎂 ' + a.kid.name + ' בן ' +
        (a.years === 1 ? 'שנה' : a.years === 2 ? 'שנתיים' : a.years + ' שנים') +
        ' היום! 🎂'
      : '🧡 ' + a.label).join(' · ');
  if (state.date === L.todayISO() && kidsCelebratedFor !== state.date &&
      milestones.some((a) => a.isBirthday || a.isBirthDay)) {
    kidsCelebratedFor = state.date;
    confettiBurst();
    if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
  }
}

function renderEntry() {
  const d = L.parseISODate(state.date);
  $('#entry-date-label').textContent =
    new Intl.DateTimeFormat('he-IL', { month: 'long', year: 'numeric' }).format(d);
  $('#date-badge-dow').textContent =
    new Intl.DateTimeFormat('en-US', { weekday: 'short' }).format(d).toUpperCase();
  $('#date-badge-dom').textContent = d.getDate();
  const picker = $('#date-picker');
  if (picker) picker.value = state.date;
  const skeleton = $('#entry-skeleton');
  if (skeleton) {
    skeleton.hidden = !(state.loadingDate === state.date &&
      !L.entryHasContent(state.entry));
  }
  renderEmptyPast();
  $('#entry-hebrew-date').textContent = L.formatHebrewDate(state.date);
  $('#kids-ages').textContent = L.kidsAgeLine(state.date);
  renderAnniversaryBanner();
  renderKidsBanner();
  const titleEl = $('#entry-title');
  // Auto-title: the Hebrew weekday is written into the field as its real
  // value, computed from the date — Zak never types it himself. It is
  // stored as empty/auto (see storedTitleText), so it cannot conflict on
  // sync; editing replaces it, clearing it brings the weekday back, and
  // navigating to another date re-computes it for that date.
  const shownTitle = L.displayTitle(state.entry.title.text, state.date);
  const titleFocused = document.activeElement === titleEl &&
    titleEl.dataset.date === state.date;
  if (!titleFocused && titleEl.value !== shownTitle) titleEl.value = shownTitle;
  titleEl.dataset.date = state.date;
  titleEl.placeholder = L.weekdayTitle(state.date);
  titleEl.classList.toggle('auto-title',
    L.isAutoTitle(state.entry.title.text, state.date));
  titleEl.style.color = state.showColors && state.entry.title.author &&
      !L.isAutoTitle(state.entry.title.text, state.date)
    ? CONFIG.AUTHORS[state.entry.title.author].color : '';
  document.body.classList.toggle('show-colors', state.showColors);
  $('#toggle-colors').setAttribute('aria-pressed', String(state.showColors));
  renderLegend();
  renderMemoryCard($('#memory-card'), state.date);
  renderBlocks();
  renderEntryMeta();
}

/** Escape text interpolated into HTML strings (defence in depth:
 *  user content itself is always rendered via textContent). */
function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** Round initial-letter avatar in the author's colour. */
function authorAvatar(id, cls) {
  const a = CONFIG.AUTHORS[id];
  if (!a) return ''; // unknown author id from data: render nothing
  return `<span class="avatar author-${id} ${cls || ''}" ` +
    `title="${escHtml(a.name)}">${escHtml(a.name[0])}</span>`;
}

function renderLegend() {
  const html = Object.entries(CONFIG.AUTHORS).map(([id, a]) =>
    `<span class="legend-author">${authorAvatar(id)}${escHtml(a.name)}</span>`).join('');
  $('#author-legend').innerHTML = html;
  // Legend carries the displayed month's real count, e.g.
  // '❤️ ט׳ בחודש — 41 חודשים יחד' (was missing the count).
  const [cy, cm] = state.calMonth.split('-').map(Number);
  const anniv = L.anniversaryInMonth(cy, cm) ||
    L.nextAnniversary(state.calMonth + '-01');
  const annivText = anniv
    ? '❤️ ט׳ בחודש — ' + L.anniversaryLabel(anniv.count)
    : '❤️ ט׳ בחודש';
  $('#calendar-legend').innerHTML = html +
    '<span><span class="dot dot-freeze"></span>יום מוקפא ❄</span>' +
    '<span>' + annivText + '</span>';
}

function blockElement(block) {
  const wrap = document.createElement('div');
  wrap.className = 'block' +
    (block.type === 'photo' || block.type === 'video' ? ' block-photo' : '') +
    (block.conflictOf ? ' conflict' : '');
  wrap.dataset.blockId = block.id;

  if (block.conflictOf) {
    const note = document.createElement('div');
    note.className = 'conflict-note';
    note.textContent = '⚠ גרסה נוספת של אותה פסקה (נכתבה במקביל) — ' +
      'אפשר למזג ידנית ולמחוק את המיותרת. שום טקסט לא נמחק.';
    wrap.appendChild(note);
  }

  if (block.type === 'photo' || block.type === 'video') {
    // Media normally renders inside a grid (see photoGroupElement);
    // blockElement is only reached for a lone/conflict item.
    wrap.appendChild(mediaCell(block, [block]));
  } else if (block.type === 'audio') {
    wrap.appendChild(audioElement(block));
  } else {
    const div = document.createElement('div');
    div.className = 'block-text';
    div.contentEditable = 'true';
    div.tabIndex = -1; // programmatically focusable (caret restore, tap-to-write)
    div.dir = 'auto';
    div.dataset.placeholder = 'כתבו כאן…';
    div.setAttribute('role', 'textbox');
    div.setAttribute('aria-multiline', 'true');
    fillRuns(div, block.runs);
    wrap.appendChild(div);
  }

  // The empty writing area stays clean: no author/delete row under it.
  if (L.isEmptyTextBlock(block)) return wrap;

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
  del.title = block.type === 'audio' ? 'מחיקת ההקלטה'
    : block.type === 'video' ? 'מחיקת הסרטון' : 'מחיקת הפסקה';
  del.addEventListener('click', () => deleteBlock(block.id));
  meta.append(span);
  if (block.type !== 'photo' && block.type !== 'video') meta.appendChild(del);
  wrap.appendChild(meta);
  return wrap;
}

/** Voice-note block: player + author chip + duration. */
function audioElement(block) {
  const wrap = document.createElement('div');
  wrap.className = 'audio-block';
  const chip = document.createElement('span');
  chip.className = 'audio-chip';
  const author = CONFIG.AUTHORS[block.author];
  chip.innerHTML = author ? authorAvatar(block.author, 'small') : '';
  const label = document.createElement('span');
  label.textContent = '🎙 ' + (author ? author.name : '') +
    (block.duration ? ' · ' + L.formatAudioDuration(block.duration) : '');
  chip.appendChild(label);
  wrap.appendChild(chip);
  if (block.uploading) {
    const p = document.createElement('span');
    p.className = 'photo-uploading';
    p.textContent = 'מעלה הקלטה…';
    wrap.appendChild(p);
  } else if (block.fileId) {
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    state.store.mediaSrc(block)
      .then((src) => { if (src) audio.src = src; })
      .catch(() => { label.textContent += ' (לא ניתן לטעון כרגע)'; });
    wrap.appendChild(audio);
  }
  return wrap;
}

function fillRuns(div, runs) {
  div.textContent = '';
  (runs || []).forEach((run) => {
    const span = document.createElement('span');
    span.className = 'run' + (CONFIG.AUTHORS[run.author]
      ? ' run-' + run.author : '');
    span.textContent = run.text;
    div.appendChild(span);
  });
}

/**
 * Continuous writing: the entry always ends with a ready writing area.
 * An empty day (or one ending in photos) gets an empty text block in
 * memory — no button to press, just tap and type. It is not marked
 * dirty by itself; it only reaches Drive once something real is written
 * (and an empty block never counts for the streak or the index).
 */
function ensureWritingBlock() {
  const blocks = state.entry.blocks;
  const last = blocks[blocks.length - 1];
  if (last && last.type === 'text' && !last.conflictOf) return last;
  const block = {
    id: uid(), type: 'text', author: state.author, lastEditor: state.author,
    createdAt: now(), updatedAt: now(), runs: [],
  };
  blocks.push(block);
  return block;
}

/** Gentle rotating prompt for an empty day (deterministic per date). */
const DAILY_PROMPTS = [
  'כתבו כאן מה היה היום…',
  'מה הרגע הקטן של היום שתרצו לזכור?',
  'משהו שהצחיק אתכם היום?',
  'איך היה היום, במשפט אחד?',
  'מה הילדים עשו היום?',
  'רגע אחד של שקט היום?',
  'מה היה טעים היום?',
  'משהו קטן שאתם מודים עליו היום?',
];
function dailyPrompt(iso) {
  let h = 0;
  for (const c of iso) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return DAILY_PROMPTS[h % DAILY_PROMPTS.length];
}

function blockSignature(block) {
  return JSON.stringify({
    t: block.type, r: block.runs || null, f: block.fileId || null,
    n: block.name || null, d: block.duration || null,
    pf: block.posterFileId || null,
    a: block.author, e: block.lastEditor,
    c: block.conflictOf || null, u: !!block.uploading,
  });
}

function renderBlocks() {
  ensureWritingBlock();
  const container = $('#blocks');
  // Reuse unchanged DOM nodes: a remote edit arriving every few seconds
  // must not rebuild the paragraph being typed in (focus, caret, photo
  // <img> flicker). Only changed blocks/groups get fresh elements.
  const reusable = new Map();
  const reusableById = new Map();
  container.querySelectorAll(':scope > .block').forEach((el) => {
    if (el.dataset.signature) reusable.set(el.dataset.signature, el);
    if (el.dataset.blockId) reusableById.set(el.dataset.blockId, el);
  });
  container.textContent = '';
  // Photos collapse into one Waffle-style grid; empty paragraphs between
  // them are absorbed (see groupBlocks), the trailing writing area stays.
  L.groupBlocks(state.entry.blocks).forEach((group) => {
    let el, signature;
    if (group.type === 'photos') {
      signature = 'photos:' + group.blocks.map(blockSignature).join('|');
      el = reusable.get(signature) || photoGroupElement(group.blocks);
    } else {
      signature = 'block:' + blockSignature(group.block);
      el = reusable.get(signature);
      if (!el && group.block.type === 'text') {
        // Same paragraph, changed content (own typing or a remote edit):
        // update the existing element in place so focus/keyboard survive.
        const existing = reusableById.get(group.block.id);
        const div = existing && existing.querySelector('.block-text');
        if (div && !div.dataset.composing) {
          fillRuns(div, group.block.runs);
          el = existing;
        }
      }
      if (!el) el = blockElement(group.block);
    }
    el.dataset.signature = signature;
    container.appendChild(el);
  });
  // Placeholder only on the trailing empty writing area, not on every
  // empty paragraph.
  const texts = container.querySelectorAll('.block-text');
  texts.forEach((el) => el.removeAttribute('data-placeholder'));
  const lastText = texts[texts.length - 1];
  if (state.remoteCaret) requestAnimationFrame(renderRemoteCaret);
  if (lastText && !lastText.textContent.trim()) {
    lastText.dataset.placeholder = L.entryHasContent(state.entry)
      ? 'המשיכו לכתוב…'
      : dailyPrompt(state.date);
  }
}

/** One grid cell for a photo/video block. `siblings` = the day's media run.
 *  Videos show their poster (converted Waffle videos carry one; uploads
 *  capture a first frame) with a play overlay — the video file itself
 *  is only downloaded when tapped, never for the grid. */

/** Paint a thumbnail: synchronous memory hit first (no flicker on
 *  revisit), persistent cache / network behind it. */
function setThumb(img, fileId, px, onFail) {
  const instant = ThumbCache.peek(fileId, px);
  if (instant) { img.src = instant; return; }
  state.store.photoSrc({ fileId }, { thumb: px })
    .then((src) => { if (src && img.isConnected) img.src = src; })
    .catch(() => { if (onFail) onFail(); });
}

function mediaCell(block, siblings) {
  const isVideo = block.type === 'video';
  const cell = document.createElement('button');
  cell.type = 'button';
  cell.className = 'photo-cell' + (isVideo ? ' video-cell' : '');
  cell.dataset.blockId = block.id;
  cell.setAttribute('aria-label',
    (isVideo ? 'סרטון: ' : '') + (block.name || (isVideo ? 'סרטון' : 'תמונה')));
  const img = document.createElement('img');
  img.alt = block.name || (isVideo ? 'סרטון' : 'תמונה');
  img.loading = 'lazy';
  img.decoding = 'async';
  cell.appendChild(img);
  if (block.uploading) {
    const preview = block.localPosterPreview || block.localPreview;
    if (preview && !isVideo) img.src = preview;
    else if (block.localPosterPreview) img.src = block.localPosterPreview;
    const p = document.createElement('span');
    p.className = 'photo-progress';
    p.textContent = (isVideo ? 'מעלה סרטון… ' : 'מעלה… ') +
      (block.progress || 0) + '%';
    cell.appendChild(p);
  } else if (isVideo ? block.posterFileId : block.fileId) {
    setThumb(img, isVideo ? block.posterFileId : block.fileId, 720,
      () => { cell.classList.add('photo-broken'); img.alt = 'לא ניתן לטעון כרגע'; });
  } else if (isVideo) {
    cell.classList.add('video-no-poster');
  }
  if (isVideo && !block.uploading) {
    const play = document.createElement('span');
    play.className = 'video-play';
    play.textContent = '▶';
    play.setAttribute('aria-hidden', 'true');
    cell.appendChild(play);
    if (block.duration) {
      const dur = document.createElement('span');
      dur.className = 'video-duration';
      dur.textContent = L.formatAudioDuration(block.duration);
      cell.appendChild(dur);
    }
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
const photoCell = mediaCell;

/** Waffle-style rounded photo grid for a run of consecutive photos. */
function photoGroupElement(photos) {
  const wrap = document.createElement('div');
  wrap.className = 'block photo-group cols-' + L.photoGridColumns(photos.length) +
    (photos.length === 1 ? ' single' : '');
  photos.forEach((b) => wrap.appendChild(mediaCell(b, photos)));
  return wrap;
}

/* ---------------- lightbox ---------------- */

const lightbox = {
  photos: [], index: 0,
  scale: 1, pan: { x: 0, y: 0 }, // pinch / double-tap zoom state
  suppressClickUntil: 0,
};

function lbMediaEl() {
  const block = lightbox.photos[lightbox.index];
  return block && block.type === 'video' ? $('#lb-video') : $('#lb-img');
}

function lbApplyTransform(extra) {
  const el = lbMediaEl();
  if (!el) return;
  const e = extra || {};
  const x = lightbox.pan.x + (e.x || 0);
  const y = lightbox.pan.y + (e.y || 0);
  const s = lightbox.scale * (e.scale == null ? 1 : e.scale);
  el.style.transform =
    'translate(' + x + 'px,' + y + 'px) scale(' + s + ')';
}

function lbResetZoom(animate) {
  lightbox.scale = 1;
  lightbox.pan = { x: 0, y: 0 };
  const el = lbMediaEl();
  if (!el) return;
  el.style.transition = animate ? 'transform 0.28s cubic-bezier(0.2,0.8,0.25,1)' : '';
  lbApplyTransform();
  if (animate) {
    setTimeout(() => { el.style.transition = ''; }, 300);
  }
}

function lbResetChrome() {
  const lb = $('#lightbox');
  lb.style.background = '';
  lb.querySelectorAll('.lb-btn,.lb-counter,.lb-footer').forEach((n) => {
    n.style.opacity = '';
    n.style.pointerEvents = '';
  });
  [$('#lb-img'), $('#lb-video')].forEach((el) => {
    if (el) { el.style.transition = ''; el.style.transform = ''; }
  });
}

async function openLightbox(photos, index) {
  const viewable = (photos || []).filter((b) => b.fileId || b.localPreview);
  if (!viewable.length) return;
  lightbox.photos = viewable;
  lightbox.index = Math.max(0, Math.min(index, viewable.length - 1));
  $('#lightbox').hidden = false;
  document.body.classList.add('lb-open');
  await showLightboxPhoto();
}

function stopLightboxVideo() {
  const v = $('#lb-video');
  if (!v) return;
  try { v.pause(); } catch (e) { /* already stopped */ }
  v.removeAttribute('src');
  v.removeAttribute('poster');
  v.hidden = true;
  if (v.load) v.load();
}

function closeLightbox() {
  $('#lightbox').hidden = true;
  document.body.classList.remove('lb-open');
  $('#lb-img').removeAttribute('src');
  stopLightboxVideo();
  lightbox.scale = 1;
  lightbox.pan = { x: 0, y: 0 };
  lbResetChrome();
}

/** Animated dismissal after a drag: fling the media off in the drag
 *  direction while the backdrop finishes fading, then close. */
function dismissLightboxAnimated(direction) {
  const lb = $('#lightbox');
  const el = lbMediaEl();
  const h = window.innerHeight || 800;
  if (el) {
    el.style.transition = 'transform 0.24s ease-in';
    lbApplyTransform({ y: direction * h * 0.85, scale: 0.92 });
  }
  lb.style.transition = 'background 0.24s ease-in';
  lb.style.background = 'rgba(5,4,3,0)';
  setTimeout(() => {
    lb.style.transition = '';
    closeLightbox();
  }, 240);
}

async function showLightboxPhoto() {
  const block = lightbox.photos[lightbox.index];
  if (!block) return;
  const img = $('#lb-img');
  const video = $('#lb-video');
  const isVideo = block.type === 'video';
  stopLightboxVideo();
  lightbox.scale = 1;
  lightbox.pan = { x: 0, y: 0 };
  lbResetChrome();
  $('#lb-drag-handle').hidden = !isVideo;
  img.hidden = isVideo;
  img.alt = block.name || (isVideo ? 'סרטון' : 'תמונה');
  img.removeAttribute('src');
  $('#lb-delete').textContent = isVideo ? 'מחק סרטון' : 'מחק תמונה';
  if (isVideo) {
    video.hidden = false;
    if (block.posterFileId) {
      state.store.photoSrc({ fileId: block.posterFileId }, { thumb: 720 })
        .then((src) => { if (src && !video.hidden) video.poster = src; })
        .catch(() => {});
    } else if (block.localPosterPreview) {
      video.poster = block.localPosterPreview;
    }
    try {
      // Authenticated blob download, same lane as photos. The whole
      // file lands as a blob URL — Drive has no range streaming here,
      // so very large videos take a moment before they can play.
      video.src = block.localPreview || await state.store.mediaSrc(block);
    } catch { toast('לא ניתן לטעון את הסרטון כרגע'); }
  } else {
    try {
      const instant = block.localPreview ||
        ThumbCache.peek(block.fileId, 720);
      if (instant) img.src = instant; // no blank flash
      const full = block.localPreview ||
        await state.store.photoSrc(block);
      if (full && lightbox.photos[lightbox.index] === block) {
        img.src = full;
      }
    } catch { img.alt = 'לא ניתן לטעון את התמונה כרגע'; }
  }
  $('#lb-counter').textContent =
    (lightbox.index + 1) + ' / ' + lightbox.photos.length;
  const author = CONFIG.AUTHORS[block.author];
  const chip = $('#lb-author');
  chip.innerHTML = author
    ? authorAvatar(block.author) +
      '<span>הועלה על ידי ' + escHtml(author.name) + '</span>' : '';
  $('#lb-prev').hidden = lightbox.photos.length < 2;
  $('#lb-next').hidden = lightbox.photos.length < 2;
  // Preload neighbours so swiping feels instant — posters/photos only,
  // never whole video files.
  [lightbox.index - 1, lightbox.index + 1].forEach((i) => {
    const n = lightbox.photos[i];
    if (!n) return;
    const id = n.type === 'video' ? n.posterFileId : n.fileId;
    if (id) state.store.photoSrc({ fileId: id }, { thumb: 720 }).catch(() => {});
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
    if (Date.now() < lightbox.suppressClickUntil) return;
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

  /* ---- gestures: drag down/up to dismiss, swipe to navigate,
   * pinch + double-tap to zoom, drag to pan while zoomed.
   * Pointer Events cover touch and mouse with one code path. ---- */
  const lb = $('#lightbox');
  const pointers = new Map(); // pointerId -> {x, y}
  let gesture = null; // active single-pointer drag
  let pinch = null;   // active two-pointer pinch
  let lastTap = { t: 0, x: 0, y: 0 };

  function isVideo() {
    const b = lightbox.photos[lightbox.index];
    return !!(b && b.type === 'video');
  }
  function chromeFade(alpha) {
    lb.querySelectorAll('.lb-btn,.lb-counter,.lb-footer').forEach((n) => {
      n.style.opacity = String(alpha);
      n.style.pointerEvents = alpha < 0.4 ? 'none' : '';
    });
  }
  function springBack() {
    const el = lbMediaEl();
    if (el) {
      el.style.transition = 'transform 0.3s cubic-bezier(0.2,0.9,0.25,1.15)';
      lbApplyTransform();
      setTimeout(() => { el.style.transition = ''; }, 320);
    }
    lb.style.transition = 'background 0.3s ease';
    lb.style.background = '';
    setTimeout(() => { lb.style.transition = ''; }, 320);
    chromeFade(1);
    setTimeout(() => lbResetChrome(), 320);
  }
  function velocity(samples, axis) {
    // px/ms over the last ~100ms of movement.
    if (!samples || samples.length < 2) return 0;
    const last = samples[samples.length - 1];
    let first = samples[0];
    for (let i = samples.length - 1; i >= 0; i--) {
      if (last.t - samples[i].t <= 100) first = samples[i];
      else break;
    }
    const dt = last.t - first.t;
    if (dt <= 0) return 0;
    return (last[axis] - first[axis]) / dt;
  }
  function clampPanNow() {
    const el = lbMediaEl();
    if (!el) return;
    // Fitted size = layout size (transform doesn't affect offset*).
    lightbox.pan = L.clampLightboxPan(
      lightbox.pan, lightbox.scale,
      el.offsetWidth, el.offsetHeight,
      window.innerWidth, window.innerHeight);
  }

  lb.addEventListener('pointerdown', (e) => {
    if ($('#lightbox').hidden) return;
    // Chrome buttons keep their own clicks; the video surface keeps
    // its controls (dismissal for video starts on the drag handle
    // or the backdrop, handled below by target check).
    if (e.target.closest('.lb-btn,.lb-footer')) return;
    if (e.target.id === 'lb-video') return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { lb.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
    if (pointers.size === 2 && !isVideo()) {
      // Second finger: switch from drag to pinch.
      const pts = Array.from(pointers.values());
      pinch = {
        startDist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        startScale: lightbox.scale,
        lastMid: { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 },
      };
      gesture = null;
      lbResetChrome();
      lbApplyTransform();
      return;
    }
    if (pointers.size > 1) return;
    gesture = {
      id: e.pointerId,
      startX: e.clientX, startY: e.clientY,
      axis: null, moved: false,
      startPan: { x: lightbox.pan.x, y: lightbox.pan.y },
      samples: [{ x: e.clientX, y: e.clientY, t: performance.now() }],
    };
    const el = lbMediaEl();
    if (el) { el.style.transition = ''; el.classList.add('lb-dragging'); }
  });

  lb.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pinch && pointers.size >= 2) {
      const pts = Array.from(pointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      lightbox.scale = L.pinchScale(pinch.startScale, pinch.startDist, dist);
      lightbox.pan.x += mid.x - pinch.lastMid.x;
      lightbox.pan.y += mid.y - pinch.lastMid.y;
      pinch.lastMid = mid;
      if (lightbox.scale <= 1.001) { lightbox.scale = 1; lightbox.pan = { x: 0, y: 0 }; }
      clampPanNow();
      lbApplyTransform();
      return;
    }
    if (!gesture || e.pointerId !== gesture.id) return;
    const dx = e.clientX - gesture.startX;
    const dy = e.clientY - gesture.startY;
    gesture.samples.push({ x: e.clientX, y: e.clientY, t: performance.now() });
    if (gesture.samples.length > 24) gesture.samples.shift();
    if (!gesture.axis) gesture.axis = L.lightboxAxisLock(dx, dy);
    if (!gesture.axis) return;
    gesture.moved = true;
    if (e.cancelable) e.preventDefault();

    if (lightbox.scale > 1.001 && !isVideo()) {
      // Zoomed: drag pans the photo, never dismisses/navigates.
      lightbox.pan = {
        x: gesture.startPan.x + dx,
        y: gesture.startPan.y + dy,
      };
      clampPanNow();
      lbApplyTransform();
      return;
    }
    if (gesture.axis === 'y') {
      const v = L.lightboxDragVisual(dy, window.innerHeight);
      lbApplyTransform({ y: v.translateY, scale: v.scale });
      lb.style.background = 'rgba(5,4,3,' + v.backdropAlpha.toFixed(3) + ')';
      chromeFade(v.chromeAlpha);
    } else {
      // Horizontal: follow the finger toward the neighbour.
      lbApplyTransform({ x: dx * 0.92 });
    }
  });

  function endPointer(e, cancelled) {
    const wasPinch = !!pinch;
    pointers.delete(e.pointerId);
    if (wasPinch) {
      if (pointers.size < 2) {
        pinch = null;
        if (lightbox.scale <= 1.001) lbResetZoom(true);
        // Remaining finger starts fresh; don't let it jump-drag.
        gesture = null;
        lightbox.suppressClickUntil = Date.now() + 350;
      }
      return;
    }
    if (!gesture || e.pointerId !== gesture.id) return;
    const g = gesture;
    gesture = null;
    const el = lbMediaEl();
    if (el) el.classList.remove('lb-dragging');
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;

    if (cancelled || !g.moved) {
      if (g.moved) springBack();
      // Double-tap / double-click toggles zoom (photos only).
      if (!cancelled && !g.moved && !isVideo() &&
          (e.target.id === 'lb-img')) {
        const t = performance.now();
        if (t - lastTap.t < 320 &&
            Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
          lastTap = { t: 0, x: 0, y: 0 };
          lightbox.scale = L.doubleTapZoomScale(lightbox.scale);
          if (lightbox.scale === 1) {
            lightbox.pan = { x: 0, y: 0 };
          } else {
            // Pan toward the tapped point, clamped to overflow.
            lightbox.pan = {
              x: (window.innerWidth / 2 - e.clientX) * (lightbox.scale - 1) / lightbox.scale,
              y: (window.innerHeight / 2 - e.clientY) * (lightbox.scale - 1) / lightbox.scale,
            };
            clampPanNow();
          }
          if (el) el.style.transition = 'transform 0.28s cubic-bezier(0.2,0.8,0.25,1)';
          lbApplyTransform();
          setTimeout(() => { if (el) el.style.transition = ''; }, 300);
          lightbox.suppressClickUntil = Date.now() + 350;
        } else {
          lastTap = { t: t, x: e.clientX, y: e.clientY };
        }
      }
      return;
    }
    lightbox.suppressClickUntil = Date.now() + 350;

    if (lightbox.scale > 1.001 && !isVideo()) {
      clampPanNow();
      lbApplyTransform();
      return; // was panning
    }
    if (g.axis === 'y') {
      const decision = L.lightboxDismissDecision(
        dy, velocity(g.samples, 'y'), window.innerHeight);
      if (decision.close) dismissLightboxAnimated(decision.direction);
      else springBack();
    } else {
      const step = L.lightboxNavDecision(dx, velocity(g.samples, 'x'));
      if (step !== 0 && lightbox.photos.length > 1) {
        lbResetChrome();
        lightboxStep(step);
      } else {
        springBack();
      }
    }
  }
  lb.addEventListener('pointerup', (e) => endPointer(e, false));
  lb.addEventListener('pointercancel', (e) => endPointer(e, true));
  // Native image drag / long-press callout would fight the gesture.
  lb.addEventListener('dragstart', (e) => e.preventDefault());
  lb.addEventListener('contextmenu', (e) => {
    if (e.target.id === 'lb-img') e.preventDefault();
  });
}

/**
 * Re-render after a merge without losing the caret/selection
 * mid-sentence. When prevEntry is given (the local entry before the
 * remote merge), offsets in the focused paragraph/title are shifted by
 * the remote edit, so text Yifat inserted before the caret pushes the
 * caret along instead of leaving it in the wrong word.
 */
function renderEntryPreservingCaret(prevEntry) {
  const active = document.activeElement;
  if (active && active.id === 'entry-title') {
    const { selectionStart, selectionEnd, value } = active;
    renderEntry(); // titleFocused guard keeps the in-progress value
    const shown = L.displayTitle(state.entry.title.text, state.date);
    // If the field still shows the pre-merge title (no divergence the
    // merge did not already account for), adopt the merged title and
    // shift the selection by the remote change.
    const prevShown = prevEntry
      ? L.displayTitle(prevEntry.title.text, state.date) : value;
    if (value === prevShown && shown !== value) {
      active.value = shown;
      active.focus();
      try {
        active.setSelectionRange(
          L.adjustOffsetForEdit(value, shown, selectionStart),
          L.adjustOffsetForEdit(value, shown, selectionEnd));
      } catch {}
    } else {
      active.focus();
      if (active.value !== value && active.dataset.date === state.date) {
        active.value = value;
      }
      try { active.setSelectionRange(selectionStart, selectionEnd); } catch {}
    }
    return;
  }
  const wrap = active && active.closest ? active.closest('.block') : null;
  const blockId = wrap ? wrap.dataset.blockId : null;
  const sel = blockId ? selectionOffsets(active) : null;
  renderEntry();
  if (blockId) {
    const el = document.querySelector(
      `.block[data-block-id="${CSS.escape(blockId)}"] .block-text`);
    if (el) {
      let { start, end } = sel;
      const prevBlock = prevEntry &&
        (prevEntry.blocks || []).find((b) => b.id === blockId);
      const newBlock = findBlock(blockId);
      if (prevBlock && newBlock && prevBlock.type === 'text' &&
          newBlock.type === 'text') {
        const oldText = L.runsToText(prevBlock.runs);
        const newText = L.runsToText(newBlock.runs);
        if (oldText !== newText) {
          start = L.adjustOffsetForEdit(oldText, newText, start);
          end = L.adjustOffsetForEdit(oldText, newText, end);
        }
      }
      el.focus();
      setSelectionOffsets(el, start, end);
      return;
    }
    // The block being edited vanished in the merge: land in the writing
    // area instead of dropping focus (and the keyboard) entirely.
    focusWritingArea();
  }
}

/** Focus the trailing writing area, caret at the end. */
function focusWritingArea() {
  const texts = document.querySelectorAll('#blocks .block-text');
  const el = texts[texts.length - 1];
  if (!el) return;
  el.focus();
  setCaretOffset(el, el.textContent.length);
}

function caretOffset(el) {
  const sel = window.getSelection();
  if (!sel.rangeCount) return 0;
  const range = sel.getRangeAt(0).cloneRange();
  range.selectNodeContents(el);
  range.setEnd(sel.getRangeAt(0).endContainer, sel.getRangeAt(0).endOffset);
  return range.toString().length;
}

/** Selection start/end as plain-text offsets inside a block element. */
function selectionOffsets(el) {
  const sel = window.getSelection();
  if (!sel.rangeCount) return { start: 0, end: 0 };
  const r = sel.getRangeAt(0);
  const before = (container, offset) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.setEnd(container, offset);
    return range.toString().length;
  };
  return {
    start: before(r.startContainer, r.startOffset),
    end: before(r.endContainer, r.endOffset),
  };
}

function setSelectionOffsets(el, start, end) {
  const sel = window.getSelection();
  const range = document.createRange();
  const locate = (offset) => {
    let remaining = offset;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (remaining <= node.length) return [node, remaining];
      remaining -= node.length;
    }
    return null;
  };
  const s = locate(start), e = locate(end);
  if (s && e) {
    range.setStart(s[0], s[1]);
    range.setEnd(e[0], e[1]);
  } else {
    range.selectNodeContents(el);
    range.collapse(false);
  }
  sel.removeAllRanges();
  sel.addRange(range);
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

/** Remove a block + tombstone it so the deletion syncs. No confirm. */
function removeBlockLocal(id) {
  state.entry.blocks = state.entry.blocks.filter((b) => b.id !== id);
  state.entry.deletedBlocks = (state.entry.deletedBlocks || [])
    .filter((t) => t.id !== id)
    .concat([{ id, deletedAt: now() }]);
  state.entry.updatedAt = now();
}

function deleteBlock(id) {
  const block = findBlock(id);
  if (!block) return;
  const what = block.type === 'photo' ? 'התמונה'
    : block.type === 'video' ? 'הסרטון'
    : block.type === 'audio' ? 'ההקלטה' : 'הפסקה';
  if (!confirm(`למחוק את ${what}?`)) return;
  removeBlockLocal(id);
  markDirty();
  renderEntryPreservingCaret();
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
    // Never while a range is selected or an IME composition is running —
    // replacing the DOM then would eat the selection/composition.
    clearTimeout(colorTimer);
    colorTimer = setTimeout(() => {
      const sel = window.getSelection();
      if (document.activeElement === div) {
        if (!sel.isCollapsed || div.dataset.composing) return;
        const offset = caretOffset(div);
        fillRuns(div, block.runs);
        setCaretOffset(div, offset);
      } else if (div.isConnected) {
        fillRuns(div, block.runs);
      }
    }, 900);
  });

  container.addEventListener('compositionstart', (e) => {
    const div = e.target.closest('.block-text');
    if (div) div.dataset.composing = '1';
  });
  container.addEventListener('compositionend', (e) => {
    const div = e.target.closest('.block-text');
    if (div) delete div.dataset.composing;
    if (state.pendingRemote) {
      const { remote, revision, viaP2P, fromAuthor } = state.pendingRemote;
      state.pendingRemote = null;
      // Local composition text is in state.entry by now (input events);
      // merge the held-back remote version over it.
      setTimeout(() => {
        if (viaP2P) applyP2PEntry(remote, fromAuthor);
        else applyRemoteEntry(remote, revision);
      }, 0);
    }
  });

  // Paste as plain text (no foreign formatting/colours sneaking in);
  // the input handler then attributes it to the current author.
  container.addEventListener('paste', (e) => {
    const div = e.target.closest('.block-text');
    if (!div) return;
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (!text) return;
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    div.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // Remember where writing last happened (photo insertion anchor).
  container.addEventListener('focusin', (e) => {
    const wrap = e.target.closest ? e.target.closest('.block') : null;
    if (wrap) state.lastFocusedBlockId = wrap.dataset.blockId;
  });

  // Tap anywhere in the entry area (below the text, on margins) and just
  // write — no hunting for a paragraph button.
  container.addEventListener('click', (e) => {
    if (e.target.closest('button, input, a, .block-text, .photo-cell')) return;
    focusWritingArea();
  });

  container.addEventListener('keydown', (e) => {
    const div = e.target.closest('.block-text');
    if (!div) return;
    const block = findBlock(div.closest('.block').dataset.blockId);
    if (!block) return;
    const sel = window.getSelection();
    if (e.key === 'Enter' && !e.shiftKey) {
      // Seamless new paragraph; caret follows. Shift+Enter = line break.
      e.preventDefault();
      const offset = caretOffset(div);
      const text = L.runsToText(block.runs);
      const afterRuns = L.sliceRuns(block.runs, offset, text.length);
      block.runs = L.sliceRuns(block.runs, 0, offset);
      touchBlock(block);
      addTextBlock(block.id, afterRuns);
    } else if (e.key === 'Backspace' && sel.isCollapsed &&
               caretOffset(div) === 0) {
      // Backspace at the start merges into the previous paragraph,
      // authorship of both parts preserved, caret at the seam.
      const idx = state.entry.blocks.findIndex((b) => b.id === block.id);
      // Nearest previous block that isn't an absorbed empty paragraph.
      const prev = state.entry.blocks.slice(0, idx).reverse()
        .find((b) => !L.isEmptyTextBlock(b));
      if (!prev || prev.type !== 'text' || prev.conflictOf) {
        // Start of the entry, or right after photos: never let Backspace
        // eat a photo or mangle the DOM — just stay put.
        e.preventDefault();
        return;
      }
      e.preventDefault();
      const seam = L.runsToText(prev.runs).length;
      prev.runs = L.normalizeRuns((prev.runs || []).concat(block.runs || []));
      touchBlock(prev);
      removeBlockLocal(block.id);
      markDirty();
      renderBlocks();
      const el = document.querySelector(
        `.block[data-block-id="${CSS.escape(prev.id)}"] .block-text`);
      if (el) { el.focus(); setCaretOffset(el, seam); }
    } else if (e.key === 'Delete' && sel.isCollapsed &&
               caretOffset(div) === L.runsToText(block.runs).length) {
      // Forward-delete at the end pulls the next paragraph up.
      const idx = state.entry.blocks.findIndex((b) => b.id === block.id);
      const next = state.entry.blocks[idx + 1];
      if (!next || next.type !== 'text' || next.conflictOf) return;
      e.preventDefault();
      const seam = L.runsToText(block.runs).length;
      block.runs = L.normalizeRuns((block.runs || []).concat(next.runs || []));
      touchBlock(block);
      removeBlockLocal(next.id);
      markDirty();
      renderBlocks();
      const el = document.querySelector(
        `.block[data-block-id="${CSS.escape(block.id)}"] .block-text`);
      if (el) { el.focus(); setCaretOffset(el, seam); }
    }
  });

  const titleEl = $('#entry-title');
  // The weekday is already written there by itself. Focusing an
  // auto-title selects it, so typing simply replaces it with a manual
  // title; leaving it untouched keeps it automatic.
  titleEl.addEventListener('focus', () => {
    if (L.isAutoTitle(state.entry.title.text, state.date)) titleEl.select();
  });
  titleEl.addEventListener('input', (e) => {
    const stored = L.storedTitleText(e.target.value, state.date);
    state.entry.title = stored
      ? { text: stored, author: state.author, updatedAt: now() }
      : { text: '', author: null, updatedAt: now() }; // back to auto
    state.entry.updatedAt = now();
    e.target.style.color = state.showColors && stored
      ? CONFIG.AUTHORS[state.author].color : '';
    e.target.classList.toggle('auto-title', !stored);
    markDirty();
  });
  titleEl.addEventListener('blur', (e) => {
    // Cleared completely? The weekday writes itself back.
    if (!e.target.value.trim()) {
      e.target.value = L.weekdayTitle(state.date);
      e.target.classList.add('auto-title');
      e.target.style.color = '';
    }
  });
  titleEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      focusWritingArea(); // title done -> straight into writing
    }
  });

  $('#add-photo').addEventListener('click', () => $('#photo-input').click());
  $('#google-photos').addEventListener('click', pickFromGooglePhotos);
  $('#voice-note').addEventListener('click', toggleVoiceNote);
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
    if (e.target.value) jumpTo(e.target.value);
  });
}

/**
 * Capture a video's poster (first frame) + duration on-device.
 * Best-effort: any failure (codec, timeout) resolves {posterFile:null}
 * and the video still uploads — the grid shows a play tile instead.
 */
function captureVideoPoster(file) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    const timer = setTimeout(() => {
      URL.revokeObjectURL(url);
      finish({ posterFile: null, duration: null });
    }, 5000);
    video.addEventListener('error', () => {
      clearTimeout(timer); URL.revokeObjectURL(url);
      finish({ posterFile: null, duration: null });
    });
    video.addEventListener('loadedmetadata', () => {
      const dur = isFinite(video.duration) ? video.duration : null;
      // A hair past 0: the very first frame is often black.
      try { video.currentTime = dur ? Math.min(0.15, dur / 2) : 0; }
      catch (e) { /* seek unsupported: capture whatever shows */ }
    });
    video.addEventListener('seeked', () => {
      clearTimeout(timer);
      try {
        const scale = Math.min(1, 720 / Math.max(video.videoWidth, 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        const duration = isFinite(video.duration)
          ? Math.round(video.duration) : null;
        canvas.toBlob((blob) => {
          URL.revokeObjectURL(url);
          if (!blob) { finish({ posterFile: null, duration }); return; }
          const base = (file.name || 'video').replace(/\.[^.]+$/, '');
          finish({
            posterFile: new File([blob], base + '-poster.jpg',
              { type: 'image/jpeg' }),
            duration,
          });
        }, 'image/jpeg', 0.82);
      } catch (e) {
        URL.revokeObjectURL(url);
        finish({ posterFile: null, duration: null });
      }
    });
    video.src = url;
  });
}

function isVideoFile(file) {
  return /^video\//.test(file.type || '') ||
    /\.(mp4|mov|m4v|webm|3gp)$/i.test(file.name || '');
}

/**
 * Add several photos/videos at once: all placeholders are appended
 * first as consecutive blocks, so they immediately group into one
 * grid; uploads then run one by one (gentler on flaky reception than
 * parallel). Videos upload resumably like photos, plus a poster file
 * captured from the first frame when the device can decode it.
 */
async function addPhotos(files, targetDate) {
  // Google Photos picks belong to the day the button was tapped on,
  // even if Zak wandered to another day while choosing/downloading.
  if (targetDate && targetDate !== state.date) await openDay(targetDate);
  const batchAt = now();
  const blocks = files.map((file, i) => {
    const isVideo = isVideoFile(file);
    return {
      id: uid(), type: isVideo ? 'video' : 'photo',
      author: state.author, lastEditor: state.author,
      // +i keeps batch order deterministic in the co-editing merge.
      createdAt: batchAt + i, updatedAt: batchAt + i, fileId: null,
      name: file.name, mimeType: file.type || null,
      uploading: true, progress: 0,
      localPreview: isVideo ? null : URL.createObjectURL(file),
      _file: file,
    };
  });
  // Insert together, before the trailing empty writing area, so the
  // batch lands as one grid with writing continuing underneath it.
  const entryBlocks = state.entry.blocks;
  const lastBlock = entryBlocks[entryBlocks.length - 1];
  if (lastBlock && L.isEmptyTextBlock(lastBlock)) {
    entryBlocks.splice(entryBlocks.length - 1, 0, ...blocks);
  } else {
    entryBlocks.push(...blocks);
  }
  state.entry.updatedAt = now();
  saveLocalEntry();
  renderEntryPreservingCaret();
  let added = 0;
  for (const block of blocks) {
    const file = block._file;
    delete block._file;
    const isVideo = block.type === 'video';
    const setProgress = (pct) => {
      block.progress = pct;
      const el = document.querySelector(
        `.photo-cell[data-block-id="${CSS.escape(block.id)}"] .photo-progress`);
      if (el) {
        el.textContent = (isVideo ? 'מעלה סרטון… ' : 'מעלה… ') + pct + '%';
      }
    };
    try {
      let posterFile = null;
      if (isVideo) {
        const captured = await captureVideoPoster(file);
        posterFile = captured.posterFile;
        if (captured.duration) block.duration = captured.duration;
        if (posterFile) {
          block.localPosterPreview = URL.createObjectURL(posterFile);
          renderEntryPreservingCaret();
        }
      }
      const { fileId, name } = await state.store.uploadMedia(
        state.date, file, (pct) => setProgress(posterFile
          ? Math.round(pct * 0.9) : pct));
      block.fileId = fileId;
      block.name = name;
      if (posterFile) {
        try {
          const poster = await state.store.uploadMedia(
            state.date, posterFile,
            (pct) => setProgress(90 + Math.round(pct * 0.1)));
          block.posterFileId = poster.fileId;
          block.posterName = poster.name;
        } catch (err) {
          // Poster is a nicety; the video itself is safely up.
          console.warn('poster upload failed', err);
        }
      }
      delete block.uploading;
      delete block.progress;
      if (block.localPreview) URL.revokeObjectURL(block.localPreview);
      delete block.localPreview;
      if (block.localPosterPreview) {
        URL.revokeObjectURL(block.localPosterPreview);
      }
      delete block.localPosterPreview;
      touchBlock(block);
      added++;
    } catch (err) {
      console.warn('media upload failed', err);
      if (block.localPreview) URL.revokeObjectURL(block.localPreview);
      if (block.localPosterPreview) {
        URL.revokeObjectURL(block.localPosterPreview);
      }
      state.entry.blocks = state.entry.blocks.filter((b) => b.id !== block.id);
    }
    saveLocalEntry();
    renderEntryPreservingCaret();
  }
  if (added) {
    markDirty();
    toast(added === 1 ? 'נוסף ✓' : added + ' פריטים נוספו ✓');
    if (navigator.vibrate) navigator.vibrate(15);
  }
  if (added < files.length) toast('חלק מהפריטים לא עלו — נסו שוב כשיש קליטה');
}

/* =====================================================================
 * Delight: memories, reactions, read-by, milestones, voice, Photos
 * ===================================================================== */

/** "היום לפני…" card: a gentle link to this date in another year. */
function renderMemoryCard(el, iso) {
  if (!el) return;
  const idx = effectiveIndex();
  const hits = L.onThisDay(idx.entries, iso)
    .filter((h) => h.date !== state.date || el.id === 'feed-memory');
  const hit = hits[0];
  if (!hit) { el.hidden = true; el.textContent = ''; return; }
  const summary = idx.entries[hit.date] || {};
  el.textContent = '';
  const label = document.createElement('span');
  label.className = 'memory-label';
  label.textContent = '🕰 ' + hit.label;
  const title = document.createElement('span');
  title.className = 'memory-title';
  title.textContent = L.displayTitle(summary.title, hit.date) +
    ' · ' + dateFmt.format(L.parseISODate(hit.date));
  el.append(label, title);
  el.hidden = false;
  el.onclick = () => { openDay(hit.date); showView('entry'); };
}

/** Meta changes (reaction/read) sync without pretending to be typing. */
function markMetaDirty() {
  saveLocalEntry();
  feedEntryCache.delete(state.date);
  state.index = L.applyEntryToIndex(state.index, state.entry);
  state.indexDirty = true;
  LS.set('index', state.index);
  if (!state.dirty) { state.dirty = true; state.dirtySince = now(); }
  setSyncStatus('pending');
  p2pSendSoon();
  scheduleSyncSoon();
  scheduleIndexSync(5000);
}

let readMarkTimer = null;
/** Opening/seeing a day stamps readBy — debounced, never a ping-pong
 *  (readBy does not bump the content timestamp; see logic.js). */
function maybeMarkRead() {
  clearTimeout(readMarkTimer);
  readMarkTimer = setTimeout(() => {
    if (!state.entry || $('#view-entry').hidden) return;
    if (!L.needsReadMark(state.entry, state.author)) return;
    state.entry.readBy = L.sanitizeReadBy(state.entry.readBy);
    state.entry.readBy[state.author] = now();
    markMetaDirty();
    renderEntryMeta();
  }, 1200);
}

/** Reaction bar + read-by line under the entry. */
function renderEntryMeta() {
  const el = $('#entry-meta');
  if (!el || !state.entry) return;
  const has = L.entryHasContent(state.entry);
  el.hidden = !has;
  if (!has) return;
  el.textContent = '';
  const mine = L.reactionEmoji(state.entry, state.author);
  L.REACTION_EMOJIS.forEach((emoji) => {
    const btn = document.createElement('button');
    btn.className = 'reaction-btn' + (mine === emoji ? ' mine' : '');
    btn.textContent = emoji;
    btn.setAttribute('aria-pressed', String(mine === emoji));
    btn.setAttribute('aria-label', 'תגובה ' + emoji);
    btn.addEventListener('click', () => {
      state.entry.reactions = L.sanitizeReactions(state.entry.reactions);
      state.entry.reactions[state.author] = {
        emoji: mine === emoji ? null : emoji, at: now(),
      };
      state.entry.updatedAt = now();
      markMetaDirty();
      renderEntryMeta();
      if (navigator.vibrate) navigator.vibrate(10);
    });
    el.appendChild(btn);
  });
  Object.entries(CONFIG.AUTHORS).forEach(([id, a]) => {
    if (id === state.author) return;
    const emoji = L.reactionEmoji(state.entry, id);
    if (emoji) {
      const span = document.createElement('span');
      span.className = 'reaction-other';
      span.innerHTML = authorAvatar(id, 'small');
      const t = document.createElement('span');
      t.textContent = emoji + ' ' + a.name;
      span.appendChild(t);
      el.appendChild(span);
    }
    const readAt = L.sanitizeReadBy(state.entry.readBy)[id] || 0;
    if (readAt >= L.contentUpdatedAt(state.entry) && readAt > 0) {
      const span = document.createElement('span');
      span.className = 'read-by';
      span.textContent = 'נקרא על ידי ' + a.name + ' ✓';
      el.appendChild(span);
    }
  });
}

/** Confetti burst for streak milestones (CSS particles, no library). */
function confettiBurst() {
  const box = $('#confetti');
  if (!box) return;
  box.textContent = '';
  const colors = ['#f5a623', '#ec4899', '#7bc47f', '#7cc4e8', '#f3ede4'];
  for (let i = 0; i < 42; i++) {
    const p = document.createElement('span');
    p.className = 'confetti-piece';
    p.style.left = (Math.random() * 100) + 'vw';
    p.style.background = colors[i % colors.length];
    p.style.animationDelay = (Math.random() * 0.35) + 's';
    p.style.animationDuration = (1.6 + Math.random() * 1.4) + 's';
    p.style.transform = 'rotate(' + Math.round(Math.random() * 360) + 'deg)';
    box.appendChild(p);
  }
  box.hidden = false;
  setTimeout(() => { box.hidden = true; box.textContent = ''; }, 3600);
}

/* ---------------- voice notes ---------------- */

function voiceSupported() {
  return typeof MediaRecorder !== 'undefined' &&
    !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

let recorder = null; // {mr, chunks, startedAt, timer}
async function toggleVoiceNote() {
  const btn = $('#voice-note');
  if (recorder) { recorder.mr.stop(); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    toast('אין גישה למיקרופון — אשרו בהגדרות הדפדפן');
    return;
  }
  const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', '']
    .find((m) => !m || MediaRecorder.isTypeSupported(m));
  const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  recorder = { mr, chunks, startedAt: now(), timer: null };
  mr.addEventListener('dataavailable', (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  });
  mr.addEventListener('stop', async () => {
    clearInterval(recorder.timer);
    const duration = Math.max(1, Math.round((now() - recorder.startedAt) / 1000));
    stream.getTracks().forEach((t) => t.stop());
    const type = mr.mimeType || 'audio/mp4';
    const blob = new Blob(chunks, { type });
    recorder = null;
    btn.textContent = '🎙 הקלטה';
    btn.classList.remove('recording');
    if (!blob.size) { toast('ההקלטה ריקה'); return; }
    const ext = type.includes('mp4') ? 'm4a' : type.includes('webm') ? 'webm' : 'audio';
    const file = new File([blob],
      'voice-' + state.date + '-' + uid() + '.' + ext, { type });
    await addAudioNote(file, duration);
  });
  mr.start();
  btn.classList.add('recording');
  const tick = () => {
    btn.textContent = '⏹ עצור · ' +
      L.formatAudioDuration((now() - recorder.startedAt) / 1000);
  };
  tick();
  recorder.timer = setInterval(tick, 500);
  if (navigator.vibrate) navigator.vibrate(15);
}

/** Upload a voice note as an audio block (same pipeline as photos). */
async function addAudioNote(file, duration) {
  const block = {
    id: uid(), type: 'audio', author: state.author, lastEditor: state.author,
    createdAt: now(), updatedAt: now(), fileId: null, name: file.name,
    duration, mimeType: file.type, uploading: true, progress: 0,
  };
  const blocks = state.entry.blocks;
  const last = blocks[blocks.length - 1];
  if (last && L.isEmptyTextBlock(last)) blocks.splice(blocks.length - 1, 0, block);
  else blocks.push(block);
  state.entry.updatedAt = now();
  saveLocalEntry();
  renderEntryPreservingCaret();
  try {
    const { fileId, name } = await state.store.uploadMedia(
      state.date, file, (pct) => { block.progress = pct; });
    block.fileId = fileId;
    block.name = name;
    delete block.uploading;
    delete block.progress;
    touchBlock(block);
    markDirty();
    toast('ההקלטה נוספה 🎙');
  } catch (err) {
    console.warn('voice upload failed', err);
    state.entry.blocks = state.entry.blocks.filter((b) => b.id !== block.id);
    toast('ההקלטה לא עלתה — נסו שוב כשיש קליטה');
  }
  saveLocalEntry();
  renderEntryPreservingCaret();
}

/* ---------------- Google Photos Picker ----------------
 * Incremental scope: the photospicker scope is requested ONLY when Zak
 * taps "Google Photos", never at sign-in. The Picker only ever exposes
 * photos he explicitly selects in Google Photos; chosen originals are
 * downloaded and copied into the day folder like any other photo, so
 * the journal stays self-contained in Drive.
 *
 * iOS flow (logic.js createGooglePhotosPicker): cached token -> blank
 * tab synchronously in the click; no token -> GIS consent gets the
 * popup slot first, then picker tab or same-tab fallback with the
 * session persisted in localStorage and resumed on return/reload. */

const PHOTOS_SCOPE =
  'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';
let photosTokenClient = null;
let photosToken = null; // {token, expiresAt} memory + LS 'authPhotos'
let photosTokenRequest = null; // single-flight, never stack popups
let googlePhotosPicker = null;

function storedPhotosToken() {
  if (photosToken && photosToken.expiresAt > now()) return photosToken.token;
  const saved = LS.get('authPhotos', null);
  if (saved && saved.token && saved.expiresAt > now()) {
    photosToken = saved;
    return saved.token;
  }
  return null;
}

function invalidatePhotosToken() {
  photosToken = null;
  LS.del('authPhotos');
}

function ensurePhotosTokenClient() {
  if (photosTokenClient) return photosTokenClient;
  if (!window.google || !google.accounts || !google.accounts.oauth2) {
    return null;
  }
  photosTokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.CLIENT_ID,
    scope: PHOTOS_SCOPE,
    include_granted_scopes: true,
    callback: () => {}, // replaced per-request below
  });
  return photosTokenClient;
}

/** Preload GIS + the Photos token client so the tap can open its
 * consent popup inside the user gesture (iOS popup rules). */
function preloadPhotosAuth() {
  if (DEMO_MODE) return;
  initAuth().then(() => ensurePhotosTokenClient()).catch(() => {});
}

function photosOAuthError(resp) {
  const err = new Error(
    'Google Photos OAuth failed: ' +
    ((resp && (resp.error_description || resp.error)) || 'unknown'));
  err.code = (resp && resp.error) || 'oauth_failed';
  err.error_description = resp && resp.error_description;
  err.stage = 'token';
  return err;
}

/**
 * Photos token, separate from the Drive token.
 * - Cached token wins (no popup at all).
 * - Non-interactive callers (boot resume) never trigger a popup:
 *   they get a needs_user_gesture error and the pending session waits
 *   for Zak's tap on the Google Photos button.
 * - First grant uses prompt:'consent' so the new scope is explicit;
 *   later renewals use prompt:'' with the account hint.
 * - The granted scope is verified; a token without the Picker scope
 *   is treated as scope_not_granted, not sent to the API.
 */
function requestPhotosToken(opts = {}) {
  const existing = storedPhotosToken();
  if (existing && !opts.force) return Promise.resolve(existing);
  if (!opts.interactive && !(opts.silent &&
      LS.get('authPhotosGranted', false))) {
    // Silent pre-warm is allowed only after a previous grant, and it
    // always uses prompt:'' below — never an unprompted consent popup.
    const err = new Error('Photos token needs a user tap to renew');
    err.kind = 'needs_user_gesture';
    err.code = 'needs_user_gesture';
    err.stage = 'token';
    return Promise.reject(err);
  }
  if (photosTokenRequest) return photosTokenRequest;

  const startRequest = () => {
    const client = ensurePhotosTokenClient();
    if (!client) {
      const err = new Error('Google sign-in library did not load');
      err.code = 'gis_not_loaded';
      err.stage = 'token';
      return Promise.reject(err);
    }
    const email = (LS.get('auth', {}) || {}).email;
    const grantedBefore = LS.get('authPhotosGranted', false);
    return new Promise((resolve, reject) => {
      client.callback = (resp) => {
        if (!resp || !resp.access_token) {
          reject(photosOAuthError(resp));
          return;
        }
        const scopes = String(resp.scope || '').split(/\s+/);
        const granted = scopes.includes(PHOTOS_SCOPE) ||
          (google.accounts.oauth2.hasGrantedAllScopes &&
            google.accounts.oauth2.hasGrantedAllScopes(resp, PHOTOS_SCOPE));
        if (!granted) {
          const err = new Error(
            'Google returned a token without the Photos Picker scope');
          err.kind = 'scope_not_granted';
          err.code = 'scope_not_granted';
          err.stage = 'token';
          reject(err);
          return;
        }
        const lifetimeMs = Math.max(
          30000, ((resp.expires_in || 3600) * 1000) - 60000);
        photosToken = {
          token: resp.access_token,
          expiresAt: now() + lifetimeMs,
        };
        LS.set('authPhotos', photosToken);
        LS.set('authPhotosGranted', true);
        resolve(photosToken.token);
      };
      client.error_callback = (resp) => {
        const err = new Error(
          'Google Photos OAuth popup failed: ' +
          ((resp && resp.type) || 'unknown'));
        err.type = (resp && resp.type) || 'unknown';
        err.code = err.type;
        err.stage = 'token';
        reject(err);
      };
      // Called synchronously from the click when GIS is preloaded.
      client.requestAccessToken({
        prompt: opts.silent || (grantedBefore && !opts.forceConsent)
          ? '' : 'consent',
        hint: email || undefined,
        include_granted_scopes: true,
      });
    });
  };

  // If GIS is already loaded, requestAccessToken runs in this call
  // stack (inside the tap). Only a cold GIS load goes async first.
  photosTokenRequest = ensurePhotosTokenClient()
    ? startRequest()
    : initAuth().then(startRequest);
  photosTokenRequest
    .catch((err) => {
      // A denied/misconfigured scope must re-show consent next tap,
      // not silently retry prompt:'' forever.
      if (err && /access_denied|invalid_scope|scope_not_granted/
          .test(String(err.code || err.kind || ''))) {
        LS.del('authPhotosGranted');
        invalidatePhotosToken();
      }
    })
    .finally(() => { photosTokenRequest = null; })
    .catch(() => {});
  return photosTokenRequest;
}

async function photosApi(path, opts, token) {
  let res;
  try {
    res = await fetch('https://photospicker.googleapis.com/v1/' + path, {
      ...opts,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        ...((opts && opts.headers) || {}),
      },
    });
  } catch (err) {
    // Stage is attached by the orchestrator (create-session/polling/…);
    // classifyPickerError still maps fetch failures to network/CORS.
    throw err;
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 1200);
    const parsed = L.parseGoogleApiError(body);
    const err = new Error('Photos Picker API ' + res.status + ': ' +
      (parsed.message || body.slice(0, 300)));
    err.status = res.status;
    err.body = body;
    err.code = parsed.code;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

function recordPickerError(info, err) {
  // Exact code for Zak to read back; never tokens or photo data.
  console.warn('Google Photos picker failed', info, err);
  LS.set('googlePhotosLastError', {
    at: info.at || now(),
    kind: info.kind,
    code: info.code,
    status: info.status,
    stage: info.stage,
    message: info.message,
    detail: info.detail ? String(info.detail).slice(0, 300) : null,
  });
  renderDiagnostics();
}

function pickerFileFromBlob(blob, item, url, contentType) {
  let filename = item.filename ||
    (item.type === 'VIDEO' ? 'google-video.mp4' : 'google-photo.jpg');
  const type = contentType || blob.type || item.mimeType || 'image/jpeg';
  // Sized fallback is JPEG even when the original was HEIC.
  if (/image\/jpeg/i.test(type) && /\.(heic|heif)$/i.test(filename)) {
    filename = filename.replace(/\.(heic|heif)$/i, '.jpg');
  }
  return new File([blob], filename, { type });
}

/**
 * Proper loading page in the reserved blank tab (Zak saw tiny text on
 * black). Built with DOM + CSSOM styles — a <style> block would be
 * blocked by the opener's CSP inherited by about:blank. Navigation
 * later uses location.replace, so this page never blocks the picker.
 */
function writePickerLoadingPage(tab) {
  const doc = tab.document;
  doc.title = 'Google Photos';
  doc.documentElement.lang = 'he';
  doc.documentElement.dir = 'rtl';
  const body = doc.body;
  body.textContent = '';
  body.style.cssText =
    'font-family:system-ui,-apple-system,sans-serif;background:#141210;' +
    'color:#f5efe6;display:grid;place-items:center;min-height:100vh;' +
    'margin:0;text-align:center';
  const wrap = doc.createElement('div');
  wrap.style.cssText = 'display:grid;justify-items:center;gap:20px;padding:24px';
  const spinner = doc.createElement('div');
  spinner.style.cssText =
    'width:54px;height:54px;border-radius:50%;' +
    'border:5px solid rgba(245,166,35,.25);border-top-color:#f5a623';
  if (spinner.animate) {
    spinner.animate(
      [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
      { duration: 800, iterations: Infinity });
  }
  const title = doc.createElement('div');
  title.textContent = 'פותח את Google Photos…';
  title.style.cssText = 'font-size:26px;font-weight:700;line-height:1.3';
  const sub = doc.createElement('div');
  sub.textContent = 'רגע אחד, טוען את בוחר התמונות';
  sub.style.cssText = 'font-size:16px;color:#cbbfa9';
  wrap.append(spinner, title, sub);
  body.appendChild(wrap);
}

/** Pre-warm Photos token + Picker session (silent, granted only). */
function prewarmGooglePhotos() {
  if (DEMO_MODE || !state.started) return;
  preloadPhotosAuth();
  getGooglePhotosPicker().prewarm().catch(() => {});
}

function getGooglePhotosPicker() {
  if (googlePhotosPicker) return googlePhotosPicker;
  googlePhotosPicker = L.createGooglePhotosPicker({
    now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    storage: {
      get: () => LS.get('googlePhotosPending', null),
      set: (v) => LS.set('googlePhotosPending', v),
      clear: () => LS.del('googlePhotosPending'),
    },
    hasToken: () => !!storedPhotosToken(),
    hasGranted: () => !!LS.get('authPhotosGranted', false),
    autoPrewarm: true,
    onPickerOpen: (ms) => {
      state.diag.pickerOpenMs = ms;
      LS.set('googlePhotosLastOpenMs', Math.round(ms));
      renderDiagnostics();
    },
    getToken: (opts) => requestPhotosToken(opts),
    invalidateToken: invalidatePhotosToken,
    api: photosApi,
    fetchBytes: async (url, token) => {
      const res = await fetch(url, {
        headers: { Authorization: 'Bearer ' + token },
      });
      return {
        ok: res.ok,
        status: res.status,
        contentType: res.headers.get('content-type') || '',
        blob: res.ok ? await res.blob() : null,
      };
    },
    makeFile: pickerFileFromBlob,
    addFiles: (files, date) => addPhotos(files, date),
    openBlankTab: () => {
      const tab = window.open('about:blank', '_blank');
      if (tab) {
        try { writePickerLoadingPage(tab); }
        catch (e) { /* blank tab is still usable without the label */ }
      }
      return tab;
    },
    openTab: (url) => window.open(url, '_blank'),
    navigateTab: (tab, url) => {
      if (!tab || tab.closed) return false;
      // replace(): the loading page must not stay in tab history.
      try { tab.location.replace(url); }
      catch (e) { tab.location = url; }
      return true;
    },
    navigateSameTab: (url) => { window.location.assign(url); },
    toast,
    onError: recordPickerError,
    logError: (info, err) => console.warn('Google Photos:', info, err),
  });
  return googlePhotosPicker;
}

async function pickFromGooglePhotos() {
  if (DEMO_MODE) { toast('Google Photos זמין רק עם חשבון Google מחובר'); return; }
  const btn = $('#google-photos');
  btn.disabled = true;
  try {
    // start() handles the iOS popup ordering synchronously; do not
    // await anything before calling it.
    await getGooglePhotosPicker().start(state.date);
  } finally {
    btn.disabled = false;
    prewarmGooglePhotos(); // next tap instant again
  }
}

/** Resume a persisted Picker session (return from same-tab picker,
 * iOS tab discard/reload, or picker tab still open in background). */
function resumeGooglePhotos(opts = {}) {
  if (DEMO_MODE || !state.started) return Promise.resolve();
  const picker = getGooglePhotosPicker();
  if (!picker.pending() || picker.isActive()) return Promise.resolve();
  return picker.resume(opts).catch((err) =>
    console.warn('Google Photos resume failed', err));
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
  renderMemoryCard($('#feed-memory'), L.todayISO());
  const texts = {};
  Object.keys(idx.entries).forEach((date) => {
    const e = feedEntryCache.get(date) || LS.get('entry:' + date, null);
    if (e) {
      texts[date] = (e.blocks || [])
        .filter((b) => b.type === 'text')
        .map((b) => L.runsToText(b.runs)).join(' ');
    }
  });
  const authorNames = {};
  Object.entries(CONFIG.AUTHORS).forEach(([id, a]) => { authorNames[id] = a.name; });
  // Smart local search: instant from the on-device index (offline too).
  const searching = !!state.feedQuery.trim();
  const results = searching
    ? L.smartSearch(state.searchIndex, idx.entries, state.feedQuery, {
        texts, authorNames, sort: state.searchSort, limit: 50 })
    : null;
  const dates = searching
    ? results.map((r) => r.date)
    : L.searchEntries(idx.entries, '', texts, authorNames);
  const resultByDate = {};
  if (results) results.forEach((r) => { resultByDate[r.date] = r; });
  renderSearchStatus();
  const sortEl = $('#search-sort');
  if (sortEl) {
    sortEl.hidden = !searching;
    sortEl.querySelectorAll('.sort-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.sort === state.searchSort));
  }
  const clearEl = $('#search-clear');
  if (clearEl) clearEl.hidden = !searching;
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

  const shownDates = searching ? dates : dates.slice(0, state.feedShown);
  shownDates.forEach((date) => {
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
      `<p class="feed-reason" hidden></p>` +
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
      (s.photoCount ? `<span>🖼 ${s.photoCount}</span>` : '') +
      (s.videoCount ? `<span>🎬 ${s.videoCount}</span>` : '') +
      (s.audioCount ? `<span>🎙 ${s.audioCount}</span>` : '') +
      Object.entries(s.reactions || {}).map(([id, emoji]) =>
        CONFIG.AUTHORS[id] ? `<span>${emoji}</span>` : '').join('') +
      ((s.readBy || []).length > 1 ? '<span>✓✓</span>' : '') +
      (L.anniversaryInfo(date)
        ? `<span class="feed-anniversary">❤️ ${L.anniversaryInfo(date).count} חודשים</span>` : '') +
      (L.kidsAgeLine(date)
        ? `<span class="feed-kids">${escHtml(L.kidsAgeLine(date))}</span>` : '');
    const hit = resultByDate[date];
    if (hit) {
      if (hit.reason) {
        const reasonEl = card.querySelector('.feed-reason');
        reasonEl.textContent = '✨ ' + hit.reason;
        reasonEl.hidden = false;
      }
      if (hit.snippet && hit.snippet.length) {
        // Segments -> text nodes + <mark>; entry text never via innerHTML.
        const ex = card.querySelector('.feed-excerpt');
        ex.textContent = '';
        hit.snippet.forEach((seg) => {
          if (seg.mark) {
            const mark = document.createElement('mark');
            mark.textContent = seg.text;
            ex.appendChild(mark);
          } else {
            ex.appendChild(document.createTextNode(seg.text));
          }
        });
        ex.hidden = false;
        card.dataset.snippet = '1';
      }
    }
    card.addEventListener('click', () => { openDay(date); showView('entry'); });
    list.appendChild(card);
    if (feedObserver) feedObserver.observe(card);
    else hydrateFeedItem(card);
  });
  $('#feed-more').hidden = searching || dates.length <= state.feedShown;
  if (searching && !dates.length) {
    $('#feed-empty').hidden = false;
    $('#feed-empty').textContent =
      'לא נמצאו רשומות. נסו מילה אחרת, נושא (טיול, שבת, הילדים) ' +
      'או תאריך (בפברואר 2024, לפני שנה, ט׳ בחודש).';
  } else if (dates.length) {
    $('#feed-empty').textContent = 'עוד אין רשומות. הרשומה הראשונה מחכה בלשונית ״היום״.';
  }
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
  noteEntryForSearch(entry); // lazy backfill from feed loads

  // Same display grouping as the entry view: all media in one grid
  // after the title, then text (groupBlocks collects every photo/video).
  const mediaGroup = L.groupBlocks(entry.blocks)
    .find((g) => g.type === 'photos');
  const photos = (mediaGroup ? mediaGroup.blocks : [])
    .filter((b) => b.fileId);
  if (photos.length) {
    const shown = photos.slice(0, 6);
    const grid = document.createElement('div');
    grid.className = 'photo-group cols-' + L.photoGridColumns(shown.length) +
      (shown.length === 1 ? ' single' : '');
    shown.forEach((b, i) => {
      const cell = mediaCell(b, photos);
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
  const firstText = card.dataset.snippet ? null : (entry.blocks || []).find(
    (b) => b.type === 'text' && L.runsToText(b.runs).trim());
  if (firstText) {
    const ex = card.querySelector('.feed-excerpt');
    ex.textContent = L.runsToText(firstText.runs).trim();
    ex.hidden = false;
  }
}

/* Calendar pager — smoothness pass (Zak: "הדפדוף בלוח השנה לא חלק
 * מספיק"). What was janky before: every fling step rebuilt 3 month
 * panels (~126 cells, Intl Hebrew-date calls per cell, an
 * effectiveIndex() localStorage scan per panel) inside setTimeout
 * steps, and landing re-downloaded/re-decoded full-size cover
 * photos. Now:
 *  - one continuous rAF animation (easeOutQuint) over a pre-built
 *    strip of month panels; transform: translate3d only, no layout
 *    reads/writes inside the frame loop;
 *  - panels are cached and reused (full panels keep their <img>
 *    nodes, so thumbs never reload or re-decode);
 *  - intermediate months are lite panels (dots only — no thumbs, no
 *    Hebrew/anniversary computation) built once before the fling;
 *  - drag follows the finger through rAF, not per pointermove;
 *  - effectiveIndex() runs once per render, shared by all panels;
 *  - Hebrew date/anniversary lookups are memoized per date. */
const calPager = {
  animating: false,
  suppressClickUntil: 0,
  wheelAccum: 0,
  wheelTimer: null,
  raf: 0,
  panelCache: new Map(), // key -> {panel, title}
  sig: '',
};

const hebrewMemo = new Map(); // iso -> {day, anniv}
function hebrewMemoFor(iso) {
  let v = hebrewMemo.get(iso);
  if (!v) {
    v = { day: L.hebrewDate(iso).day, anniv: L.anniversaryInfo(iso) };
    if (hebrewMemo.size > 4000) hebrewMemo.clear();
    hebrewMemo.set(iso, v);
  }
  return v;
}

/** Cheap signature of everything a calendar panel shows. */
function calendarSig(idx) {
  let maxUpdated = 0, count = 0;
  for (const d in idx.entries) {
    count++;
    const u = idx.entries[d].updatedAt || 0;
    if (u > maxUpdated) maxUpdated = u;
  }
  return count + ':' + maxUpdated + ':' +
    (idx.meta.freezes || []).length + ':' + state.date + ':' +
    L.todayISO();
}

function calendarPanel(monthStr, opts) {
  const lite = !!(opts && opts.lite);
  const key = monthStr + (lite ? '|lite' : '|full') + '|' + calPager.sig;
  const cached = calPager.panelCache.get(key);
  if (cached) {
    calPager.panelCache.delete(key);
    calPager.panelCache.set(key, cached); // LRU touch
    return cached;
  }
  const panel = document.createElement('div');
  panel.className = 'calendar-panel';
  const grid = document.createElement('div');
  grid.className = 'calendar-grid';
  panel.appendChild(grid);
  const title = buildCalendarGrid(grid, monthStr,
    (iso) => {
      if (now() < calPager.suppressClickUntil) return;
      openDay(iso); showView('entry');
    }, state.date, opts);
  const out = { panel, title };
  calPager.panelCache.set(key, out);
  while (calPager.panelCache.size > 24) {
    calPager.panelCache.delete(calPager.panelCache.keys().next().value);
  }
  return out;
}

function renderCalendar() {
  if (calPager.animating) return; // landing render refreshes everything
  const idx = effectiveIndex();
  calPager.sig = calendarSig(idx);
  const track = $('#calendar-track');
  const width = track.parentElement.clientWidth;
  track.style.transition = 'none';
  track.textContent = '';
  [-1, 0, 1].forEach((delta) => {
    const { panel, title } = calendarPanel(
      L.shiftMonthStr(state.calMonth, delta), { idx });
    if (delta === 0) $('#calendar-title').textContent = title + ' ▾';
    track.appendChild(panel);
  });
  track.style.transform = 'translate3d(' + (-width) + 'px,0,0)';
  renderLegend();
  // Pre-build lite neighbours-of-neighbours while idle so the next
  // fling starts with zero DOM construction.
  const prebuild = () => {
    [-2, 2].forEach((d) => calendarPanel(
      L.shiftMonthStr(state.calMonth, d), { idx, lite: true }));
  };
  if (window.requestIdleCallback) requestIdleCallback(prebuild);
  else setTimeout(prebuild, 300);
}

/**
 * Flip delta months as ONE continuous glide. The strip of panels is
 * built before the first frame (lite in between, full at both ends);
 * the frame loop only writes transform + occasionally the title.
 * startPx carries the finger's drag offset into the fling so there
 * is no jump on release.
 */
function flipCalendarMonths(delta, startPx) {
  if (!delta) { renderCalendar(); return; }
  if (calPager.animating) return;
  const track = $('#calendar-track');
  const width = track.parentElement.clientWidth;
  if (!width || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    state.calMonth = L.shiftMonthStr(state.calMonth, delta);
    renderCalendar();
    return;
  }
  const idx = effectiveIndex();
  calPager.sig = calendarSig(idx);
  const dir = delta > 0 ? 1 : -1;
  const steps = Math.abs(delta);
  // Strip order is chronological; current month sits at index
  // `origin` (0 when going forward, `steps` when going back).
  const origin = dir > 0 ? 0 : steps;
  const from = dir > 0 ? 0 : delta;
  const to = dir > 0 ? delta : 0;
  track.style.transition = 'none';
  track.textContent = '';
  const titles = [];
  for (let d = from; d <= to; d++) {
    const isEnd = d === 0 || d === delta;
    const { panel, title } = calendarPanel(
      L.shiftMonthStr(state.calMonth, d),
      { idx, lite: !isEnd });
    titles.push(title);
    track.appendChild(panel);
  }
  const basePx = -origin * width;
  const fromPx = basePx + (startPx || 0);
  const toPx = basePx - delta * width;
  track.style.transform = 'translate3d(' + fromPx + 'px,0,0)';
  calPager.animating = true;
  const duration = L.calendarFlingDuration(delta);
  const t0 = performance.now();
  let lastCentered = 0;
  const frame = (tNow) => {
    const t = Math.min(1, (tNow - t0) / duration);
    const px = fromPx + (toPx - fromPx) * L.easeOutQuint(t);
    track.style.transform = 'translate3d(' + px.toFixed(2) + 'px,0,0)';
    const centered = L.calendarCenteredDelta(px - basePx, width);
    if (centered !== lastCentered) {
      lastCentered = centered;
      const title = titles[centered - from];
      if (title) $('#calendar-title').textContent = title + ' ▾';
      if (navigator.vibrate && steps > 1) navigator.vibrate(3);
    }
    if (t < 1) {
      calPager.raf = requestAnimationFrame(frame);
      return;
    }
    calPager.animating = false;
    state.calMonth = L.shiftMonthStr(state.calMonth, delta);
    renderCalendar(); // full panels (cached) + thumbs on landing
  };
  calPager.raf = requestAnimationFrame(frame);
}


/** Build one month grid (main calendar + jump-sheet mini calendar).
 *  Returns the title text. onPick(iso) handles a day tap. */
function buildCalendarGrid(grid, monthStr, onPick, selectedDate, opts) {
  const [y, m] = monthStr.split('-').map(Number);
  const title = monthFmt.format(new Date(y, m - 1, 1)) +
    ' · ' + L.hebrewMonthsLabel(y, m);
  const idx = (opts && opts.idx) || effectiveIndex();
  const lite = !!(opts && opts.lite);
  const freezes = new Set(idx.meta.freezes);
  const first = new Date(y, m - 1, 1);
  const startOffset = first.getDay(); // Sunday-first, like Waffle
  grid.textContent = '';
  // Only the weeks this month actually spans (a fixed 42 left a whole
  // row of next-month days dangling under most months).
  const daysInMonth = new Date(y, m, 0).getDate();
  const cells = Math.ceil((startOffset + daysInMonth) / 7) * 7;
  for (let i = 0; i < cells; i++) {
    const d = new Date(y, m - 1, 1 - startOffset + i);
    const iso = L.toISODate(d);
    const summary = idx.entries[iso];
    const btn = document.createElement('button');
    // Lite panels (mid-fling) skip Hebrew/anniversary/kid work —
    // dots and day numbers only, so building them is ~free.
    const anniv = lite ? null : hebrewMemoFor(iso).anniv;
    const kidMiles = lite ? [] : L.kidMilestones(iso);
    const kidBirthday = kidMiles.some((a) => a.isBirthday || a.isBirthDay);
    const kidWeek = !kidBirthday && kidMiles.length > 0;
    btn.className = 'cal-day' +
      (d.getMonth() !== m - 1 ? ' other-month' : '') +
      (iso === selectedDate ? ' selected' : '') +
      (iso === L.todayISO() ? ' today' : '') +
      (summary ? ' has-entry' : '') +
      (anniv ? ' anniversary' : '') +
      (kidBirthday ? ' kid-birthday' : '') +
      (kidWeek ? ' kid-week' : '');
    const titleParts = [];
    if (anniv) titleParts.push(L.anniversaryLabel(anniv.count));
    kidMiles.forEach((a) => titleParts.push(a.isBirthday
      ? '🎂 ' + a.kid.name + ' בן ' + a.years : a.label));
    if (titleParts.length) {
      btn.title = titleParts.join(' · ') + ' · ' + L.formatHebrewDate(iso);
      btn.setAttribute('aria-label', btn.title);
    }
    let inner = `<span class="cal-dom">${d.getDate()}</span>` +
      (lite ? '' : `<span class="cal-hebrew">${L.hebrewDayNumeral(hebrewMemoFor(iso).day)}</span>`) +
      (anniv ? '<span class="cal-heart">❤️<span class="cal-anniv-count">' +
        anniv.count + '</span></span>' : '') +
      (kidBirthday ? '<span class="cal-cake">🎂</span>' : '') +
      (kidWeek ? '<span class="cal-week-dot"></span>' : '');
    const cover = summary && (summary.cover || coverFromLocal(iso));
    if (cover && !lite && !(opts && opts.thumbs === false)) {
      btn.classList.add('has-thumb');
      const img = document.createElement('img');
      img.className = 'cal-thumb';
      img.alt = '';
      img.loading = 'lazy';
  img.decoding = 'async';
      setThumb(img, cover, 320,
        () => btn.classList.remove('has-thumb'));
      btn.appendChild(img);
    }
    if (summary) {
      inner += '<span class="cal-dots">' + (summary.authors || []).map((id) =>
        CONFIG.AUTHORS[id]
          ? `<span class="dot dot-${id}"></span>` : ''
      ).join('') + '</span>';
    } else if (freezes.has(iso)) {
      inner += '<span class="cal-freeze">❄</span>';
    } else {
      inner += '<span class="cal-dots"></span>';
    }
    btn.insertAdjacentHTML('beforeend', inner);
    btn.addEventListener('click', () => onPick(iso));
    grid.appendChild(btn);
  }
  return title;
}

/** Cover photo for old index rows written before cover existed. */
function coverFromLocal(date) {
  const e = feedEntryCache.get(date) || LS.get('entry:' + date, null);
  if (!e) return null;
  const photo = (e.blocks || []).find((b) => b.type === 'photo' && b.fileId);
  if (photo) return photo.fileId;
  const video = (e.blocks || []).find(
    (b) => b.type === 'video' && b.posterFileId);
  return video ? video.posterFileId : null;
}

/* Streak dashboard (Zak: more content, statistics, satisfying).
 * Everything is computed on-device from index + search-index via
 * L.journalStats / L.heatmapModel — no extra Drive fetches. */
let heatYear = null; // selected heatmap year (null = current year)

function fmtNum(n) { return Math.round(n || 0).toLocaleString('he-IL'); }
function fmtDateHe(iso) {
  return iso ? dateFmt.format(L.parseISODate(iso)) : '';
}
function fmtMonthHe(ym) {
  const [y, m] = ym.split('-').map(Number);
  return monthFmt.format(new Date(y, m - 1, 1));
}

/** Animated counter: counts up when the dashboard opens. */
function animateCounters(root) {
  const els = root.querySelectorAll('[data-count]');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    els.forEach((el) => {
      el.textContent = fmtNum(Number(el.dataset.count));
    });
    return;
  }
  const t0 = performance.now(), dur = 900;
  const tick = (tNow) => {
    const t = Math.min(1, (tNow - t0) / dur);
    const e = L.easeOutQuint(t);
    els.forEach((el) => {
      el.textContent = fmtNum(Number(el.dataset.count) * e);
    });
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function statCard(icon, value, label, sub, countTo) {
  return '<div class="stat-card"><div class="stat-icon">' + icon +
    '</div><div class="stat-value"' +
    (countTo != null ? ' data-count="' + countTo + '"' : '') + '>' +
    value + '</div><div class="stat-label">' + label + '</div>' +
    (sub ? '<div class="stat-sub">' + sub + '</div>' : '') + '</div>';
}

function recordRow(icon, label, date, detail) {
  if (!date) return '';
  return '<button type="button" class="record-row" data-goto="' + date +
    '"><span class="record-icon">' + icon + '</span>' +
    '<span class="record-main"><span class="record-label">' + label +
    '</span><span class="record-date">' + fmtDateHe(date) +
    (detail ? ' · ' + detail : '') + '</span></span>' +
    '<span class="record-arrow">‹</span></button>';
}

function renderHeatmap(idx, stats) {
  const today = stats.today;
  const years = stats.years.length ? stats.years
    : [Number(today.slice(0, 4))];
  if (!heatYear || !years.includes(heatYear)) {
    heatYear = years[years.length - 1];
  }
  const model = L.heatmapModel(idx, state.searchIndex, heatYear, today);
  const monthNames = ['ינו׳', 'פבר׳', 'מרץ', 'אפר׳', 'מאי', 'יוני',
    'יולי', 'אוג׳', 'ספט׳', 'אוק׳', 'נוב׳', 'דצמ׳'];
  const labels = model.monthLabels.map((l) =>
    '<span class="heat-month" style="grid-column:' + (l.week + 1) +
    '">' + monthNames[l.month] + '</span>').join('');
  const cells = [];
  model.weeks.forEach((col) => {
    col.forEach((c) => {
      if (!c.inYear) {
        cells.push('<span class="heat-cell heat-out"></span>');
        return;
      }
      const title = fmtDateHe(c.date) +
        (c.level ? ' · ' + c.photos + ' תמונות' +
          (c.words ? ' · ' + fmtNum(c.words) + ' מילים' : '')
          : c.frozen ? ' · יום מוקפא ❄' : ' · אין רשומה') +
        (c.anniversary ? ' · ❤️ ' + c.anniversary + ' חודשים יחד' : '');
      cells.push('<button type="button" class="heat-cell heat-' +
        c.level + (c.frozen && !c.level ? ' heat-frozen' : '') +
        (c.future ? ' heat-future' : '') +
        (c.date === today ? ' heat-today' : '') +
        (c.anniversary ? ' heat-anniv' : '') +
        '" data-goto="' + c.date + '" title="' + escHtml(title) +
        '" aria-label="' + escHtml(title) + '"></button>');
    });
  });
  return '<div class="dash-card">' +
    '<div class="dash-head"><h3>🗓️ השנה במבט אחד</h3>' +
    '<div class="heat-years">' + years.map((y) =>
      '<button type="button" class="heat-year' +
      (y === heatYear ? ' active' : '') + '" data-heat-year="' + y +
      '">' + y + '</button>').join('') + '</div></div>' +
    '<div class="heat-scroll" dir="ltr"><div class="heat-wrap">' +
    '<div class="heat-months" style="grid-template-columns:repeat(' +
    model.weeks.length + ',11px)">' + labels + '</div>' +
    '<div class="heat-grid" style="grid-template-columns:repeat(' +
    model.weeks.length + ',11px)">' + cells.join('') + '</div>' +
    '</div></div>' +
    '<div class="heat-legend"><span>פחות</span>' +
    [0, 1, 2, 3, 4].map((l) =>
      '<span class="heat-cell heat-' + l + '"></span>').join('') +
    '<span>יותר</span><span class="heat-legend-note">' +
    fmtNum(model.daysWritten) + ' ימים נכתבו ב־' + heatYear +
    ' · לחיצה על יום פותחת אותו</span></div></div>';
}

function renderStreak() {
  renderDiagnostics();
  const idx = effectiveIndex();
  const today = L.todayISO();
  const stats = L.journalStats(idx, state.searchIndex, today);
  const s = stats.streak;
  renderStreakChip();
  const root = $('#streak-dashboard');
  if (!root) return;

  /* ---- hero: flame, current/longest, milestone ring ---- */
  const nm = stats.nextMilestone;
  const ringC = 2 * Math.PI * 52;
  const ringOff = nm ? ringC * (1 - Math.max(0.02, nm.progress)) : 0;
  const hero =
    '<div class="dash-hero">' +
    '<div class="hero-flame-wrap"><div class="hero-flame">🔥</div>' +
    '<div class="hero-glow"></div></div>' +
    '<div class="hero-current" data-count="' + s.current + '">' +
    fmtNum(s.current) + '</div>' +
    '<div class="hero-label">ימים ברצף' +
    (stats.currentStreakStart
      ? ' · מאז ' + fmtDateHe(stats.currentStreakStart) : '') + '</div>' +
    '<p class="hint center">' + (s.todayCovered
      ? 'היום כבר כתוב — הרצף בטוח ✓'
      : 'עוד לא נכתב היום. הרצף נשמר עד סוף היום.') + '</p>' +
    '<div class="hero-row">' +
    '<div class="hero-mini"><div class="hero-mini-num" data-count="' +
    s.longest + '">' + fmtNum(s.longest) +
    '</div><div class="stat-label">הרצף הארוך ביותר' +
    (stats.longestRun.start
      ? '<br>' + fmtDateHe(stats.longestRun.start) + ' – ' +
        fmtDateHe(stats.longestRun.end) : '') + '</div></div>' +
    (nm
      ? '<div class="hero-ring-wrap"><svg class="hero-ring" ' +
        'viewBox="0 0 120 120" aria-hidden="true">' +
        '<circle class="ring-bg" cx="60" cy="60" r="52"></circle>' +
        '<circle class="ring-fg" cx="60" cy="60" r="52" ' +
        'stroke-dasharray="' + ringC.toFixed(1) + '" ' +
        'stroke-dashoffset="' + ringOff.toFixed(1) + '"></circle></svg>' +
        '<div class="hero-ring-center"><div class="hero-ring-num">' +
        fmtNum(nm.target) + '</div><div class="stat-label">היעד הבא</div>' +
        '</div></div>' +
        '<div class="hero-mini"><div class="hero-mini-num">' +
        fmtNum(nm.remaining) + '</div><div class="stat-label">' +
        'ימים עד ' + fmtNum(nm.target) + ' ברצף 🎯</div></div>'
      : '') +
    '</div>' +
    (nm ? '<div class="milestone-bar"><div class="milestone-fill" ' +
      'style="width:' + Math.round(nm.progress * 100) + '%"></div></div>' +
      '<div class="hint center">' + fmtNum(s.current) + ' מתוך ' +
      fmtNum(nm.target) + ' · ' + Math.round(nm.progress * 100) +
      '% בדרך</div>' : '') +
    '</div>';

  /* ---- headline stats ---- */
  const readingH = Math.floor(stats.words.readingMinutes / 60);
  const readingM = stats.words.readingMinutes % 60;
  const cards =
    '<div class="stat-grid">' +
    statCard('📖', fmtNum(stats.totalDays), 'ימים נכתבו',
      'מתוך ' + fmtNum(stats.spanDays) + ' מאז ' +
      fmtDateHe(stats.first), stats.totalDays) +
    statCard('💯', stats.percentWritten + '%', 'מהימים כוסו',
      stats.missedDays
        ? 'רק ' + fmtNum(stats.missedDays) + ' ימים בלי רשומה'
        : 'אף יום לא פוספס!') +
    statCard('📷', fmtNum(stats.totals.photos), 'תמונות',
      stats.totalDays ? 'ממוצע ' +
        (stats.totals.photos / stats.totalDays).toFixed(1) + ' ליום' : '',
      stats.totals.photos) +
    statCard('🎬', fmtNum(stats.totals.videos), 'סרטונים', '',
      stats.totals.videos) +
    statCard('🎙️', fmtNum(stats.totals.audio), 'הקלטות קוליות', '',
      stats.totals.audio) +
    statCard('✍️', fmtNum(stats.words.total), 'מילים נכתבו',
      'ממוצע ' + fmtNum(stats.words.avgPerDay) + ' ליום' +
      (stats.words.coverage < 100
        ? ' · אינדקס ' + stats.words.coverage + '%' : ''),
      stats.words.total) +
    statCard('📚', readingH ? readingH + ' שע׳' : readingM + ' דק׳',
      'זמן קריאה בקול', 'כל היומן, מההתחלה') +
    statCard('❤️', fmtNum(stats.totals.reactions), 'לייקים',
      Object.keys(stats.reactionsByEmoji).map((e) =>
        e + ' ' + stats.reactionsByEmoji[e]).join(' · '),
      stats.totals.reactions) +
    '</div>';

  /* ---- authors, friendly ---- */
  const authorIds = Object.keys(CONFIG.AUTHORS).filter(
    (id) => stats.authors[id]);
  const maxAuthorWords = Math.max(1, ...authorIds.map(
    (id) => stats.authors[id].words));
  const authorsHtml = authorIds.length
    ? '<div class="dash-card"><h3>🧡 מי כתב מה</h3>' +
      authorIds.map((id) => {
        const a = stats.authors[id];
        const name = CONFIG.AUTHORS[id].name;
        return '<div class="author-stat">' +
          '<div class="author-stat-head">' + authorAvatar(id) +
          '<b>' + escHtml(name) + '</b><span class="hint">' +
          fmtNum(a.days) + ' ימים · ' + fmtNum(a.words) + ' מילים · ' +
          fmtNum(a.photos) + ' תמונות' +
          (a.videos ? ' · ' + fmtNum(a.videos) + ' סרטונים' : '') +
          '</span></div>' +
          '<div class="author-bar"><div class="author-fill author-fill-' +
          id + '" style="width:' +
          Math.max(3, Math.round((a.words / maxAuthorWords) * 100)) +
          '%"></div></div></div>';
      }).join('') +
      '<p class="hint center">כתבתם יחד באותו יום ' +
      fmtNum(stats.bothWrote) + ' פעמים · שניכם קראתם ' +
      fmtNum(stats.bothRead) + ' רשומות ✓✓</p></div>'
    : '';

  /* ---- charts: per year + weekday ---- */
  const maxYearDays = Math.max(1, ...stats.byYear.map((y) => y.days));
  const yearChart = stats.byYear.length
    ? '<div class="dash-card"><h3>📈 ימים לפי שנה</h3>' +
      stats.byYear.map((y) =>
        '<div class="chart-row"><span class="chart-label">' + y.year +
        '</span><div class="chart-bar"><div class="chart-fill" style="width:' +
        Math.round((y.days / maxYearDays) * 100) + '%"></div></div>' +
        '<span class="chart-value">' + fmtNum(y.days) + ' ימים · ' +
        fmtNum(y.photos) + ' 📷</span></div>').join('') + '</div>'
    : '';
  const weekdayNames = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי',
    'שישי', 'שבת'];
  const maxWd = Math.max(1, ...stats.weekday.map((w) => w.avgScore));
  const weekdayChart =
    '<div class="dash-card"><h3>📅 באיזה יום כותבים הכי הרבה?</h3>' +
    '<div class="weekday-chart">' + stats.weekday.map((w) =>
      '<div class="weekday-col' +
      (stats.bestWeekday && w.day === stats.bestWeekday.day
        ? ' best' : '') + '">' +
      '<div class="weekday-bar-wrap"><div class="weekday-bar" ' +
      'style="height:' + Math.max(4,
        Math.round((w.avgScore / maxWd) * 100)) + '%"></div></div>' +
      '<div class="weekday-name">' + weekdayNames[w.day] + '</div>' +
      '<div class="weekday-sub">' + fmtNum(w.avgWords) + ' מילים<br>' +
      w.avgPhotos.toFixed(1) + ' 📷</div></div>').join('') + '</div>' +
    (stats.bestWeekday
      ? '<p class="hint center">יום ' +
        weekdayNames[stats.bestWeekday.day] +
        ' הוא היום העשיר ביותר בממוצע ✨</p>' : '') + '</div>';

  /* ---- records & memories ---- */
  const rec = stats.records;
  const records =
    '<div class="dash-card"><h3>🏆 שיאים ורגעים</h3>' +
    recordRow('🌱', 'הרשומה הראשונה', stats.first, '') +
    rec.ordinal.filter((o) => o.n > 1).map((o) =>
      recordRow('🎂', 'היום ה־' + fmtNum(o.n) + ' ביומן', o.date, '')
    ).join('') +
    (rec.mostPhotos && rec.mostPhotos.photos
      ? recordRow('📸', 'הכי הרבה תמונות ביום אחד', rec.mostPhotos.date,
          fmtNum(rec.mostPhotos.photos) + ' תמונות') : '') +
    (rec.longestEntry && rec.longestEntry.words
      ? recordRow('📝', 'הרשומה הארוכה ביותר', rec.longestEntry.date,
          fmtNum(rec.longestEntry.words) + ' מילים') : '') +
    (stats.bestMonth
      ? '<div class="record-row record-static"><span class="record-icon">' +
        '🌟</span><span class="record-main"><span class="record-label">' +
        'החודש המלא ביותר</span><span class="record-date">' +
        fmtMonthHe(stats.bestMonth.month) + ' · ' +
        fmtNum(stats.bestMonth.days) + ' ימים · ' +
        fmtNum(stats.bestMonth.photos) + ' תמונות</span></span></div>'
      : '') +
    stats.memories.map((m) =>
      recordRow('🕰️', m.label, m.date, '')).join('') +
    '<button type="button" id="random-memory" class="action-btn wide">' +
    '🎲 זיכרון אקראי</button></div>';

  /* ---- family: anniversary + kids timeline ---- */
  const ann = stats.anniversaries;
  const next = ann.next;
  const family =
    '<div class="anniversary-card"><div class="anniversary-big">' +
    '❤️ יחד כבר ' + ann.monthsTogether + ' חודשים</div>' +
    '<div class="hint center">חגגתם ' + fmtNum(ann.passed) +
    ' פעמים ט׳ בחודש מאז תחילת היומן' +
    (ann.written ? ' · ב־' + fmtNum(ann.written) + ' מהן גם נכתבה רשומה'
      : '') + '</div>' +
    (next ? '<div class="hint center">' +
      (next.daysRemaining === 0
        ? 'היום חוגגים ' + next.count + ' חודשים! 🎉'
        : 'החגיגה הבאה: ' + next.count + ' חודשים · ' +
          L.formatHebrewDate(next.date) + ' · ' + fmtDateHe(next.date) +
          ' (עוד ' + next.daysRemaining + ' ימים)') + '</div>' : '') +
    '</div>' +
    '<div class="kids-card"><div class="kids-big">🧒 ' +
    escHtml(L.kidsAgeLine(today)) + '</div>' +
    L.KIDS.map((kid) => {
      const nb = L.nextBirthday(kid, today);
      const age = L.kidAge(kid, today);
      return '<div class="hint center">🎂 ' +
        escHtml(kid.fullName || kid.name) + ' יהיה בן ' +
        (nb.turning === 1 ? 'שנה' : nb.turning === 2 ? 'שנתיים'
          : nb.turning + ' שנים') + ' · ' + fmtDateHe(nb.date) +
        (nb.daysRemaining === 0 ? ' · היום! 🎉'
          : ' (עוד ' + nb.daysRemaining + ' ימים)') +
        (age ? ' · ' + fmtNum(age.days) + ' ימים בעולם' : '') + '</div>';
    }).join('') + '</div>';

  /* ---- this month mini calendar + freeze ---- */
  const [cy, cm] = today.split('-').map(Number);
  const miniGrid = document.createElement('div');
  miniGrid.className = 'calendar-grid dash-mini-cal';
  buildCalendarGrid(miniGrid, today.slice(0, 7),
    (iso) => { openDay(iso); showView('entry'); }, state.date, { idx });
  const freezes = new Set(idx.meta.freezes || []);
  const yesterday = L.addDays(today, -1);
  const target = (!idx.entries[yesterday] && !freezes.has(yesterday) &&
      s.current === 0)
    ? yesterday
    : (!s.todayCovered ? today : null);
  const canF = target && L.canFreeze(idx.meta.freezes, today);
  const freezeCard =
    '<div class="dash-card"><h3>❄️ הקפאת רצף</h3>' +
    '<p class="hint center">' +
    (canF
      ? 'אפשר להקפיא ' + (target === today ? 'את היום' : 'את אתמול') +
        ' ולשמור על הרצף גם בלי רשומה.'
      : L.canFreeze(idx.meta.freezes, today)
        ? 'ההקפאה השבועית זמינה — אבל הרצף בטוח, אין צורך.'
        : 'ההקפאה של השבוע כבר נוצלה. הבאה בשבוע הבא.') +
    (stats.freezesUsed
      ? '<br>השתמשתם בהקפאה ' + fmtNum(stats.freezesUsed) + ' פעמים עד היום.'
      : '') + '</p>' +
    (canF
      ? '<button type="button" id="freeze-btn" class="primary-btn wide">' +
        (target === today ? 'הקפא את הרצף להיום'
          : 'הקפא את הרצף לאתמול (הצלת הרצף)') + '</button>'
      : '') +
    '<div class="dash-mini-title">' + fmtMonthHe(today.slice(0, 7)) +
    '</div><div id="dash-mini-cal-slot"></div></div>';

  root.innerHTML = hero + cards + renderHeatmap(idx, stats) +
    authorsHtml + yearChart + weekdayChart + records + family +
    freezeCard;
  const slot = root.querySelector('#dash-mini-cal-slot');
  if (slot) slot.appendChild(miniGrid);
  // Heatmap opens scrolled to the most recent weeks.
  const heatScroll = root.querySelector('.heat-scroll');
  if (heatScroll) heatScroll.scrollLeft = heatScroll.scrollWidth;

  root.querySelectorAll('[data-goto]').forEach((el) => {
    el.addEventListener('click', () => jumpTo(el.dataset.goto));
  });
  root.querySelectorAll('[data-heat-year]').forEach((el) => {
    el.addEventListener('click', () => {
      heatYear = Number(el.dataset.heatYear);
      renderStreak();
    });
  });
  const rnd = root.querySelector('#random-memory');
  if (rnd) {
    rnd.addEventListener('click', () => {
      const dates = Object.keys(idx.entries).filter((d) => d < today);
      if (dates.length) {
        jumpTo(dates[Math.floor(Math.random() * dates.length)]);
      }
    });
  }
  const fbtn = root.querySelector('#freeze-btn');
  if (fbtn && target) fbtn.addEventListener('click', () => freezeDay(target));
  animateCounters(root);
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
 * Fast date jump — bottom sheet with smart input, timeline scrubber,
 * quick chips and a mini calendar. The index is already local, so
 * previewing a day is instant; visited entries are cached in memory
 * (LRU) + localStorage, and neighbours are prefetched in the
 * background so jumping feels immediate.
 * ===================================================================== */

const entryMemCache = L.createLruCache(40); // date -> entry
const prefetchInFlight = new Set();
const jumpState = {
  month: null,        // YYYY-MM shown in the mini calendar
  previewDate: null,  // date currently previewed in the sheet
  model: null,        // timeline model while sheet is open
  scrubMonth: null,   // last scrubbed month (haptic ticks)
  suppressClickUntil: 0,
};

/** Remember a visited day; prune the localStorage entry cache (LRU,
 *  never the open day or a dirty/unsynced day). */
function touchEntryCache(date) {
  const meta = LS.get('entryCacheMeta', {});
  meta[date] = now();
  const keep = [state.date];
  LS.keys('dirty:').forEach((k) => {
    if (LS.get(k, false)) keep.push(k.slice('dirty:'.length));
  });
  L.planEntryCachePrune(meta, keep, 60).forEach((d) => {
    LS.del('entry:' + d);
    LS.del('base:' + d);
    LS.del('dirty:' + d);
    delete meta[d];
    entryMemCache.delete(d);
  });
  LS.set('entryCacheMeta', meta);
}

/** Background-prefetch neighbour days (±1, ±7) so the next jump or
 *  swipe renders from cache with no waiting. Never touches a dirty
 *  local day — unsynced typing always wins. */
function prefetchNeighbors(date) {
  const idx = effectiveIndex();
  const targets = [-7, -1, 1, 7]
    .map((n) => L.addDays(date, n))
    .filter((d) => d <= L.todayISO() && d !== state.date &&
      (idx.entries[d] || Math.abs(L.diffDays(date, d)) === 1) &&
      !prefetchInFlight.has(d) && !LS.get('dirty:' + d, false));
  if (!targets.length) return;
  const run = () => {
    targets.forEach(async (d) => {
      if (prefetchInFlight.has(d)) return;
      prefetchInFlight.add(d);
      try {
        const remote = await state.store.loadEntry(d);
        if (LS.get('dirty:' + d, false)) return; // typed meanwhile: keep local
        if (remote) {
          entryMemCache.set(d, remote);
          feedEntryCache.set(d, remote);
          LS.set('entry:' + d, remote);
          LS.set('base:' + d,
            JSON.parse(JSON.stringify(stripTransient(remote))));
          state.entryRevisions[d] = state.store.cachedEntryRevision(d);
        } else if (!entryMemCache.has(d)) {
          entryMemCache.set(d, L.emptyEntry(d)); // known-empty: instant
        }
      } catch (e) { /* prefetch is best-effort */ }
      finally { prefetchInFlight.delete(d); }
    });
  };
  if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 1500 });
  else setTimeout(run, 350);
}

function jumpSummary(date) {
  return effectiveIndex().entries[date] || null;
}

function jumpExcerpt(date) {
  const e = entryMemCache.get(date) || feedEntryCache.get(date) ||
    LS.get('entry:' + date, null);
  if (!e) return '';
  const t = (e.blocks || []).find(
    (b) => b.type === 'text' && L.runsToText(b.runs).trim());
  return t ? L.runsToText(t.runs).trim().slice(0, 90) : '';
}

/** Fill a preview card (sheet preview / scrubber floater) for a date. */
function fillJumpPreview(el, date, compact) {
  const summary = jumpSummary(date);
  const anniv = L.anniversaryInfo(date);
  el.textContent = '';
  const cover = summary && (summary.cover || coverFromLocal(date));
  if (cover) {
    const img = document.createElement('img');
    img.className = compact ? '' : 'jump-preview-thumb';
    img.alt = '';
    setThumb(img, cover, 320, () => img.remove());
    el.appendChild(img);
  }
  const main = document.createElement('span');
  main.className = 'jump-preview-main';
  const title = document.createElement('span');
  title.className = 'jump-preview-date';
  title.textContent = dateFmt.format(L.parseISODate(date));
  main.appendChild(title);
  const sub = document.createElement('span');
  sub.className = 'jump-preview-sub';
  sub.textContent = L.formatHebrewDate(date) +
    (anniv ? ' · ❤️ ' + anniv.count + ' חודשים יחד' : '') +
    (summary && summary.title ? ' · ' + summary.title : '');
  main.appendChild(sub);
  const excerpt = jumpExcerpt(date);
  if (excerpt && !compact) {
    const ex = document.createElement('span');
    ex.className = 'jump-preview-sub';
    ex.textContent = excerpt;
    main.appendChild(ex);
  }
  if (!compact && L.kidsAgeLine(date)) {
    const kids = document.createElement('span');
    kids.className = 'jump-preview-kids';
    kids.textContent = L.kidsAgeLine(date);
    main.appendChild(kids);
  }
  const st = document.createElement('span');
  st.className = 'jump-preview-state ' + (summary ? 'has' : 'none');
  st.textContent = summary
    ? 'יש רשומה ✓' + (summary.photoCount ? ' · 🖼 ' + summary.photoCount : '') +
      (summary.videoCount ? ' · 🎬 ' + summary.videoCount : '')
    : 'אין רשומה ביום הזה';
  main.appendChild(st);
  el.appendChild(main);
}

function showJumpPreview(date) {
  jumpState.previewDate = date;
  const el = $('#jump-preview');
  if (!date) { el.hidden = true; return; }
  fillJumpPreview(el, date, false);
  el.hidden = false;
}

function jumpTo(date) {
  if (!date) return;
  closeJumpSheet();
  showView('entry');
  openDay(date);
}

function jumpChips() {
  const today = L.todayISO();
  const idx = effectiveIndex();
  const dates = Object.keys(idx.entries).sort();
  const chips = [
    { label: 'היום', date: today },
    { label: 'אתמול', date: L.addDays(today, -1) },
    { label: 'לפני שבוע', date: L.addDays(today, -7) },
    { label: 'לפני חודש', date: L.addMonthsClamped(today, -1) },
    { label: 'לפני שנה', date: L.addMonthsClamped(today, -12) },
  ];
  const prevA = L.prevAnniversary(today);
  const nextA = L.nextAnniversary(today);
  if (prevA) chips.push({ label: '❤️ ט׳ הקודם · ' + prevA.count, date: prevA.date });
  if (nextA && nextA.date !== today) {
    chips.push({ label: '❤️ ט׳ הבא · ' + nextA.count, date: nextA.date });
  }
  L.KIDS.forEach((kid) => {
    const nb = L.nextBirthday(kid, today);
    chips.push({ label: '🎂 ' + kid.name + ' בן ' + nb.turning, date: nb.date });
  });
  if (dates.length) {
    chips.push({ label: '🎲 רשומה אקראית', random: true });
    chips.push({ label: 'היום הראשון ביומן', date: dates[0] });
  } else {
    chips.push({ label: 'היום הראשון ביומן', date: '2023-12-02' });
  }
  return chips;
}

function buildJumpChips() {
  const wrap = $('#jump-chips');
  wrap.textContent = '';
  jumpChips().forEach((chip) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'jump-chip';
    btn.textContent = chip.label;
    btn.addEventListener('click', () => {
      if (chip.random) {
        const dates = Object.keys(effectiveIndex().entries);
        if (!dates.length) return;
        jumpTo(dates[Math.floor(Math.random() * dates.length)]);
      } else {
        jumpTo(chip.date);
      }
    });
    wrap.appendChild(btn);
  });
}

function buildJumpScrubber() {
  const idx = effectiveIndex();
  const model = L.timelineModel(idx.entries, L.todayISO());
  jumpState.model = model;
  // Density bars, one per month across the range.
  const density = $('#jump-scrub-density');
  density.textContent = '';
  const startD = L.parseISODate(model.start);
  const endD = L.parseISODate(model.end);
  let y = startD.getFullYear(), m = startD.getMonth() + 1;
  while (y < endD.getFullYear() ||
         (y === endD.getFullYear() && m <= endD.getMonth() + 1)) {
    const key = y + '-' + String(m).padStart(2, '0');
    const bar = document.createElement('span');
    const count = model.density[key] || 0;
    bar.style.height = Math.max(8,
      Math.round((count / model.maxDensity) * 100)) + '%';
    bar.title = key + ' · ' + count;
    density.appendChild(bar);
    m++; if (m > 12) { m = 1; y++; }
  }
  // Anniversary hearts.
  const hearts = $('#jump-scrub-hearts');
  hearts.textContent = '';
  model.hearts.forEach((h) => {
    const s = document.createElement('span');
    s.textContent = '❤️';
    s.style.left = (L.timelineFraction(model, h.date) * 100) + '%';
    s.title = h.count + ' חודשים יחד';
    hearts.appendChild(s);
  });
  // Year ticks.
  const years = $('#jump-scrub-years');
  years.textContent = '';
  L.timelineYearTicks(model).forEach((t) => {
    const s = document.createElement('span');
    s.textContent = t.year;
    s.style.left = (Math.max(0.03, Math.min(0.97, t.fraction)) * 100) + '%';
    years.appendChild(s);
  });
  const range = $('#jump-scrub-range');
  range.value = Math.round(L.timelineFraction(model, state.date) * 1000);
  jumpState.scrubMonth = state.date.slice(0, 7);
}

function scrubPreview(date, fraction) {
  const el = $('#jump-scrub-preview');
  fillJumpPreview(el, date, true);
  el.style.left = (Math.max(0.14, Math.min(0.86, fraction)) * 100) + '%';
  el.hidden = false;
}

function renderJumpCalendar() {
  const title = buildCalendarGrid($('#jump-cal-grid'), jumpState.month,
    (iso) => jumpTo(iso), state.date);
  $('#jump-cal-title').textContent = title;
}

function shiftJumpMonth(delta) {
  const [y, m] = jumpState.month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  jumpState.month = d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0');
  renderJumpCalendar();
}

function openJumpSheet() {
  if (!state.started) return;
  jumpState.month = state.date.slice(0, 7);
  $('#jump-input').value = '';
  buildJumpChips();
  buildJumpScrubber();
  renderJumpCalendar();
  showJumpPreview(state.date);
  $('#jump-scrub-preview').hidden = true;
  $('#jump-overlay').hidden = false;
  document.body.classList.add('jump-open');
  // Desktop: type immediately. Mobile: don't pop the keyboard over
  // the scrubber/calendar — Zak can tap the field when he wants it.
  if (window.matchMedia && matchMedia('(pointer: fine)').matches) {
    setTimeout(() => $('#jump-input').focus(), 60);
  }
}

function closeJumpSheet() {
  $('#jump-overlay').hidden = true;
  document.body.classList.remove('jump-open');
}

function wireJump() {
  const openBtn = $('#jump-open');
  openBtn.addEventListener('click', openJumpSheet);
  // Long-press the date header too (tap already opens; this covers
  // the muscle memory from other apps).
  let pressTimer = null;
  openBtn.addEventListener('pointerdown', () => {
    pressTimer = setTimeout(openJumpSheet, 500);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) =>
    openBtn.addEventListener(ev, () => clearTimeout(pressTimer)));

  $('#jump-close').addEventListener('click', closeJumpSheet);
  $('#jump-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'jump-overlay') closeJumpSheet();
  });

  const input = $('#jump-input');
  input.addEventListener('input', () => {
    const parsed = L.parseJumpDate(input.value, L.todayISO());
    showJumpPreview(parsed ? parsed.date : null);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const parsed = L.parseJumpDate(input.value, L.todayISO());
    if (parsed) jumpTo(parsed.date);
    else toast('לא הצלחתי להבין את התאריך — נסו למשל 3/2/24');
  });
  $('#jump-preview').addEventListener('click', () => {
    if (jumpState.previewDate) jumpTo(jumpState.previewDate);
  });

  const range = $('#jump-scrub-range');
  range.addEventListener('input', () => {
    const model = jumpState.model;
    if (!model) return;
    const fraction = Number(range.value) / 1000;
    const date = L.timelineDateAt(model, fraction);
    scrubPreview(date, fraction);
    const month = date.slice(0, 7);
    if (month !== jumpState.scrubMonth) {
      jumpState.scrubMonth = month;
      if (navigator.vibrate) navigator.vibrate(8); // month-boundary tick
    }
  });
  range.addEventListener('change', () => {
    const model = jumpState.model;
    if (!model) return;
    jumpTo(L.timelineDateAt(model, Number(range.value) / 1000));
  });

  $('#jump-prev-month').addEventListener('click', () => shiftJumpMonth(-1));
  $('#jump-next-month').addEventListener('click', () => shiftJumpMonth(1));
  // Swipe months in the mini calendar (left = next, Hebrew page turn).
  let calTouch = null;
  const grid = $('#jump-cal-grid');
  grid.addEventListener('touchstart', (e) => {
    calTouch = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: now() };
  }, { passive: true });
  grid.addEventListener('touchend', (e) => {
    if (!calTouch) return;
    const dx = e.changedTouches[0].clientX - calTouch.x;
    const dy = e.changedTouches[0].clientY - calTouch.y;
    const delta = L.swipeDayDelta(dx, dy, now() - calTouch.t);
    calTouch = null;
    if (delta) shiftJumpMonth(delta);
  }, { passive: true });

  // Desktop: Ctrl/Cmd+K opens, Esc closes (lightbox keeps its own Esc).
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      // Feed on screen: Ctrl+K is content search. Elsewhere: date jump.
      if (!$('#view-feed').hidden && $('#jump-overlay').hidden) {
        $('#feed-search').focus();
        $('#feed-search').select();
      } else if ($('#jump-overlay').hidden) openJumpSheet();
      else closeJumpSheet();
    } else if (e.key === 'Escape' && !$('#jump-overlay').hidden) {
      closeJumpSheet();
    }
  });

  wireDaySwipe();
}

/** Swipe to move a day: edge swipe anywhere, or swipe on the date
 *  header / photo grid. Never while selecting text, in the lightbox,
 *  or with the jump sheet open. RTL: left = next day. */
function wireDaySwipe() {
  const view = $('#view-entry');
  let start = null;
  view.addEventListener('touchstart', (e) => {
    if (!$('#jump-overlay').hidden || !$('#lightbox').hidden) return;
    const t = e.touches[0];
    const edge = t.clientX < 28 || t.clientX > window.innerWidth - 28;
    const zone = e.target.closest &&
      e.target.closest('.date-nav, .photo-group');
    if (!edge && !zone) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    start = { x: t.clientX, y: t.clientY, t: now() };
  }, { passive: true });
  view.addEventListener('touchend', (e) => {
    if (!start) return;
    const t = e.changedTouches[0];
    const delta = L.swipeDayDelta(
      t.clientX - start.x, t.clientY - start.y, now() - start.t);
    start = null;
    if (!delta) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    jumpState.suppressClickUntil = now() + 400; // don't open lightbox too
    if (navigator.vibrate) navigator.vibrate(10);
    openDay(L.addDays(state.date, delta));
  }, { passive: true });
  view.addEventListener('click', (e) => {
    if (now() < jumpState.suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

/** Elegant empty state for a past day (or today) with no entry yet,
 *  with a clear call to action to fill the day in and jumps to the
 *  nearest existing entries. Viewing alone creates nothing: the entry
 *  is only created by the first keystroke or photo (lazy creation). */
function renderEmptyPast() {
  const el = $('#empty-past');
  const today = L.todayISO();
  const isEmptyDay = state.date <= today &&
    state.entryLoadedFor === state.date &&
    !L.entryHasContent(state.entry) && !jumpSummary(state.date);
  if (!isEmptyDay) { el.hidden = true; el.dataset.date = ''; return; }
  if (el.dataset.date === state.date && !el.hidden) return;
  el.dataset.date = state.date;
  el.hidden = false;
  el.textContent = '';
  const isToday = state.date === today;
  const title = document.createElement('div');
  title.className = 'empty-past-title';
  title.textContent = 'אין כאן רשומה עדיין';
  const sub = document.createElement('div');
  sub.textContent = isToday
    ? 'אפשר לכתוב את היום עכשיו — זה נשמר אוטומטית תחת התאריך של היום.'
    : 'אפשר להשלים את היום הזה עכשיו — זה יישמר תחת התאריך שלו, ' +
      'יופיע בלוח השנה וייספר ברצף.';
  const cta = document.createElement('button');
  cta.type = 'button';
  cta.className = 'empty-past-cta';
  cta.textContent = isToday ? 'לכתוב את היום הזה' : 'להשלים את היום הזה';
  cta.addEventListener('click', () => {
    focusWritingArea();
    const texts = document.querySelectorAll('#blocks .block-text');
    const target = texts[texts.length - 1];
    if (target) target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
  el.append(title, sub, cta);
  const near = L.nearestEntryDates(
    Object.keys(effectiveIndex().entries), state.date);
  const btns = document.createElement('div');
  btns.className = 'empty-past-btns';
  if (near.before) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'jump-chip';
    b.textContent = '› הרשומה הקודמת · ' +
      dateFmt.format(L.parseISODate(near.before));
    b.addEventListener('click', () => openDay(near.before));
    btns.appendChild(b);
  }
  if (near.after) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'jump-chip';
    b.textContent = 'הרשומה הבאה · ' +
      dateFmt.format(L.parseISODate(near.after)) + ' ‹';
    b.addEventListener('click', () => openDay(near.after));
    btns.appendChild(b);
  }
  if (btns.children.length) el.appendChild(btns);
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
  if (name === 'feed') {
    renderFeed();
    backfillSearchIndex(); // progressive, quota-friendly
  }
  if (name === 'calendar') renderCalendar();
  if (name === 'streak') renderStreak();
  if (name === 'entry') {
    schedulePoll(300); // catch up on the other device's edits
    restartP2P();
    prewarmGooglePhotos(); // instant Google Photos tap
  } else {
    stopP2P(); // direct channel only while the day is on screen
  }
  window.scrollTo(0, 0);
}

function renderAuthorChip() {
  const a = CONFIG.AUTHORS[state.author];
  $('#author-chip').innerHTML = authorAvatar(state.author) +
    `<span>${escHtml(a.name)}</span>`;
  $('#author-chip').title = DEMO_MODE
    ? 'מצב הדגמה: לחיצה מחליפה כותב, כדי לראות את הצבעים'
    : 'הכותב הנוכחי (לפי חשבון ה־Google). לחיצה: התנתקות מהמכשיר';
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
  $('#feed-search').addEventListener('input', (e) => {
    state.feedQuery = e.target.value;
    renderFeed(); // instant: local index, no network
  });
  $('#search-clear').addEventListener('click', () => {
    state.feedQuery = '';
    $('#feed-search').value = '';
    renderFeed();
    $('#feed-search').focus();
  });
  document.querySelectorAll('#search-chips .search-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.feedQuery = chip.dataset.q;
      $('#feed-search').value = chip.dataset.q;
      renderFeed();
    });
  });
  document.querySelectorAll('#search-sort .sort-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.searchSort = btn.dataset.sort;
      LS.set('searchSort', state.searchSort);
      renderFeed();
    });
  });
  $('#search-to-jump').addEventListener('click', () => {
    showView('entry');
    openJumpSheet();
  });
  $('#prev-month').addEventListener('click', () => flipCalendarMonths(-1));
  $('#next-month').addEventListener('click', () => flipCalendarMonths(1));
  $('#calendar-today').addEventListener('click', goCalendarToday);
  $('#calendar-title').addEventListener('click', openMonthPicker);
  wireCalendarPager();
  wireMonthPicker();
  $('#author-chip').addEventListener('click', () => {
    // In demo (or if the Google email is unmapped) allow switching author,
    // so both colours can be tried before Yifat is connected.
    if (DEMO_MODE || state.authorUnmapped) {
      state.author = state.author === 'zak' ? 'yifat' : 'zak';
      LS.set('author', state.author);
      renderAuthorChip();
      restartP2P();
      toast('עכשיו כותב: ' + CONFIG.AUTHORS[state.author].name);
    } else if (confirm('להתנתק מהיומן במכשיר הזה? הטקסט שכבר סונכרן נשאר ב־Drive.')) {
      signOut();
    }
  });
  // Desktop convenience: Ctrl+Shift+←/→ moves between days
  // (left = forward, like turning a Hebrew page).
  document.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || !e.shiftKey || $('#view-entry').hidden) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); openDay(L.addDays(state.date, 1)); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); openDay(L.addDays(state.date, -1)); }
  });
  document.addEventListener('selectionchange', () => {
    if ($('#view-entry').hidden) return;
    // Selection moves broadcast even without typing, in both
    // directions; leaving the editor broadcasts caret:null.
    const caret = currentLocalCaret();
    if (JSON.stringify(caret) !== JSON.stringify(state.localCaret)) {
      state.localCaret = caret;
      broadcastPresenceSoon();
    }
  });
  document.addEventListener('focusout', (e) => {
    if ($('#view-entry').hidden) return;
    const to = e.relatedTarget;
    const stillWriting = to && (to.id === 'entry-title' ||
      (to.classList && to.classList.contains('block-text')));
    if (!stillWriting && state.localCaret) {
      state.localCaret = null;
      broadcastPresenceSoon();
    }
  });
  window.addEventListener('resize', scheduleRemoteCaretRender);
  window.addEventListener('scroll', scheduleRemoteCaretRender,
    { passive: true });
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', scheduleRemoteCaretRender);
    visualViewport.addEventListener('scroll', scheduleRemoteCaretRender);
  }
  window.addEventListener('online', () => {
    if (state.dirty) scheduleSync(0);
    schedulePoll(300);
    restartP2P(); // network is back: try the direct route again
  });
  window.addEventListener('offline', () => {
    setSyncStatus('offline');
    stopP2P();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      saveLocalEntry();
      stopPolling(); // no battery/quota burn in the background
      stopP2P();     // and no presence file claiming we're here
    } else {
      if (state.dirty) scheduleSync(0);
      schedulePoll(300); // immediate catch-up when reopening the journal
      restartP2P();
    }
  });
}

function shiftMonth(delta) {
  state.calMonth = L.shiftMonthStr(state.calMonth, delta);
  renderCalendar();
}

function goCalendarToday() {
  const target = L.todayISO().slice(0, 7);
  if (target === state.calMonth) { renderCalendar(); return; }
  const [y1, m1] = state.calMonth.split('-').map(Number);
  const [y2, m2] = target.split('-').map(Number);
  const delta = (y2 - y1) * 12 + (m2 - m1);
  if (Math.abs(delta) <= 12) flipCalendarMonths(delta);
  else { state.calMonth = target; renderCalendar(); }
}

/** Swipe/drag/wheel/keyboard month navigation on the calendar.
 *  Pointer Events cover touch + mouse; axis lock keeps vertical
 *  page scroll intact. Release velocity -> momentum months. */
function wireCalendarPager() {
  const viewport = $('#calendar-viewport');
  const track = $('#calendar-track');
  let drag = null;

  viewport.addEventListener('pointerdown', (e) => {
    if (calPager.animating || e.button > 0) return;
    drag = {
      id: e.pointerId, x: e.clientX, y: e.clientY,
      axis: null, samples: [{ x: e.clientX, t: now() }],
    };
  });
  viewport.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.axis) {
      drag.axis = L.calendarAxisLock(dx, dy);
      if (drag.axis === 'x') {
        try { viewport.setPointerCapture(e.pointerId); } catch {}
        track.style.transition = 'none';
      }
    }
    if (drag.axis !== 'x') return;
    e.preventDefault();
    drag.samples.push({ x: e.clientX, t: now() });
    if (drag.samples.length > 8) drag.samples.shift();
    // Follow the finger via rAF (pointermove can fire faster than
    // the display refresh; writing transform per event wastes frames).
    drag.dx = dx;
    if (!drag.raf) {
      drag.raf = requestAnimationFrame(() => {
        if (!drag) return;
        drag.raf = 0;
        const width = viewport.clientWidth;
        const clamped = Math.max(-width, Math.min(width, drag.dx || 0));
        track.style.transform =
          'translate3d(' + (-width + clamped) + 'px,0,0)';
      });
    }
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const wasX = drag.axis === 'x';
    // Velocity from the last ~100ms of samples (px/ms).
    let velocity = 0;
    const s = drag.samples;
    if (s.length > 1) {
      const last = s[s.length - 1];
      const first = s.find((p) => last.t - p.t <= 100) || s[0];
      if (last.t > first.t) velocity = (last.x - first.x) / (last.t - first.t);
    }
    drag = null;
    if (!wasX) return;
    calPager.suppressClickUntil = now() + 400;
    const width = viewport.clientWidth;
    const months = L.calendarSwipeMonths(dx, velocity, width);
    if (months) {
      if (navigator.vibrate) navigator.vibrate(10);
      // Carry the finger offset into the fling — no jump on release.
      flipCalendarMonths(months,
        Math.max(-width, Math.min(width, dx)));
    } else {
      // Spring back to the current month (rAF, same easing family).
      const fromPx = -width + Math.max(-width, Math.min(width, dx));
      const t0 = performance.now();
      const spring = (tNow) => {
        const t = Math.min(1, (tNow - t0) / 240);
        const px = fromPx + (-width - fromPx) * L.easeOutQuint(t);
        track.style.transform = 'translate3d(' + px.toFixed(2) + 'px,0,0)';
        if (t < 1) requestAnimationFrame(spring);
      };
      requestAnimationFrame(spring);
    }
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);

  // Desktop wheel/trackpad: accumulate, fast scroll flips many months.
  viewport.addEventListener('wheel', (e) => {
    if (calPager.animating) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY)
      ? e.deltaX : (e.shiftKey ? e.deltaY : 0);
    if (!delta) return; // plain vertical wheel keeps scrolling the page
    e.preventDefault();
    // Scroll right/down = next month (RTL page turn), like swipe left.
    calPager.wheelAccum += delta;
    clearTimeout(calPager.wheelTimer);
    calPager.wheelTimer = setTimeout(() => { calPager.wheelAccum = 0; }, 250);
    const { months, remainder } =
      L.calendarWheelMonths(calPager.wheelAccum);
    if (months) {
      calPager.wheelAccum = remainder;
      flipCalendarMonths(months);
    }
  }, { passive: false });

  // Keyboard while the calendar is on screen (RTL: Left = next).
  document.addEventListener('keydown', (e) => {
    if ($('#view-calendar').hidden) return;
    if (!$('#month-picker-overlay').hidden) {
      if (e.key === 'Escape') closeMonthPicker();
      return;
    }
    if (e.key === 'ArrowLeft') { e.preventDefault(); flipCalendarMonths(1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); flipCalendarMonths(-1); }
    else if (e.key === 'PageDown') { e.preventDefault(); flipCalendarMonths(12); }
    else if (e.key === 'PageUp') { e.preventDefault(); flipCalendarMonths(-12); }
    else if (e.key === 'Home') { e.preventDefault(); goCalendarToday(); }
  });
}

/* Month/year picker: tap the calendar title. */
let monthPickerYear = null;
function openMonthPicker() {
  monthPickerYear = Number(state.calMonth.split('-')[0]);
  renderMonthPicker();
  $('#month-picker-overlay').hidden = false;
}
function closeMonthPicker() {
  $('#month-picker-overlay').hidden = true;
}
function renderMonthPicker() {
  $('#mp-year').textContent = monthPickerYear;
  const wrap = $('#mp-months');
  wrap.textContent = '';
  const names = [];
  for (let m = 1; m <= 12; m++) {
    names.push(new Intl.DateTimeFormat('he-IL', { month: 'long' })
      .format(new Date(monthPickerYear, m - 1, 1)));
  }
  names.forEach((name, i) => {
    const monthStr = monthPickerYear + '-' + String(i + 1).padStart(2, '0');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mp-month' +
      (monthStr === state.calMonth ? ' selected' : '') +
      (monthStr === L.todayISO().slice(0, 7) ? ' current' : '');
    const anniv = L.anniversaryInMonth(monthPickerYear, i + 1);
    btn.innerHTML = '<span>' + escHtml(name) + '</span>' +
      (anniv ? '<span class="mp-anniv">❤️ ' + anniv.count + '</span>' : '');
    btn.addEventListener('click', () => {
      closeMonthPicker();
      if (monthStr === state.calMonth) return;
      const [y1, m1] = state.calMonth.split('-').map(Number);
      const delta = (monthPickerYear - y1) * 12 + (i + 1 - m1);
      if (Math.abs(delta) <= 12) flipCalendarMonths(delta);
      else { state.calMonth = monthStr; renderCalendar(); }
    });
    wrap.appendChild(btn);
  });
}
function wireMonthPicker() {
  $('#mp-close').addEventListener('click', closeMonthPicker);
  $('#mp-prev-year').addEventListener('click', () => {
    monthPickerYear--; renderMonthPicker();
  });
  $('#mp-next-year').addEventListener('click', () => {
    monthPickerYear++; renderMonthPicker();
  });
  $('#mp-today').addEventListener('click', () => {
    closeMonthPicker(); goCalendarToday();
  });
  $('#month-picker-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'month-picker-overlay') closeMonthPicker();
  });
}

/* =====================================================================
 * Auth (Drive mode) + boot
 * ===================================================================== */

let tokenClient = null;
function initAuth() {
  return new Promise((resolve, reject) => {
    const deadline = now() + 15000;
    const tryInit = () => {
      if (window.google && google.accounts && google.accounts.oauth2) {
        if (!tokenClient) {
          tokenClient = google.accounts.oauth2.initTokenClient({
            client_id: CONFIG.CLIENT_ID,
            scope: 'https://www.googleapis.com/auth/drive ' +
                   'https://www.googleapis.com/auth/userinfo.email',
            callback: () => {}, // replaced per-request below
          });
        }
        resolve();
        return;
      }
      if (now() > deadline) {
        reject(new Error('Google sign-in library did not load'));
        return;
      }
      setTimeout(tryInit, 200);
    };
    tryInit();
  });
}

/**
 * Token persistence: the access token + expiry survive reloads in
 * localStorage, so reopening the journal does not force a fresh sign-in.
 * (It is a short-lived, Drive-scoped token for Zak's own app on his own
 * device; local-first storage already trusts this device with the text.)
 */
function saveToken(resp, email) {
  const prev = LS.get('auth', {});
  LS.set('auth', {
    token: resp.access_token,
    expiresAt: now() + ((resp.expires_in || 3600) * 1000) - 60000,
    email: email || prev.email || null,
  });
}

function storedToken() {
  const auth = LS.get('auth', null);
  return auth && auth.token && auth.expiresAt > now() ? auth : null;
}

let tokenRequest = null; // single-flight: never stack OAuth popups
function requestToken(prompt) {
  if (tokenRequest) return tokenRequest;
  tokenRequest = (async () => {
    await initAuth();
    const resp = await new Promise((resolve, reject) => {
      tokenClient.callback = (r) => {
        if (r && r.access_token) resolve(r);
        else reject(new Error('OAuth failed: ' + JSON.stringify(r)));
      };
      tokenClient.error_callback = reject;
      tokenClient.requestAccessToken({ prompt });
    });
    saveToken(resp);
    return resp.access_token;
  })();
  tokenRequest.finally(() => { tokenRequest = null; }).catch(() => {});
  return tokenRequest;
}

let renewalTimer = null;
function scheduleTokenRenewal() {
  clearTimeout(renewalTimer);
  const auth = LS.get('auth', null);
  if (!auth || !auth.expiresAt) return;
  // Renew quietly a few minutes before expiry; failure is not fatal —
  // writing keeps working locally and sync retries (see onAuthExpired).
  const delay = Math.max(5000, auth.expiresAt - now() - 5 * 60000);
  renewalTimer = setTimeout(() => {
    requestToken('')
      .then((token) => {
        state.store.accessToken = token;
        state.authNeeded = false;
        scheduleTokenRenewal();
        if (state.dirty) scheduleSync(0);
      })
      .catch((err) => {
        console.warn('silent token renewal failed', err);
        state.authNeeded = true;
        setSyncStatus('auth');
      });
  }, delay);
}

/** Map the Google account to an author by email (best-effort). */
async function resolveAuthor(token, knownEmail) {
  let email = knownEmail || null;
  if (!email) {
    try {
      const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: 'Bearer ' + token },
      });
      email = (await res.json()).email || null;
    } catch (err) {
      console.warn('userinfo failed; keeping previous author', err);
    }
  }
  if (email) {
    const auth = LS.get('auth', {});
    LS.set('auth', { ...auth, email });
    const match = Object.entries(CONFIG.AUTHORS)
      .find(([, a]) => a.email &&
        a.email.toLowerCase() === email.toLowerCase());
    if (match) {
      state.author = match[0];
      state.authorUnmapped = false;
    } else {
      state.authorUnmapped = true; // solo phase: keep chosen author, allow switch
    }
    LS.set('author', state.author);
  }
}

function applyToken(token) {
  state.store.accessToken = token;
  state.authNeeded = false;
  state.store.onAuthExpired = async () => {
    // 401 from Drive: one silent renewal attempt, then give up loudly
    // enough that sync backs off and the header offers reconnect.
    try {
      const fresh = await requestToken('');
      state.store.accessToken = fresh;
      scheduleTokenRenewal();
      return fresh;
    } catch (err) {
      state.authNeeded = true;
      setSyncStatus('auth');
      throw err;
    }
  };
  scheduleTokenRenewal();
}

/** Sign out on this device: forget the token, revoke it with Google. */
function signOut() {
  stopPolling();
  stopP2P();
  const auth = LS.get('auth', null);
  const photosAuth = LS.get('authPhotos', null);
  LS.del('auth');
  LS.del('signedIn');
  LS.del('authPhotos');
  LS.del('authPhotosGranted');
  LS.del('googlePhotosPending');
  LS.del('googlePhotosLastError');
  ThumbCache.clear().catch(() => {}); // thumbs never outlive sign-out
  photosToken = null;
  clearTimeout(renewalTimer);
  if (window.google && google.accounts.oauth2.revoke) {
    if (auth && auth.token) google.accounts.oauth2.revoke(auth.token, () => {});
    if (photosAuth && photosAuth.token &&
        photosAuth.token !== (auth && auth.token)) {
      google.accounts.oauth2.revoke(photosAuth.token, () => {});
    }
  }
  location.reload();
}

/** Interactive sign-in (button tap / reconnect). Toast only on failure here. */
async function signIn() {
  const btn = $('#signin-btn');
  btn.disabled = true;
  btn.textContent = 'מתחבר…';
  try {
    const token = await requestToken(LS.get('signedIn', false) ? '' : 'consent');
    applyToken(token);
    await resolveAuthor(token);
    LS.set('signedIn', true);
    await startApp();
    if (state.dirty) scheduleSync(0);
    setSyncStatus(state.dirty ? 'pending' : 'ok');
  } catch (err) {
    console.warn('sign-in failed', err);
    toast('ההתחברות נכשלה. נסו שוב.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'התחבר עם Google';
  }
}

async function startApp() {
  if (state.started) return;
  state.started = true;
  $('#signin').hidden = true;
  $('#app').hidden = false;
  $('#tabbar').hidden = false;
  $('#demo-badge').hidden = !DEMO_MODE;
  $('#streak-chip').hidden = false;
  $('#voice-note').hidden = !voiceSupported();
  $('#google-photos').hidden = DEMO_MODE;

  await state.store.init && state.store.init();
  state.index = LS.get('index', null) || L.emptyIndex();
  renderAuthorChip();
  wireEditor();
  wireChrome();
  wireLightbox();
  wireJump();
  await openDay(L.todayISO());
  renderStreakChip();
  startPolling();
  renderDiagnostics();

  // Google Photos: preload GIS for the tap, and resume any persisted
  // Picker session (same-tab return / iOS tab discard). Returning to
  // this tab also resumes polling if the picker finished meanwhile.
  preloadPhotosAuth();
  resumeGooglePhotos({ interactive: false });
  prewarmGooglePhotos();
  window.addEventListener('pageshow', () =>
    resumeGooglePhotos({ interactive: false }));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resumeGooglePhotos({ interactive: false });
  });

  // Refresh the index from the store in the background.
  try {
    const remoteIndex = await state.store.loadIndex();
    state.indexRevision = state.store.cachedIndexRevision();
    state.lastIndexPollAt = now();
    if (remoteIndex) {
      state.index = L.mergeIndex(state.index, remoteIndex);
      LS.set('index', state.index);
      renderStreakChip();
    }
  } catch (err) { console.warn('index load failed', err); }
  loadRemoteSearchIndex().then(() => {
    setTimeout(() => backfillSearchIndex(), 4000);
  });

  // Any locally dirty days from previous sessions sync in the background.
  LS.keys('dirty:')
    .filter((k) => LS.get(k, false))
    .map((k) => k.slice('dirty:'.length))
    .filter((d) => d !== state.date)
    .forEach((d) => syncDay(d).catch((e) =>
      console.warn('background sync of', d, 'failed; will retry on open', e)));
  if (state.dirty || state.indexDirty) scheduleSync(500);
}

document.addEventListener('DOMContentLoaded', async () => {
  if ('serviceWorker' in navigator) {
    // Fresh code on refresh: check for a new worker, and when one takes
    // over an already-controlled page, reload once to run it. (Writing
    // is in localStorage, so a reload can never lose text.)
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js')
      .then((reg) => reg.update())
      .catch((e) => console.warn('service worker registration failed', e));
  }
  $('#sync-status').addEventListener('click', () => {
    if (state.authNeeded && !DEMO_MODE) signIn();
  });
  if (DEMO_MODE) {
    startApp();
    return;
  }
  $('#signin-btn').addEventListener('click', signIn);

  // 1) A still-valid stored token: straight into the journal, no
  //    sign-in screen at all.
  const auth = storedToken();
  if (auth) {
    applyToken(auth.token);
    await resolveAuthor(auth.token, auth.email);
    LS.set('signedIn', true);
    startApp();
    return;
  }
  // 2) Returning user with an expired token: one quiet renewal attempt.
  //    If it needs interaction, show the sign-in screen calmly — no
  //    failure toast for something the user never asked to do.
  if (LS.get('signedIn', false)) {
    try {
      const token = await requestToken('');
      applyToken(token);
      await resolveAuthor(token, (LS.get('auth', {}) || {}).email);
      startApp();
      return;
    } catch (err) {
      console.warn('silent sign-in not possible; showing sign-in', err);
    }
  }
  // 3) First visit (or renewal needs a tap): sign-in screen, no toast.
  $('#signin').hidden = false;
});
