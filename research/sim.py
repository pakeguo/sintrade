"""模擬交易：產生訊號、用證交所官方日線結算、寫檢討。純模擬，不下單。

用法（在 G:\\sintrade）：
  research\\.venv\\Scripts\\python.exe research\\sim.py fetch    # 補抓最新證交所公開資料
  research\\.venv\\Scripts\\python.exe research\\sim.py signal   # 以最新收盤資料產生「下一交易日開盤」的動作（寫檔＋雜湊，不覆寫）
  research\\.venv\\Scripts\\python.exe research\\sim.py settle   # 依全部訊號檔重算交易紀錄、權益、檢討

公正性：每個買賣動作都必須先出現在已雜湊的訊號檔，結算只在「訊號日的下一個交易日開盤價」執行；
盤中決策另見 README。規則全文見 projectdocs\\模擬回報\\策略說明.md。
"""
import datetime as dt, glob, hashlib, json, math, os, sys
import numpy as np, pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'projectdocs', '模擬回報')
DAILY = os.path.join(os.path.dirname(__file__), 'data', 'twse')
LONG = os.path.join(os.path.dirname(__file__), 'data', 'long')
TZ = dt.timezone(dt.timedelta(hours=8))
now = lambda: dt.datetime.now(TZ).strftime('%Y-%m-%d %H:%M:%S')

# ---- 策略參數（v1，2026-12-02 定案；修改須記版本與日期到 策略說明.md） ----
VERSION = 'v1（2026-12-02）'
CAPITAL = 500_000
ELIMINATE = CAPITAL * 0.3
WEIGHTS = {'0050': 0.5, '00631L': 0.5}
NAMES = {'0050': '元大台灣50', '00631L': '元大台灣50正2', '2330': '台積電'}
MA, STOP, TRAIL, COOL = 120, 0.10, 0.20, 10
FEE = 0.001425
tax = lambda c: 0.001 if c.startswith('00') else 0.003


# ---------------- 資料 ----------------
def fetch():
    import time, fetch_twse as f
    have = sorted(x[-12:-4] for x in glob.glob(os.path.join(DAILY, 'p_*.csv')))
    start = dt.datetime.strptime(have[-1], '%Y%m%d').date() - dt.timedelta(3)
    today = dt.datetime.now(TZ).date()
    for d in [start + dt.timedelta(n) for n in range((today - start).days + 1)]:
        if d.weekday() >= 5: continue
        for fp in (os.path.join(DAILY, f'p_{d:%Y%m%d}.csv'), os.path.join(DAILY, f'i_{d:%Y%m%d}.csv')):
            if os.path.exists(fp) and os.path.getsize(fp) == 0 and (today - d).days <= 5: os.remove(fp)
        a = f.price(d); time.sleep(3.2)
        b = f.inst(d) if os.path.getsize(os.path.join(DAILY, f'p_{d:%Y%m%d}.csv')) else '-'
        print(d, a, b); time.sleep(3.2)


def prices(codes=None):
    """長期日線（2014 起）＋每日全市場檔，合併成 code/date/open/high/low/close。"""
    codes = set(codes or (list(WEIGHTS) + ['0050']))
    rows = []
    for c in codes:
        f = os.path.join(LONG, f'{c}.csv')
        if os.path.exists(f):
            x = pd.read_csv(f); x['code'] = c; rows.append(x[['code', 'date', 'open', 'high', 'low', 'close']])
    for f in sorted(glob.glob(os.path.join(DAILY, 'p_*.csv'))):
        if os.path.getsize(f) == 0: continue
        x = pd.read_csv(f, dtype={'code': str}); x = x[x.code.isin(codes)]
        d = f[-12:-4]; x['date'] = f'{d[:4]}-{d[4:6]}-{d[6:]}'
        rows.append(x[['code', 'date', 'open', 'high', 'low', 'close']])
    p = pd.concat(rows)
    for c in ('open', 'high', 'low', 'close'): p[c] = pd.to_numeric(p[c], errors='coerce')
    p = p.dropna(subset=['close'])
    p['date'] = pd.to_datetime(p.date)
    return p.drop_duplicates(['code', 'date'], keep='last').sort_values(['code', 'date']).reset_index(drop=True)


def market(p):
    m = p[p.code == '0050'].set_index('date').sort_index()
    pc = m.close.shift(); r = m.close / pc
    brk = (m.open / pc - 1).abs() > 0.3
    r[brk] = (m.close / m.open)[brk]
    return r.fillna(1).cumprod()


