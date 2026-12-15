import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Button, useToast } from '../../ui/kit.js';
import { IconCamera, IconCheck, IconCrop, IconRotate } from '../../ui/icons.js';
import { plausible, rotateQuad, type Mode, type Pt, type Quad } from './scan.js';
import { openEngine, openPhoto, toJpeg, type Engine } from './scan-engine.js';

// Лист ПСУ после съёмки, прямо в форме отметки (без модальных окон): сканер сам находит
// лист, выпрямляет и чистит; монтёр видит результат, при нужде двигает углы пальцем,
// выбирает «Цветной» / «Чёрно-белый» и жмёт «Готово». Исходный снимок живёт здесь, пока
// страница не принята: «Переснять» и «Без обрезки» всегда под рукой.

export interface Page { file: File; url: string; ready: boolean } // ready — уже сжата, shrink не нужен
type Phase = 'opening' | 'preview' | 'edit' | 'raw';

export function Scanner({ file, page, onDone, onRetake }: {
  file: File; page: number; onDone: (p: Page) => void; onRetake: () => void;
}) {
  const toast = useToast();
  const [phase, setPhase] = useState<Phase>('opening');
  const [photo, setPhoto] = useState<{ url: string; width: number; height: number } | null>(null);
  const [found, setFound] = useState<{ reliable: boolean } | null>(null);
  const [quad, setQuad] = useState<Quad | null>(null);   // применённые углы
  const [draft, setDraft] = useState<Quad | null>(null); // углы, которые двигает монтёр
  const [mode, setMode] = useState<Mode>('color');
  const [result, setResult] = useState<{ blob: Blob; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const engine = useRef<Engine | null>(null);
  const urls = useRef(new Set<string>());
  const handed = useRef<string | null>(null);
  const job = useRef(0);

  const keepUrl = (blob: Blob) => { const url = URL.createObjectURL(blob); urls.current.add(url); return url; };
  const dropUrl = (url?: string) => { if (url && url !== handed.current) { URL.revokeObjectURL(url); urls.current.delete(url); } };

  const render = async (q: Quad, m: Mode) => {
    if (!engine.current) return;
    const n = ++job.current;
    setBusy(true);
    try {
      const blob = await toJpeg(await engine.current.render(q, m));
      if (n !== job.current) return;
      setResult(old => { dropUrl(old?.url); return { blob, url: keepUrl(blob) }; });
      setQuad(q); setMode(m); setPhase('preview');
    } catch (e) {
      if (n === job.current) toast(`Не удалось обработать лист: ${(e as Error).message}. Можно приложить фото без обрезки.`, 'error');
    } finally { if (n === job.current) setBusy(false); }
  };

  useEffect(() => {
    let gone = false;
    (async () => {
      let opened;
      try { opened = await openPhoto(file); } catch {
        if (!gone) setPhase('raw'); // телефон не открыл снимок (HEIC на Android) — приложим как есть
        return;
      }
      if (gone) return;
      const { pixels, preview } = opened;
      setPhoto({ url: keepUrl(preview), width: pixels.width, height: pixels.height });
      try {
        const e = await openEngine(pixels);
        if (gone) { e.close(); return; }
        engine.current = e;
        setFound({ reliable: e.found.reliable });
        if (e.found.reliable) await render(e.found.quad, 'color');
        else { setDraft(e.found.quad); setPhase('edit'); }
      } catch { if (!gone) setPhase('raw'); }
    })();
    return () => {
      gone = true;
      job.current++;
      engine.current?.close();
      engine.current = null;
      urls.current.forEach(dropUrl);
    };
  }, []); // снимок у сканера один: новый лист — новый Scanner (key)

  const done = () => {
    if (!result) return;
    handed.current = result.url;
    const name = `ПСУ лист ${page}.jpg`;
    onDone({ file: new File([result.blob], name, { type: 'image/jpeg' }), url: result.url, ready: true });
  };
  const asIs = () => {
    const url = URL.createObjectURL(file);
    onDone({ file, url, ready: false });
  };
  const apply = () => {
    if (!draft || !photo) return;
    if (!plausible(draft, photo.width, photo.height, 0.02)) { toast('Углы перекрещены или слишком близко — поставьте их по углам листа', 'error'); return; }
    void render(draft, mode);
  };

  const retake = <Button icon={<IconCamera size={18} />} onClick={onRetake} disabled={busy}>Переснять</Button>;

  if (phase === 'opening' || (phase === 'preview' && !result)) {
    return <div className="cs-scan"><p className="muted">Лист {page}: ищем границы листа…</p></div>;
  }

  if (phase === 'raw') {
    return (
      <div className="cs-scan">
        <p className="cs-scan__note">Это фото телефон не может обработать здесь (часто так с HEIC на Android). Его можно приложить как есть — инженер получит его страницей PDF.</p>
        <div className="cs-scan__actions">
          {retake}
          <Button variant="primary" icon={<IconCheck size={18} />} onClick={asIs}>Приложить как есть</Button>
        </div>
      </div>
    );
  }

  if (phase === 'edit' && photo && draft) {
    return (
      <div className="cs-scan">
        <p className={found?.reliable || result ? 'muted' : 'cs-scan__note'}>
          {found?.reliable || result ? 'Перетащите углы точно к углам листа.'
            : 'Границы листа не нашлись уверенно. Перетащите углы к углам листа или оставьте фото без обрезки.'}
        </p>
        <Corners url={photo.url} width={photo.width} height={photo.height} quad={draft} onChange={setDraft} />
        <div className="cs-scan__actions">
          {retake}
          <Button onClick={asIs} disabled={busy}>Без обрезки</Button>
          {result && quad && <Button variant="ghost" onClick={() => { setDraft(null); setPhase('preview'); }} disabled={busy}>Отменить</Button>}
          <Button variant="primary" icon={<IconCheck size={18} />} onClick={apply} disabled={busy}>{busy ? 'Обрабатываем…' : 'Применить границы'}</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="cs-scan">
      <div className="cs-scan__top">
        <b>Лист {page}</b>
        <div className="tabs" role="tablist" aria-label="Обработка листа">
          {(['color', 'bw'] as const).map(m => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} className={`tab${mode === m ? ' is-active' : ''}`}
              disabled={busy} onClick={() => { if (quad && m !== mode) void render(quad, m); }}>
              {m === 'color' ? 'Цветной' : 'Чёрно-белый'}
            </button>
          ))}
        </div>
      </div>
      <div className={`cs-scan__page${busy ? ' is-busy' : ''}`}>
        <img src={result!.url} alt={`Лист ${page} после сканирования`} />
        {busy && <span className="cs-scan__busy">Обрабатываем…</span>}
      </div>
      <div className="cs-scan__actions">
        {retake}
        <Button icon={<IconCrop size={18} />} onClick={() => { setDraft(quad); setPhase('edit'); }} disabled={busy}>Настроить границы</Button>
        <Button variant="ghost" icon={<IconRotate size={18} />} title="Повернуть страницу" aria-label="Повернуть страницу"
          onClick={() => quad && render(rotateQuad(quad), mode)} disabled={busy} />
        <Button variant="primary" icon={<IconCheck size={18} />} onClick={done} disabled={busy}>Готово</Button>
      </div>
    </div>
  );
}

