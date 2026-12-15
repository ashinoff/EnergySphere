// Сканер ПСУ в отдельном потоке: снимок лежит здесь, пока монтёр не нажмёт «Готово»,
// поиск листа и обработка страницы не подвешивают интерфейс. Протокол — scan-engine.ts.
import { detectPage, renderPage, type Mode, type Pixels, type Quad } from './scan.js';

type Msg =
  | { id: number; type: 'ping' }
  | { id: number; type: 'load'; width: number; height: number; buffer: ArrayBuffer }
  | { id: number; type: 'render'; quad: Quad; mode: Mode };

const ctx = self as unknown as { onmessage: ((e: MessageEvent<Msg>) => void) | null; postMessage(m: unknown, transfer?: Transferable[]): void };
let src: Pixels | null = null;

ctx.onmessage = ({ data: m }) => {
  try {
    if (m.type === 'ping') ctx.postMessage({ id: m.id });
    else if (m.type === 'load') {
      src = { width: m.width, height: m.height, data: new Uint8ClampedArray(m.buffer) };
      ctx.postMessage({ id: m.id, found: detectPage(src) });
    } else {
      if (!src) throw new Error('Снимок не загружен');
      const page = renderPage(src, m.quad, m.mode);
      ctx.postMessage({ id: m.id, width: page.width, height: page.height, buffer: page.data.buffer }, [page.data.buffer]);
    }
  } catch (e) {
    ctx.postMessage({ id: m.id, error: (e as Error).message || 'Не удалось обработать снимок' });
  }
};
