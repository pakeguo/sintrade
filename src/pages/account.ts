// 帳務頁（需求：docs/ai/requirements.md 第 1、3、6 輪）
//   上：期貨權益與風險｜組合 Greeks｜證券摘要與交割款
//   中：期權部位（即時損益、Delta、IV）｜到期損益圖
//   下：證券庫存（今日損益、市值佔比）、手續費折讓（每月，依永豐對帳單規則估算，core/fees.ts）
//   底：已實現損益（自選期間、每日長條圖、明細）
import { greeks, impliedVol, price as bsPrice, yearsToExpiry } from '../bs';
import { account, F_SLOT_TEXT, type Position } from '../core/account';
/** 期權帳務查詢時間：11/27 08:45 */
const fqTime = (t: number) => new Date(t + 8 * 3600_000).toISOString().slice(5, 16).replace('-', '/').replace('T', ' ');
import { hub, keyOf } from '../core/hub';
import { type Expiry, fair, rowsOf, synthetic } from '../core/optchain';
import { cls, esc, fin, fmt, fmtP, sign, tpeNow, tpeToday, pointerHeld } from '../core/util';
import { dividendsByCode, FEE, monthFees } from '../core/fees';
import { openShareModal, renderShareCard } from '../ui/sharecard';
import { openStockDetail } from '../ui/stockdetail';
import type { Page } from './page';

const OWNER = 'account-page';

const TEMPLATE = `
<section class="ov acct">
  <div class="ov-row three">
    <div class="card ov-card" id="ac-margin"></div>
    <div class="card ov-card" id="ac-greeks"></div>
    <div class="card ov-card" id="ac-stk"></div>
  </div>
  <div class="ov-row two ac-frow">
    <div class="card ov-card" id="ac-fpos"></div>
    <div class="card ov-card"><div class="ct">到期損益圖<span class="tip" title="橫軸＝結算時的指數；實線＝到期損益，虛線＝目前（以現在的 IV 估算）。黃點＝損益兩平">?</span>
      <span class="ct-r lgd"><i class="l-fut"></i>到期　<i class="l-now"></i>目前</span></div><div id="ac-payoff" class="payoff"></div></div>
  </div>
  <div class="card ov-card" id="ac-spos"></div>
  <div class="card ov-card">
    <div class="ct">證券手續費折讓<span class="tip" title="依永豐月對帳單的規則估算：每筆手續費＝成交金額×0.1425%（捨去）；當月累計成交前 100 萬『大戶投電子首百萬 2 折』，其後『電子單預設』2.2 折，逐筆計算。實際以永豐月對帳單為準">?</span>
      <span class="ct-r"><select id="fee-m" class="ac-fee-m"></select></span></div>
    <div id="ac-fee"></div>
  </div>
  <div class="card ov-card">
    <div class="ct">已實現損益
      <span class="ct-r rl-ctl">
        <button data-r="today">今日</button><button data-r="week">本週</button><button data-r="month">本月</button><button data-r="year">今年</button>
        <input type="date" id="rl-b"> ～ <input type="date" id="rl-e">
        <button id="rl-share" class="rl-share" title="把這段期間的成交損益明細做成圖卡（適合 LINE）">分享</button>
      </span></div>
    <div id="ac-realized"></div>
  </div>
</section>`;

let mounted = false;
let dirty = true;
let timer: ReturnType<typeof setTimeout> | undefined;
const cleanups: (() => void)[] = [];

const money = (n: number) => (fin(n) ? sign(n, 0) : '—');
const posName = (code: string) => {
  const m = account.mapped.get(code);
  if (m?.kind === 'fut') return code === hub.futKey ? hub.futName : code;
  const o = code.match(/^([A-Z0-9]{3})(\d{4})(\d{2})(\d+)([CP])$/);
  if (o) return `${o[1]} ${+o[3]}月 ${o[4]} ${o[5] === 'C' ? '買權' : '賣權'}`;
  return code;
};