const CORNER = ['верхний левый', 'верхний правый', 'нижний правый', 'нижний левый'];

/**
 * Четыре угла поверх снимка. Угол тянется за смещением пальца (не прыгает под палец,
 * который его закрывает), рядом — лупа с увеличенным местом угла. Стрелки клавиатуры
 * тоже двигают угол.
 */
function Corners({ url, width, height, quad, onChange }: { url: string; width: number; height: number; quad: Quad; onChange: (q: Quad) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const grab = useRef<{ i: number; x: number; y: number; from: Pt } | null>(null);
  const [active, setActive] = useState<number | null>(null);

  const move = (i: number, p: Pt) => {
    const q = [...quad] as Quad;
    q[i] = { x: Math.min(width, Math.max(0, p.x)), y: Math.min(height, Math.max(0, p.y)) };
    onChange(q);
  };
  const scale = () => { const r = box.current!.getBoundingClientRect(); return { sx: width / r.width, sy: height / r.height }; };
  const down = (i: number) => (e: PointerEvent<HTMLButtonElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    grab.current = { i, x: e.clientX, y: e.clientY, from: quad[i] };
    setActive(i);
  };
  const drag = (e: PointerEvent<HTMLButtonElement>) => {
    const g = grab.current;
    if (!g || !box.current) return;
    const { sx, sy } = scale();
    move(g.i, { x: g.from.x + (e.clientX - g.x) * sx, y: g.from.y + (e.clientY - g.y) * sy });
  };
  const up = () => { grab.current = null; setActive(null); };
  const key = (i: number) => (e: KeyboardEvent<HTMLButtonElement>) => {
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!d) return;
    e.preventDefault();
    const step = Math.max(width, height) / 200;
    move(i, { x: quad[i].x + d[0] * step, y: quad[i].y + d[1] * step });
  };

  const pct = (p: Pt) => ({ left: `${(p.x / width) * 100}%`, top: `${(p.y / height) * 100}%` });
  const ZOOM = 2.5, LOUPE = 110;
  const loupe = active !== null && box.current ? (() => {
    const r = box.current.getBoundingClientRect(), p = quad[active];
    const bx = (p.x / width) * r.width * ZOOM, by = (p.y / height) * r.height * ZOOM;
    return {
      backgroundImage: `url(${url})`,
      backgroundSize: `${r.width * ZOOM}px ${r.height * ZOOM}px`,
      backgroundPosition: `${LOUPE / 2 - bx}px ${LOUPE / 2 - by}px`,
      // лупа в верхнем углу с другой стороны от пальца
      ...(p.x < width / 2 ? { right: 8 } : { left: 8 }),
    };
  })() : null;

  return (
    <div ref={box} className="cs-corners" style={{ aspectRatio: `${width} / ${height}`, width: `min(100%, calc(62vh * ${(width / height).toFixed(4)}))` }}>
      <img src={url} alt="Снимок листа" draggable={false} />
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
        <path className="cs-corners__shade" fillRule="evenodd"
          d={`M0 0H${width}V${height}H0Z M${quad.map(p => `${p.x} ${p.y}`).join(' L')} Z`} />
        <polygon className="cs-corners__edge" points={quad.map(p => `${p.x},${p.y}`).join(' ')} />
      </svg>
      {quad.map((p, i) => (
        <button key={i} type="button" className={`cs-corner${active === i ? ' is-active' : ''}`} style={pct(p)}
          aria-label={`Угол листа: ${CORNER[i]}`} title={`Угол: ${CORNER[i]}`}
          onPointerDown={down(i)} onPointerMove={drag} onPointerUp={up} onPointerCancel={up} onKeyDown={key(i)} />
      ))}
      {loupe && <span className="cs-loupe" style={loupe} aria-hidden="true" />}
    </div>
  );
}
