// 商品頁（需求：docs/ai/requirements.md 第 8 輪）
//   左：商品報價小卡（個股＋期貨）。固定頁籤「庫存」「期貨（微台近月／次月）」＋自訂頁籤（與自選群組共用、電腦手機同步）
//   右：選擇權 T 字報價（小卡選結算日）
//   雙擊小卡、點 T 字報價的價格 → openTA()：跳到分析頁（個股開 K 線、期貨／選擇權開盤中走勢）
import { account } from '../core/account';
import { hub, keyOf } from '../core/hub';
import { derivName, FUT_NAME, guessType, known, openTA } from '../core/nav';
import { type Expiry, fair, loadTxoExpiries, rowsOf, synthetic } from '../core/optchain';
import { loadOI, oiDate, oiError, oiOf } from '../core/oi';
import { pruneExpired } from '../core/watchprune';
import { delta as bsDelta, impliedVol, yearsToExpiry } from '../bs';
import { store } from '../core/store';
import { cls, esc, fin, fmt, fmtP, isLive, LS, sign, pointerHeld } from '../core/util';
import { TChain } from '../ui/tchain';
import { Picker } from '../ui/picker';
import { catalog } from '../core/catalog';
import type { Contract, OptContract } from '../types';
import type { Page } from './page';

const OWNER = 'products';
const FIXED = [{ id: 'hold', name: '庫存報價' }, { id: 'fut', name: '期貨報價' }];
/** 期貨頁籤：臺指三種近月＋次月，其他只放近月（查不到的商品自動略過；名稱見 nav.FUT_NAME） */
const FUT_GROUPS: { name: string; months: number; roots: string[] }[] = [
  { name: '臺指期貨（近月／次月）', months: 2, roots: ['TXF', 'MXF', 'TMF'] },
  { name: '類股期貨（近月）', months: 1, roots: ['EXF', 'FXF', 'XIF', 'GTF', 'T5F'] },
  { name: '海外指數期貨（近月）', months: 1, roots: ['UDF', 'SPF', 'UNF', 'SXF'] },
  { name: '原物料期貨（近月）', months: 1, roots: ['GDF', 'TGF', 'BRF'] },
];

const TEMPLATE = `
<section class="pd">
  <div class="card pd-left">
    <div class="pd-tabs" id="pd-tabs"></div>
    <div class="pd-search" id="pd-search"></div>
    <div class="pd-tools" id="pd-tools"></div>
    <div class="pd-grid" id="pd-grid"></div>
  </div>
  <div class="card pd-right"><div class="ct">選擇權 T 字報價<span class="ct-r muted">臺指選擇權</span></div><div id="pd-chain"></div></div>
</section>`;

interface Item { c: Contract; name: string; held?: { qty: number; pnl: number }; removable?: boolean; sec?: number; root?: string; next?: boolean }

let mounted = false;
let dirty = true;
let timer: ReturnType<typeof setTimeout> | undefined;
const cleanups: (() => void)[] = [];
let tab = LS.get('pdTab') ?? 'hold';
let items: Item[] = [];
let chain: TChain | null = null;
let picker: Picker | null = null;
let futList: Item[] = [];
const contracts = new Map<string, Contract>();

async function stk(code: string): Promise<Contract> {
  const hit = contracts.get(code) ?? known.get(code);
  if (hit) { contracts.set(code, hit); return hit; }
  // 自選頁籤也可以放期貨／選擇權（從 T 字報價的「＋」加入）
  const ty = guessType(code);
  const c = await hub.be.resolve(code, ty).catch(() => ({ security_type: ty, exchange: ty === 'STK' ? 'TSE' : 'TAIFEX', code } as Contract));
  contracts.set(code, c);
  return c;
}