// ───────── 期權部位的 Greeks ─────────
interface PosCalc {
  p: Position; pnl: number; last: number; sgn: number; mult: number;
  kind?: 'fut' | 'opt'; iv: number; delta: number; gamma: number; theta: number; vega: number; // 部位合計（已乘口數×乘數）
  F: number; T: number; K: number; right?: 'C' | 'P'; expiry?: Expiry;
}
const fCache = new Map<Expiry, number>();
function calcPositions(): PosCalc[] {
  fCache.clear();
  return account.state.futPos.map((p) => {
    const m = account.mapped.get(p.code);
    const sgn = p.direction === 'Sell' ? -1 : 1;
    const mult = m?.mult ?? NaN;
    const last = m ? hub.quotes.get(keyOf(m.contract))?.last ?? p.last_price : p.last_price;
    const base: PosCalc = { p, pnl: account.futPnl(p), last, sgn, mult, kind: m?.kind, iv: NaN, delta: NaN, gamma: 0, theta: 0, vega: 0, F: NaN, T: NaN, K: NaN };
    if (m?.kind === 'fut') return { ...base, delta: sgn * p.quantity * mult };
    if (m?.kind === 'opt' && m.opt && m.expiry) {
      let F = fCache.get(m.expiry);
      if (F === undefined) { F = synthetic(rowsOf(m.expiry)); fCache.set(m.expiry, F); }
      const T = yearsToExpiry(m.expiry.date);
      const px = fair(keyOf(m.contract));
      const iv = impliedVol(fin(px) ? px : last, F, m.opt.strike, T, m.opt.right);
      const g = fin(iv) ? greeks(F, m.opt.strike, T, iv, m.opt.right) : null;
      const k = sgn * p.quantity * mult;
      return { ...base, iv, F, T, K: m.opt.strike, right: m.opt.right, expiry: m.expiry,
        delta: g ? k * g.delta : NaN, gamma: g ? k * g.gamma : 0, theta: g ? k * g.theta : 0, vega: g ? k * g.vega : 0 };
    }
    return base;
  });
}

// ───────── 上排 ─────────
function renderMargin() {
  const el = document.getElementById('ac-margin')!;
  const s = account.state, m = s.margin;
  const risk = m?.risk_indicator ?? NaN;
  const riskCls = !fin(risk) || risk >= 900 ? '' : risk < 100 ? 'danger' : risk < 150 ? 'warn' : 'ok';
  el.innerHTML = `<div class="ct">期貨權益與風險<span class="tip" title="風險指標低於 150% 黃色、低於 100% 紅色；低於 25% 期貨商會結清部位">?</span>
      <span class="ct-r">${s.fAccount ? esc(s.fAccount.broker_id + '-' + s.fAccount.account_id) : ''}</span></div>
    ${s.fQueriedAt ? `<div class="muted ac-fq" title="期貨商限制查詢次數：每天 ${F_SLOT_TEXT} 各查一次">帳務資料時間 ${fqTime(s.fQueriedAt)}（每天 ${F_SLOT_TEXT} 更新）</div>` : ''}
    ${m ? `<div class="cm">${fmt(m.equity)}</div>
      <div class="kv2"><span>風險指標</span><b class="risk ${riskCls}">${fin(risk) && risk < 900 ? risk.toFixed(0) + '%' : '無部位'}</b></div>
      <div class="kv2"><span>可用保證金</span><b>${fmt(m.available_margin)}</b></div>
      <div class="kv2"><span>原始／維持保證金</span><b>${fmt(m.initial_margin)} ／ ${fmt(m.maintenance_margin)}</b></div>
      <div class="kv2"><span>昨日／今日餘額</span><b>${fmt(m.yesterday_balance)} ／ ${fmt(m.today_balance)}</b></div>`
    : s.errors.margin ? `<div class="note">查詢失敗：${esc(s.errors.margin)}</div>` : s.ready && !s.fAccount ? '<div class="note">沒有期權帳戶</div>' : '<div class="muted">查詢中…</div>'}`;
}

function renderGreeks(pcs: PosCalc[]) {
  const el = document.getElementById('ac-greeks')!;
  const sum = (k: 'delta' | 'gamma' | 'theta' | 'vega') => pcs.reduce((s, x) => s + (fin(x[k]) ? x[k] : 0), 0);
  const d = sum('delta'), g = sum('gamma'), th = sum('theta'), v = sum('vega');
  const any = pcs.length > 0;
  el.innerHTML = `<div class="ct">組合 Greeks<span class="tip" title="Delta：約當台指期口數（大台 1 口＝每點 200 元）；Theta：每過一天時間價值收支；Vega：IV 每變動 1 個百分點的損益">?</span></div>
    ${any ? `<div class="kpis">
      <div><span>Delta（約當大台）</span><b class="${cls(d)}">${fin(d) ? sign(d / 200, 2) + ' 口' : '—'}</b><small>指數每漲 1 點 ${money(d)} 元</small></div>
      <div><span>Theta（每天）</span><b class="${cls(th)}">${money(th)}</b><small>${th >= 0 ? '時間站在你這邊' : '每天付出時間價值'}</small></div>
      <div><span>Gamma（每漲 100 點）</span><b class="${cls(g)}">${fin(g) ? sign((g * 100) / 200, 2) + ' 口' : '—'}</b><small>${g >= 0 ? '上漲時 Delta 增加' : '上漲時 Delta 減少'}</small></div>
      <div><span>Vega（IV +1%）</span><b class="${cls(v)}">${money(v)}</b><small>${v >= 0 ? '波動放大有利' : '波動放大不利'}</small></div>
    </div>` : `<div class="muted">${account.state.ready ? '目前沒有期權部位' : '查詢中…'}</div>`}`;
}