# ---------------- 結算 ----------------
def load_signals():
    sigs = {}
    for f in sorted(glob.glob(os.path.join(OUT, '訊號', '訊號_*.json'))):
        j = json.load(open(f, encoding='utf-8')); sigs[j['signal_date']] = j  # 更正檔排序在後、覆蓋同日原檔
    return sigs


def intraday_sell(ds, code):
    for f in sorted(glob.glob(os.path.join(OUT, '盤中決策', f'盤中決策_{ds}_*.json'))):
        j = json.load(open(f, encoding='utf-8'))
        if j.get('action') != 'sell' or j.get('code') != code: continue
        logf = os.path.join(OUT, '盤中監看', f'{ds}.csv')
        if not os.path.exists(logf): continue
        rows = [r for r in pd.read_csv(logf, dtype={'code': str}).itertuples() if r.code == code and r.time > j['time']]
        if rows: return dict(price=rows[0].close, time=rows[0].time, reason=j.get('reason', ''))
    return None


def settle(p=None, write=True):
    p = prices() if p is None else p
    sigs = load_signals()
    by = {d: x.set_index('code') for d, x in p.groupby('date')}
    dates = sorted(by)
    cash, pos, trades, eq, last = float(CAPITAL), {}, [], [], {}
    if not sigs:
        if write: write_review(pd.DataFrame(), pd.DataFrame(), {})
        return pd.DataFrame(), pd.DataFrame(), {}
    first = min(sigs)
    for i, d in enumerate(dates):
        ds = d.strftime('%Y-%m-%d')
        t = by[d]
        if ds > first:
            prev = dates[i - 1].strftime('%Y-%m-%d')
            for c, h in pos.items():  # 分割／減資：調整股數
                if c in t.index and c in last and abs(t.loc[c].open / last[c] - 1) > 0.3:
                    k = last[c] / t.loc[c].open; h['sh'] = round(h['sh'] * k); h['entry'] /= k; h['hi'] /= k
            j = sigs.get(prev)
            if j:
                for a in j.get('sells', []):
                    c = a['code']
                    if c in pos and c in t.index:
                        cash += exit_(pos.pop(c), c, ds, t.loc[c].open, a['reason'], trades)
                if j.get('buys'):
                    val = cash + sum(h['sh'] * t.loc[c].open for c, h in pos.items() if c in t.index)
                    for a in j['buys']:
                        c = a['code']
                        if c in pos or c not in t.index: continue
                        r = t.loc[c]
                        if r.open == r.high == r.low and c in last and r.open >= last[c] * 1.095:
                            trades.append(dict(code=c, name=NAMES.get(c, c), signal_date=prev, entry_date=ds, status='未成交', why='開盤一字漲停')); continue
                        sh = int(min(val * a['weight'], cash) / (r.open * (1 + FEE)))
                        if sh <= 0: continue
                        cost = sh * r.open * (1 + FEE); cash -= cost
                        pos[c] = dict(sh=sh, entry=r.open, cost=cost, hi=r.close, date=ds, signal_date=prev, reason=a['reason'])
            for c in list(pos):
                dec = intraday_sell(ds, c)
                if dec: cash += exit_(pos.pop(c), c, ds, dec['price'], f'盤中決策 {dec["time"]}：{dec["reason"]}', trades)
        for c in t.index: last[c] = t.loc[c].close
        for c, h in pos.items(): h['hi'] = max(h['hi'], last.get(c, h['hi']))
        if ds > first:
            eq.append(dict(date=ds, equity=round(cash + sum(h['sh'] * last[c] for c, h in pos.items())), cash=round(cash),
                           positions=' '.join(f'{c}x{h["sh"]}' for c, h in pos.items())))
    for c, h in pos.items():
        px = last[c]
        trades.append(dict(code=c, name=NAMES.get(c, c), signal_date=h['signal_date'], entry_date=h['date'], entry=h['entry'],
                           shares=h['sh'], status='持有中', exit=px, ret=round((h['sh'] * px * (1 - FEE - tax(c)) / h['cost'] - 1) * 100, 2),
                           pnl=round(h['sh'] * px * (1 - FEE - tax(c)) - h['cost']), reason=h['reason'],
                           why=f'最高收盤 {h["hi"]:.2f}，回落停利線 {h["hi"] * (1 - TRAIL):.2f}；停損線 {h["entry"] * (1 - STOP):.2f}'))
    t, e = pd.DataFrame(trades), pd.DataFrame(eq)
    if write:
        cols = ['signal_date', 'code', 'name', 'status', 'entry_date', 'entry', 'shares', 'exit_date', 'exit', 'ret', 'pnl', 'why', 'reason']
        if len(t): t.reindex(columns=cols).to_csv(os.path.join(OUT, '交易紀錄.csv'), index=False, encoding='utf-8-sig')
        if len(e): e.to_csv(os.path.join(OUT, '權益曲線.csv'), index=False, encoding='utf-8-sig')
        write_review(t, e, pos)
    return t, e, pos


