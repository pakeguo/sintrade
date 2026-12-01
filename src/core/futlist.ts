// 期貨商品清單（報價頁「期貨報價」頁籤、分析頁「期權」欄共用）
//   臺指期三種取近月＋次月，其他取近月；查不到的商品自動略過；結算後自動換月（pitfalls #1）
import { hub } from './hub';
import { FUT_NAME, known } from './nav';
import { isLive } from './util';
import type { FutContract } from '../types';

export const FUT_GROUPS: { name: string; months: number; roots: string[] }[] = [
  { name: '臺指期貨（近月／次月）', months: 2, roots: ['TXF', 'MXF', 'TMF'] },
  { name: '類股期貨（近月）', months: 1, roots: ['EXF', 'FXF', 'XIF', 'GTF', 'T5F'] },
  { name: '海外指數期貨（近月）', months: 1, roots: ['UDF', 'SPF', 'UNF', 'SXF'] },
  { name: '原物料期貨（近月）', months: 1, roots: ['GDF', 'TGF', 'BRF'] },
];

export interface FutItem { c: FutContract; name: string; sec: number; root: string; next: boolean }

let cache: { at: number; list: FutItem[] } | null = null;
let loading: Promise<FutItem[]> | null = null;

async function fetchAll(): Promise<FutItem[]> {
  const out: FutItem[] = [];
  const lists = await Promise.all(FUT_GROUPS.map((g) => Promise.all(g.roots.map((r) => hub.be.futuresList(r).catch(() => [] as FutContract[])))));
  FUT_GROUPS.forEach((g, gi) => g.roots.forEach((root, ri) => {
    const live = lists[gi][ri].filter((f) => isLive(f.delivery_date)).sort((a, b) => a.delivery_date.localeCompare(b.delivery_date)).slice(0, g.months);
    live.forEach((f, i) => {
      known.set(f.code, f);
      out.push({ c: f, sec: gi, root, next: i > 0,
        name: `${FUT_NAME[root] ?? root} ${Number((f.delivery_month ?? '').slice(4, 6)) || ''}月${g.months > 1 ? (i ? '・次月' : '・近月') : ''}` });
    });
  }));
  return out;
}

/** 載入（1 分鐘快取，兩個頁面共用）；全部查不到時沿用上次的清單 */
export async function loadFutList(): Promise<FutItem[]> {
  if (cache && Date.now() - cache.at < 60_000) return cache.list;
  loading ??= fetchAll().finally(() => { loading = null; });
  const list = await loading;
  if (list.length || !cache) cache = { at: Date.now(), list };
  return cache.list;
}
