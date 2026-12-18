/* Keeps named query references and follow-up digests, never result grids or bytes. */
const KEY = 'hydroinquire.datasets';
const LAST_KEY = 'hydroinquire.lastUnsaved';
function canonical(value) {
  if (value == null) return undefined;
  if (Array.isArray(value)) {
    const items = value.map(canonical).filter(item => item !== undefined);
    return items.length ? items : undefined;
  }
  if (typeof value === 'object') {
    const fields = Object.keys(value).sort().map(key => [key, canonical(value[key])])
      .filter(([, item]) => item !== undefined);
    return fields.length ? Object.fromEntries(fields) : undefined;
  }
  return value;
}

/* Data coordinates define one reference across plans and calculations. */
export function identityOf(query) {
  const data = {
    source: query?.source, family: query?.family, dataset: query?.dataset,
    variable: query?.variable,
    derived: query?.derived && {
      from: Array.isArray(query.derived.from) ? [...query.derived.from].sort() : query.derived.from,
      levels: query.derived.levels,
    },
    level: query?.level,
    bbox: Array.isArray(query?.bbox) ? query.bbox.map(n =>
      n == null ? n : Math.round(n * 1e4) / 1e4) : query?.bbox,
    geometry: query?.geometry,
    time: query?.time && { start: query.time.start, end: query.time.end,
      step: query.time.step ?? 1 },
    windows: Array.isArray(query?.windows) ? query.windows.map(window => window && ({
      start: window.start, end: window.end, step: window.step ?? 1 })) : undefined,
    months: query?.months, season: query?.season,
  };
  const value = JSON.stringify(canonical(data) ?? {});
  let a = 2166136261, b = 5381;
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ value.charCodeAt(i);
  }
  return `${(a >>> 0).toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}`;
}