// ───────── 選擇權小卡：IV／Delta／未平倉 ─────────
let expiries: Expiry[] = [];
let expiriesAt = 0;
async function refreshOptData() {
  const opts = items.map((i) => i.c).filter((c): c is OptContract => c.security_type === 'OPT');
  if (!opts.length) return;
  if (Date.now() - expiriesAt > 10 * 60_000) { expiries = await loadTxoExpiries().catch(() => expiries); expiriesAt = Date.now(); }
  // 每個到期日抓價平附近幾檔的快照，算合成期貨（IV／Delta 的標的價）
  const F0 = hub.quotes.get(hub.futKey)?.last ?? hub.idx?.close ?? NaN;
  const need: OptContract[] = [];
  for (const e of new Set(opts.map(expiryOf).filter((e): e is Expiry => !!e))) {
    const rows = rowsOf(e);
    const i = rows.findIndex((r) => r.k >= F0);
    for (const r of rows.slice(Math.max(0, i - 3), i + 4)) for (const o of [r.c, r.p]) if (o) need.push(o);
  }
  if (need.length) hub.loadSnapshots(need);
  loadOI().then(() => { dirty = true; });
}
const expiryOf = (o: OptContract) => expiries.find((e) => e.root === o.root && e.date === o.delivery_date);
function optStats(o: OptContract) {
  const e = expiryOf(o);
  const F = e ? synthetic(rowsOf(e)) : hub.quotes.get(hub.futKey)?.last ?? NaN;
  const T = yearsToExpiry(o.delivery_date);
  const px = fair(o.code);
  const iv = fin(px) && fin(F) ? impliedVol(px, F, o.strike, T, o.right) : NaN;
  const d = fin(iv) ? bsDelta(F, o.strike, T, iv, o.right) : NaN;
  const days = Math.max(0, Math.ceil(T * 365));
  return { F, iv, d, days, oi: oiOf(o) };
}

/** 期貨頁籤的合約：各商品取還沒結算的最近月份（結算後自動換月，pitfalls #1） */
async function loadFutures() {
  const out: Item[] = [];
  const lists = await Promise.all(FUT_GROUPS.map((g) => Promise.all(g.roots.map((r) => hub.be.futuresList(r).catch(() => [])))));
  FUT_GROUPS.forEach((g, gi) => g.roots.forEach((root, ri) => {
    const live = lists[gi][ri].filter((f) => isLive(f.delivery_date)).sort((a, b) => a.delivery_date.localeCompare(b.delivery_date)).slice(0, g.months);
    live.forEach((f, i) => out.push({ c: f, sec: gi, root, next: i > 0,
      name: `${FUT_NAME[root] ?? root} ${Number((f.delivery_month ?? '').slice(4, 6)) || ''}月${g.months > 1 ? (i ? '・次月' : '・近月') : ''}` }));
  }));
  if (out.length) futList = out;
}

/** 依目前頁籤組出商品清單，並調整訂閱（只訂閱看得到的頁籤） */
async function buildItems() {
  let next: Item[] = [];
  if (tab === 'hold') {
    const byCode = new Map<string, { qty: number; pnl: number }>();
    for (const p of account.state.stkPos) {
      const h = byCode.get(p.code) ?? { qty: 0, pnl: 0 };
      h.qty += p.quantity; h.pnl += account.stockPnl(p);
      byCode.set(p.code, h);
    }
    next = await Promise.all([...byCode].map(async ([code, held]) => ({ c: await stk(code), name: account.nameOf(code), held })));
  } else if (tab === 'fut') {
    if (!futList.length) await loadFutures();
    next = futList;
  } else {
    const g = store.data.groups.find((x) => x.id === tab);
    next = await Promise.all((g?.codes ?? []).map(async (code) => {
      const c = await stk(code);
      return { c, name: c.security_type === 'STK' ? account.nameOf(code) : derivName(c) ?? code, removable: true };
    }));
  }
  if (!mounted) return;
  const want = new Set(next.map((i) => keyOf(i.c)));
  for (const it of items) if (!want.has(keyOf(it.c))) hub.release(OWNER, it.c, ['Tick', 'BidAsk']);
  const fresh = next.filter((i) => !items.some((o) => keyOf(o.c) === keyOf(i.c)));
  for (const it of next) hub.acquire(OWNER, it.c, ['Tick', 'BidAsk']);
  items = next;
  if (fresh.length) hub.loadSnapshots(fresh.map((i) => i.c));
  if (fresh.some((i) => i.c.security_type === 'OPT')) refreshOptData();
  dirty = true;
}

