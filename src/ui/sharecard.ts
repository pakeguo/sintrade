// 已實現損益分享圖卡：Canvas 繪製直式圖片（寬 1080px，LINE 聊天室顯示清楚），字體最小約 30px
// 預覽視窗提供：複製圖片（可直接貼到 LINE 電腦版）、下載 PNG、系統分享（手機／Windows 分享面板）
// 只畫在使用者自己的瀏覽器裡，不會上傳到任何地方

export interface ShareRow { date: string; name: string; code: string; qty: number; pnl: number }
export interface ShareData {
  title: string;          // 例：已實現損益・本月
  range: string;          // 例：2026/12/01 – 2026/12/31
  total: number;
  winDays: number; days: number;
  rows: ShareRow[];
  note?: string;          // 例：期權暫停查詢，只含證券
}

const W = 1080;
const FONT = '"Noto Sans TC","Microsoft JhengHei","PingFang TC",system-ui,sans-serif';
const C = { bg: '#0e1116', panel: '#161b22', line: '#262d38', text: '#e6edf3', muted: '#8b95a3', up: '#f0524f', down: '#22b07d', accent: '#f5b94a' };
const money = (n: number) => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(Math.round(n)).toLocaleString('en-US');
const pnlColor = (n: number) => (n > 0 ? C.up : n < 0 ? C.down : C.text);   // 台股慣例：紅漲綠跌

/** 明細太多時改成「依股票彙總」，最多 MAX 列，其餘併成一列 */
const MAX = 16;
function prepare(rows: ShareRow[]): { list: (ShareRow & { n?: number })[]; grouped: boolean; rest: number; restPnl: number } {
  if (rows.length <= MAX) return { list: [...rows].sort((a, b) => a.date.localeCompare(b.date)), grouped: false, rest: 0, restPnl: 0 };
  const m = new Map<string, ShareRow & { n: number }>();
  for (const r of rows) {
    const g = m.get(r.code) ?? { ...r, qty: 0, pnl: 0, n: 0, date: '' };
    g.qty += r.qty; g.pnl += r.pnl; g.n++;
    m.set(r.code, g);
  }
  const all = [...m.values()].sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl));
  const list = all.slice(0, MAX - (all.length > MAX ? 1 : 0));
  const rest = all.slice(list.length);
  return { list, grouped: true, rest: rest.length, restPnl: rest.reduce((s, r) => s + r.pnl, 0) };
}

