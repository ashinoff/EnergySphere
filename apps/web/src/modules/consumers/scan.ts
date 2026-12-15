// Сканер листа ПСУ (как Microsoft Lens / Adobe Scan): найти лист на снимке, выпрямить
// перспективу, обрезать по краю бумаги, почистить фон. Чистые функции над RGBA-пикселями —
// работают в Web Worker телефона (scan.worker.ts) и в тестах (Node). Без OpenCV.js: тот же
// путь (края → прямые Хафа → четырёхугольник → перспектива), но ~10 КБ вместо 8 МБ WASM
// и без 'wasm-unsafe-eval' в CSP.
//
// Поиск листа — на уменьшенной копии (DETECT px). Лист отличаем от линий таблиц и строк
// текста «ступенькой»: по обе стороны края бумаги цвет разный, а у линии на бумаге — одинаковый.
// Поэтому работает и на светлом столе: хватает разницы оттенка, не только яркости.

export interface Pt { x: number; y: number }
/** Углы листа: верхний левый, верхний правый, нижний правый, нижний левый. */
export type Quad = [Pt, Pt, Pt, Pt];
export interface Pixels { width: number; height: number; data: Uint8ClampedArray }
export type Mode = 'color' | 'bw';
export interface Detected { quad: Quad; score: number; reliable: boolean }

const DETECT = 480;       // сторона копии для поиска листа
const RELIABLE = 0.6;     // ниже — границы ненадёжны, углы ставит монтёр
const GUESS = 0.4;        // ниже — даже как подсказку углы не предлагаем
const MIN_AREA = 0.12;    // лист не меньше этой доли кадра
export const OUT_LONG = 2600; // длинная сторона готовой страницы (как лист ПСУ в shrink.ts)
const A4 = Math.SQRT2;

// ── Геометрия ────────────────────────────────────────────────────────
const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

export function quadArea(q: Quad) {
  let s = 0;
  for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; s += a.x * b.y - b.x * a.y; }
  return Math.abs(s) / 2;
}

/** Четыре точки в любом порядке → по часовой от верхнего левого (y вниз). */
export function orderQuad(pts: Pt[]): Quad {
  const c = { x: pts.reduce((s, p) => s + p.x, 0) / 4, y: pts.reduce((s, p) => s + p.y, 0) / 4 };
  const byAngle = [...pts].sort((a, b) => Math.atan2(a.y - c.y, a.x - c.x) - Math.atan2(b.y - c.y, b.x - c.x));
  // atan2 по возрастанию при y вниз — это по часовой; первым ставим ближний к верхнему левому углу
  let first = 0;
  byAngle.forEach((p, i) => { if (p.x + p.y < byAngle[first].x + byAngle[first].y) first = i; });
  return [0, 1, 2, 3].map(i => byAngle[(first + i) % 4]) as Quad;
}

export function isConvex(q: Quad) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const z = cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4]);
    if (Math.abs(z) < 1e-9) return false;
    if (sign && Math.sign(z) !== sign) return false;
    sign = Math.sign(z);
  }
  return true;
}

/** Похоже ли на лист: выпуклый, не крошечный, углы не уже 45° (сильнее под углом не снимают). */
export function plausible(q: Quad, w: number, h: number, minArea = MIN_AREA) {
  if (!isConvex(q) || quadArea(q) < minArea * w * h) return false;
  for (let i = 0; i < 4; i++) {
    const p = q[i], a = q[(i + 3) % 4], b = q[(i + 1) % 4];
    const cos = ((a.x - p.x) * (b.x - p.x) + (a.y - p.y) * (b.y - p.y)) / (dist(a, p) * dist(b, p));
    if (Math.abs(cos) > Math.cos(Math.PI / 4)) return false;
  }
  return true;
}

export const fullQuad = (w: number, h: number): Quad => [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];