function renderTabs() {
  const groups = store.data.groups;
  if (!FIXED.some((f) => f.id === tab) && !groups.some((g) => g.id === tab)) tab = 'hold';
  document.getElementById('pd-tabs')!.innerHTML =
    FIXED.map((f) => `<button class="pd-tab fixed${tab === f.id ? ' on' : ''}" data-tab="${f.id}">${f.name}</button>`).join('') +
    '<span class="pd-sep"></span>' +
    groups.map((g) => `<button class="pd-tab${tab === g.id ? ' on' : ''}" data-tab="${g.id}" draggable="true">${esc(g.name)}<small>${g.codes.length}</small></button>`).join('') +
    '<button class="pd-tab add" data-act="add" title="新增自訂頁籤">＋</button>';
  const custom = groups.find((g) => g.id === tab);
  document.getElementById('pd-tools')!.innerHTML = custom
    ? `<button data-act="ren">改名</button><button data-act="del">刪除頁籤</button>
       <span class="muted">拖曳小卡可排序・滑到小卡右上角 × 可移除</span>`
    : tab === 'fut' ? '<span class="muted">結算後自動換月・轉倉價差＝次月 − 近月・連點兩下看走勢</span>'
      : `<span class="muted">${account.state.ready && !account.state.sAccount ? 'API Key 尚未綁定證券帳戶' : '證券庫存自動帶入'}</span>`;
}

/** 選擇權小卡：價格、漲跌、量、未平倉（前一交易日）、IV、Delta、買賣價、剩餘天數 */
function optCard(it: Item) {
  const o = it.c as OptContract;
  const x = hub.quotes.get(o.code);
  const last = x?.last ?? NaN, ref = x?.ref ?? NaN, ch = last - ref, pct = (ch / ref) * 100;
  const bid = x?.bids[0]?.[0] ?? x?.snapBid ?? NaN, ask = x?.asks[0]?.[0] ?? x?.snapAsk ?? NaN;
  const fl = x && performance.now() - x.flash < 700 ? (x.dir > 0 ? ' fu' : ' fd') : '';
  const st = optStats(o);
  const itm = fin(st.F) ? (o.right === 'C' ? st.F > o.strike : st.F < o.strike) : null;
  const tint = !fin(pct) ? '' : pct > 0 ? 'tint-up' : pct < 0 ? 'tint-dn' : '';
  return `<div class="qc qc-opt ${tint}" data-key="${esc(o.code)}" ${it.removable ? 'draggable="true"' : ''}>
    <div class="qc-h" title="${esc(it.name)}　${esc(o.code)}"><b>${o.strike} ${o.right === 'C' ? '買權' : '賣權'}</b><small>${o.root === 'TXO' ? '月選' : '週選'} ${o.delivery_date.slice(5).replace('-', '/')}</small>
      ${it.removable ? `<button class="qc-x" data-rm="${esc(o.code)}" title="移除">×</button>` : ''}</div>
    <div class="qc-p ${cls(ch)}${fl}">${fmtP(last)}</div>
    <div class="qc-c ${cls(ch)}">${sign(ch, Math.abs(ch) < 10 ? 1 : 0)}　${fin(pct) ? sign(pct, 1) + '%' : ''}
      ${itm === null ? '' : `<em class="qc-itm ${itm ? 'in' : ''}">${itm ? '價內' : '價外'}</em>`}</div>
    <div class="qc-row"><span>量</span><b>${x && x.vol ? fmt(x.vol) : '—'}<small> 口</small></b>
      <span title="期交所前一交易日盤後資料${oiDate() ? `（${oiDate()}）` : ''}${oiError ? '：' + esc(oiError) : ''}">未平倉</span><b>${fin(st.oi) ? fmt(st.oi) : '—'}</b></div>
    <div class="qc-row"><span>IV</span><b>${fin(st.iv) ? (st.iv * 100).toFixed(1) + '%' : '—'}</b>
      <span>Delta</span><b>${fin(st.d) ? st.d.toFixed(2) : '—'}</b></div>
    <div class="qc-ba"><span class="b">買 <b>${fmtP(bid)}</b></span><span class="a">賣 <b>${fmtP(ask)}</b></span></div>
    <div class="qc-foot muted">剩 ${st.days} 天　${o.delivery_date.slice(5).replace('-', '/')} 結算</div>
  </div>`;
}

