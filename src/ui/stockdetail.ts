// 帳務頁：點證券庫存的個股 → 庫存明細視窗（加減碼時間軸）
//   上：持有股數、成本均價、未實現損益（API）、期間已實現損益
//   中：日 K 線＋買進▲／賣出▼標記（標在成交價）＋成本均價線
//   下：成交明細（日期、買進／賣出、股數、價格、賣出的已實現損益）
// 資料只用證券帳戶的唯讀查詢：position_detail（還在庫存的買進）、profit_loss（期間內的賣出）；不查期權帳務
import {
  CandlestickSeries, ColorType, createChart, createSeriesMarkers, HistogramSeries, LineStyle,
  type IChartApi, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts';
import { account, type Position } from '../core/account';
import { lotDividend, openLots } from '../core/fees';
import { buildBars } from '../core/bars';
import { catalog } from '../core/catalog';
import { hub } from '../core/hub';
import { openTA } from '../core/nav';
import { dayStart } from '../core/session';
import { cls, cssVar, esc, fin, fmt, fmtP, normDate, sign, tpeToday } from '../core/util';
import type { Account, Contract } from '../types';
import { zhTimeOptions } from './chartfmt';

interface Ev { date: string; side: 'B' | 'S'; qty: number; price: number; pnl?: number; open?: boolean; div?: number }

const num = (x: unknown) => Number(String(x ?? '').replace(/,/g, '')) || 0;
const body = (a: Account, extra: Record<string, unknown> = {}) =>
  ({ account_type: a.account_type, broker_id: a.broker_id, account_id: a.account_id, ...extra });
const PERIODS: [string, string, number][] = [['3m', '近 3 月', -92], ['6m', '近 6 月', -183], ['ytd', '今年', 0], ['1y', '近 1 年', -365]];

let chart: IChartApi | null = null;
let seq = 0;

/** 抓這檔的成交事件：還在庫存的買進（position_detail）＋期間內的賣出（profit_loss） */
async function loadEvents(code: string, begin: string, held: Position[]): Promise<Ev[]> {
  const a = account.state.sAccount;
  if (!a) throw new Error('沒有證券帳戶（API Key 需綁定證券帳戶）');
  const [mine, sells] = await Promise.all([
    openLots(a, [code]).catch(() => [] as Record<string, unknown>[]),   // 每筆庫存各查一次（detail_id），數量已換成股
    hub.be.portfolio<Record<string, unknown>[]>('profit_loss', body(a, { begin_date: begin, end_date: tpeToday(), unit: 'Share' })),
  ]);
  void held;
  // 賣出的單位：要求「股」；若回傳仍是「張」，買進明細的成本會遠大於 價格×數量 → ×1000（同 fees.ts 的判斷）
  const mySells = (sells ?? []).filter((x) => String(x.code ?? '') === code);
  let unit = 1;
  if (mySells.length) {
    const legs = await hub.be.portfolio<Record<string, unknown>[]>('profit_loss_detail', body(a, { detail_id: mySells[0].id, unit: 'Share' }))
      .catch(() => [] as Record<string, unknown>[]);
    for (const l of legs ?? []) {
      const px = num(l.price), q = num(l.quantity), cost = num(l.cost);
      if (px > 0 && q > 0 && cost > px * q * 100) { unit = 1000; break; }
    }
  }
  const ev: Ev[] = [];
  for (const l of mine) {
    const d = normDate(l.date);
    if (String(l.direction ?? 'Buy') !== 'Buy') continue;
    ev.push({ date: d, side: 'B', qty: num(l.quantity), price: num(l.price), open: true, div: lotDividend(l) });
  }
  for (const s of mySells) {
    ev.push({ date: normDate(s.date), side: 'S', qty: num(s.quantity) * unit, price: num(s.price), pnl: num(s.pnl) });
  }
  return ev.sort((x, y) => x.date.localeCompare(y.date));
}

export function openStockDetail(code: string) {
  close();
  const held = account.state.stkPos.filter((p) => p.code === code);
  const name = catalog.get(code)?.name ?? account.nameOf(code);
  const bg = document.createElement('div');
  bg.className = 'pk-modal-bg sd-bg';
  bg.innerHTML = `<div class="sd-modal" role="dialog">
    <div class="sd-head"><b>${esc(name)}</b><small class="muted">${esc(code)}</small><span class="muted">庫存明細・加減碼時間軸</span>
      <div class="seg sd-per">${PERIODS.map(([k, n]) => `<button data-p="${k}">${n}</button>`).join('')}</div>
      <button class="sd-ta" title="到分析頁看走勢">看走勢分析 ↗</button><button class="sd-x" title="關閉（Esc）">✕</button></div>
    <div class="sd-sum" id="sd-sum"></div>
    <div class="sd-chart"><div id="sd-chart" class="fc-in"></div></div>
    <div class="sd-lgd muted"><span class="up">▲ 買進（還在庫存）</span>　<span class="down">▼ 賣出</span>　<span class="accent">- - 成本均價</span>　標記位置＝成交價</div>
    <div class="sd-list" id="sd-list"><div class="muted">查詢中…</div></div></div>`;
  document.body.append(bg);
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  const onHash = () => close();   // 換頁時一併關閉
  document.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', onHash);
  (bg as unknown as { _off: () => void })._off = () => { document.removeEventListener('keydown', onKey); window.removeEventListener('hashchange', onHash); };
  bg.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === bg || t.closest('.sd-x')) { close(); return; }
    if (t.closest('.sd-ta')) { close(); openTA(catalog.contract(code)); return; }
    const p = t.closest<HTMLElement>('[data-p]')?.dataset.p;
    if (p) load(code, held, p);
  });
  load(code, held, '6m');
}