/** Повернуть страницу на 90° по часовой — тот же лист, углы сдвигаются по кругу. */
export const rotateQuad = (q: Quad): Quad => [q[3], q[0], q[1], q[2]];

// ── Перспектива ──────────────────────────────────────────────────────
// Матрица 3×3 (по строкам), переводит единичный квадрат (u, v) в четырёхугольник (Heckbert).
export type H = number[];
export function squareToQuad(q: Quad): H {
  const [p0, p1, p2, p3] = q;
  const sx = p0.x - p1.x + p2.x - p3.x, sy = p0.y - p1.y + p2.y - p3.y;
  if (Math.abs(sx) < 1e-9 && Math.abs(sy) < 1e-9) {
    return [p1.x - p0.x, p3.x - p0.x, p0.x, p1.y - p0.y, p3.y - p0.y, p0.y, 0, 0, 1];
  }
  const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, dy1 = p1.y - p2.y, dy2 = p3.y - p2.y;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / den, h = (dx1 * sy - sx * dy1) / den;
  return [p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x, p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y, g, h, 1];
}
export function applyH(m: H, x: number, y: number): Pt {
  const z = m[6] * x + m[7] * y + m[8];
  return { x: (m[0] * x + m[1] * y + m[2]) / z, y: (m[3] * x + m[4] * y + m[5]) / z };
}
export function invertH(m: H): H {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map(v => v / det);
}

/**
 * Пропорции листа (ширина / высота) по его снимку под углом. Метод Zhang & He
 * («Whiteboard scanning»): из четырёх углов восстанавливается фокусное расстояние,
 * а с ним — настоящее соотношение сторон. Центр снимка — главная точка камеры.
 */
export function aspectRatio(q: Quad, w: number, h: number): number {
  const [tl, tr, br, bl] = q;
  const v = (p: Pt) => [p.x - w / 2, p.y - h / 2, 1];
  const m1 = v(tl), m2 = v(tr), m3 = v(bl), m4 = v(br);
  const cr = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k2 = dot(cr(m1, m4), m3) / dot(cr(m2, m4), m3);
  const k3 = dot(cr(m1, m4), m2) / dot(cr(m3, m4), m2);
  const n2 = m2.map((x, i) => k2 * x - m1[i]), n3 = m3.map((x, i) => k3 * x - m1[i]);
  const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
  const measured = (dist(tl, tr) + dist(bl, br)) / (dist(tl, bl) + dist(tr, br));
  let r: number;
  // Почти фронтально (или вырожденно) фокус не определить — хватает простых длин
  if (!(f2 > 0) || !Number.isFinite(f2) || Math.abs(n2[2] * n3[2]) < 1e-12) r = Math.sqrt((n2[0] ** 2 + n2[1] ** 2) / (n3[0] ** 2 + n3[1] ** 2));
  else r = Math.sqrt((n2[0] ** 2 / f2 + n2[1] ** 2 / f2 + n2[2] ** 2) / (n3[0] ** 2 / f2 + n3[1] ** 2 / f2 + n3[2] ** 2));
  // Оценка шумит при неточных углах — не уходим далеко от измеренного на снимке
  if (!Number.isFinite(r) || r <= 0 || r / measured > 1.6 || measured / r > 1.6) r = measured;
  return r;
}

/** Размер готовой страницы: пропорции листа (близкие к A4 — ровно A4), не больше OUT_LONG. */
export function pageSize(q: Quad, w: number, h: number, maxLong = OUT_LONG) {
  let r = aspectRatio(q, w, h);
  if (Math.abs(r / (1 / A4) - 1) < 0.06) r = 1 / A4;
  else if (Math.abs(r / A4 - 1) < 0.06) r = A4;
  const mw = (dist(q[0], q[1]) + dist(q[3], q[2])) / 2, mh = (dist(q[0], q[3]) + dist(q[1], q[2])) / 2;
  // площадь страницы — как у листа на снимке (без увеличения сверх снятого)
  let pw = Math.sqrt(mw * mh * r), ph = pw / r;
  const k = Math.min(1, maxLong / Math.max(pw, ph));
  pw *= k; ph *= k;
  return { width: Math.max(1, Math.round(pw)), height: Math.max(1, Math.round(ph)) };
}