function renderStkSummary() {
  const el = document.getElementById('ac-stk')!;
  const s = account.state;
  if (s.ready && !s.sAccount) {
    el.innerHTML = '<div class="ct">證券帳戶</div><div class="note">API Key 尚未綁定證券帳戶</div>'; return;
  }
  let mv = 0, unreal = 0, today = 0;
  for (const p of s.stkPos) {
    const x = hub.quotes.get(p.code);
    const last = x?.last ?? p.last_price, sg = p.direction === 'Sell' ? -1 : 1;
    mv += last * p.quantity * 1000;
    unreal += account.stockPnl(p);
    const d = account.stockDayPnl(p);
    if (fin(d)) today += d;
  }
  const st = [...s.settlements].sort((a, b) => a.T - b.T);
  el.innerHTML = `<div class="ct">證券帳戶<span class="ct-r">${s.sAccount ? esc(s.sAccount.broker_id + '-' + s.sAccount.account_id) : ''}</span></div>
    <div class="cm">${s.stkPos.length ? fmt(mv) : '—'}</div>
    <div class="kv2"><span>未實現損益<span class="tip" title="永豐帳務 API 回報的損益（約 15 秒更新一次）">?</span></span><b class="${cls(unreal)}">${money(unreal)}</b></div>
    <div class="kv2"><span>今日損益</span><b class="${cls(today)}">${money(today)}</b></div>
    ${st.length ? `<div class="settle">${st.map((x) => `<div><span>${x.T === 0 ? '今日' : `T+${x.T}`}交割</span>
      <b class="${cls(x.amount)}">${money(x.amount)}</b></div>`).join('')}</div>` : ''}`;
}

// ───────── 期權部位表 ─────────
function renderFutPos(pcs: PosCalc[]) {
  const el = document.getElementById('ac-fpos')!;
  const s = account.state;
  const total = pcs.reduce((x, c) => x + (fin(c.pnl) ? c.pnl : 0), 0);
  el.innerHTML = `<div class="ct">期權部位<span class="ct-r">未實現 <b class="${cls(total)}">${money(total)}</b></span></div>
    ${pcs.length ? `<div class="tbl-wrap"><table class="grid"><thead><tr>
      <th>商品</th><th>方向</th><th class="r">口數</th><th class="r">成本</th><th class="r">現價</th><th class="r">損益</th>
      <th class="r">Delta</th><th class="r">IV</th><th class="r">到期</th></tr></thead><tbody>
      ${pcs.map((c) => `<tr>
        <td title="${esc(c.p.code)}"><b>${esc(posName(c.p.code))}</b>${account.mapped.has(c.p.code) ? '' : '<small class="muted"> 15秒</small>'}</td>
        <td class="${c.sgn > 0 ? 'up' : 'down'}">${c.sgn > 0 ? '買' : '賣'}</td>
        <td class="r">${c.p.quantity}</td><td class="r">${fmtP(c.p.price)}</td>
        <td class="r">${fmtP(c.last)}</td><td class="r b ${cls(c.pnl)}">${money(c.pnl)}</td>
        <td class="r">${fin(c.delta) ? sign(c.delta / 200, 2) : '—'}</td>
        <td class="r">${fin(c.iv) ? (c.iv * 100).toFixed(1) + '%' : ''}</td>
        <td class="r">${c.expiry ? `${c.expiry.label}<small class="muted"> ${Math.max(0, Math.ceil(c.T * 365))}天</small>` : ''}</td></tr>`).join('')}
    </tbody></table></div>` : `<div class="muted">${s.errors.futPos ? '查詢失敗：' + esc(s.errors.futPos) : s.ready ? '目前沒有期權部位' : '查詢中…'}</div>`}`;
}

