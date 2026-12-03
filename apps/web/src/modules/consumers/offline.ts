import { api, ApiError } from '../../auth/session.js';
import type { Card, Found } from './api.js';

// Работа монтёра без связи. Всё лежит в памяти телефона (IndexedDB):
//   outbox     — отметки, которые не ушли: досылаются сами, как только есть сеть
//                (при входе в Сферу, при появлении сети, раз в минуту, при возврате на вкладку);
//   cards      — открытые карточки (последние 300): открываются и без связи;
//   registries — реестр РЭС целиком, скачанный монтёром: поиск и карточки без связи.
// Номер отметки (clientId) выдаёт телефон — повторная досылка на сервере не создаёт дубль.

const DB = 'es-consumers-offline';
const KEEP_CARDS = 300;

export interface Queued {
  clientId: string;
  recordId: number;
  label: { meter: string; account: string; title: string; address: string };
  geo: { lat: number; lon: number; accuracy: number | null } | null;
  comment: string;
  photos: File[];
  psu: File[];
  takenAt: string;
  error: string | null;   // последняя ошибка от сервера (не связь) — нужна помощь человека
}
export interface SavedRegistry { resId: number; resName: string; fileName: string; uploadedAt: string; savedAt: string; labels: string[]; rows: OfflineRow[] }
// [id, № ПУ, ЛС, подпись, адрес, ячейки]
export type OfflineRow = [number, string, string, string, string, unknown];

let opening: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  opening ??= new Promise((ok, fail) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('outbox', { keyPath: 'clientId' });
      d.createObjectStore('cards', { keyPath: 'id' });
      d.createObjectStore('registries', { keyPath: 'resId' });
    };
    req.onsuccess = () => ok(req.result);
    req.onerror = () => { opening = null; fail(req.error ?? new Error('Память телефона недоступна')); };
  });
  return opening;
}
function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  return db().then(d => new Promise<T>((ok, fail) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => ok(req ? req.result : (undefined as T));
    tx.onerror = () => fail(tx.error ?? new Error('Не удалось сохранить в памяти телефона'));
    tx.onabort = () => fail(tx.error ?? new Error('Не хватает места в памяти телефона'));
  }));
}

/** Нет связи: сервер недоступен, а не ответил ошибкой. */
export const isOffline = (e: unknown) => (e instanceof ApiError && e.status === 0) || !navigator.onLine;
export const newClientId = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 3) | 8).toString(16); }));

// ── Очередь отметок ──────────────────────────────────────────────────
const changed = () => window.dispatchEvent(new Event('es-outbox'));
export const queued = () => run<Queued[]>('outbox', 'readonly', s => s.getAll()).catch(() => [] as Queued[]);
export async function enqueue(item: Queued) { await run('outbox', 'readwrite', s => { s.put(item); }); changed(); }
export async function dropQueued(clientId: string) { await run('outbox', 'readwrite', s => { s.delete(clientId); }); changed(); }

export function visitForm(v: Pick<Queued, 'clientId' | 'recordId' | 'geo' | 'comment' | 'photos' | 'psu' | 'takenAt'>) {
  const form = new FormData();
  form.set('recordId', String(v.recordId));
  form.set('clientId', v.clientId);
  form.set('takenAt', v.takenAt);
  if (v.geo) {
    form.set('lat', String(v.geo.lat)); form.set('lon', String(v.geo.lon));
    if (v.geo.accuracy !== null) form.set('accuracy', String(v.geo.accuracy));
  }
  if (v.comment) form.set('comment', v.comment);
  for (const f of v.photos) form.append('photo', f, f.name);
  for (const f of v.psu) form.append('psu', f, f.name);
  return form;
}

let syncing: Promise<number> | null = null;
/** Дослать очередь. Возвращает, сколько ушло. Без связи — тихо ждём следующего раза. */
export function syncOutbox(): Promise<number> {
  if (syncing) return syncing;
  syncing = (async () => {
    let sent = 0;
    for (const item of await queued()) {
      if (!navigator.onLine) break;
      try {
        await api('/api/consumers/visits', { method: 'POST', body: visitForm(item) });
        await dropQueued(item.clientId);
        sent += 1;
      } catch (e) {
        if (isOffline(e)) break;                                    // связи нет — до следующего раза
        if (e instanceof ApiError && e.status === 401) break;       // вход истёк — после входа уйдёт
        await enqueue({ ...item, error: (e as Error).message });    // сервер отказал — покажем монтёру
      }
    }
    if (sent) window.dispatchEvent(new Event('es-counts'));
    return sent;
  })().finally(() => { syncing = null; });
  return syncing;
}

/** Досылка в фоне — запускается один раз при входе в Сферу. */
export function startOutbox(onSent: (n: number) => void) {
  const go = () => { void syncOutbox().then(n => { if (n) onSent(n); }).catch(() => {}); };
  const onShow = () => { if (document.visibilityState === 'visible') go(); };
  window.addEventListener('online', go);
  document.addEventListener('visibilitychange', onShow);
  const timer = setInterval(() => { void queued().then(list => { if (list.length) go(); }); }, 60_000);
  go();
  return () => { window.removeEventListener('online', go); document.removeEventListener('visibilitychange', onShow); clearInterval(timer); };
}

