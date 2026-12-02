// 使用者設定（自選股群組、大單門檻…）
// 經由 phone-server（http://localhost:5180 或手機）開啟時存在電腦上的 mywatch-store.json → 電腦手機同步；
// 從 shioaji server（/apps/mywatch/）開啟時改連 http://localhost:5180/mw/store（跨站，轉接站允許本機來源）；轉接站沒開 → 退回瀏覽器 localStorage。
//
// 安全規則（pitfalls #37：曾經因為直接採用轉接站的清單，把瀏覽器裡原本的清單蓋掉）：
//   1. 同步一律「三方合併」：以上次同步的版本（mw.storeBase）為基準，兩邊新增的都保留、只有明確刪除的才刪 → 不會整份覆蓋
//   2. 清單每次變動前，把舊版本存進備份（瀏覽器 mw.storeBak 最多 30 份；轉接站 mywatch-store-backups/ 最多 100 份）
//   3. 報價頁「↺ 還原清單」可從任一份備份還原
import { LS } from './util';

export interface WatchGroup { id: string; name: string; codes: string[] }
export interface StoreData {
  groups: WatchGroup[];
  bigTiers: [number, number, number]; // 大單門檻（元）：中實戶、大戶、法人級
  bigLots: [number, number, number];  // 大單門檻（張）：中實戶、大戶、法人級（金額與張數都要達標，見 decisions.md）
}
export interface Backup { at: number; src: string; groups: WatchGroup[] }

const DEFAULTS: StoreData = {
  groups: [{ id: 'g1', name: '自選', codes: ['2330', '2317', '2454'] }],
  bigTiers: [1_000_000, 5_000_000, 20_000_000],
  bigLots: [3, 10, 50],
};

/** 只有預設的那一組（台積電、鴻海、聯發科）＝還沒被使用者改過 */
const isDefault = (g?: WatchGroup[]) =>
  !g?.length || (g.length === 1 && g[0].codes.join() === DEFAULTS.groups[0].codes.join());