function close() {
  const bg = document.querySelector('.sd-bg') as (HTMLElement & { _off?: () => void }) | null;
  bg?._off?.();
  bg?.remove();
  chart?.remove(); chart = null;
  seq++;
}

async function load(code: string, held: Position[], per: string) {
  const my = ++seq;
  document.querySelectorAll<HTMLElement>('.sd-per button').forEach((b) => b.classList.toggle('on', b.dataset.p === per));
  const days = PERIODS.find((p) => p[0] === per)?.[2] ?? -183;
  const begin = per === 'ytd' ? tpeToday().slice(0, 5) + '01-01' : tpeToday(days);
  const list = document.getElementById('sd-list')!;
  list.innerHTML = '<div class="muted">查詢中…</div>';
  try {
    const ct: Contract = catalog.contract(code);
    const [ev, built] = await Promise.all([loadEvents(code, begin, held), buildBars(ct, 'day')]);
    if (my !== seq) return;
    const shares = held.reduce((s, p) => s + p.quantity * 1000, 0);
    const avg = shares ? held.reduce((s, p) => s + p.price * p.quantity * 1000, 0) / shares : NaN;
    const unreal = held.reduce((s, p) => s + account.stockPnl(p), 0);
    const realized = ev.filter((e) => e.side === 'S').reduce((s, e) => s + (e.pnl ?? 0), 0);
    const bought = ev.filter((e) => e.side === 'B').reduce((s, e) => s + e.qty, 0);
    const sold = ev.filter((e) => e.side === 'S').reduce((s, e) => s + e.qty, 0);
    // 累計領息：還在庫存的每一筆買進的配息（永豐 ex_dividends）合計；全部沒有這個欄位時顯示 —
    const lotDivs = ev.filter((e) => e.side === 'B' && fin(e.div ?? NaN)).map((e) => e.div!);
    const divSum = lotDivs.length ? lotDivs.reduce((a, b) => a + b, 0) : NaN;
    const cost = shares * avg;
    const kv = (k: string, v: string, c = '', sub = '') => `<div><span>${k}</span><b class="${c}">${v}</b>${sub ? `<small class="muted">${sub}</small>` : ''}</div>`;
    document.getElementById('sd-sum')!.innerHTML =
      kv('持有股數', fmt(shares), '', `${fmt(shares / 1000, 3).replace(/\.?0+$/, '')} 張`) +
      kv('成本均價', fmtP(avg)) +
      kv('未實現損益', fin(unreal) ? sign(unreal, 0) : '—', cls(unreal), '永豐帳務 API') +
      kv('期間已實現', sign(realized, 0), cls(realized), `賣出 ${fmt(sold)} 股`) +
      kv('期間買進（仍在庫存）', fmt(bought), '', '股') +
      kv('累計領息', fin(divSum) ? fmt(divSum) : '—', fin(divSum) && divSum > 0 ? 'up' : '',
        fin(divSum) ? (cost ? `含息報酬 ${sign(((unreal + divSum) / cost) * 100, 2)}%` : '') : '永豐明細沒有配息欄位');
    drawChart(built.bars.filter((b) => b.t >= dayStart(begin) - 20 * 86400), ev, avg);
    list.innerHTML = ev.length ? `<table class="grid sd-t"><thead><tr><th>日期</th><th>動作</th><th class="r">股數</th><th class="r">價格</th><th class="r">金額</th><th class="r">領息</th><th class="r">已實現損益</th></tr></thead><tbody>
      ${[...ev].reverse().map((e) => `<tr><td>${e.date.replace(/-/g, '/')}</td>
        <td class="${e.side === 'B' ? 'up' : 'down'}">${e.side === 'B' ? '▲ 買進（加碼）' : '▼ 賣出（減碼）'}</td>
        <td class="r">${fmt(e.qty)}</td><td class="r">${e.price ? fmtP(e.price) : '—'}</td><td class="r">${e.price ? fmt(Math.round(e.price * e.qty)) : '—'}</td>
        <td class="r ${(e.div ?? 0) > 0 ? 'up' : 'muted'}">${e.side === 'B' && fin(e.div ?? NaN) ? fmt(e.div!) : ''}</td>
        <td class="r b ${e.side === 'S' ? cls(e.pnl ?? 0) : ''}">${e.side === 'S' ? sign(e.pnl ?? 0, 0) : ''}</td></tr>`).join('')}
      </tbody></table>
      <div class="muted sd-note">買進只列出目前還在庫存的部分；已全部賣出的買進不在永豐庫存明細中，請看對應的賣出損益。領息＝永豐庫存明細每一筆的配息（ex_dividends），賣掉的部分不再列出。</div>`
      : '<div class="muted">這段期間沒有成交紀錄</div>';
  } catch (e) {
    if (my === seq) list.innerHTML = `<div class="note">查詢失敗：${esc(String((e as Error)?.message ?? e))}</div>`;
  }
}