/**
 * Выпрямить лист: каждую точку готовой страницы берём из снимка (билинейно).
 * inset — срезать по краю долю стороны, чтобы не осталось полоски стола.
 */
export function warp(src: Pixels, q: Quad, width: number, height: number, inset = 0.004): Pixels {
  const m = squareToQuad(q);
  const out = new Uint8ClampedArray(width * height * 4);
  const { data, width: sw, height: sh } = src;
  const span = 1 - 2 * inset;
  for (let j = 0; j < height; j++) {
    const v = inset + ((j + 0.5) / height) * span;
    for (let i = 0; i < width; i++) {
      const u = inset + ((i + 0.5) / width) * span;
      const z = m[6] * u + m[7] * v + m[8];
      let x = (m[0] * u + m[1] * v + m[2]) / z - 0.5, y = (m[3] * u + m[4] * v + m[5]) / z - 0.5;
      x = x < 0 ? 0 : x > sw - 1 ? sw - 1 : x;
      y = y < 0 ? 0 : y > sh - 1 ? sh - 1 : y;
      const x0 = x | 0, y0 = y | 0, x1 = Math.min(x0 + 1, sw - 1), y1 = Math.min(y0 + 1, sh - 1);
      const fx = x - x0, fy = y - y0;
      const a = (y0 * sw + x0) * 4, b = (y0 * sw + x1) * 4, c = (y1 * sw + x0) * 4, d = (y1 * sw + x1) * 4;
      const o = (j * width + i) * 4;
      for (let k = 0; k < 3; k++) {
        const top = data[a + k] + (data[b + k] - data[a + k]) * fx;
        const bot = data[c + k] + (data[d + k] - data[c + k]) * fx;
        out[o + k] = top + (bot - top) * fy;
      }
      out[o + 3] = 255;
    }
  }
  return { width, height, data: out };
}

// ── Поиск листа ──────────────────────────────────────────────────────
interface Plane { w: number; h: number; ch: [Float32Array, Float32Array, Float32Array] }

/** Уменьшение усреднением по площади (без «лесенки»). */
function shrinkPlane(src: Pixels, maxSide: number): { plane: Plane; k: number } {
  const k = Math.min(1, maxSide / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * k)), h = Math.max(1, Math.round(src.height * k));
  const ch: Plane['ch'] = [new Float32Array(w * h), new Float32Array(w * h), new Float32Array(w * h)];
  const sx = src.width / w, sy = src.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0, o = (yy * src.width + x0) * 4; xx < x1; xx++, o += 4) { r += src.data[o]; g += src.data[o + 1]; b += src.data[o + 2]; n++; }
      }
      const i = y * w + x;
      ch[0][i] = r / n; ch[1][i] = g / n; ch[2][i] = b / n;
    }
  }
  return { plane: { w, h, ch }, k: w / src.width };
}

function blur(p: Plane) {
  const { w, h } = p, tmp = new Float32Array(w * h);
  const K = [1, 4, 6, 4, 1];
  for (const c of p.ch) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0; for (let t = -2; t <= 2; t++) s += K[t + 2] * c[y * w + Math.min(w - 1, Math.max(0, x + t))];
      tmp[y * w + x] = s / 16;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0; for (let t = -2; t <= 2; t++) s += K[t + 2] * tmp[Math.min(h - 1, Math.max(0, y + t)) * w + x];
      c[y * w + x] = s / 16;
    }
  }
}