const sameGroups = (a?: WatchGroup[], b?: WatchGroup[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const countCodes = (g: WatchGroup[]) => g.reduce((s, x) => s + x.codes.length, 0);

/** 三方合併：base＝上次兩邊一致的版本；兩邊新增的都保留，只有某一邊「從 base 刪掉」的才刪 */
export function merge3(base: WatchGroup[], mine: WatchGroup[], theirs: WatchGroup[]): WatchGroup[] {
  const B = new Map(base.map((g) => [g.id, g])), M = new Map(mine.map((g) => [g.id, g])), T = new Map(theirs.map((g) => [g.id, g]));
  const ids = [...mine.map((g) => g.id), ...theirs.map((g) => g.id).filter((id) => !M.has(id))];
  const out: WatchGroup[] = [];
  for (const id of ids) {
    const b = B.get(id), m = M.get(id), t = T.get(id);
    if (!m || !t) {
      // 只有一邊有：另一邊若是「刪掉了」（base 有）且這邊沒改過 → 刪；否則保留
      const only = (m ?? t)!;
      if (b && sameGroups([b], [only])) continue;
      out.push(clone(only));
      continue;
    }
    const bs = new Set(b?.codes ?? []), ms = new Set(m.codes), ts = new Set(t.codes);
    const keep = (c: string) => (ms.has(c) && ts.has(c)) || (ms.has(c) && !bs.has(c)) || (ts.has(c) && !bs.has(c));
    const codes = [...m.codes, ...t.codes.filter((c) => !ms.has(c))].filter(keep);
    const name = b && m.name === b.name ? t.name : m.name;
    out.push({ id, name, codes });
  }
  return out;
}

class Store {
  data: StoreData = { ...DEFAULTS, ...LS.getJSON<Partial<StoreData>>('store', {}) };
  synced = false;
  private url = '/mw/store';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;

  /** 瀏覽器端備份：內容和最近一份不同才存，最多 30 份 */
  backup(groups: WatchGroup[], src: string) {
    if (isDefault(groups)) return;
    const list = LS.getJSON<Backup[]>('storeBak', []);
    if (list.length && sameGroups(list[0].groups, groups)) return;
    list.unshift({ at: Date.now(), src, groups: clone(groups) });
    LS.setJSON('storeBak', list.slice(0, 30));
  }
  localBackups() { return LS.getJSON<Backup[]>('storeBak', []); }
  /** 轉接站上的備份（沒有轉接站時是空的） */
  async serverBackups(): Promise<Backup[]> {
    if (!this.synced) return [];
    const r = await fetch(this.url + '/backups', { cache: 'no-store' }).catch(() => null);
    if (!r?.ok) return [];
    return ((await r.json()) as { at: number; groups: WatchGroup[] }[]).map((b) => ({ ...b, src: '轉接站' }));
  }
  /** 從備份還原（先把目前的清單也備份起來） */
  restore(groups: WatchGroup[]) {
    this.backup(this.data.groups, '還原前');
    this.data.groups = clone(groups);
    this.save(); this.emit();
  }

  /** 每個頁面開啟時都會呼叫；同時只跑一次 */
  load() { return (this.loading ??= this.doLoad().finally(() => { this.loading = null; })); }

  /** 先試同網域（從轉接站 5180 開啟）；再試本機轉接站（從 127.0.0.1:8080/apps/mywatch/ 開啟，跨站） */
  private async doLoad() {
    for (const url of ['/mw/store', 'http://localhost:5180/mw/store']) {
      try {
        const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(4000) });
        if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) continue;
        const d = await r.json() as Partial<StoreData>;
        this.synced = true; this.url = url;
        this.reconcile(d);
        break;
      } catch { /* 下一個 */ }
    }
    this.emit();
  }

  /** 瀏覽器（mine）與轉接站（theirs）合併；有任何不同都先各自備份 */
  private reconcile(d: Partial<StoreData>) {
    const theirs = d.groups ?? [];
    const mine = this.data.groups;
    const base = LS.getJSON<WatchGroup[] | null>('storeBase', null);
    let merged: WatchGroup[];
    if (sameGroups(mine, theirs)) merged = theirs;
    else if (isDefault(theirs)) merged = isDefault(mine) && !theirs.length ? clone(DEFAULTS.groups) : mine;   // 轉接站還沒有清單
    else if (isDefault(mine) && !base) merged = theirs;                                                       // 這個瀏覽器第一次用
    else merged = merge3(base ?? [], mine, theirs);
    if (!sameGroups(merged, mine)) this.backup(mine, '同步前（這個瀏覽器）');
    if (!sameGroups(merged, theirs)) this.backup(theirs, '同步前（轉接站）');
    this.data = { ...DEFAULTS, ...d, ...this.data, groups: merged };
    LS.setJSON('store', this.data);
    if (sameGroups(merged, theirs)) LS.setJSON('storeBase', merged);
    else this.save();
  }

  save() {
    LS.setJSON('store', this.data);
    if (!this.synced) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.push().catch(() => undefined); }, 500);
  }

  /** 上傳前再讀一次轉接站：其他分頁／手機若改過，先三方合併再上傳，不整份蓋掉別人的修改 */
  private async push() {
    const base = LS.getJSON<WatchGroup[] | null>('storeBase', null);
    const r = await fetch(this.url, { cache: 'no-store' }).catch(() => null);
    const cur = r?.ok ? ((await r.json().catch(() => ({}))) as Partial<StoreData>) : null;
    if (cur?.groups?.length && base && !sameGroups(cur.groups, base) && !sameGroups(cur.groups, this.data.groups)) {
      this.backup(cur.groups, '同步前（轉接站）');
      this.data.groups = merge3(base, this.data.groups, cur.groups);
      LS.setJSON('store', this.data);
      this.emit();
    }
    // 一次少掉一半以上的股票：先備份（防呆，萬一是誤操作或程式錯誤還能還原）
    if (cur?.groups && countCodes(this.data.groups) < countCodes(cur.groups) / 2) this.backup(cur.groups, '大量刪除前');
    const w = await fetch(this.url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(this.data) });
    if (w.ok) LS.setJSON('storeBase', this.data.groups);
  }

  update(fn: (d: StoreData) => void) {
    const before = clone(this.data.groups);
    fn(this.data);
    if (!sameGroups(before, this.data.groups) && countCodes(this.data.groups) < countCodes(before)) this.backup(before, '刪除前');
    this.save(); this.emit();
  }
  on(fn: () => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit() { this.listeners.forEach((f) => f()); }
}

export const store = new Store();