function card(it: Item) {
  if (it.c.security_type === 'OPT') return optCard(it);
  const k = keyOf(it.c);
  const x = hub.quotes.get(k);
  const last = x?.last ?? NaN, ref = x?.ref ?? NaN, ch = last - ref, pct = (ch / ref) * 100;
  const bid = x?.bids[0]?.[0] ?? x?.snapBid ?? NaN, ask = x?.asks[0]?.[0] ?? x?.snapAsk ?? NaN;
  const bidV = x?.bids[0]?.[1], askV = x?.asks[0]?.[1];
  const ratio = fin(x?.volRatio ?? NaN) ? x!.volRatio : fin(x?.yVol ?? NaN) && x!.yVol > 0 ? x!.vol / x!.yVol : NaN;
  const fl = x && performance.now() - x.flash < 700 ? (x.dir > 0 ? ' fu' : ' fd') : '';
  const isFut = it.c.security_type === 'FUT';
  const unit = isFut ? '口' : '張';
  const tint = !fin(pct) ? '' : pct > 0 ? 'tint-up' : pct < 0 ? 'tint-dn' : '';
  return `<div class="qc ${tint}" data-key="${esc(k)}" ${it.removable ? 'draggable="true"' : ''}>
    <div class="qc-h"><b>${esc(it.c.security_type === 'STK' ? (catalog.get(it.c.code)?.name ?? account.nameOf(it.c.code)) : it.name)}</b><small>${esc(it.c.code)}</small>
      ${it.removable ? `<button class="qc-x" data-rm="${esc(it.c.code)}" title="移除">×</button>` : ''}</div>
    <div class="qc-p ${cls(ch)}${fl}">${fmtP(last)}</div>
    <div class="qc-c ${cls(ch)}">${sign(ch, isFut ? (fin(ch) && Math.abs(ch - Math.round(ch)) > 1e-6 ? 2 : 0) : last < 100 ? 2 : 1)}　${fin(pct) ? sign(pct, 2) + '%' : ''}</div>
    <div class="qc-row"><span>量</span><b>${x && x.vol ? fmt(x.vol) : '—'}<small> ${unit}</small></b>
      <span>量比</span><b class="${fin(ratio) && ratio >= 1.5 ? 'accent' : ''}">${fin(ratio) ? ratio.toFixed(2) : '—'}</b></div>
    <div class="qc-ba"><span class="b">買 <b>${fmtP(bid)}</b>${bidV ? `<small>${bidV}</small>` : ''}</span>
      <span class="a">賣 <b>${fmtP(ask)}</b>${askV ? `<small>${askV}</small>` : ''}</span></div>
    ${it.held ? `<div class="qc-held">庫存 ${it.held.qty} ${unit}　<b class="${cls(it.held.pnl)}">${sign(it.held.pnl, 0)}</b></div>` : ''}
  </div>`;
}