/** Края (как Canny): градиент по самому контрастному из R, G, B, утончение до линии, порог. */
function edges(p: Plane) {
  const { w, h } = p, n = w * h;
  const mag = new Float32Array(n), dir = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    let best = -1, bx = 0, by = 0;
    for (const c of p.ch) {
      const gx = c[i - w + 1] + 2 * c[i + 1] + c[i + w + 1] - c[i - w - 1] - 2 * c[i - 1] - c[i + w - 1];
      const gy = c[i + w - 1] + 2 * c[i + w] + c[i + w + 1] - c[i - w - 1] - 2 * c[i - w] - c[i - w + 1];
      const m = gx * gx + gy * gy;
      if (m > best) { best = m; bx = gx; by = gy; }
    }
    mag[i] = Math.sqrt(best); dir[i] = Math.atan2(by, bx);
  }
  const thin = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, m = mag[i];
    if (m < 4) continue;
    let a = dir[i]; if (a < 0) a += Math.PI;
    const s = a < Math.PI / 8 || a >= 7 * Math.PI / 8 ? 1 : a < 3 * Math.PI / 8 ? w + 1 : a < 5 * Math.PI / 8 ? w : w - 1;
    if (m >= mag[i + s] && m >= mag[i - s]) thin[i] = m;
  }
  const vals: number[] = [];
  for (let i = 0; i < n; i += 3) if (thin[i] > 0) vals.push(thin[i]);
  vals.sort((a, b) => a - b);
  const q = (f: number) => vals.length ? vals[Math.min(vals.length - 1, Math.floor(vals.length * f))] : 1e9;
  // Порог мягкий: текст листа даёт много сильных краёв, и строгий порог по ним
  // выбрасывал бы сам край бумаги на светлом столе. Лишнее отсеют прямые и «ступенька».
  const lo = Math.max(8, Math.min(q(0.35), 24));
  // «Чернила»: только резкие края (текст, линии бланка), без зерна стола и защитной сетки
  const inkLevel = Math.max(48, 2.5 * lo);
  const edge = new Uint8Array(n), ink = new Uint8Array(n);
  for (let i = 0; i < n; i++) { if (thin[i] >= lo) edge[i] = 1; if (thin[i] >= inkLevel) ink[i] = 1; }
  return { edge, ink, dir };
}

interface Line { t: number; r: number; votes: number; cos: number; sin: number; frame?: true }

/** Прямые Хафа. Точка голосует только за углы около своего градиента — меньше шума от текста. */
function houghLines(edge: Uint8Array, dir: Float32Array, w: number, h: number): Line[] {
  const T = 180, diag = Math.ceil(Math.hypot(w, h)), R = 2 * diag + 1;
  const acc = new Int32Array(T * R);
  const cos = Array.from({ length: T }, (_, t) => Math.cos((t * Math.PI) / T));
  const sin = Array.from({ length: T }, (_, t) => Math.sin((t * Math.PI) / T));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!edge[i]) continue;
    let a = dir[i]; if (a < 0) a += Math.PI;
    const c = Math.round((a * T) / Math.PI);
    for (let d = -8; d <= 8; d++) {
      const t = (c + d + T) % T; // угол за 180° — та же прямая с другим знаком ρ, он и посчитается
      acc[t * R + Math.round(x * cos[t] + y * sin[t]) + diag]++;
    }
  }
  const min = Math.max(12, 0.1 * Math.min(w, h));
  const peaks: Line[] = [];
  for (let t = 0; t < T; t++) for (let r = 0; r < R; r++) {
    const v = acc[t * R + r];
    if (v < min) continue;
    let top = true;
    for (let dt = -2; dt <= 2 && top; dt++) for (let dr = -3; dr <= 3; dr++) {
      const tt = t + dt, rr = r + dr;
      if ((dt || dr) && tt >= 0 && tt < T && rr >= 0 && rr < R && acc[tt * R + rr] > v) { top = false; break; }
    }
    if (top) peaks.push({ t, r: r - diag, votes: v, cos: cos[t], sin: sin[t] });
  }
  peaks.sort((a, b) => b.votes - a.votes);
  const lines: Line[] = [];
  for (const p of peaks) {
    if (lines.some(l => {
      const dt = Math.min(Math.abs(l.t - p.t), T - Math.abs(l.t - p.t));
      const dr = Math.abs(l.t - p.t) > T / 2 ? Math.abs(l.r + p.r) : Math.abs(l.r - p.r);
      return dt < 6 && dr < 10;
    })) continue;
    lines.push(p);
    if (lines.length >= 60) break;
  }
  return lines;
}

