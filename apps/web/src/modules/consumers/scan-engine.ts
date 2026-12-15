import { detectPage, renderPage, type Detected, type Mode, type Pixels, type Quad } from './scan.js';

// Сканер ПСУ на телефоне: открыть снимок (поворот по EXIF браузер применяет сам при
// отрисовке, HEIC открывает Safari), отдать пиксели в поток scan.worker.ts, получить
// готовую страницу и сжать её в JPEG. Без Worker (старый браузер) — то же в основном
// потоке, просто с паузой. Исходный снимок держим не больше SOURCE px по длинной
// стороне: хватает на лист 2600 px и не переполняет память телефона.

const SOURCE = 3200;
const PREVIEW = 1400;     // копия для настройки углов пальцем
export const QUALITY = 0.85; // как в shrink.ts: страница ПСУ уходит без второго сжатия

export interface Photo { pixels: Pixels; preview: Blob }

function canvas(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('Телефон не дал холст для обработки');
  return { c, ctx };
}
const release = (c: HTMLCanvasElement) => { c.width = 0; c.height = 0; }; // Safari держит память холста до этого
const jpegOf = (c: HTMLCanvasElement, q: number) => new Promise<Blob>((ok, fail) =>
  c.toBlob(b => (b ? ok(b) : fail(new Error('Не удалось сохранить страницу'))), 'image/jpeg', q));

/** Открыть снимок. Не открылся (HEIC на Android) — исключение: его приложат как есть. */
export async function openPhoto(file: File): Promise<Photo> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const side = Math.max(img.naturalWidth, img.naturalHeight);
    if (!side) throw new Error('Пустой снимок');
    const k = Math.min(1, SOURCE / side);
    const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
    const big = canvas(w, h);
    big.ctx.fillStyle = '#fff';
    big.ctx.fillRect(0, 0, w, h);
    big.ctx.drawImage(img, 0, 0, w, h);
    const pixels: Pixels = { width: w, height: h, data: big.ctx.getImageData(0, 0, w, h).data };
    const p = Math.min(1, PREVIEW / Math.max(w, h));
    const small = canvas(Math.round(w * p), Math.round(h * p));
    small.ctx.drawImage(big.c, 0, 0, small.c.width, small.c.height);
    release(big.c);
    const preview = await jpegOf(small.c, 0.8);
    release(small.c);
    return { pixels, preview };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function toJpeg(page: Pixels): Promise<Blob> {
  const { c, ctx } = canvas(page.width, page.height);
  ctx.putImageData(new ImageData(page.data as Uint8ClampedArray<ArrayBuffer>, page.width, page.height), 0, 0);
  try { return await jpegOf(c, QUALITY); } finally { release(c); }
}

export interface Engine { found: Detected; render(quad: Quad, mode: Mode): Promise<Pixels>; close(): void }

/** Загрузить снимок в сканер и сразу найти лист. */
export async function openEngine(photo: Pixels): Promise<Engine> {
  const worker = await startWorker();
  if (!worker) {
    return { found: detectPage(photo), render: async (quad, mode) => renderPage(photo, quad, mode), close: () => {} };
  }
  let seq = 0;
  const waiting = new Map<number, { ok: (v: Record<string, unknown>) => void; fail: (e: Error) => void }>();
  worker.onmessage = ({ data }) => {
    const w = waiting.get(data.id);
    if (!w) return;
    waiting.delete(data.id);
    if (data.error) w.fail(new Error(data.error)); else w.ok(data);
  };
  worker.onerror = e => { e.preventDefault(); waiting.forEach(w => w.fail(new Error('Сканер остановился — снимите лист заново'))); waiting.clear(); };
  const ask = (msg: Record<string, unknown>, transfer: Transferable[] = []) => new Promise<Record<string, unknown>>((ok, fail) => {
    const id = ++seq;
    waiting.set(id, { ok, fail });
    worker.postMessage({ ...msg, id }, transfer);
  });
  const buffer = photo.data.buffer as ArrayBuffer;
  const { found } = await ask({ type: 'load', width: photo.width, height: photo.height, buffer }, [buffer]);
  return {
    found: found as Detected,
    render: async (quad, mode) => {
      const r = await ask({ type: 'render', quad, mode });
      return { width: r.width as number, height: r.height as number, data: new Uint8ClampedArray(r.buffer as ArrayBuffer) };
    },
    close: () => worker.terminate(),
  };
}

// Поток запускаем и проверяем ответом до передачи снимка: снимок уходит в поток
// без копии, и вернуть его при сбое было бы нечем.
async function startWorker(): Promise<Worker | null> {
  if (typeof Worker === 'undefined') return null;
  try {
    const worker = new Worker(new URL('./scan.worker.ts', import.meta.url), { type: 'module' });
    const alive = await new Promise<boolean>(ok => {
      const timer = setTimeout(() => ok(false), 8000);
      worker.onmessage = () => { clearTimeout(timer); ok(true); };
      worker.onerror = () => { clearTimeout(timer); ok(false); };
      worker.postMessage({ id: 0, type: 'ping' });
    });
    if (alive) return worker;
    worker.terminate();
  } catch { /* браузер без модульных Worker */ }
  return null;
}