function drawChart(bars: { t: number; o: number; h: number; l: number; c: number; v: number }[], ev: Ev[], avg: number) {
  const el = document.getElementById('sd-chart');
  if (!el) return;
  chart?.remove();
  const zh = zhTimeOptions(false);
  chart = createChart(el, {
    autoSize: true,
    layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: cssVar('--muted'), fontSize: 12, attributionLogo: false },
    grid: { vertLines: { color: cssVar('--grid') }, horzLines: { color: cssVar('--grid') } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.22 } },
    timeScale: { borderVisible: false, tickMarkFormatter: zh.timeScale.tickMarkFormatter },
    localization: zh.localization,
    crosshair: { mode: 0 },
  });
  const up = cssVar('--up'), dn = cssVar('--down');
  const k = chart.addSeries(CandlestickSeries, { upColor: up, downColor: dn, borderVisible: false, wickUpColor: up, wickDownColor: dn });
  const vol = chart.addSeries(HistogramSeries, { priceScaleId: 'v', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
  chart.priceScale('v').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
  k.setData(bars.map((b) => ({ time: b.t as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c })));
  vol.setData(bars.map((b) => ({ time: b.t as UTCTimestamp, value: b.v, color: b.c >= b.o ? cssVar('--up-a') : cssVar('--down-a') })));
  if (fin(avg)) k.createPriceLine({ price: avg, color: cssVar('--accent'), lineStyle: LineStyle.Dashed, lineWidth: 1, title: '成本' });
  // 標記：同一天多筆合併；標在成交價（沒有價格就標在 K 棒上下）
  const days = new Set(bars.map((b) => b.t));
  const byKey = new Map<string, { t: number; side: 'B' | 'S'; qty: number; amt: number }>();
  for (const e of ev) {
    const t = dayStart(e.date);
    if (!days.has(t)) continue;
    const key = `${t}${e.side}`;
    const m = byKey.get(key) ?? { t, side: e.side, qty: 0, amt: 0 };
    m.qty += e.qty; m.amt += e.price * e.qty;
    byKey.set(key, m);
  }
  const groups = [...byKey.values()].sort((a, b) => a.t - b.t);
  const showText = groups.length <= 30;   // 成交太密時只畫箭頭，文字會疊成一團
  const ms: SeriesMarker<Time>[] = groups.map((m) => {
    const px = m.qty ? m.amt / m.qty : NaN;
    const text = !showText ? '' : `${m.side === 'B' ? '買' : '賣'} ${fmt(m.qty / 1000, 3).replace(/\.?0+$/, '')}張`;
    return fin(px) && px > 0
      ? { time: m.t as UTCTimestamp, position: m.side === 'B' ? 'atPriceBottom' : 'atPriceTop', price: px, shape: m.side === 'B' ? 'arrowUp' : 'arrowDown', color: m.side === 'B' ? up : dn, text }
      : { time: m.t as UTCTimestamp, position: m.side === 'B' ? 'belowBar' : 'aboveBar', shape: m.side === 'B' ? 'arrowUp' : 'arrowDown', color: m.side === 'B' ? up : dn, text };
  });
  createSeriesMarkers(k, ms);
  requestAnimationFrame(() => chart?.timeScale().fitContent());
}