// ───────── 到期損益圖（SVG） ─────────
function renderPayoff(pcs: PosCalc[]) {
  const el = document.getElementById('ac-payoff')!;
  const legs = pcs.filter((c) => (c.kind === 'opt' && fin(c.K)) || c.kind === 'fut');
  if (!legs.length) { el.innerHTML = `<div class="muted ac-empty">${account.state.ready ? '沒有可繪製的期權部位' : '查詢中…'}</div>`; return; }
  const optF = legs.find((c) => fin(c.F))?.F;
  const center = fin(optF ?? NaN) ? optF! : hub.quotes.get(hub.futKey)?.last ?? NaN;
  if (!fin(center)) { el.innerHTML = '<div class="muted ac-empty">等待行情…</div>'; return; }
  const spread = Math.max(1200, ...legs.filter((c) => fin(c.K)).map((c) => Math.abs(c.K - center) * 1.6));
  const lo = center - spread, hi = center + spread, N = 120;
  const xs = Array.from({ length: N + 1 }, (_, i) => lo + ((hi - lo) * i) / N);
  const atExpiry = (S: number) => legs.reduce((sum, c) => {
    const q = c.sgn * c.p.quantity * c.mult;
    if (c.kind === 'fut') return sum + q * (S - c.p.price);
    const intrinsic = Math.max(0, c.right === 'C' ? S - c.K : c.K - S);
    return sum + q * (intrinsic - c.p.price);
  }, 0);
  const now = (S: number) => legs.reduce((sum, c) => {
    const q = c.sgn * c.p.quantity * c.mult;
    if (c.kind === 'fut') return sum + q * (S - c.p.price);
    const F = c.F + (S - center);
    const v = fin(c.iv) ? bsPrice(F, c.K, c.T, c.iv, c.right!) : Math.max(0, c.right === 'C' ? F - c.K : c.K - F);
    return sum + q * (v - c.p.price);
  }, 0);
  const ye = xs.map(atExpiry), yn = xs.map(now);
  const ymin = Math.min(0, ...ye, ...yn), ymax = Math.max(0, ...ye, ...yn);
  const W = el.clientWidth || 400, H = el.clientHeight || 260, pl = 8, pr = 64, pt = 10, pb = 22;
  const X = (x: number) => pl + ((x - lo) / (hi - lo)) * (W - pl - pr);
  const Y = (y: number) => pt + (1 - (y - ymin) / (ymax - ymin || 1)) * (H - pt - pb);
  const path = (ys: number[]) => ys.map((y, i) => `${i ? 'L' : 'M'}${X(xs[i]).toFixed(1)},${Y(y).toFixed(1)}`).join('');
  // 損益兩平：到期曲線穿越 0 的位置
  const bes: number[] = [];
  for (let i = 1; i < xs.length; i++) {
    if ((ye[i - 1] < 0) !== (ye[i] < 0)) bes.push(xs[i - 1] + ((0 - ye[i - 1]) / (ye[i] - ye[i - 1])) * (xs[i] - xs[i - 1]));
  }
  // 獲利區塊（到期曲線在 0 之上）上色
  const area = (positive: boolean) => {
    const zero = Y(0);
    return xs.map((x, i) => `${i ? 'L' : 'M'}${X(x).toFixed(1)},${(positive ? Math.min(Y(ye[i]), zero) : Math.max(Y(ye[i]), zero)).toFixed(1)}`).join('')
      + `L${X(hi).toFixed(1)},${zero}L${X(lo).toFixed(1)},${zero}Z`;
  };
  const ticks = [ymin, 0, ymax].filter((v, i, a) => a.indexOf(v) === i);
  const fut = hub.quotes.get(hub.futKey)?.last ?? NaN;
  el.innerHTML = `<svg width="${W}" height="${H}" class="po">
    <path d="${area(true)}" fill="rgba(240,82,79,.12)"/><path d="${area(false)}" fill="rgba(34,176,125,.12)"/>
    <line x1="${pl}" x2="${W - pr}" y1="${Y(0)}" y2="${Y(0)}" class="po-zero"/>
    ${fin(fut) && fut > lo && fut < hi ? `<line x1="${X(fut)}" x2="${X(fut)}" y1="${pt}" y2="${H - pb}" class="po-now"/><text x="${X(fut) + 4}" y="${pt + 10}" class="po-t">現在 ${fmt(fut)}</text>` : ''}
    <path d="${path(yn)}" class="po-l-now"/><path d="${path(ye)}" class="po-l-exp"/>
    ${bes.map((b) => `<circle cx="${X(b)}" cy="${Y(0)}" r="4" class="po-be"/><text x="${X(b)}" y="${Y(0) + 16}" text-anchor="middle" class="po-t be">${fmt(b)}</text>`).join('')}
    ${ticks.map((v) => `<text x="${W - pr + 6}" y="${Y(v) + 4}" class="po-t">${v === 0 ? '0' : (v / 1e4).toFixed(1) + '萬'}</text>`).join('')}
    <text x="${pl}" y="${H - 6}" class="po-t">${fmt(lo)}</text><text x="${W - pr}" y="${H - 6}" text-anchor="end" class="po-t">${fmt(hi)}</text>
  </svg>`;
}