function meet(a: Line, b: Line): Pt | null {
  const det = a.cos * b.sin - a.sin * b.cos;
  if (Math.abs(det) < 1e-6) return null;
  return { x: (a.r * b.sin - b.r * a.sin) / det, y: (a.cos * b.r - b.cos * a.r) / det };
}

/** Сторона-кандидат: что видно вдоль прямой между двумя другими. */
interface Side {
  along: number;          // доля точек с краем поперёк стороны
  step: number;           // доля кусков со «ступенькой» цвета поперёк стороны
  busy: [number, number]; // насколько исписана полоса рядом со стороной: слева / справа от a → b
}
const BORDER = 0.5; // край кадра как сторона листа: лист не влез в кадр — не хорошо и не плохо

/**
 * Насколько сторона похожа на край листа:
 *  — вдоль неё идут края с градиентом поперёк стороны;
 *  — поперёк — «ступенька» цвета (бумага / стол), меряем кусками по несколько точек,
 *    чтобы шум и зерно стола усреднились; яркость не сравниваем: стол бывает и светлее
 *    края листа, а бумага — того же оттенка, что светлое дерево;
 *  — со стороны листа у края — чистое поле бумаги. У строки текста или линии таблицы
 *    текст с обеих сторон, и это главный признак, что сторона внутри листа.
 */
function measureSide(a: Pt, b: Pt, p: Plane, edge: Uint8Array, ink: Uint8Array, dir: Float32Array): Side | null {
  const { w, h, ch } = p;
  const len = dist(a, b), steps = Math.max(8, Math.floor(len / 2));
  const nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len; // поперёк стороны, «левая» сторона
  let normal = Math.atan2(ny, nx); if (normal < 0) normal += Math.PI;
  const D = 3, CHUNK = 6, STRIP = 9; // полоса поля: до 2 % стороны снимка
  const around = [0, -1, 1, -w, w, -w - 1, -w + 1, w - 1, w + 1];
  let hit = 0, n = 0, chunks = 0, stepped = 0, cn = 0, strip = 0, busyL = 0, busyR = 0;
  const inner = [0, 0, 0], outer = [0, 0, 0];
  const at = (x: number, y: number) => {
    const xi = Math.round(x), yi = Math.round(y);
    return xi < 0 || yi < 0 || xi >= w || yi >= h ? -1 : yi * w + xi;
  };
  for (let s = 0; s <= steps; s++) {
    const f = 0.06 + (0.88 * s) / steps;
    const x = a.x + (b.x - a.x) * f, y = a.y + (b.y - a.y) * f;
    const xi = Math.round(x), yi = Math.round(y);
    if (xi < 1 || yi < 1 || xi >= w - 1 || yi >= h - 1) continue;
    n++;
    for (const d of around) {
      const j = yi * w + xi + d;
      if (!edge[j]) continue;
      let g = dir[j]; if (g < 0) g += Math.PI;
      const da = Math.abs(g - normal);
      if (Math.min(da, Math.PI - da) < 0.35) { hit++; break; }
    }
    // есть ли «чернила» в полосе поперёк стороны (строки текста параллельны стороне —
    // их тонкие края ловим только сплошным проходом, а не отдельными точками)
    strip++;
    let l = 0, r = 0;
    for (let o = 2; o <= STRIP && !(l && r); o++) {
      const li = at(x + nx * o, y + ny * o), ri = at(x - nx * o, y - ny * o);
      if (li >= 0 && ink[li]) l = 1;
      if (ri >= 0 && ink[ri]) r = 1;
    }
    busyL += l; busyR += r;
    const ii = at(x + nx * D, y + ny * D), oo = at(x - nx * D, y - ny * D);
    if (ii < 0 || oo < 0) continue;
    for (let c = 0; c < 3; c++) { inner[c] += ch[c][ii]; outer[c] += ch[c][oo]; }
    if (++cn === CHUNK) {
      chunks++;
      if (Math.abs(inner[0] - outer[0]) + Math.abs(inner[1] - outer[1]) + Math.abs(inner[2] - outer[2]) > 18 * CHUNK) stepped++;
      inner.fill(0); outer.fill(0); cn = 0;
    }
  }
  if (n < steps * 0.5) return null; // сторона почти вся за кадром
  const along = hit / n;
  // доля точек с «чернилами» рядом → «исписанность»: чистое поле ≈ 0, текст — от 0,4
  const busy = (k: number) => Math.min(1, Math.max(0, (k / Math.max(1, strip) - 0.1) / 0.3));
  return { along, step: chunks ? stepped / chunks : along, busy: [busy(busyL), busy(busyR)] };
}

