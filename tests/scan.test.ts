// Модуль 02, сканер ПСУ (apps/web/src/modules/consumers/scan.ts): поиск листа на снимке,
// геометрия углов, перспектива, обработка цвет / ч-б. Снимки синтетические: лист под
// углом через настоящую перспективу, на тёмном и на светлом столе, с текстом, таблицей,
// тенью и синей печатью.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jpeg from 'jpeg-js';
import { PDFDocument } from 'pdf-lib';
import {
  applyH, aspectRatio, detectPage, enhance, invertH, isConvex, orderQuad, pageSize, plausible, quadArea,
  renderPage, rotateQuad, squareToQuad, warp, type Pixels, type Pt, type Quad,
} from '../apps/web/src/modules/consumers/scan.js';
import { psuPdf } from '../apps/api/src/modules/consumers/files.js';

type RGB = [number, number, number];
let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

interface Scene {
  w: number; h: number; quad: Quad | null;
  table: (x: number, y: number) => RGB;
  paper?: RGB; text?: boolean; grid?: boolean; stamp?: boolean; shadow?: boolean; noise?: number;
}
const INK: RGB = [35, 35, 40], BLUE: RGB = [50, 70, 175];

// Что нарисовано на листе в точке (u, v) единичного квадрата
function onPaper(u: number, v: number, s: Scene): RGB {
  if (s.stamp) { const d = Math.hypot(u - 0.7, (v - 0.82) * 1.41); if (d > 0.08 && d < 0.095) return BLUE; }
  if (s.grid && ([0.2, 0.8].some(a => Math.abs(u - a) < 0.003) || [0.3, 0.6].some(a => Math.abs(v - a) < 0.002)) && u > 0.18 && u < 0.82 && v > 0.28 && v < 0.62) return INK;
  // строки текста как в печати: шаг 1/50 листа (6 мм на A4), буквы в половину шага,
  // «слова» разной длины, пробелы в соседних строках не совпадают
  if (s.text && u > 0.12 && u < 0.88 && v > 0.1 && v < 0.9 && Math.floor(v * 100) % 2 === 0) {
    const row = Math.floor(v * 50), cell = Math.floor(u * 90);
    if (((row * 7919 + cell * 104729) ^ (row * 31)) % 5 !== 0) return INK;
  }
  return s.paper ?? [246, 245, 240];
}

function scene(s: Scene): Pixels {
  const data = new Uint8ClampedArray(s.w * s.h * 4);
  const inv = s.quad ? invertH(squareToQuad(s.quad)) : null;
  for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) {
    let c: RGB = s.table(x, y);
    if (inv) { const p = applyH(inv, x + 0.5, y + 0.5); if (p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) c = onPaper(p.x, p.y, s); }
    const light = s.shadow ? 0.62 + 0.38 * (x / s.w) : 1;
    const o = (y * s.w + x) * 4;
    for (let k = 0; k < 3; k++) data[o + k] = c[k] * light + (rnd() - 0.5) * (s.noise ?? 8);
    data[o + 3] = 255;
  }
  return { width: s.w, height: s.h, data };
}

const dark = (): RGB => [62, 52, 46];
const wood = (x: number, y: number): RGB => { const t = 12 * Math.sin(x / 23 + Math.sin(y / 70) * 3); return [200 + t, 186 + t, 160 + t]; };
const ANGLED: Quad = [{ x: 260, y: 240 }, { x: 950, y: 310 }, { x: 1030, y: 1390 }, { x: 170, y: 1320 }];

function near(found: Quad, want: Quad, tol: number) {
  found.forEach((p, i) => assert.ok(Math.hypot(p.x - want[i].x, p.y - want[i].y) < tol,
    `угол ${i}: найден (${p.x.toFixed(0)}, ${p.y.toFixed(0)}), ожидался (${want[i].x}, ${want[i].y})`));
}
const px = (img: Pixels, x: number, y: number): RGB => { const o = (Math.round(y) * img.width + Math.round(x)) * 4; return [img.data[o], img.data[o + 1], img.data[o + 2]]; };

test('углы: порядок по часовой от верхнего левого, выпуклость, правдоподобие', () => {
  const q = orderQuad([ANGLED[2], ANGLED[0], ANGLED[3], ANGLED[1]]);
  assert.deepEqual(q, ANGLED);
  assert.ok(isConvex(q));
  assert.ok(plausible(q, 1200, 1600));
  // «бабочка» (перекрещенные углы) — не лист
  assert.equal(isConvex([ANGLED[0], ANGLED[2], ANGLED[1], ANGLED[3]]), false);
  // слишком маленький и слишком острый — не лист
  assert.equal(plausible([{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }, { x: 0, y: 50 }], 1200, 1600), false);
  assert.equal(plausible([{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1300, y: 100 }, { x: 300, y: 100 }], 1200, 1600, 0), false);
  assert.deepEqual(rotateQuad(ANGLED), [ANGLED[3], ANGLED[0], ANGLED[1], ANGLED[2]]);
});

