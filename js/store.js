// Saved edits per clip (IndexedDB) and named looks (localStorage). Everything stays on the phone.
const DB = 'macrocut', STORE = 'projects';
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    if (!('indexedDB' in self)) return rej(new Error('no IndexedDB'));
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
    setTimeout(() => rej(new Error('storage timed out')), 4000);
  }).catch(e => { dbp = null; throw e; });
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode), s = t.objectStore(STORE), r = fn(s);
    t.oncomplete = () => res(r && r.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
export const clipKey = file => `${file.name}|${file.size}|${file.lastModified || 0}`;
export const loadProject = key => tx('readonly', s => s.get(key));
export const saveProject = (key, p) => tx('readwrite', s => s.put(p, key));
export const deleteProject = key => tx('readwrite', s => { s.delete('found:' + key); return s.delete(key); });
// Where the spider is in a clip (Light the spider): a few MB, so it's kept next to the edit, written only when it changes, and
// only the newest ones stay (a queue of clips every week would fill the phone). FOUND: which, oldest first.
const FOUND = '__found__', FOUND_MOST = 60;
export const saveFinding = (key, f) => tx('readwrite', s => {
  const id = 'found:' + key, q = s.get(FOUND);
  q.onsuccess = () => {
    const list = (q.result || []).filter(k => k !== id); if (f) { list.push(id); s.put(f, id); } else s.delete(id);
    while (list.length > FOUND_MOST) s.delete(list.shift()); s.put(list, FOUND);
  };
});
export const loadFinding = key => tx('readonly', s => s.get('found:' + key));

// Stack scores (the stacking game): one record per stacked still, keyed 'stack:<time>' in the same store as the edits.
const STACK_RANGE = () => IDBKeyRange.bound('stack:', 'stack:\uffff');
export const saveStackEntry = e => tx('readwrite', s => s.put(e, e.id));
export const deleteStackEntry = id => tx('readwrite', s => s.delete(id));
export const loadStackEntries = () => tx('readonly', s => s.getAll(STACK_RANGE())).then(a => a || []);

// The clip queue: small pictures of clips (so a folder opens quickly the next time), and the folder with its settings
// (a folder handle can be stored; Chrome asks again before it can be read).
export const saveThumb = (key, t) => tx('readwrite', s => s.put(t, 'thumb:' + key));
export const loadThumb = key => tx('readonly', s => s.get('thumb:' + key));
const QUEUE = '__clip_queue__';
export const saveQueue = q => tx('readwrite', s => s.put(q, QUEUE));
export const loadQueue = () => tx('readonly', s => s.get(QUEUE));

const LOOKS = 'macrocut.looks';
export function savedLooks() { try { return JSON.parse(localStorage.getItem(LOOKS) || '[]'); } catch (e) { return []; } }
export function setSavedLooks(list) { try { localStorage.setItem(LOOKS, JSON.stringify(list)); } catch (e) { /* storage full / blocked */ } }

// The last finished export, kept until the next one, so a video is never lost by closing the sheet or reloading.
const LAST = '__last_export__';
export const saveLastExport = item => tx('readwrite', s => s.put(item, LAST));
export const loadLastExport = () => tx('readonly', s => s.get(LAST));

// Working copy, made only for an export and only of the part of the clip it needs. Android lends the browser read
// access to a picked file, and that access can lapse mid-export ("The requested file could not be read"); reading
// our own copy never lapses. Copying the whole clip on open (a 4-minute 4K clip is ~4.4 GB) made opening slow and
// filled the phone, so: the clip is read where it is while editing, and an export first copies just the bytes
// between its first and last frame (a few hundred MB at most for a typical edit). Only one copy is kept.
async function clipsDir() {
  if (!navigator.storage || !navigator.storage.getDirectory) return null;
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('clips', { create: true });
}
// Delete every working copy (e.g. whole-clip copies left by older versions of MacroCut).
export async function dropClipCopies(keep = null) {
  try {
    const dir = await clipsDir(); if (!dir) return 0;
    const names = []; for await (const [n] of dir.entries()) if (n !== keep) names.push(n);
    for (const n of names) await dir.removeEntry(n).catch(() => {});
    return names.length;
  } catch (e) { return 0; }
}
// A file that reads bytes [start, end) of `file` from our copy and anything else from `file` itself. Same size and
// offsets as the original, so readers can't tell the difference.
class RangeFile {
  constructor(file, copy, start, end) { Object.assign(this, { original: file, copy, start, end, size: file.size, name: file.name, type: file.type, lastModified: file.lastModified }); }
  slice(a, b = this.size) {
    const inside = a >= this.start && b <= this.end;
    return inside ? this.copy.slice(a - this.start, b - this.start) : this.original.slice(a, b);
  }
}
// Copy bytes [start, end) of the clip; returns a RangeFile, or the clip itself if there's no private storage or room.
export async function copyRange(file, start, end, onProgress = () => {}) {
  if (file && file.privateCopy) return file;   // already our own copy (Steady a batch): nothing can take it back
  start = Math.max(0, Math.floor(start)); end = Math.min(file.size, Math.ceil(end));
  try {
    const dir = await clipsDir(); if (!dir || end <= start) return file;
    try { navigator.storage.persist && navigator.storage.persist().catch(() => {}); } catch (e) { /* ask not to be cleared */ }
    const name = `${file.size}_${file.lastModified || 0}_${start}_${end}_${file.name}`.replace(/[^\w.\-]+/g, '_').slice(-140);
    await dropClipCopies(name);
    try {   // the same part copied before (exporting again): reuse it
      const f = await (await dir.getFileHandle(name)).getFile();
      if (f.size === end - start) return new RangeFile(file, f, start, end);
    } catch (e) { /* no copy yet */ }
    const est = navigator.storage.estimate ? await navigator.storage.estimate() : null;
    if (est && est.quota && est.quota - (est.usage || 0) < (end - start) * 1.1) return file;   // no room: read the clip itself
    const h = await dir.getFileHandle(name, { create: true }), w = await h.createWritable();
    const reader = file.slice(start, end).stream().getReader();
    let done = 0, last = -1;
    try {
      while (true) {
        const { value, done: fin } = await reader.read();
        if (fin) break;
        await w.write(value); done += value.length;
        const p = Math.floor(100 * done / (end - start)); if (p !== last) { last = p; onProgress(p); }
      }
      await w.close();
    } catch (e) { await w.abort().catch(() => {}); await dir.removeEntry(name).catch(() => {}); throw e; }
    const f = await h.getFile();
    return f.size === end - start ? new RangeFile(file, f, start, end) : file;
  } catch (e) {
    if (e && /NotReadable|NotFound/.test(e.name)) throw e;   // the clip itself can't be read: the caller says so
    console.warn('working copy failed, reading the clip itself', e);
    return file;
  }
}

// Steady a batch: a whole copy of each picked clip, made the moment they're picked. Android's read access to a picked
// file lapses (often within a minute or two), and a batch only gets to clip 2 after clip 1 is exported. Kept in its
// own folder so opening a clip (which clears the export copies) leaves them alone; deleted as the batch goes.
async function batchDir() {
  if (!navigator.storage || !navigator.storage.getDirectory) return null;
  return (await navigator.storage.getDirectory()).getDirectoryHandle('batch', { create: true });
}
export async function batchRoom() {
  try { const e = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null; return e && e.quota ? e.quota - (e.usage || 0) : Infinity; }
  catch (e) { return Infinity; }
}
// Returns a File with the clip's own name, size and date (so a saved edit still finds it) whose bytes are our copy,
// or null when there's no private storage. Throws when the clip itself can't be read.
export async function copyWhole(file, tag, onProgress = () => {}, stop = () => false) {
  const dir = await batchDir(); if (!dir) return null;
  try { navigator.storage.persist && navigator.storage.persist().catch(() => {}); } catch (e) { /* ask not to be cleared */ }
  const name = `${tag}_${file.size}_${file.lastModified || 0}_${file.name}`.replace(/[^\w.\-]+/g, '_').slice(-140);
  const h = await dir.getFileHandle(name, { create: true }), w = await h.createWritable();
  const reader = file.stream().getReader();
  let done = 0, last = -1;
  try {
    while (true) {
      if (stop()) throw new DOMException('stopped', 'AbortError');
      const { value, done: fin } = await reader.read();
      if (fin) break;
      await w.write(value); done += value.length;
      const p = Math.floor(100 * done / Math.max(1, file.size)); if (p !== last) { last = p; onProgress(p); }
    }
    await w.close();
  } catch (e) { reader.cancel().catch(() => {}); await w.abort().catch(() => {}); await dir.removeEntry(name).catch(() => {}); throw e; }
  const copy = await h.getFile();
  if (copy.size !== file.size) { await dir.removeEntry(name).catch(() => {}); throw new Error('the copy came out short'); }
  const f = new File([copy], file.name, { type: file.type, lastModified: file.lastModified });
  f.privateCopy = name;
  return f;
}
// Delete batch copies, except those named in keep.
export async function dropBatchCopies(keep = []) {
  try {
    const dir = await batchDir(); if (!dir) return 0;
    const names = []; for await (const [n] of dir.entries()) if (!keep.includes(n)) names.push(n);
    for (const n of names) await dir.removeEntry(n).catch(() => {});
    return names.length;
  } catch (e) { return 0; }
}