/**
 * Доля бумаги внутри четырёхугольника: светлые почти бесцветные точки (белая или
 * сероватая в тени бумага). Текст и печати её немного снижают, а дерево, ткань,
 * асфальт или капот — сильно. Светлота — относительно самого светлого на снимке.
 */
function paperness(q: Quad, p: Plane): number {
  const { w, ch } = p, m = squareToQuad(q);
  let top = 0;
  for (let i = 0; i < ch[0].length; i += 7) top = Math.max(top, 0.299 * ch[0][i] + 0.587 * ch[1][i] + 0.114 * ch[2][i]);
  let paper = 0, n = 0;
  for (let a = 0; a < 12; a++) for (let b = 0; b < 12; b++) {
    const pt = applyH(m, 0.08 + (0.84 * a) / 11, 0.08 + (0.84 * b) / 11);
    const i = Math.round(pt.y) * w + Math.round(pt.x);
    if (!(i >= 0 && i < ch[0].length)) continue;
    const r = ch[0][i], g = ch[1][i], bl = ch[2][i];
    n++;
    if (Math.max(r, g, bl) - Math.min(r, g, bl) < 30 && 0.299 * r + 0.587 * g + 0.114 * bl > 0.55 * top) paper++;
  }
  return n ? paper / n : 0;
}

/**
 * Найти лист на снимке. Не нашли уверенно — reliable: false, углы по краям кадра.
 * Лист, не влезший в кадр, обрезается краем кадра — внутрь текста не режем.
 */