export function renderShareCard(d: ShareData): HTMLCanvasElement {
  const { list, grouped, rest, restPnl } = prepare(d.rows);
  const ROW = 78;
  const rowsN = list.length + (rest ? 1 : 0);
  const H = Math.max(1080, 470 + 70 + Math.max(1, rowsN) * ROW + 150);
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d')!;
  const font = (px: number, w = 500) => { g.font = `${w} ${px}px ${FONT}`; };
  const text = (s: string, x: number, y: number, px: number, color = C.text, w = 500, align: CanvasTextAlign = 'left') => {
    font(px, w); g.fillStyle = color; g.textAlign = align; g.textBaseline = 'alphabetic'; g.fillText(s, x, y);
  };
  const fit = (s: string, px: number, max: number) => { font(px, 600); let t = s; while (t.length > 1 && g.measureText(t).width > max) t = t.slice(0, -1); return t === s ? s : t + '…'; };

  // 背景
  g.fillStyle = C.bg; g.fillRect(0, 0, W, H);
  g.fillStyle = C.panel; roundRect(g, 40, 40, W - 80, H - 80, 28); g.fill();
  g.strokeStyle = C.line; g.lineWidth = 2; roundRect(g, 40, 40, W - 80, H - 80, 28); g.stroke();

  // 標題與期間
  text(d.title, 90, 130, 46, C.text, 700);
  text(d.range, 90, 186, 32, C.muted);
  // 合計（大字）
  text('合計損益', 90, 268, 32, C.muted);
  text(money(d.total), 90, 360, 88, pnlColor(d.total), 800);
  text(`獲利天數 ${d.winDays} / ${d.days}`, W - 90, 268, 32, C.muted, 500, 'right');
  text(`${d.rows.length} 筆成交`, W - 90, 320, 32, C.muted, 500, 'right');

  // 表頭
  let y = 470;
  g.fillStyle = C.line; g.fillRect(90, y - 50, W - 180, 2);
  text(grouped ? '股票（期間彙總）' : '日期・股票', 90, y, 30, C.muted);
  text(grouped ? '筆數' : '數量', 690, y, 30, C.muted, 500, 'right');
  text('損益', W - 90, y, 30, C.muted, 500, 'right');
  y += 26;
  g.fillStyle = C.line; g.fillRect(90, y, W - 180, 2);

  // 明細列
  if (!list.length) { text('這段期間沒有已實現損益', W / 2, y + 90, 34, C.muted, 500, 'center'); y += ROW; }
  for (const r of list) {
    y += ROW;
    const left = grouped ? `${r.name} ${r.code}` : `${r.date.slice(5).replace('-', '/')}  ${r.name} ${r.code}`;
    text(fit(left, 36, 520), 90, y - 22, 36, C.text, 600);
    text(grouped ? String(r.n ?? '') : r.qty.toLocaleString('en-US'), 690, y - 22, 34, C.muted, 500, 'right');
    text(money(r.pnl), W - 90, y - 22, 38, pnlColor(r.pnl), 700, 'right');
    g.fillStyle = 'rgba(38,45,56,.7)'; g.fillRect(90, y, W - 180, 1);
  }
  if (rest) {
    y += ROW;
    text(`其餘 ${rest} 檔`, 90, y - 22, 34, C.muted);
    text(money(restPnl), W - 90, y - 22, 36, pnlColor(restPnl), 700, 'right');
  }

  // 頁尾
  const fy = H - 90;
  if (d.note) text(d.note, 90, fy - 44, 28, C.muted);
  const now = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ').replace(/-/g, '/');
  text(`產生時間 ${now}`, 90, fy, 28, C.muted);
  text('看盤', W - 90, fy, 30, C.accent, 700, 'right');
  return cv;
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}

/** 預覽視窗：複製圖片／下載／系統分享 */
export function openShareModal(cv: HTMLCanvasElement, filename: string) {
  document.querySelector('.sc-bg')?.remove();
  const bg = document.createElement('div');
  bg.className = 'pk-modal-bg sc-bg';
  const canShare = typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
  bg.innerHTML = `<div class="sc-modal" role="dialog">
      <div class="sc-head"><b>分享損益圖卡</b><span class="muted">1080 × ${cv.height}，適合 LINE</span><button class="sc-x" title="關閉（Esc）">✕</button></div>
      <div class="sc-prev"></div>
      <div class="sc-act"><button data-a="copy" class="sc-main">複製圖片（貼到 LINE）</button><button data-a="dl">下載 PNG</button>
        ${canShare ? '<button data-a="share">分享…</button>' : ''}<span class="sc-msg muted"></span></div></div>`;
  const img = document.createElement('img');
  img.src = cv.toDataURL('image/png');
  img.alt = '損益圖卡';
  bg.querySelector('.sc-prev')!.append(img);
  document.body.append(bg);
  const msg = (s: string) => { bg.querySelector('.sc-msg')!.textContent = s; };
  const blob = () => new Promise<Blob>((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('無法產生圖片'))), 'image/png'));
  const close = () => { bg.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  bg.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement;
    if (t === bg || t.closest('.sc-x')) { close(); return; }
    const a = t.closest<HTMLElement>('[data-a]')?.dataset.a;
    try {
      if (a === 'copy') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob() })]);
        msg('✓ 已複製，到 LINE 對話框按 Ctrl+V 貼上');
      } else if (a === 'dl') {
        const u = URL.createObjectURL(await blob());
        const l = document.createElement('a'); l.href = u; l.download = filename; l.click();
        setTimeout(() => URL.revokeObjectURL(u), 5000);
        msg('✓ 已下載');
      } else if (a === 'share') {
        const f = new File([await blob()], filename, { type: 'image/png' });
        if (!navigator.canShare({ files: [f] })) { msg('這個瀏覽器不支援分享圖片，請改用複製或下載'); return; }
        await navigator.share({ files: [f], title: '損益圖卡' });
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') msg(`失敗：${(err as Error)?.message ?? err}（可改用下載）`);
    }
  });
}