// ───────── 證券庫存 ─────────
let divs = new Map<string, number>();   // 各股累計領息（fees.dividendsByCode）
let divBusy = false;
async function loadDivs() {
  const a = account.state.sAccount;
  if (!a || divBusy) return;
  divBusy = true;
  try { divs = await dividendsByCode(a); } catch { /* 保留舊值 */ } finally { divBusy = false; }
  dirty = true;
}
function renderStkPos() {
  const el = document.getElementById('ac-spos')!;
  const s = account.state;
  const rows = s.stkPos.map((p) => {
    const x = hub.quotes.get(p.code);
    const last = x?.last ?? p.last_price, ref = x?.ref ?? NaN, sg = p.direction === 'Sell' ? -1 : 1;
    const mv = last * p.quantity * 1000, cost = p.price * p.quantity * 1000;
    const pnl = account.stockPnl(p);
    return { p, last, ref, mv, pnl, ret: cost ? (pnl / cost) * 100 : NaN, dayPct: (last / ref - 1) * 100,
      dayPnl: account.stockDayPnl(p), flash: x?.flash ?? 0, dir: x?.dir ?? 0 };
  });
  const totalMv = rows.reduce((a, r) => a + (fin(r.mv) ? r.mv : 0), 0);
  const now = performance.now();
  el.innerHTML = `<div class="ct">證券庫存<span class="ct-r">${rows.length} 檔　市值 <b>${fmt(totalMv)}</b></span></div>
    ${!s.sAccount && s.ready ? '<div class="note">API Key 尚未綁定證券帳戶</div>' : rows.length ? `<div class="tbl-wrap"><table class="grid"><thead><tr>
      <th>股票</th><th class="r">張數</th><th class="r">成本</th><th class="r">現價</th><th class="r">今日漲跌</th><th class="r">今日損益</th>
      <th class="r">市值</th><th>佔比</th><th class="r">未實現損益<span class="tip" title="永豐帳務 API 回報的損益（約 15 秒更新一次）">?</span></th><th class="r">報酬率</th>
      <th class="r">累計領息<span class="tip" title="永豐庫存明細每一筆的配息（ex_dividends）合計；只含目前還在庫存的部分。點個股可看每一筆">?</span></th></tr></thead><tbody>
      ${rows.sort((a, b) => b.mv - a.mv).map((r) => `<tr data-code="${esc(r.p.code)}" class="link">
        <td><b>${esc(account.nameOf(r.p.code))}</b> <small class="muted">${esc(r.p.code)}</small></td>
        <td class="r">${r.p.quantity}${r.p.direction === 'Sell' ? '<small class="muted"> 券</small>' : ''}</td>
        <td class="r">${fmtP(r.p.price)}</td>
        <td class="r b ${cls(r.dayPct)}${now - r.flash < 700 ? (r.dir > 0 ? ' fu' : ' fd') : ''}">${fmtP(r.last)}</td>
        <td class="r ${cls(r.dayPct)}">${fin(r.dayPct) ? sign(r.dayPct, 2) + '%' : '—'}</td>
        <td class="r ${cls(r.dayPnl)}">${money(r.dayPnl)}</td>
        <td class="r">${fmt(r.mv)}</td>
        <td class="share"><div class="sbar"><i style="width:${totalMv ? (r.mv / totalMv) * 100 : 0}%"></i></div><small>${totalMv ? ((r.mv / totalMv) * 100).toFixed(1) + '%' : ''}</small></td>
        <td class="r b ${cls(r.pnl)}">${money(r.pnl)}</td>
        <td class="r ${cls(r.ret)}">${fin(r.ret) ? sign(r.ret, 2) + '%' : '—'}</td>
        <td class="r ac-div">${divs.has(r.p.code) && fin(divs.get(r.p.code)!) ? fmt(divs.get(r.p.code)!) : '—'}</td></tr>`).join('')}
    </tbody></table></div>` : `<div class="muted">${s.errors.stkPos ? '查詢失敗：' + esc(s.errors.stkPos) : s.ready ? '目前沒有庫存' : '查詢中…'}</div>`}`;
}