test('перспектива: квадрат ↔ четырёхугольник туда и обратно', () => {
  const m = squareToQuad(ANGLED), inv = invertH(m);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], i) => {
    const p = applyH(m, u, v);
    assert.ok(Math.hypot(p.x - ANGLED[i].x, p.y - ANGLED[i].y) < 1e-6);
  });
  const back = applyH(inv, 600, 800);
  const again = applyH(m, back.x, back.y);
  assert.ok(Math.hypot(again.x - 600, again.y - 800) < 1e-6);
});

test('пропорции листа под углом восстанавливаются (A4 — ровно A4)', () => {
  // Лист 210×297 мм, камера с фокусом 1400 px, наклон 35° и поворот 12°
  const f = 1400, w = 1500, h = 2000, a = 35 * Math.PI / 180, b = 12 * Math.PI / 180;
  const project = (X: number, Y: number): Pt => {
    const x1 = X * Math.cos(b) - Y * Math.sin(b), y1 = X * Math.sin(b) + Y * Math.cos(b);
    const y2 = y1 * Math.cos(a), z2 = 600 + y1 * Math.sin(a);
    return { x: w / 2 + (f * x1) / z2, y: h / 2 + (f * y2) / z2 };
  };
  const q: Quad = [project(-105, -148.5), project(105, -148.5), project(105, 148.5), project(-105, 148.5)];
  const r = aspectRatio(q, w, h);
  assert.ok(Math.abs(r - 210 / 297) < 0.02, `пропорция ${r}`);
  const size = pageSize(q, w, h);
  assert.ok(Math.abs(size.width / size.height - 1 / Math.SQRT2) < 0.003, `${size.width}×${size.height}`);
  assert.ok(Math.max(size.width, size.height) <= 2600);
});

test('лист под углом на тёмном столе — углы находятся', () => {
  const img = scene({ w: 1200, h: 1600, quad: ANGLED, table: dark, text: true });
  const found = detectPage(img);
  assert.ok(found.reliable, `уверенность ${found.score}`);
  near(found.quad, ANGLED, 20);
});

test('белый лист на светлом деревянном столе — углы находятся', () => {
  const img = scene({ w: 1200, h: 1600, quad: ANGLED, table: wood, text: true });
  const found = detectPage(img);
  assert.ok(found.reliable, `уверенность ${found.score}`);
  near(found.quad, ANGLED, 20);
});

test('почти белый лист на почти белом столе', () => {
  const img = scene({ w: 1200, h: 1600, quad: ANGLED, table: () => [226, 224, 218], paper: [248, 248, 246], text: true, noise: 4 });
  const found = detectPage(img);
  assert.ok(found.reliable, `уверенность ${found.score}`);
  near(found.quad, ANGLED, 20);
});

test('таблица внутри листа не принимается за лист; тень и печать не мешают', () => {
  const img = scene({ w: 1200, h: 1600, quad: ANGLED, table: dark, text: true, grid: true, stamp: true, shadow: true });
  const found = detectPage(img);
  assert.ok(found.reliable, `уверенность ${found.score}`);
  near(found.quad, ANGLED, 20);
});

test('листа нет или он не виден целиком — внутрь кадра не режем, углы ставит монтёр', () => {
  const frame = 900 * 1200;
  const empty = detectPage(scene({ w: 900, h: 1200, quad: null, table: dark, noise: 30 }));
  assert.equal(empty.reliable, false, `уверенность ${empty.score}`);
  assert.ok(quadArea(empty.quad) > 0.95 * frame, 'углы по краям кадра');
  // лист больше кадра: края бумаги за краем снимка, внутри — текст. Строки текста
  // не должны стать «краями листа»
  const big: Quad = [{ x: -300, y: -200 }, { x: 1300, y: -250 }, { x: 1350, y: 1500 }, { x: -250, y: 1450 }];
  const cut = detectPage(scene({ w: 900, h: 1200, quad: big, table: dark, text: true }));
  assert.ok(quadArea(cut.quad) > 0.95 * frame, `обрезано до ${(quadArea(cut.quad) / frame).toFixed(2)} кадра`);
  // лист вылез за кадр только сверху: три края находятся, четвёртый — край кадра
  const tall: Quad = [{ x: 150, y: -300 }, { x: 760, y: -280 }, { x: 800, y: 1050 }, { x: 110, y: 1020 }];
  const top = detectPage(scene({ w: 900, h: 1200, quad: tall, table: dark, text: true }));
  near(top.quad, [{ x: 150 + 40 * 300 / 1320, y: 0 }, { x: 760 + 40 * 280 / 1330, y: 0 }, tall[2], tall[3]], 20);
});