function renderGrid() {
  const grid = document.getElementById('pd-grid')!;
  if (!items.length) {
    grid.innerHTML = `<div class="muted pd-empty">${tab === 'hold' ? (account.state.ready ? '目前沒有庫存' : '查詢庫存中…')
      : tab === 'fut' ? '載入期貨合約中…' : '這個頁籤還沒有股票，用上方輸入框加入'}</div>`;
    return;
  }
  if (tab === 'fut') { grid.innerHTML = futHtml(); return; }
  grid.innerHTML = items.map(card).join('');
}

/** 期貨頁籤：分區標題＋小卡；臺指區最後一張是三種商品的轉倉價差 */
function futHtml() {
  const lastOf = (it?: Item) => (it ? hub.quotes.get(keyOf(it.c))?.last ?? NaN : NaN);
  return FUT_GROUPS.map((g, gi) => {
    const list = items.filter((i) => i.sec === gi);
    if (!list.length) return '';
    let extra = '';
    if (g.months > 1) {
      const rows = g.roots.map((r) => {
        const near = list.find((i) => i.root === r && !i.next), nx = list.find((i) => i.root === r && i.next);
        return [FUT_NAME[r] ?? r, lastOf(nx) - lastOf(near)] as const;
      }).filter(([, sp]) => fin(sp));
      extra = `<div class="qc spread"><div class="qc-h"><b>轉倉價差</b><small>次月 − 近月</small></div>
        ${rows.map(([n, sp]) => `<div class="qc-row sp"><span>${n}</span><b class="${cls(sp)}">${sign(sp, 0)}</b></div>`).join('') || '<div class="muted">—</div>'}
        <div class="qc-c muted">${rows.length ? (rows[0][1] >= 0 ? '正價差：次月較貴' : '逆價差：次月較便宜') : ''}</div></div>`;
    }
    return `<div class="pd-sec">${g.name}</div>` + list.map(card).join('') + extra;
  }).join('');
}

function frame() {
  if (!mounted) return;
  if (dirty && !pointerHeld()) { dirty = false; renderGrid(); }
  for (const it of items) { const x = hub.quotes.get(keyOf(it.c)); if (x && performance.now() - x.flash < 800) { dirty = true; break; } }
  timer = setTimeout(() => requestAnimationFrame(frame), 250);
}

function setTab(id: string) {
  tab = id; LS.set('pdTab', id);
  picker?.setTarget(id);
  renderTabs();
  items.forEach((it) => hub.release(OWNER, it.c, ['Tick', 'BidAsk']));
  items = [];
  dirty = true;
  buildItems();
}