// ───────── 證券手續費折讓（每月） ─────────
let feeSeq = 0;
const won = (n: number) => (fin(n) ? fmt(Math.round(n)) : '—');
async function loadFee() {
  const el = document.getElementById('ac-fee');
  const m = (document.getElementById('fee-m') as HTMLSelectElement | null)?.value;
  if (!el || !m) return;
  const seq = ++feeSeq;
  if (!el.innerHTML) el.innerHTML = '<div class="muted">查詢中…</div>';
  try {
    if (!account.state.ready) await account.refresh();
    const r = await monthFees(m);
    if (seq !== feeSeq || !mounted) return;
    const pct = (d: number) => `${Math.round(d * 100) / 10} 折`;
    el.innerHTML = `<div class="rl-sum ac-fee-sum">
        <div><span>當月成交金額</span><b>${won(r.amount)}</b><small class="muted">${r.trades.length} 筆</small></div>
        <div><span>原價手續費</span><b>${won(r.fee)}</b><small class="muted">0.1425%</small></div>
        <div><span>首百萬 ${pct(FEE.d1)}折讓</span><b class="up">${won(r.rebate1)}</b><small class="muted">成交 ${won(r.base1)}</small></div>
        <div><span>其後 ${pct(FEE.d2)}折讓</span><b class="up">${won(r.rebate2)}</b><small class="muted">成交 ${won(r.base2)}</small></div>
        <div><span>預估折讓合計</span><b class="up">${won(r.rebate)}</b><small class="muted">退回金額</small></div>
        <div><span>折後實付手續費</span><b>${won(r.net)}</b><small class="muted">${r.amount ? `實際費率 ${((r.net / r.amount) * 100).toFixed(4)}%` : ''}</small></div>
      </div>
      ${r.trades.length ? `<details class="rl-detail"><summary>成交明細（${r.trades.length} 筆）</summary><div class="tbl-wrap"><table class="grid"><thead><tr>
        <th>日期</th><th>買賣</th><th>證券</th><th class="r">股數</th><th class="r">單價</th><th class="r">成交金額</th><th class="r">手續費</th></tr></thead><tbody>
        ${r.trades.map((t) => `<tr><td>${t.date}</td><td class="${t.side === 'B' ? 'up' : 'down'}">${t.side === 'B' ? '買進' : '賣出'}</td>
          <td>${esc(`${account.nameOf(t.code)} ${t.code}`)}</td><td class="r">${fmt(t.qty)}</td><td class="r">${fmtP(t.price)}</td>
          <td class="r">${won(t.amount)}</td><td class="r">${won(t.fee)}</td></tr>`).join('')}
      </tbody></table></div></details>` : '<div class="muted">這個月沒有證券成交</div>'}`;
  } catch (err) {
    if (seq === feeSeq) el.innerHTML = `<div class="note">查詢失敗：${esc(String((err as Error)?.message ?? err))}</div>`;
  }
}
function initFeeMonths() {
  const sel = document.getElementById('fee-m') as HTMLSelectElement;
  const t = tpeNow();
  const opts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - i, 1));
    const ym = d.toISOString().slice(0, 7);
    opts.push(`<option value="${ym}">${i === 0 ? '本月' : i === 1 ? '上月' : ''} ${+ym.slice(0, 4)}/${+ym.slice(5)}</option>`);
  }
  sel.innerHTML = opts.join('');
  sel.addEventListener('change', () => { document.getElementById('ac-fee')!.innerHTML = ''; loadFee(); });
}