test('выпрямление: на странице только лист, без стола, пропорции A4', () => {
  // Лист в две краски (левая половина красная, правая синяя) на зелёном столе
  const q: Quad = [{ x: 200, y: 150 }, { x: 800, y: 210 }, { x: 860, y: 1050 }, { x: 140, y: 1000 }];
  const data = new Uint8ClampedArray(1000 * 1200 * 4);
  const inv = invertH(squareToQuad(q));
  for (let y = 0; y < 1200; y++) for (let x = 0; x < 1000; x++) {
    const p = applyH(inv, x + 0.5, y + 0.5), o = (y * 1000 + x) * 4;
    const c = p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 ? (p.x < 0.5 ? [220, 30, 30] : [30, 30, 220]) : [30, 200, 30];
    data.set([...c, 255], o);
  }
  const out = warp({ width: 1000, height: 1200, data }, q, 707, 1000);
  for (const [x, y] of [[3, 3], [703, 3], [703, 996], [3, 996], [350, 2], [2, 500]]) {
    const [, g] = px(out, x, y);
    assert.ok(g < 120, `в точке ${x},${y} остался стол`);
  }
  assert.ok(px(out, 170, 500)[0] > 180 && px(out, 530, 500)[2] > 180, 'половины листа на своих местах');
  const page = renderPage({ width: 1000, height: 1200, data }, q, 'color');
  assert.ok(page.width < page.height && Math.max(page.width, page.height) <= 2600);
});

test('обработка: фон бумаги белый, тень уходит, текст тёмный, печать остаётся', () => {
  // Выпрямленный лист: серая бумага с тенью слева, строки текста, синяя печать
  const s: Scene = { w: 700, h: 990, quad: null, table: () => [0, 0, 0], text: true, stamp: true };
  const data = new Uint8ClampedArray(700 * 990 * 4);
  for (let y = 0; y < 990; y++) for (let x = 0; x < 700; x++) {
    const c = onPaper(x / 700, y / 990, { ...s, paper: [196, 188, 170] }); // желтоватая бумага при лампе
    const light = 0.6 + 0.4 * (x / 700);
    data.set([c[0] * light, c[1] * light, c[2] * light, 255], (y * 700 + x) * 4);
  }
  const src: Pixels = { width: 700, height: 990, data };
  const paperAt: [number, number] = [40, 30], paperRight: [number, number] = [660, 960];
  // строка текста: v·100 ∈ [16, 17) → y ≈ 163; x — первая «буква» в ней
  let tx = 100; while (px(src, tx, 163)[0] > 100) tx++;
  const textAt: [number, number] = [tx + 1, 163];
  const stampAt: [number, number] = [700 * 0.7 + 700 * 0.087, 990 * 0.82];

  const color = enhance(src, 'color');
  for (const p of [paperAt, paperRight]) assert.ok(Math.min(...px(color, ...p)) > 235, `цвет: бумага ${px(color, ...p)}`);
  const [r, g, b] = px(color, ...paperAt);
  assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 12, 'цвет: желтизна лампы убрана');
  assert.ok(Math.max(...px(color, ...textAt)) < 90, `цвет: текст ${px(color, ...textAt)}`);
  const st = px(color, ...stampAt);
  assert.ok(st[2] > st[0] + 60, `цвет: печать синяя ${st}`);

  const bw = enhance(src, 'bw');
  for (const p of [paperAt, paperRight]) assert.equal(px(bw, ...p)[0], 255, 'ч-б: бумага белая');
  assert.ok(px(bw, ...textAt)[0] < 40, `ч-б: текст ${px(bw, ...textAt)}`);
  const sb = px(bw, ...stampAt);
  assert.ok(sb[0] < 200 && sb[0] === sb[1], `ч-б: печать видна серым ${sb}`);
});

test('PDF: страница скана — A4 по ориентации снимка, JPEG вкладывается без пересжатия', async () => {
  const page = (w: number, h: number) => Buffer.from(jpeg.encode({ width: w, height: h, data: Buffer.alloc(w * h * 4, 255) }, 85).data);
  const portrait = page(707, 1000), landscape = page(1000, 707);
  const pdf = await PDFDocument.load(await psuPdf([portrait, landscape]));
  const [a, b] = pdf.getPages().map(p => p.getSize());
  assert.ok(Math.abs(a.width - 595.28) < 1 && Math.abs(a.height - 841.89) < 1);
  assert.ok(Math.abs(b.width - 841.89) < 1 && Math.abs(b.height - 595.28) < 1);
  const bytes = await pdf.save();
  assert.ok(Buffer.from(bytes).includes(portrait.subarray(0, 600)), 'JPEG лежит в PDF как есть');
});
