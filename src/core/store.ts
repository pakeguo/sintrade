// 使用者設定（自選股群組、大單門檻…）
// 經由 phone-server（http://localhost:5180 或手機）開啟時存在電腦上的 mywatch-store.json → 電腦手機同步；
// 從 shioaji server（/apps/mywatch/）開啟時改連 http://localhost:5180/mw/store（跨站，轉接站允許本機來源）；轉接站沒開 → 退回瀏覽器 localStorage。
import { LS } from './util';

export interface WatchGroup { id: string; name: string; codes: string[] }
export interface StoreData {
  groups: WatchGroup[];
  bigTiers: [number, number, number]; // 大單門檻（元）：中實戶、大戶、法人級
  bigLots: [number, number, number];  // 大單門檻（張）：中實戶、大戶、法人級（金額與張數都要達標，見 decisions.md）
}

const DEFAULTS: StoreData = {
  groups: [{ id: 'g1', name: '自選', codes: ['2330', '2317', '2454'] }],
  bigTiers: [1_000_000, 5_000_000, 20_000_000],
  bigLots: [3, 10, 50],
};

/** 只有預設的那一組（台積電、鴻海、聯發科）＝還沒被使用者改過 */
const isDefault = (d: Partial<StoreData>) =>
  !d.groups?.length || (d.groups.length === 1 && d.groups[0].codes.join() === DEFAULTS.groups[0].codes.join());

class Store {
  data: StoreData = { ...DEFAULTS, ...LS.getJSON<Partial<StoreData>>('store', {}) };
  synced = false;
  private url = '/mw/store';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<() => void>();

  /** 先試同網域（從轉接站 5180 開啟）；再試本機轉接站（從 127.0.0.1:8080/apps/mywatch/ 開啟，跨站） */
  async load() {
    for (const url of ['/mw/store', 'http://localhost:5180/mw/store']) {
      try {
        const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(4000) });
        if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) continue;
        const d = await r.json() as Partial<StoreData>;
        this.synced = true; this.url = url;
        // 轉接站上還沒有、或只有預設清單，而這個瀏覽器有自己改過的清單 → 以瀏覽器為準並上傳
        // （例：原本在 127.0.0.1:8080 開啟、清單存在那個網址的瀏覽器裡，後來改用 localhost:5180 開啟）
        const local = LS.getJSON<Partial<StoreData>>('store', {});
        if (isDefault(d) && !isDefault(local)) this.save();
        else this.data = { ...DEFAULTS, ...d };
        break;
      } catch { /* 下一個 */ }
    }
    this.emit();
  }

  save() {
    LS.setJSON('store', this.data);
    if (!this.synced) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      fetch(this.url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(this.data) })
        .catch(() => undefined);
    }, 500);
  }

  update(fn: (d: StoreData) => void) { fn(this.data); this.save(); this.emit(); }
  on(fn: () => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit() { this.listeners.forEach((f) => f()); }
}

export const store = new Store();