// ───────── 已實現損益（自選期間） ─────────
let rlSeq = 0;
/** 最近一次查到的已實現損益（分享圖卡用，跟著目前選的期間） */
let rlLast: { b: string; e: string; rows: Awaited<ReturnType<typeof account.queryRealized>> } | null = null;
async function loadRealized() {
  rlLast = null;
  const b = (document.getElementById('rl-b') as HTMLInputElement).value;
  const e = (document.getElementById('rl-e') as HTMLInputElement).value;
  const el = document.getElementById('ac-realized')!;
  if (!b || !e || b > e) { el.innerHTML = '<div class="muted">請選擇正確的起訖日期</div>'; return; }
  const seq = ++rlSeq;
  el.innerHTML = '<div class="muted">查詢中…</div>';
  try {
    if (!account.state.ready) await account.refresh();
    const rows = await account.queryRealized(b, e);
    if (seq !== rlSeq || !mounted) return;
    rlLast = { b, e, rows };
    const byDay = new Map<string, number>();
    for (const r of rows) byDay.set(r.date, (byDay.get(r.date) ?? 0) + r.pnl);
    const days = [...byDay.entries()].sort((x, y) => x[0].localeCompare(y[0]));
    const sumF = rows.filter((r) => r.account === 'F').reduce((a, r) => a + r.pnl, 0);
    const sumS = rows.filter((r) => r.account === 'S').reduce((a, r) => a + r.pnl, 0);
    const win = days.filter((d) => d[1] > 0).length;
    const mx = Math.max(1, ...days.map((d) => Math.abs(d[1])));
    el.innerHTML = `<div class="rl-sum">
        <div><span>合計（證券）</span><b class="${cls(sumF + sumS)}">${money(sumF + sumS)}</b></div>
        <div><span>期權<span class="tip" title="期貨商限制查詢次數：期權帳務只在每天 ${F_SLOT_TEXT} 查詢，自選期間的期權已實現損益不再查詢。今日期權已實現見總覽「今日損益」">?</span></span><b class="muted">暫停查詢</b></div>
        <div><span>證券</span><b class="${cls(sumS)}">${money(sumS)}</b></div>
        <div><span>獲利天數</span><b>${win} / ${days.length}</b></div>
      </div>
      ${days.length ? `<div class="rl-bars">${days.map(([d, v]) => `<div class="rl-b" title="${d}　${money(v)}">
        <div class="rl-up">${v > 0 ? `<i style="height:${(v / mx) * 100}%"></i>` : ''}</div>
        <div class="rl-dn">${v < 0 ? `<i style="height:${(-v / mx) * 100}%"></i>` : ''}</div>
        <small>${+d.slice(8)}</small></div>`).join('')}</div>
      <details class="rl-detail"><summary>明細（${rows.length} 筆）</summary><div class="tbl-wrap"><table class="grid"><thead><tr>
        <th>日期</th><th>帳戶</th><th>商品</th><th class="r">數量</th><th class="r">損益</th></tr></thead><tbody>
        ${[...rows].reverse().map((r) => `<tr><td>${r.date}</td><td>${r.account === 'F' ? '期權' : '證券'}</td>
          <td>${esc(r.account === 'S' ? `${account.nameOf(r.code)} ${r.code}` : posName(r.code))}</td>
          <td class="r">${r.quantity}</td><td class="r b ${cls(r.pnl)}">${money(r.pnl)}</td></tr>`).join('')}
      </tbody></table></div></details>` : '<div class="muted">這段期間沒有已實現損益</div>'}`;
  } catch (err) {
    if (seq === rlSeq) el.innerHTML = `<div class="note">查詢失敗：${esc(String((err as Error)?.message ?? err))}</div>`;
  }
}

/** 分享：用目前選的期間（今日／本週／本月／今年／自訂）產生損益圖卡 */
function shareRealized() {
  if (!rlLast) { alert('損益還在查詢中，請稍候再按分享'); return; }
  const { b, e, rows } = rlLast;
  const r = document.querySelector<HTMLElement>('.rl-ctl button.on[data-r]')?.dataset.r;
  const label = ({ today: '今日', week: '本週', month: '本月', year: '今年' } as Record<string, string>)[r ?? ''] ?? '自訂期間';
  const byDay = new Map<string, number>();
  for (const x of rows) byDay.set(x.date, (byDay.get(x.date) ?? 0) + x.pnl);
  const d = (x: string) => x.replace(/-/g, '/');
  const cv = renderShareCard({
    title: `已實現損益・${label}`,
    range: b === e ? d(b) : `${d(b)} – ${d(e)}`,
    total: rows.reduce((a, x) => a + x.pnl, 0),
    winDays: [...byDay.values()].filter((v) => v > 0).length, days: byDay.size,
    rows: rows.map((x) => ({ date: x.date, name: account.nameOf(x.code), code: x.code, qty: x.quantity, pnl: x.pnl })),
    note: '證券帳戶成交（期權帳務暫停查詢）',
  });
  openShareModal(cv, `損益_${label}_${b}${b === e ? '' : '_' + e}.png`);
}