/* Human labels and calendar spans keep saved references readable. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dateParts = value => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12 ||
      Number(match[3]) < 1 || Number(match[3]) > 31) return null;
  return { year: match[1], month: Number(match[2]), day: Number(match[3]) };
};
function dateSpan(start, end) {
  if (!start || !end) return start ?? end ?? '';
  const first = dateParts(start), last = dateParts(end);
  if (!first || !last) return `${start}–${end}`;
  if (first.month === 1 && first.day === 1 && last.month === 12 && last.day === 31)
    return first.year === last.year ? first.year : `${first.year}–${last.year}`;
  const short = date => `${date.day} ${MONTHS[date.month - 1]}`;
  return first.year === last.year
    ? `${short(first)} – ${short(last)} ${last.year}`
    : `${short(first)} ${first.year} – ${short(last)} ${last.year}`;
}

export function describe(query, labels = {}) {
  const source = query?.source ?? query?.family ?? query?.archive ?? 'Dataset';
  const raw = query?.variable ?? query?.variables ?? [];
  const variable = (Array.isArray(raw) ? raw : [raw]).map(id => {
    const name = String(id);
    return labels[name] ?? labels[name.split('_')[0]] ?? name;
  }).join(', ');
  const start = query?.time?.start ?? query?.start ?? query?.window?.start;
  const end = query?.time?.end ?? query?.end ?? query?.window?.end;
  const span = dateSpan(start, end);
  return [String(source).toUpperCase(), variable, span].filter(Boolean).join(' · ');
}

export function defaultName(question, query, labels = {}) {
  const name = String(question ?? '').trim().replace(/\s+/g, ' ');
  if (!name) return describe(query, labels);
  if (name.length <= 60) return name;
  const cut = name.slice(0, 60);
  return name[60] === ' ' ? cut : (cut.slice(0, cut.lastIndexOf(' ')) || cut);
}

export function memoryBackend(initial = []) {
  const entries = new Map(initial.map(entry => [entry.id, entry]));
  return {
    async loadAll() { return [...entries.values()]; },
    async put(entry) { entries.set(entry.id, entry); },
    async remove(id) { entries.delete(id); },
  };
}

export function indexedDBBackend(idb = globalThis.indexedDB) {
  const storageError = () => Object.assign(new Error('IndexedDB storage failed'), { code: 'storage' });
  let database;
  function open() {
    if (!database) database = new Promise((resolve, reject) => {
      if (!idb) { reject(storageError()); return; }
      let request;
      try { request = idb.open('hydroinquire', 1); }
      catch { reject(storageError()); return; }
      request.onupgradeneeded = () => {
        try {
          if (!request.result.objectStoreNames.contains('datasets'))
            request.result.createObjectStore('datasets', { keyPath: 'id' });
        } catch { reject(storageError()); }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(storageError());
      request.onblocked = () => reject(storageError());
    });
    return database;
  }
  async function transact(mode, action) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let transaction, result;
      try {
        transaction = db.transaction('datasets', mode);
        const request = action(transaction.objectStore('datasets'));
        if (request) request.onsuccess = () => { result = request.result; };
      } catch { reject(storageError()); return; }
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(storageError());
      transaction.onabort = () => reject(storageError());
    });
  }
  return {
    loadAll: async () => (await transact('readonly', store => store.getAll())) ?? [],
    put: async entry => { await transact('readwrite', store => store.put(entry)); },
    remove: async id => { await transact('readwrite', store => store.delete(id)); },
  };
}

function snapshotOf(snapshot) {
  if (snapshot?.kind === 'steps') {
    if (!snapshot.question || !Array.isArray(snapshot.steps) ||
        !Array.isArray(snapshot.place?.bbox) || !snapshot.final?.step || !snapshot.final?.result)
      return null;
    return { kind: 'steps', query: null, question: snapshot.question,
      steps: snapshot.steps, place: snapshot.place, final: snapshot.final,
      sources: snapshot.sources ?? {}, describe: snapshot.describe ?? '' };
  }
  if (!snapshot?.query || typeof snapshot.query !== 'object') return null;
  const { candidates, estimate, ...query } = snapshot.query;
  return { query, facts: snapshot.facts ?? null,
    readSources: snapshot.readSources ?? [] };
}
const snapshotIdentity = snapshot => snapshot.kind === 'steps'
  ? identityOf({ source: 'steps', variable: snapshot.question, bbox: snapshot.place.bbox })
  : identityOf(snapshot.query);

export async function openDatasets(backend, { now = () => Date.now(), labels = {},
  legacy = null, lastStorage = null, keepDays = null } = {}) {
  const entries = new Map((await backend.loadAll()).map(entry => [entry.id, entry]));
  let legacyUnreadable = false;
  if (legacy) {
    let raw = null;
    try { raw = legacy.getItem(KEY); } catch { /* Local storage is optional. */ }
    if (raw !== null) {
      let old;
      try { old = JSON.parse(raw); } catch { /* Keep unreadable legacy data. */ }
      if (!Array.isArray(old) || !old.every(entry => entry && typeof entry === 'object'
          && typeof entry.id === 'string' && typeof entry.name === 'string'
          && entry.query && typeof entry.query === 'object')) legacyUnreadable = true;
      else {
        for (const entry of old) {
          if ([...entries.values()].some(item => item.id === entry.id ||
              identityOf(item.query) === identityOf(entry.query))) continue;
          await backend.put(entry);
          entries.set(entry.id, entry);
        }
        try { legacy.removeItem(KEY); } catch { /* Retry migration next visit. */ }
      }
    }
  }
  async function change(id, update) {
    if (legacyUnreadable || !entries.has(id)) return false;
    const entry = update(entries.get(id));
    try { await backend.put(entry); }
    catch { return false; }
    entries.set(id, entry);
    return true;
  }
  async function forgetUnused(days) {
    if (legacyUnreadable || !(days > 0)) return 0;
    const cutoff = now() - days * 86_400_000;
    let removed = 0;
    for (const entry of entries.values()) {
      if (!(entry.lastUsedAt < cutoff)) continue;
      try { await backend.remove(entry.id); }
      catch { continue; }
      entries.delete(entry.id);
      removed++;
    }
    return removed;
  }
  const forgotten = await forgetUnused(keepDays);
  return {
    legacyUnreadable,
    forgotten,
    list() { return [...entries.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt); },
    readable() { return !legacyUnreadable; },
    forgetUnused,
    usage() {
      const saved = [...entries.values()];
      return { count: saved.length, bytes: saved.reduce((total, entry) => {
        const value = JSON.stringify(entry);
        return total + (typeof Blob !== 'undefined' ? new Blob([value]).size
          : new TextEncoder().encode(value).length);
      }, 0) };
    },
    async save(snapshot, name) {
      const value = snapshotOf(snapshot);
      if (!value) return { ok: false, reason: 'empty' };
      if (legacyUnreadable) return { ok: false, reason: 'unreadable' };
      const id = snapshotIdentity(value);
      const prior = [...entries.values()].find(entry => snapshotIdentity(entry) === id);
      const time = now();
      const description = value.kind === 'steps' ? value.describe : describe(value.query, labels);
      const entry = prior
        ? { ...prior, ...value, describe: description, lastUsedAt: time }
        : { id, name: String(name ?? '').trim() || (value.kind === 'steps'
            ? value.question : defaultName('', value.query, labels)),
          describe: description, ...value, savedAt: time, lastUsedAt: time };
      try { await backend.put(entry); }
      catch { return { ok: false, reason: 'storage' }; }
      entries.set(entry.id, entry);
      const last = this.lastUnsaved();
      if (last && snapshotIdentity(last) === id) this.clearLastUnsaved();
      return { ok: true, entry, updated: !!prior };
    },
    rename(id, name) {
      const value = String(name ?? '').trim();
      return value ? change(id, entry => ({ ...entry, name: value })) : Promise.resolve(false);
    },
    async remove(id) {
      if (legacyUnreadable || !entries.has(id)) return null;
      const entry = entries.get(id);
      try { await backend.remove(id); }
      catch { return null; }
      entries.delete(id);
      return entry;
    },
    async restore(entry) {
      if (legacyUnreadable || !entry || entries.has(entry.id)) return false;
      try { await backend.put(entry); }
      catch { return false; }
      entries.set(entry.id, entry);
      return true;
    },
    touch(id) { return change(id, entry => ({ ...entry, lastUsedAt: now() })); },
    refresh(id, snapshot) {
      const value = snapshotOf(snapshot);
      return value ? change(id, entry => ({ ...entry, ...value,
        describe: value.kind === 'steps' ? value.describe : describe(value.query, labels),
        lastUsedAt: now() })) : Promise.resolve(false);
    },
    setLastUnsaved(snapshot) {
      const value = snapshotOf(snapshot);
      try { if (value) lastStorage?.setItem(LAST_KEY, JSON.stringify(value)); return !!value && !!lastStorage; }
      catch { return false; }
    },
    lastUnsaved() {
      try { return snapshotOf(JSON.parse(lastStorage?.getItem(LAST_KEY))); }
      catch { return null; }
    },
    clearLastUnsaved() {
      try { if (!lastStorage) return false; lastStorage.removeItem(LAST_KEY); return true; }
      catch { return false; }
    },
  };
}