// ── Карточки и реестры на телефоне ───────────────────────────────────
export async function rememberCard(card: Card) {
  try {
    await run('cards', 'readwrite', s => { s.put({ ...card, savedAt: new Date().toISOString() }); });
    const all = await run<(Card & { savedAt: string })[]>('cards', 'readonly', s => s.getAll());
    if (all.length > KEEP_CARDS) {
      const old = all.sort((a, b) => a.savedAt.localeCompare(b.savedAt)).slice(0, all.length - KEEP_CARDS);
      await run('cards', 'readwrite', s => { old.forEach(c => s.delete(c.id)); });
    }
  } catch { /* память телефона недоступна — работаем как раньше */ }
}

export const savedRegistries = () => run<SavedRegistry[]>('registries', 'readonly', s => s.getAll()).catch(() => [] as SavedRegistry[]);
export async function downloadRegistry(resId: number) {
  const data = await api<Omit<SavedRegistry, 'savedAt'>>(`/api/consumers/offline/${resId}`);
  await run('registries', 'readwrite', s => { s.put({ ...data, savedAt: new Date().toISOString() }); });
  registryCache.delete(resId);
  return data.rows.length;
}
export async function dropRegistry(resId: number) { await run('registries', 'readwrite', s => { s.delete(resId); }); registryCache.delete(resId); }

// Ячейки строки: [столбец, значение] без пустых (старые строки — уже пары)
function cellsOf(labels: string[], cells: unknown): [string, string][] {
  if (!Array.isArray(cells)) return [];
  if (cells.length && Array.isArray(cells[0])) return cells as [string, string][];
  return (cells as (string | null)[]).flatMap((v, i) => (v === null || v === '' || !labels[i] ? [] : [[labels[i], v] as [string, string]]));
}
const key = (v: string) => v.replace(/\s+/g, '').toLocaleUpperCase('ru').replace(/Ё/g, 'Е');

const registryCache = new Map<number, SavedRegistry>();
async function registries(resId?: number) {
  const all = registryCache.size ? [...registryCache.values()] : await savedRegistries();
  all.forEach(r => registryCache.set(r.resId, r));
  return resId ? all.filter(r => r.resId === resId) : all;
}

/** Поиск без связи: по скачанным реестрам, а если их нет — по сохранённым карточкам. */
export async function searchOffline(query: string, resId?: number): Promise<{ items: Found[]; more: boolean; source: 'registry' | 'cards' }> {
  const q = key(query);
  const regs = await registries(resId);
  if (regs.length) {
    const groups = new Map<string, Found & { exact: boolean }>();
    for (const r of regs) {
      for (const [id, meter, account, title, address] of r.rows) {
        if (!meter.includes(q) && !account.includes(q)) continue;
        const k = meter ? `${r.resId}/${meter}/${account}` : `id${id}`;
        const g = groups.get(k);
        if (g) { g.zones += 1; continue; }
        groups.set(k, { id, resId: r.resId, resName: r.resName, meter, account, title, address, zones: 1, exact: meter === q || account === q });
      }
    }
    const items = [...groups.values()].sort((a, b) => Number(b.exact) - Number(a.exact) || a.account.localeCompare(b.account));
    return { items: items.slice(0, 100).map(({ exact: _e, ...f }) => f), more: items.length > 100, source: 'registry' };
  }
  const cards = await run<Card[]>('cards', 'readonly', s => s.getAll()).catch(() => [] as Card[]);
  const items = cards.filter(c => (!resId || c.resId === resId) && (key(c.meter).includes(q) || key(c.account).includes(q)))
    .map(c => ({ id: c.id, resId: c.resId, resName: c.resName, meter: c.meter, account: c.account, title: c.title, address: c.address, zones: Math.max(1, c.zones.length) }));
  return { items: items.slice(0, 100), more: items.length > 100, source: 'cards' };
}

/** Карточка без связи: сохранённая при прошлом открытии или собранная из скачанного реестра. */
export async function cardOffline(id: number): Promise<(Card & { savedAt?: string }) | null> {
  const saved = await run<(Card & { savedAt: string }) | undefined>('cards', 'readonly', s => s.get(id)).catch(() => undefined);
  if (saved) return saved;
  for (const r of await registries()) {
    const row = r.rows.find(x => x[0] === id);
    if (!row) continue;
    const [, meter, account, title, address, cells] = row;
    const zones = meter ? r.rows.filter(x => x[1] === meter && x[2] === account).map(x => cellsOf(r.labels, x[5])) : [];
    return { id, resId: r.resId, resName: r.resName, meter, account, title, address, cells: cellsOf(r.labels, cells), zones: zones.length > 1 ? zones : [], visits: [], savedAt: r.savedAt };
  }
  return null;
}