function setRange(r: string) {
  const t = tpeNow();
  const today = tpeToday();
  let begin = today;
  if (r === 'week') { const wd = (t.getUTCDay() + 6) % 7; begin = tpeToday(-wd); }
  if (r === 'month') begin = today.slice(0, 8) + '01';
  if (r === 'year') begin = today.slice(0, 5) + '01-01';
  (document.getElementById('rl-b') as HTMLInputElement).value = begin;
  (document.getElementById('rl-e') as HTMLInputElement).value = today;
  document.querySelectorAll<HTMLElement>('.rl-ctl button').forEach((b) => b.classList.toggle('on', b.dataset.r === r));
  loadRealized();
}

// ───────── 主迴圈 ─────────
function frame() {
  if (!mounted) return;
  if (dirty && !pointerHeld()) {
    dirty = false;
    const pcs = calcPositions();
    // 沒有期權部位時收合 Greeks／部位／到期損益圖，證券庫存與已實現損益往上移
    const sec = document.querySelector('.acct');
    const none = account.state.ready && pcs.length === 0 && !account.state.errors.futPos;
    sec?.classList.toggle('ac-nofut', none);
    renderMargin(); renderGreeks(pcs); renderStkSummary(); renderFutPos(pcs); renderPayoff(pcs); renderStkPos();
  }
  timer = setTimeout(() => requestAnimationFrame(frame), 400);
}

/** 期權部位所屬到期日的整條鏈快照（算合成期貨與 IV 用） */
function loadChainSnapshots() {
  const exps = new Set<Expiry>();
  for (const m of account.mapped.values()) if (m.expiry) exps.add(m.expiry);
  for (const e of exps) hub.loadSnapshots(e.list);
}

export const accountPage: Page = {
  id: 'account',
  title: '帳務',
  mount(el) {
    mounted = true;
    dirty = true;
    el.innerHTML = TEMPLATE;
    account.use(OWNER);
    cleanups.push(hub.on('change', () => { dirty = true; }));
    cleanups.push(account.on(() => { dirty = true; loadChainSnapshots(); }));
    const onResize = () => { dirty = true; };
    window.addEventListener('resize', onResize);
    cleanups.push(() => window.removeEventListener('resize', onResize));
    const t = setInterval(loadChainSnapshots, 15_000);
    cleanups.push(() => clearInterval(t));
    el.querySelector('#rl-share')!.addEventListener('click', (ev) => { ev.stopPropagation(); shareRealized(); });
    el.querySelector('.rl-ctl')!.addEventListener('click', (ev) => {
      const r = (ev.target as HTMLElement).closest<HTMLElement>('button')?.dataset.r;
      if (r) setRange(r);
    });
    for (const id of ['rl-b', 'rl-e']) {
      document.getElementById(id)!.addEventListener('change', () => {
        document.querySelectorAll('.rl-ctl button').forEach((b) => b.classList.remove('on'));
        loadRealized();
      });
    }
    document.getElementById('ac-spos')!.addEventListener('click', (ev) => {
      const code = (ev.target as HTMLElement).closest<HTMLElement>('tr[data-code]')?.dataset.code;
      if (code) openStockDetail(code);   // 庫存明細：成交時間軸＋損益（視窗內可再到分析頁）
    });
    setRange('month');
    initFeeMonths();
    loadFee();
    const ft = setInterval(loadFee, 5 * 60_000);
    cleanups.push(() => clearInterval(ft));
    // 累計領息：帳務就緒後查一次，之後每 10 分鐘（只查證券帳戶的庫存明細）
    loadDivs();
    cleanups.push(account.on(() => { if (!divs.size && account.state.stkPos.length) loadDivs(); }));
    const dt = setInterval(loadDivs, 10 * 60_000);
    cleanups.push(() => clearInterval(dt));
    frame();
  },
  unmount() {
    mounted = false;
    clearTimeout(timer);
    cleanups.splice(0).forEach((f) => f());
    account.unuse(OWNER);
    hub.releaseAll(OWNER);
  },
};