export function detectPage(src: Pixels): Detected {
  const { plane, k } = shrinkPlane(src, DETECT);
  blur(plane);
  const { w, h } = plane;
  const { edge, ink, dir } = edges(plane);
  const lines = houghLines(edge, dir, w, h);
  const frame = (t: number, r: number): Line => ({ t, r, votes: 0, cos: Math.cos((t * Math.PI) / 180), sin: Math.sin((t * Math.PI) / 180), frame: true });
  // почти горизонтальные и почти вертикальные прямые + края кадра
  const across = [...lines.filter(l => l.t >= 45 && l.t < 135).slice(0, 24), frame(90, 0), frame(90, h)];
  const down = [...lines.filter(l => l.t < 45 || l.t >= 135).slice(0, 24), frame(0, 0), frame(0, w)];
  const margin = 0.03 * Math.max(w, h);
  const inside = (p: Pt | null): p is Pt => !!p && p.x >= -margin && p.y >= -margin && p.x <= w + margin && p.y <= h + margin;
  const clamp = (p: Pt) => ({ x: Math.min(w, Math.max(0, p.x)), y: Math.min(h, Math.max(0, p.y)) });
  // Пересечения и замеры сторон — один раз: сторона = прямая между двумя другими
  const at = across.map(a => down.map(d => meet(a, d)));
  const sides = new Map<string, Side | null>();
  const value = (key: string, line: Line, p1: Pt, p2: Pt, centre: Pt) => {
    if (line.frame) return BORDER;
    if (!sides.has(key)) sides.set(key, measureSide(clamp(p1), clamp(p2), plane, edge, ink, dir));
    const side = sides.get(key);
    if (!side) return -1;
    const busy = side.busy[cross(p1, p2, centre) > 0 ? 0 : 1]; // лист слева или справа от p1 → p2
    return (0.5 * side.along + 0.5 * side.step) * (1 - busy);
  };
  const found: { quad: Quad; score: number }[] = [];
  for (let i = 0; i < across.length; i++) for (let j = i + 1; j < across.length; j++) {
    for (let m = 0; m < down.length; m++) for (let n = m + 1; n < down.length; n++) {
      const a = at[i][m], b = at[i][n], c = at[j][n], d = at[j][m];
      if (!inside(a) || !inside(b) || !inside(c) || !inside(d)) continue;
      const q = orderQuad([a, b, c, d].map(clamp));
      if (!plausible(q, w, h)) continue;
      const centre = { x: (a.x + b.x + c.x + d.x) / 4, y: (a.y + b.y + c.y + d.y) / 4 };
      const s = [value(`a${i}:${m}:${n}`, across[i], a, b, centre), value(`a${j}:${m}:${n}`, across[j], d, c, centre),
        value(`d${m}:${i}:${j}`, down[m], a, d, centre), value(`d${n}:${i}:${j}`, down[n], b, c, centre)];
      if (s.some(v => v < 0)) continue;
      const fit = 0.7 * ((s[0] + s[1] + s[2] + s[3]) / 4) + 0.3 * Math.min(...s);
      // при равной уверенности — больший: рамка таблицы внутри листа не должна победить сам лист
      const score = fit * (0.75 + 0.25 * Math.sqrt(quadArea(q) / (w * h)));
      if (score >= GUESS * 0.8) found.push({ quad: q, score });
    }
  }
  // Лучшие по краям — ещё и по содержимому: внутри листа должна быть бумага
  found.sort((x, y) => y.score - x.score);
  let best: { quad: Quad; score: number } | null = null;
  for (const c of found.slice(0, 40)) {
    const score = c.score * (0.75 + 0.25 * paperness(c.quad, plane));
    if (!best || score > best.score) best = { quad: c.quad, score };
  }
  // Совсем непохоже на лист — углы по краям кадра; похоже, но неуверенно — подсказка монтёру
  if (!best || best.score < GUESS) return { quad: fullQuad(src.width, src.height), score: best?.score ?? 0, reliable: false };
  const quad = best.quad.map(p => ({ x: Math.min(src.width, Math.max(0, p.x / k)), y: Math.min(src.height, Math.max(0, p.y / k)) })) as Quad;
  return { quad, score: best.score, reliable: best.score >= RELIABLE };
}

// ── Обработка страницы ───────────────────────────────────────────────
/**
 * Цветной: баланс белого и тени по фону бумаги (каждый канал — к белому), мягкий контраст;
 * печати, подписи и цветные схемы остаются цветными.
 * Чёрно-белый: то же, затем яркость → белая бумага, чёрный текст; полутона сохраняются,
 * чтобы синяя печать и тонкий текст не пропали.
 */
