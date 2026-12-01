// 關注清單（自選群組）裡的期貨／選擇權到期自動下架
// 開啟 App 時與每小時檢查一次：查不到合約（已下市）或結算日已過（isLive＝false，結算日 13:30 後）就從所有群組移除
import { hub } from './hub';
import { guessType, known } from './nav';
import { store } from './store';
import { isLive, normDate } from './util';
import type { Contract } from '../types';

export async function pruneExpired(): Promise<string[]> {
  const codes = [...new Set(store.data.groups.flatMap((g) => g.codes))].filter((c) => guessType(c) !== 'STK');
  const expired: string[] = [];
  for (const code of codes) {
    let c: Contract | null = known.get(code) ?? null;
    if (!c) {
      try { c = await hub.be.resolve(code, guessType(code)); known.set(code, c); }
      catch (e) { if (/404|not.?found|找不到|不存在/i.test(String((e as Error)?.message ?? e))) expired.push(code); continue; }
    }
    const dd = (c as { delivery_date?: string }).delivery_date;
    if (dd && !isLive(normDate(dd))) expired.push(code);
  }
  if (expired.length) {
    const gone = new Set(expired);
    store.update((d) => { for (const g of d.groups) g.codes = g.codes.filter((x) => !gone.has(x)); });
    console.info('到期商品已從關注清單移除', expired);
  }
  return expired;
}

let timer: ReturnType<typeof setInterval> | undefined;
export function startPruneExpired() {
  if (timer) return;
  setTimeout(() => { pruneExpired().catch(() => undefined); }, 8000);   // 等行情與群組載入完
  timer = setInterval(() => { pruneExpired().catch(() => undefined); }, 60 * 60_000);
}
