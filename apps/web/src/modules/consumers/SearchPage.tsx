import { useEffect, useState, type FormEvent } from 'react';
import { useAuth, useMe } from '../../auth/AuthContext.js';
import { api } from '../../auth/session.js';
import { Badge, Button, Card, Empty, Input, PageHeader, Select, useToast } from '../../ui/kit.js';
import { IconArrowLeft, IconDownload, IconMap, IconSearch, IconTrash } from '../../ui/icons.js';
import type { MenuItem, ModuleMeta } from '../registry.js';
import { fmtTime, loadRes, mapUrl, parseCoords, type Card as CardData, type Found, type ResInfo } from './api.js';
import { RouteLinks } from './RouteLinks.js';
import { cardOffline, downloadRegistry, dropRegistry, isOffline, rememberCard, savedRegistries, searchOffline, type SavedRegistry } from './offline.js';
import { VisitForm } from './VisitForm.js';

// Поиск потребителя по № ПУ или ЛС (часть номера тоже подходит) и карточка со
// всеми полями реестра. Монтёр здесь же ставит отметку на месте.
export function SearchPage({ module, page }: { module: ModuleMeta; page: MenuItem }) {
  const me = useMe();
  const { can } = useAuth();
  const toast = useToast();
  const [resList, setResList] = useState<ResInfo[] | null>(null);
  const [res, setRes] = useState('');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ items: Found[]; more: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [card, setCard] = useState<(CardData & { savedAt?: string }) | null>(null);
  const [offline, setOffline] = useState<'registry' | 'cards' | null>(null);   // показаны данные из телефона

  useEffect(() => { loadRes().then(setResList).catch(e => { if (!isOffline(e)) toast(e.message, 'error'); }); }, [toast]);

  const search = async (e?: FormEvent) => {
    e?.preventDefault();
    if (query.replace(/\s/g, '').length < 3) { toast('Введите не меньше 3 знаков номера ПУ или ЛС', 'error'); return; }
    setBusy(true);
    try {
      const params = new URLSearchParams({ q: query });
      if (res) params.set('res', res);
      let result: { items: Found[]; more: boolean };
      try {
        result = await api<{ items: Found[]; more: boolean }>(`/api/consumers/search?${params}`);
        setOffline(null);
      } catch (err) {
        if (!isOffline(err)) throw err;
        // Нет связи — ищем в том, что сохранено на телефоне
        const local = await searchOffline(query, res ? Number(res) : undefined);
        result = local; setOffline(local.source);
      }
      setFound(result);
      setCard(null);
      if (result.items.length === 1) await open(result.items[0].id);
    } catch (err) { toast((err as Error).message, 'error'); } finally { setBusy(false); }
  };
  const open = async (id: number) => {
    try {
      const data = await api<CardData>(`/api/consumers/records/${id}`);
      setCard(data); void rememberCard(data); window.scrollTo(0, 0);
    } catch (err) {
      const local = isOffline(err) ? await cardOffline(id) : null;
      if (local) { setCard(local); window.scrollTo(0, 0); return; }
      toast(isOffline(err) ? 'Нет связи, а эта карточка не сохранена на телефоне' : (err as Error).message, 'error');
    }
  };

  const withRegistry = resList?.filter(r => r.registry) ?? [];
  const noRegistry = resList !== null && !withRegistry.length;

  return (
    <>
      <PageHeader crumbs={['ЭнергоСфера', module.title]} title={page.title} subtitle={page.about} />
      <form className="cs-search" onSubmit={search}>
        {me.allRes && (resList?.length ?? 0) > 1 && (
          <Select value={res} onChange={e => setRes(e.target.value)} aria-label="РЭС">
            <option value="">Все РЭС</option>
            {resList!.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
          </Select>
        )}
        <span className="search cs-search__field">
          <IconSearch size={18} />
          <Input value={query} onChange={e => setQuery(e.target.value)} placeholder="Номер ПУ или лицевой счёт" inputMode="search" autoFocus enterKeyHint="search" />
        </span>
        <Button variant="primary" type="submit" icon={<IconSearch size={18} />} disabled={busy}>{busy ? 'Ищем…' : 'Найти'}</Button>
      </form>

      {offline && <p className="cs-offline-note">Нет связи — {offline === 'registry' ? 'поиск по реестру, сохранённому на телефоне' : 'поиск по карточкам, которые вы открывали раньше'}.</p>}
      {can('consumers.field') && withRegistry.length > 0 && !card && <OnPhone resList={withRegistry} />}

      {noRegistry && (
        <Card><Empty image={module.image} title="Реестр ещё не загружен"
          text={can('consumers.registry') ? 'Загрузите расширенный список своего РЭС в разделе «Реестр РЭС».' : 'Инженер РИРУ вашего РЭС ещё не загрузил реестр потребителей.'} /></Card>
      )}

      {card ? (
        <ConsumerCard card={card} multiple={(found?.items.length ?? 0) > 1} onBack={() => setCard(null)}
          onSent={() => open(card.id)} canField={can('consumers.field')} />
      ) : found && (
        !found.items.length
          ? <Card><Empty title="Ничего не найдено" text="Проверьте номер. Можно ввести часть номера ПУ или лицевого счёта — от 3 знаков." /></Card>
          : (
            <Card className="card--flush">
              {groups(found.items).map(g => (
                <div key={g.key} className={`cs-block ${g.items.length > 1 ? 'cs-group' : ''}`}>
                  {g.items.length > 1 && (
                    <div className="cs-group__head">
                      <span className="cs-result__ids">
                        <span className="cs-chip">ЛС {g.items[0].account}</span>
                        <b>{g.items.length} {plural(g.items.length, 'точка учёта', 'точки учёта', 'точек учёта')}</b>
                        {me.allRes && <span className="cs-result__res">{g.items[0].resName}</span>}
                      </span>
                      <span className="cs-result__title">{g.items[0].title || 'Без наименования'}</span>
                    </div>
                  )}
                  <ul className="cs-results">
                    {g.items.map(f => (
                      <li key={f.id}>
                        <button type="button" className="cs-result" onClick={() => open(f.id)}>
                          <span className="cs-result__ids">
                            {f.meter ? <span className="cs-chip">ПУ {f.meter}</span> : <span className="cs-chip cs-chip--soft">без № ПУ</span>}
                            {g.items.length === 1 && f.account && <span className="cs-chip">ЛС {f.account}</span>}
                            {f.zones > 1 && <span className="cs-result__zones">{f.zones} {plural(f.zones, 'тарифная зона', 'тарифные зоны', 'тарифных зон')}</span>}
                            {g.items.length === 1 && me.allRes && <span className="cs-result__res">{f.resName}</span>}
                          </span>
                          {g.items.length === 1 && <span className="cs-result__title">{f.title || 'Без наименования'}</span>}
                          {f.address && <span className="cs-result__addr">{f.address}</span>}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {found.more && <p className="muted cs-more">Показаны первые 100 — уточните номер.</p>}
            </Card>
          )
      )}
    </>
  );
}

const plural = (n: number, one: string, few: string, many: string) => {
  const d = n % 10, h = n % 100;
  return d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many;
};

// Результаты одного ЛС с разными ПУ (юрлицо: несколько точек учёта) — под общим
// заголовком ЛС; остальные — по одному, в порядке выдачи.
function groups(items: Found[]) {
  const out: { key: string; items: Found[] }[] = [];
  const byAccount = new Map<string, { key: string; items: Found[] }>();
  for (const f of items) {
    const key = f.account ? `${f.resId}/${f.account}` : `id${f.id}`;
    const g = byAccount.get(key);
    if (g) g.items.push(f);
    else { const n = { key, items: [f] }; byAccount.set(key, n); out.push(n); }
  }
  return out;
}

// Тарифные зоны: поля, которые у зон различаются (код ТУ, зона суток, мощность…).
// «№ п/п» — номер строки выгрузки, к потребителю отношения не имеет.
const shortLabel = (l: string) => { const i = l.lastIndexOf(' · '); return i < 0 ? l : l.slice(i + 3); };
const ROW_NUMBER = /^№\s*п\/п$/i;
function zoneDiff(zones: [string, string][][]) {
  const labels = [...new Set(zones.flatMap(z => z.map(([l]) => l)))];
  const value = (z: [string, string][], l: string) => z.find(([x]) => x === l)?.[1] ?? '';
  const differ = labels.filter(l => new Set(zones.map(z => value(z, l))).size > 1);
  // Порядок зон — по «Дифференциации по зонам суток» (1, 2, 3), если она есть.
  const zoneLabel = labels.find(l => /зонам суток/i.test(l));
  const order = zoneLabel ? [...zones].sort((a, b) => (Number(value(a, zoneLabel)) || 99) - (Number(value(b, zoneLabel)) || 99)) : zones;
  return { differ, shown: differ.filter(l => !ROW_NUMBER.test(shortLabel(l))), value, order };
}

// Поля по разделам шапки реестра: «Прибор учета · Номер счетчика» → раздел
// «Прибор учета», поле «Номер счетчика». Порядок разделов — как в файле.
function sections(cells: [string, string][]) {
  const out: { title: string; rows: [string, string][] }[] = [];
  for (const [label, value] of cells) {
    const cut = label.lastIndexOf(' · ');
    const title = cut > 0 ? label.slice(0, cut) : '';
    const name = cut > 0 ? label.slice(cut + 3) : label;
    let sec = out.find(x => x.title === title);
    if (!sec) { sec = { title, rows: [] }; out.push(sec); }
    sec.rows.push([name, value]);
  }
  return out;
}

// Координаты из реестра — сразу маршрут до потребителя (в телефоне — Навигатор).
function fieldValue(label: string, value: string) {
  const geo = /координат/i.test(label) ? parseCoords(value) : null;
  return geo ? <RouteLinks geo={geo} label={value} /> : value;
}

function ConsumerCard({ card, multiple, onBack, onSent, canField }:
  { card: CardData & { savedAt?: string }; multiple: boolean; onBack: () => void; onSent: () => void; canField: boolean }) {
  return (
    <div className="cs-card">
      {multiple && <Button variant="ghost" icon={<IconArrowLeft size={18} />} onClick={onBack}>К результатам поиска</Button>}
      {card.savedAt && <p className="cs-offline-note">Нет связи — карточка из памяти телефона (сохранена {fmtTime(card.savedAt)}). Отметку можно поставить: уйдёт, когда появится сеть.</p>}
      <Card>
        <div className="cs-card__head">
          <div className="cs-result__ids">
            {card.meter && <span className="cs-chip">ПУ {card.meter}</span>}
            {card.account && <span className="cs-chip">ЛС {card.account}</span>}
            <span className="cs-result__res">{card.resName}</span>
          </div>
          <h2 className="cs-card__title">{card.title || 'Без наименования'}</h2>
          {card.address && <p className="cs-card__addr">{card.address}</p>}
        </div>
        <div className="cs-sections blocks">
        {sections(card.zones.length > 1 ? card.cells.filter(([l]) => !zoneDiff(card.zones).differ.includes(l)) : card.cells).map(sec => (
          <section key={sec.title} className="cs-section block">
            {sec.title && <h3 className="block__title">{sec.title}</h3>}
            <dl className="cs-fields">
              {sec.rows.map(([label, value], i) => (
                <div key={i} className="cs-fields__row"><dt>{label}</dt><dd>{fieldValue(label, value)}</dd></div>
              ))}
            </dl>
          </section>
        ))}
        </div>
      </Card>

      {card.zones.length > 1 && <ZonesCard zones={card.zones} />}

      {card.visits.length > 0 && (
        <Card title="Отметки по этому потребителю">
          <ul className="cs-history">
            {card.visits.map(v => (
              <li key={v.id}>
                <Badge tone={v.status === 'new' ? 'accent' : 'ok'}>{v.status === 'new' ? 'У инженера' : 'Завершена'}</Badge>
                <span>{fmtTime(v.createdAt)} · {v.author ?? 'монтёр'}</span>
                {v.geo && <a className="btn btn--secondary cs-route__btn cs-route__btn--navi" href={mapUrl(v.geo)} target="_blank" rel="noreferrer"><span className="btn__icon"><IconMap size={18} /></span><span>На карте</span></a>}
                {v.geo && <RouteLinks geo={v.geo} />}
                <span className="muted">{v.files.filter(f => f.kind === 'photo').length} фото{v.files.some(f => f.kind === 'psu') ? ' · ПСУ' : ''}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {canField && <VisitForm recordId={card.id} label={{ meter: card.meter, account: card.account, title: card.title, address: card.address }} onSent={onSent} />}
    </div>
  );
}

// Строки реестра одного ПУ — тарифные зоны: общее показано в карточке выше,
// здесь — только то, чем зоны различаются.
function ZonesCard({ zones }: { zones: [string, string][][] }) {
  const { shown, value, order } = zoneDiff(zones);
  return (
    <Card title={`Тарифные зоны · ${zones.length}`} className="card--flush cs-zones">
      <div className="cs-zones__scroll">
        <table className="table">
          <thead><tr><th>Поле</th>{order.map((_, i) => <th key={i}>Зона {i + 1}</th>)}</tr></thead>
          <tbody>
            {shown.map(l => (
              <tr key={l}><td>{shortLabel(l)}</td>{order.map((z, i) => <td key={i}>{value(z, l) || '—'}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// Реестр РЭС на телефон — перед выездом туда, где нет связи: поиск и карточки
// работают без интернета. Сохранённый реестр можно обновить или удалить.
function OnPhone({ resList }: { resList: ResInfo[] }) {
  const toast = useToast();
  const [saved, setSaved] = useState<SavedRegistry[] | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const reload = () => savedRegistries().then(setSaved);
  useEffect(() => { void reload(); }, []);
  const take = async (r: ResInfo) => {
    setBusy(r.id);
    try { const n = await downloadRegistry(r.id); toast(`${r.name}: на телефоне ${n.toLocaleString('ru-RU')} строк реестра`); await reload(); }
    catch (e) { toast(isOffline(e) ? 'Нет связи — скачать реестр можно, когда появится интернет' : (e as Error).message, 'error'); }
    finally { setBusy(null); }
  };
  const drop = async (r: ResInfo) => { await dropRegistry(r.id); await reload(); toast(`${r.name}: удалён с телефона`); };
  if (!saved) return null;
  const have = (id: number) => saved.find(x => x.resId === id);
  const stale = (r: ResInfo) => { const s = have(r.id); return !!s && !!r.registry && s.uploadedAt !== r.registry.uploadedAt; };
  return (
    <Card className="cs-phone">
      <button type="button" className="cs-phone__head" onClick={() => setOpen(v => !v)} aria-expanded={open}>
        <IconDownload size={18} />
        <span><b>На телефоне без связи</b>{saved.length ? ` · сохранено: ${saved.map(x => x.resName).join(', ')}` : ' · скачайте реестр РЭС перед выездом'}</span>
        {resList.some(stale) && <Badge tone="accent">есть обновление</Badge>}
      </button>
      {open && (
        <ul className="cs-phone__list">
          {resList.map(r => {
            const s = have(r.id);
            return (
              <li key={r.id}>
                <span><b>{r.name}</b> <span className="muted">{s ? `на телефоне с ${fmtTime(s.savedAt)}, ${s.rows.length.toLocaleString('ru-RU')} строк${stale(r) ? ' · реестр обновили' : ''}` : `${r.registry!.rows.toLocaleString('ru-RU')} строк`}</span></span>
                <span className="cs-phone__btns">
                  <Button variant={s && !stale(r) ? 'ghost' : 'primary'} icon={<IconDownload size={16} />} disabled={busy !== null} onClick={() => take(r)}>
                    {busy === r.id ? 'Скачиваем…' : s ? 'Обновить' : 'Скачать'}
                  </Button>
                  {s && <Button variant="ghost" icon={<IconTrash size={16} />} title="Удалить с телефона" aria-label="Удалить с телефона" onClick={() => drop(r)} />}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