def exit_(h, c, ds, px, why, trades):
    px = round(float(px), 2)
    proceeds = h['sh'] * px * (1 - FEE - tax(c))
    trades.append(dict(code=c, name=NAMES.get(c, c), signal_date=h['signal_date'], entry_date=h['date'], entry=h['entry'], shares=h['sh'],
                       status='已出場', exit_date=ds, exit=px, ret=round((proceeds / h['cost'] - 1) * 100, 2),
                       pnl=round(proceeds - h['cost']), why=why, reason=h['reason']))
    return proceeds


def write_review(t, e, pos):
    L = ['# 檢討（每個交易日自動結算；成敗原因另見每日簡報）', '', f'更新：{now()}　策略 {VERSION}', '']
    if len(e):
        v = e.equity.iloc[-1]; mdd = (e.equity / e.equity.cummax() - 1).min() * 100
        L += [f'- 資金 {CAPITAL:,} → **{v:,.0f}**（{(v / CAPITAL - 1) * 100:+.2f}%），最大回撤 {mdd:.2f}%，資料日 {e.date.iloc[-1]}',
              f'- 淘汰線 {ELIMINATE:,.0f}：' + ('**已淘汰**' if (e.equity < ELIMINATE).any() else f'目前高出 {v - ELIMINATE:,.0f} 元')]
    else:
        L.append('- 尚未有成交（第一筆訊號待下一交易日開盤執行）。')
    if len(t):
        c = t[t.status == '已出場']
        if len(c):
            w = c[c.ret > 0]
            L += [f'- 已結束 {len(c)} 筆：勝 {len(w)}／敗 {len(c) - len(w)}，平均 {c.ret.mean():+.2f}%，已實現 {c.pnl.sum():+,.0f} 元', '',
                  '## 已結束交易', '', '| 訊號日 | 標的 | 進場 | 出場 | 報酬 | 損益 | 出場原因 |', '|---|---|---|---|---|---|---|']
            for r in c.sort_values('exit_date', ascending=False).itertuples():
                L.append(f'| {r.signal_date} | {r.name} {r.code} | {r.entry_date} @{r.entry:.2f} | {r.exit_date} @{r.exit} | {r.ret:+.2f}% | {r.pnl:+,.0f} | {r.why} |')
        o = t[t.status == '持有中']
        if len(o):
            L += ['', '## 持有中', '', '| 標的 | 進場 | 股數 | 現價 | 未實現 | 停損／停利線 |', '|---|---|---|---|---|---|']
            for r in o.itertuples():
                L.append(f'| {r.name} {r.code} | {r.entry_date} @{r.entry:.2f} | {r.shares:,} | {r.exit} | {r.ret:+.2f}%（{r.pnl:+,.0f}） | {r.why} |')
        u = t[t.status == '未成交']
        if len(u): L += ['', '## 未成交', ''] + [f'- {r.signal_date} {r.name} {r.code}：{r.why}' for r in u.itertuples()]
    open(os.path.join(OUT, '檢討.md'), 'w', encoding='utf-8').write('\n'.join(L) + '\n')


