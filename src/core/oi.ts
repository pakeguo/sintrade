// 臺指選擇權未平倉口數（期交所開放資料 DailyMarketReportOpt，前一交易日盤後資料）
// 期交所沒開 CORS → 由轉接站 phone-server.mjs 的 /mw/oi 代抓（同 core/inst.ts 的作法）
import { hub } from './hub';
import type { OptContract } from '../types';

export interface OIData { date: string; map: Map<string, number> }
let cache: { at: number; data: OIData } | null = null;
let loading: Promise<OIData> | null = null;
export let oiError = '';

/** 期交所的「契約月份（週別）」：月選＝YYYYMM；週三週選＝YYYYMMW{第幾個週三}；週五週選＝YYYYMMF{第幾個週五} */
export function monthWeekOf(o: OptContract): string {
  const ym = o.delivery_date.slice(0, 7).replace('-', '');
  if (o.root === 'TXO') return ym;
  const d = new Date(o.delivery_date + 'T00:00:00Z');
  const n = Math.ceil(d.getUTCDate() / 7);
  return `${ym}${d.getUTCDay() === 5 ? 'F' : 'W'}${n}`;
}
const keyOf = (mw: string, k: number, r: string) => `${mw}|${k}|${r}`;

async function fetchOI(): Promise<OIData> {
  if (hub.env === 'demo') return demo();
  const get = async (url: string) => {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(60_000) });
    const j = await r.json().catch(() => null) as { date: string; rows: [string, number, string, number, number][]; message?: string } | null;
    if (!r.ok || !j?.rows) throw new Error(j?.message ?? `HTTP ${r.status}`);
    return j;
  };
  let j;
  try { j = await get('/mw/oi'); } catch { j = await get('http://localhost:5180/mw/oi'); }
  return { date: j.date, map: new Map(j.rows.map(([mw, k, r, oi]) => [keyOf(mw, k, r), oi])) };
}

/** 載入（30 分鐘快取）；失敗時記下原因，回傳 null */
export async function loadOI(): Promise<OIData | null> {
  if (cache && Date.now() - cache.at < 30 * 60_000) return cache.data;
  loading ??= fetchOI().finally(() => { loading = null; });
  try {
    const data = await loading;
    cache = { at: Date.now(), data }; oiError = '';
    return data;
  } catch (e) {
    oiError = /fetch|network|abort|timeout/i.test(String(e)) ? '未平倉要由轉接站代抓：請執行 3-啟動轉接伺服器.bat' : String((e as Error)?.message ?? e);
    return null;
  }
}

/** 某個選擇權的未平倉口數（已載入時；沒有資料回傳 NaN） */
export function oiOf(o: OptContract): number {
  const v = cache?.data.map.get(keyOf(monthWeekOf(o), o.strike, o.right));
  return v ?? NaN;
}
export const oiDate = () => cache?.data.date ?? '';

/** DEMO：價平附近多、整數關卡特別多 */
async function demo(): Promise<OIData> {
  const map = new Map<string, number>();
  const F = hub.quotes.get(hub.futKey)?.last ?? 27800;
  for (const e of await import('./optchain').then((m) => m.loadTxoExpiries()).catch(() => [])) {
    for (const o of e.list) {
      const dist = Math.abs(o.strike - F) / 600;
      map.set(keyOf(monthWeekOf(o), o.strike, o.right), Math.round(Math.exp(-dist * dist) * 12000 * (o.strike % 500 === 0 ? 2 : 1) * (o.right === 'P' ? 1.1 : 1)));
    }
  }
  const d = new Date(Date.now() + 8 * 3600_000 - 86400_000).toISOString().slice(0, 10).replace(/-/g, '');
  return { date: d, map };
}