export function enhance(px: Pixels, mode: Mode): Pixels {
  const { width: w, height: h, data } = px;
  // Фон бумаги — по крупным клеткам: средний цвет, затем самая светлая клетка рядом (текст
  // и печати темнее бумаги и так уходят), затем сглаживание.
  const B = Math.max(8, Math.round(Math.max(w, h) / 48));
  const gw = Math.ceil(w / B), gh = Math.ceil(h / B), gn = gw * gh;
  const sum = [new Float32Array(gn), new Float32Array(gn), new Float32Array(gn)], cnt = new Float32Array(gn);
  for (let y = 0; y < h; y++) {
    const gy = (y / B) | 0;
    for (let x = 0, o = y * w * 4; x < w; x++, o += 4) {
      const g = gy * gw + ((x / B) | 0);
      sum[0][g] += data[o]; sum[1][g] += data[o + 1]; sum[2][g] += data[o + 2]; cnt[g]++;
    }
  }
  for (let g = 0; g < gn; g++) for (const c of sum) c[g] /= cnt[g];
  const bg = [new Float32Array(gn), new Float32Array(gn), new Float32Array(gn)];
  const lum = (g: number) => 0.299 * sum[0][g] + 0.587 * sum[1][g] + 0.114 * sum[2][g];
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let top = y * gw + x;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy >= 0 && xx >= 0 && yy < gh && xx < gw && lum(yy * gw + xx) > lum(top)) top = yy * gw + xx;
    }
    for (let c = 0; c < 3; c++) bg[c][y * gw + x] = sum[c][top];
  }
  const tmp = new Float32Array(gn);
  for (const c of bg) for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      let s = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy >= 0 && xx >= 0 && yy < gh && xx < gw) { s += c[yy * gw + xx]; n++; }
      }
      tmp[y * gw + x] = s / n;
    }
    c.set(tmp);
  }
  // Очень тёмный «фон» (заливка схемы, сплошная печать) не вытягиваем в белое
  let paper = 0;
  for (let g = 0; g < gn; g++) paper = Math.max(paper, 0.299 * bg[0][g] + 0.587 * bg[1][g] + 0.114 * bg[2][g]);
  const floor = paper * 0.45;

  const out = new Uint8ClampedArray(data.length);
  const curve = mode === 'color'
    ? (t: number) => Math.pow(Math.min(1, Math.max(0, (t - 0.05) / 0.89)), 1.12)
    : (t: number) => (t >= 0.86 ? 1 : Math.pow(Math.max(0, (t - 0.3) / 0.56), 1.5));
  const lut = new Uint8ClampedArray(512);
  for (let i = 0; i < 512; i++) lut[i] = Math.round(255 * curve(i / 255 / 1.0));
  const gain = [0, 0, 0];
  for (let y = 0; y < h; y++) {
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / B - 0.5)), y0 = fy | 0, y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0, o = y * w * 4; x < w; x++, o += 4) {
      const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / B - 0.5)), x0 = fx | 0, x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0;
      for (let c = 0; c < 3; c++) {
        const p = bg[c];
        const top = p[y0 * gw + x0] + (p[y0 * gw + x1] - p[y0 * gw + x0]) * tx;
        const bot = p[y1 * gw + x0] + (p[y1 * gw + x1] - p[y1 * gw + x0]) * tx;
        gain[c] = Math.min(2.6, Math.max(0.8, 250 / Math.max(floor, top + (bot - top) * ty, 1)));
      }
      const r = Math.min(511, data[o] * gain[0]), g = Math.min(511, data[o + 1] * gain[1]), b = Math.min(511, data[o + 2] * gain[2]);
      if (mode === 'color') { out[o] = lut[r | 0]; out[o + 1] = lut[g | 0]; out[o + 2] = lut[b | 0]; }
      else { const l = lut[Math.min(511, (0.299 * r + 0.587 * g + 0.114 * b) | 0)]; out[o] = out[o + 1] = out[o + 2] = l; }
      out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

/** Весь путь для одного листа: перспектива → обработка. */
export function renderPage(src: Pixels, q: Quad, mode: Mode, maxLong = OUT_LONG): Pixels {
  const size = pageSize(q, src.width, src.height, maxLong);
  return enhance(warp(src, q, size.width, size.height), mode);
}