# ---------------- 訊號 ----------------
def decide(p, pos, t):
    """依收盤資料決定下一交易日開盤的動作。"""
    mk = market(p); ma = mk.rolling(MA).mean()
    d = mk.index[-1]; m, mv = mk.iloc[-1], ma.iloc[-1]
    bull = m > mv
    last = {c: p[p.code == c].close.iloc[-1] for c in WEIGHTS}
    gap = (m / mv - 1) * 100
    state = f'大盤（0050 還原指數，2014 初=1）{m:.4f}，{MA} 日線 {mv:.4f}，{"高於" if bull else "低於"}均線 {gap:+.2f}%'
    sells, buys = [], []
    # 冷卻：停損／回落停利出場後 COOL 個交易日內不買回
    dates = list(mk.index)
    cooled = set()
    if len(t):
        for r in t[(t.status == '已出場') & t.why.str.contains('停損|回落', na=False)].itertuples():
            if r.exit_date and pd.Timestamp(r.exit_date) in mk.index and dates.index(d) - dates.index(pd.Timestamp(r.exit_date)) < COOL:
                cooled.add(r.code)
    for c, h in pos.items():
        cl = last[c]
        if not bull: sells.append(dict(code=c, reason=f'停損／趨勢結束：大盤收盤跌破 {MA} 日線（{state}）'))
        elif cl <= h['entry'] * (1 - STOP): sells.append(dict(code=c, reason=f'停損：收盤 {cl} ≤ 進場價 {h["entry"]:.2f} −{STOP:.0%}'))
        elif cl <= h['hi'] * (1 - TRAIL): sells.append(dict(code=c, reason=f'停利：收盤 {cl} 自進場後最高收盤 {h["hi"]:.2f} 回落 {TRAIL:.0%}'))
    if bull:
        for c, w in WEIGHTS.items():
            if c in pos or c in cooled: continue
            buys.append(dict(code=c, name=NAMES[c], weight=w, close=last[c], reason=(
                f'{state}，屬多頭趨勢；台股報酬高度集中權值股，持有大盤（{"0050 一倍" if c == "0050" else "00631L 兩倍槓桿"}）'
                f'＋120 日線濾網在 2015–2023 回測年化 12.3%、最大回撤 −21.7%（0050 買進持有 8.4%／−36%）')))
    return d, state, bull, sells, buys


def signal(force=False):
    p = prices()
    t, e, pos = settle(p)
    if len(e) and (e.equity < ELIMINATE).any():
        print('已淘汰，不再發訊號'); return
    d, state, bull, sells, buys = decide(p, pos, t)
    ds = d.strftime('%Y-%m-%d')
    os.makedirs(os.path.join(OUT, '訊號'), exist_ok=True)
    base = os.path.join(OUT, '訊號', f'訊號_{ds}')
    if os.path.exists(base + '.json') and not force:
        print('已有', base + '.json', '（不覆寫；要更正請另寫 _更正N）'); return
    j = dict(signal_date=ds, generated_at=now(), version=VERSION, market=state, bull=bool(bull),
             holdings={c: h['sh'] for c, h in pos.items()}, sells=sells, buys=buys)
    json.dump(j, open(base + '.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    L = [f'# 模擬訊號 {ds}（收盤後產生 → 下一交易日開盤執行）', '',
         f'產生：{j["generated_at"]}　策略 {VERSION}', '', f'- 盤勢：{state}',
         f'- 目前持有：' + ('、'.join(f'{NAMES.get(c, c)} {c} {h["sh"]:,} 股' for c, h in pos.items()) or '無'), '',
         '> 純模擬、依固定規則產生，不是投資建議。', '']
    for a in sells:
        L += [f'## 賣出：{NAMES.get(a["code"], a["code"])}（{a["code"]}）', '', f'- 原因：{a["reason"]}', '- 執行：下一交易日開盤價全數賣出', '']
    for a in buys:
        L += [f'## 買進：{a["name"]}（{a["code"]}）', '',
              f'- **理由**：{a["reason"]}',
              f'- **進場**：下一交易日開盤價，投入總資金 {a["weight"]:.0%}（約 {CAPITAL * a["weight"]:,.0f} 元，以股計）',
              f'- **停損**：①大盤（0050 還原）收盤跌破 {MA} 日線 → 隔日開盤全數賣出；②收盤較進場價下跌 {STOP:.0%}（以 {a["close"]} 估約 {a["close"] * (1 - STOP):.2f}）→ 隔日開盤賣出',
              f'- **停利**：不設固定目標價、讓獲利隨趨勢延伸；收盤自進場後最高收盤回落 {TRAIL:.0%} → 隔日開盤賣出（出場後 {COOL} 個交易日內不買回）', '']
    if not sells and not buys:
        L.append('**今日無動作**：' + ('持股續抱，停損停利條件皆未觸發。' if pos else '大盤在均線下，維持空手。'))
    open(base + '.md', 'w', encoding='utf-8').write('\n'.join(L) + '\n')
    with open(os.path.join(OUT, '完整性紀錄.log'), 'a', encoding='utf-8') as f:
        for fp in (base + '.json', base + '.md'):
            f.write(f'{now()}\t{os.path.basename(fp)}\tsha256={hashlib.sha256(open(fp, "rb").read()).hexdigest()}\n')
    print(open(base + '.md', encoding='utf-8').read())


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'settle'
    if cmd == 'fetch': fetch()
    elif cmd == 'settle': settle(); print(open(os.path.join(OUT, '檢討.md'), encoding='utf-8').read())
    elif cmd == 'signal': signal(force='--force' in sys.argv)
