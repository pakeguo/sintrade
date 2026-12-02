// 關注清單還原：列出這個瀏覽器與轉接站的備份，點選後還原（還原前會先備份目前的清單）
import { store, type Backup, type WatchGroup } from '../core/store';
import { esc } from '../core/util';

const when = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ').replace(/-/g, '/');
const summary = (g: WatchGroup[]) => g.map((x) => `${esc(x.name)}（${x.codes.length}）`).join('・');

export async function openRestore() {
  document.querySelector('.rs-bg')?.remove();
  const bg = document.createElement('div');
  bg.className = 'pk-modal-bg rs-bg';
  bg.innerHTML = `<div class="rs-modal" role="dialog"><div class="sc-head"><b>還原關注清單</b><span class="muted">清單每次變動前都會自動備份</span><button class="sc-x" title="關閉（Esc）">✕</button></div>
    <div class="rs-list"><div class="muted">讀取備份中…</div></div>
    <details class="rs-paste"><summary>貼上文字還原（用「5-找回關注清單.bat」找到的內容）</summary>
      <textarea placeholder='貼上 {"groups":[ … 開頭的整行'></textarea><button data-paste>用這段文字還原</button><span class="rs-msg muted"></span></details></div>`;
  document.body.append(bg);
  const close = () => { bg.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  const all: Backup[] = [
    { at: Date.now(), src: '目前的清單', groups: store.data.groups },
    ...store.localBackups().map((b) => ({ ...b, src: `這個瀏覽器・${b.src}` })),
    ...(await store.serverBackups().catch(() => [])),
  ];
  const list = bg.querySelector('.rs-list')!;
  list.innerHTML = all.length > 1 ? all.map((b, i) => `<div class="rs-row">
      <div><b>${i ? when(b.at) : '現在'}</b> <small class="muted">${esc(b.src)}</small><div class="rs-sum">${summary(b.groups) || '（空）'}</div>
        <details><summary class="muted">看內容</summary>${b.groups.map((g) => `<div><b>${esc(g.name)}</b>：${g.codes.map(esc).join('、') || '—'}</div>`).join('')}</details></div>
      ${i ? `<button data-i="${i}">還原這份</button>` : ''}</div>`).join('')
    : '<div class="muted">還沒有備份（更新後開始，清單有變動才會備份）</div>';
  bg.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === bg || t.closest('.sc-x')) { close(); return; }
    if (t.closest('[data-paste]')) {
      const raw = (bg.querySelector('.rs-paste textarea') as HTMLTextAreaElement).value.trim();
      const groups = parseGroups(raw);
      if (!groups) { bg.querySelector('.rs-msg')!.textContent = '看不懂這段文字：請複製 {"groups":[ 開頭的整行'; return; }
      if (!confirm(`把關注清單還原成：\n${groups.map((g) => `${g.name}（${g.codes.length} 檔）`).join('、')}\n\n目前的清單會先備份。`)) return;
      store.restore(groups);
      close();
      return;
    }
    const i = t.closest<HTMLElement>('[data-i]')?.dataset.i;
    if (i == null) return;
    const b = all[Number(i)];
    if (!confirm(`把關注清單還原成 ${when(b.at)} 的版本？\n${b.groups.map((g) => `${g.name}（${g.codes.length} 檔）`).join('、')}\n\n目前的清單會先備份，之後還能再還原回來。`)) return;
    store.restore(b.groups);
    close();
  });
}

/** 解析貼上的清單文字（找回工具輸出的那一行；容許少了最後的 }） */
function parseGroups(raw: string): WatchGroup[] | null {
  const s = raw.slice(Math.max(0, raw.indexOf('{"groups"')));
  for (const t of [s, s + '}']) {
    try {
      const g = (JSON.parse(t) as { groups?: unknown }).groups;
      if (Array.isArray(g) && g.length && g.every((x) => x && typeof x.id === 'string' && typeof x.name === 'string' && Array.isArray(x.codes)
        && x.codes.every((c: unknown) => typeof c === 'string' && /^[A-Z0-9]{2,20}$/.test(c)))) {
        return g.map((x) => ({ id: x.id, name: x.name, codes: x.codes }));
      }
    } catch { /* 試下一個 */ }
  }
  return null;
}