function bind(el: HTMLElement) {
  el.querySelector('#pd-tabs')!.addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('button');
    if (!b) return;
    if (b.dataset.act === 'add') {
      const name = prompt('新頁籤名稱', '')?.trim();
      if (!name) return;
      const id = 'g' + Date.now();
      store.update((d) => d.groups.push({ id, name, codes: [] }));
      setTab(id);
      return;
    }
    if (b.dataset.tab && b.dataset.tab !== tab) setTab(b.dataset.tab);
  });
  // 自訂頁籤拖曳排序
  let dragTab = '';
  const tabs = el.querySelector('#pd-tabs')!;
  tabs.addEventListener('dragstart', (ev) => { dragTab = (ev.target as HTMLElement).dataset.tab ?? ''; });
  tabs.addEventListener('dragover', (ev) => ev.preventDefault());
  tabs.addEventListener('drop', (ev) => {
    const over = (ev.target as HTMLElement).closest<HTMLElement>('[draggable][data-tab]')?.dataset.tab;
    if (!dragTab || !over || dragTab === over) return;
    store.update((d) => {
      const g = d.groups.find((x) => x.id === dragTab)!;
      const rest = d.groups.filter((x) => x.id !== dragTab);
      rest.splice(rest.findIndex((x) => x.id === over), 0, g);
      d.groups = rest;
    });
  });
  el.querySelector('#pd-tools')!.addEventListener('click', (ev) => {
    const act = (ev.target as HTMLElement).dataset.act;
    const g = store.data.groups.find((x) => x.id === tab);
    if (!g) return;
    if (act === 'ren') { const n = prompt('頁籤新名稱', g.name)?.trim(); if (n) store.update(() => { g.name = n; }); }
    if (act === 'del') {
      if (store.data.groups.length <= 1) { alert('至少要保留一個自訂頁籤'); return; }
      if (confirm(`刪除頁籤「${g.name}」（${g.codes.length} 檔）？`)) { store.update((d) => { d.groups = d.groups.filter((x) => x.id !== g.id); }); setTab('hold'); }
    }
  });
  const grid = el.querySelector('#pd-grid')!;
  grid.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    const rm = t.closest<HTMLElement>('[data-rm]')?.dataset.rm;
    if (rm) {
      ev.stopPropagation();
      store.update(() => { const g = store.data.groups.find((x) => x.id === tab); if (g) g.codes = g.codes.filter((c) => c !== rm); });
      return;
    }
  });
  // 連點兩下才跳轉（單擊不動作，避免誤觸）
  grid.addEventListener('dblclick', (ev) => {
    const key = (ev.target as HTMLElement).closest<HTMLElement>('.qc[data-key]')?.dataset.key;
    const it = items.find((i) => keyOf(i.c) === key);
    if (it) openTA(it.c);
  });
  // 自訂頁籤內拖曳小卡排序
  let dragCard = '';
  grid.addEventListener('dragstart', (ev) => { dragCard = (ev.target as HTMLElement).closest<HTMLElement>('.qc')?.dataset.key ?? ''; });
  grid.addEventListener('dragover', (ev) => ev.preventDefault());
  grid.addEventListener('drop', (ev) => {
    const over = (ev.target as HTMLElement).closest<HTMLElement>('.qc[draggable]')?.dataset.key;
    const g = store.data.groups.find((x) => x.id === tab);
    if (!g || !dragCard || !over || dragCard === over) return;
    store.update(() => {
      const arr = g.codes.filter((c) => c !== dragCard);
      arr.splice(arr.indexOf(over), 0, dragCard);
      g.codes = arr;
    });
  });
}

export const productsPage: Page = {
  id: 'products',
  title: '報價',
  mount(el) {
    mounted = true;
    dirty = true;
    el.innerHTML = TEMPLATE;
    bind(el);
    account.use(OWNER);
    renderTabs();
    chain = new TChain(document.getElementById('pd-chain')!, (o) => picker?.addContract(o));
    picker = new Picker(document.getElementById('pd-search')!, store.data.groups.some((g) => g.id === tab) ? tab : null);
    catalog.ensure(); // 背景建立股票名稱索引（已有且未過期就略過）
    cleanups.push(hub.on('change', () => { dirty = true; }));
    cleanups.push(account.on(() => { if (tab === 'hold') buildItems(); else dirty = true; renderTabs(); }));
    cleanups.push(store.on(() => { renderTabs(); if (tab !== 'hold' && tab !== 'fut') buildItems(); }));
    // 期貨換月：每分鐘重抓微台近月／次月
    const t = setInterval(async () => {
      const before = futList.map((f) => f.c.code).join();
      await loadFutures();
      if (tab === 'fut' && futList.map((f) => f.c.code).join() !== before) setTab('fut');
    }, 60_000);
    cleanups.push(() => clearInterval(t));
    // 選擇權小卡：IV／Delta 需要的價平快照與未平倉資料
    const to = setInterval(refreshOptData, 15_000);
    cleanups.push(() => clearInterval(to));
    pruneExpired().catch(() => undefined);   // 到期的期貨／選擇權自動下架
    store.load();
    buildItems();
    frame();
  },
  unmount() {
    mounted = false;
    clearTimeout(timer);
    cleanups.splice(0).forEach((f) => f());
    chain?.destroy(); chain = null;
    picker?.destroy(); picker = null;
    hub.releaseAll(OWNER);
    account.unuse(OWNER);
    items = [];
  },
};
