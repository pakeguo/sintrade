// 五檔（分析頁、期權頁共用）：賣五→賣一、買一→買五；有市價委託時在最靠近成交價的位置多一列「市價」
// 永豐以「價格 0」回報市價單、以「0 價 0 量」表示空檔 → hub 已把空檔濾掉、市價量放在 mktBid／mktAsk（pitfalls #31）
import type { Q } from '../core/hub';
import { fmtP } from '../core/util';

export function bookHtml(x: Q | undefined) {
  const bids = x?.bids ?? [], asks = x?.asks ?? [];
  const mb = x?.mktBid ?? 0, ma = x?.mktAsk ?? 0;
  const mx = Math.max(1, mb, ma, ...bids.map((b) => b[1]), ...asks.map((a) => a[1]));
  const row = (side: 'ask' | 'bid', p: string, v: number | undefined, mkt = false) =>
    `<div class="lv ${side}${mkt ? ' mkt' : ''}"><span class="p">${p}</span><span class="v"><i style="width:${v ? (v / mx) * 100 : 0}%"></i>${v ?? ''}</span></div>`;
  let html = '';
  for (let i = 4; i >= 0; i--) { const a = asks[i]; html += row('ask', a ? fmtP(a[0]) : '', a?.[1]); }
  if (ma > 0) html += row('ask', '市價', ma, true);
  if (mb > 0) html += row('bid', '市價', mb, true);
  for (let i = 0; i < 5; i++) { const b = bids[i]; html += row('bid', b ? fmtP(b[0]) : '', b?.[1]); }
  const sb = bids.reduce((s, b) => s + b[1], 0) + mb, sa = asks.reduce((s, a) => s + a[1], 0) + ma;
  return { html, sb, sa };
}
