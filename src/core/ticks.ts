// 逐筆成交：歷史（/data/ticks AllDay）與即時串流的合併（pitfalls #36）
//   - 不可設筆數上限丟掉舊資料：台積電一天數萬筆，丟掉早盤會讓大單統計少掉數億
//   - 載入歷史期間收到的即時成交要保留：只留比歷史最後一筆還新的；同一秒的以筆數對齊，避免重複
//   - 串流斷線期間的成交收不到：重新連上（或電腦睡醒）時重抓歷史再合併
import { hub } from './hub';
import type { Tick } from '../types';

/** hist：伺服器的整日逐筆（依時間排序）；live：載入期間／之後從串流收到的逐筆 */
export function mergeTicks(hist: Tick[], live: Tick[]): Tick[] {
  if (!hist.length) return live.slice();
  const lastT = hist[hist.length - 1].t;
  let sameSec = 0;
  for (let i = hist.length - 1; i >= 0 && hist[i].t === lastT; i--) sameSec++;
  const out = hist.slice();
  let skip = sameSec;
  for (const t of live) {
    if (t.t < lastT) continue;                       // 歷史已含
    if (t.t === lastT && skip > 0) { skip--; continue; } // 同一秒：歷史已有的筆數略過
    out.push(t);
  }
  return out;
}

/** 串流從斷線恢復時呼叫 fn（狀態 live 會隨心跳一直送，只在「非 live → live」時觸發）；另外電腦睡醒／分頁隱藏超過 1 分鐘回來也觸發 */
export function onResync(fn: () => void): () => void {
  let down = false;
  const off = hub.on('status', (s) => {
    if (s !== 'live') down = true;
    else if (down) { down = false; fn(); }
  });
  let hiddenAt = 0;
  const vis = () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > 60_000) { hiddenAt = 0; fn(); }
  };
  document.addEventListener('visibilitychange', vis);
  return () => { off(); document.removeEventListener('visibilitychange', vis); };
}
