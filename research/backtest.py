"""台股上市個股日線策略回測（只用公開資料，純研究、不下單）。

資料：research/data/twse/p_YYYYMMDD.csv（價量）、i_YYYYMMDD.csv（外資、投信買賣超，股）。
進場：訊號日收盤後產生，隔日開盤價買進（開盤鎖漲停＝買不到，略過）。
出場：盤中觸價（停損／停利）以觸價價成交，跳空穿越則以開盤價成交；其餘條件以收盤價判斷、隔日開盤出場。
成本：買 0.1425%、賣 0.1425% + 證交稅 0.3%（不計折扣，偏保守）。
注意：價格未還原除權息；開盤跳空 >30% 視為減資／分割，該檔前後切斷不交易。
"""
import glob, os, sys
import numpy as np, pandas as pd

D = os.path.join(os.path.dirname(__file__), 'data', 'twse')
COST = 0.001425 * 2 + 0.003


def load():
    ps, is_ = [], []
    for f in sorted(glob.glob(os.path.join(D, 'p_*.csv'))):
        if os.path.getsize(f) == 0: continue
        x = pd.read_csv(f, dtype={'code': str}); x['date'] = pd.Timestamp(f[-12:-4]); ps.append(x)
    for f in sorted(glob.glob(os.path.join(D, 'i_*.csv'))):
        if os.path.getsize(f) == 0: continue
        x = pd.read_csv(f, dtype={'code': str}); x['date'] = pd.Timestamp(f[-12:-4]); is_.append(x)
    p = pd.concat(ps)
    for c in ['vol', 'amt', 'open', 'high', 'low', 'close']:
        p[c] = pd.to_numeric(p[c], errors='coerce')
    p = p.dropna(subset=['close'])
    p = p[p.close > 0]
    i = pd.concat(is_) if is_ else pd.DataFrame(columns=['code', 'foreign', 'trust', 'date'])
    for c in ['foreign', 'trust']: i[c] = pd.to_numeric(i[c], errors='coerce')
    p = p.merge(i, on=['code', 'date'], how='left')
    p[['foreign', 'trust']] = p[['foreign', 'trust']].fillna(0)
    return p.sort_values(['code', 'date']).reset_index(drop=True)


def features(p):
    g = p.groupby('code', group_keys=False)
    p['pc'] = g.close.shift(1)
    p['seg'] = ((p.open / p.pc - 1).abs() > 0.3).astype(int)
    p['seg'] = p.groupby('code').seg.cumsum()
    g = p.groupby(['code', 'seg'], group_keys=False)
    r = lambda s, n, fn: g[s].transform(lambda x: getattr(x.rolling(n, min_periods=n), fn)())
    p['pc'] = g.close.shift(1)
    p['ma5'] = r('close', 5, 'mean'); p['ma10'] = r('close', 10, 'mean'); p['ma20'] = r('close', 20, 'mean')
    p['ma60'] = r('close', 60, 'mean'); p['ma120'] = r('close', 120, 'mean')
    p['ma60_prev'] = g.ma60.shift(5)
    p['hh20'] = g.high.transform(lambda x: x.shift(1).rolling(20, min_periods=20).max())
    p['hh60'] = g.high.transform(lambda x: x.shift(1).rolling(60, min_periods=60).max())
    tr = np.maximum(p.high - p.low, np.maximum((p.high - p.pc).abs(), (p.low - p.pc).abs()))
    p['tr'] = tr; p['atr'] = g.tr.transform(lambda x: x.rolling(14, min_periods=14).mean())
    p['vol20'] = g.vol.transform(lambda x: x.shift(1).rolling(20, min_periods=20).mean())
    p['amt20'] = g.amt.transform(lambda x: x.rolling(20, min_periods=20).mean())
    d = p.close - p.pc
    up = d.clip(lower=0); dn = (-d).clip(lower=0)
    p['up'] = up; p['dn'] = dn
    au = g.up.transform(lambda x: x.ewm(alpha=1 / 2, adjust=False).mean())
    ad = g.dn.transform(lambda x: x.ewm(alpha=1 / 2, adjust=False).mean())
    p['rsi2'] = 100 * au / (au + ad).replace(0, np.nan)
    p['f5'] = g.foreign.transform(lambda x: x.rolling(5, min_periods=5).sum())
    p['t5'] = g.trust.transform(lambda x: x.rolling(5, min_periods=5).sum())
    p['f_pos'] = (p.foreign > 0).astype(int)
    p['f_streak'] = g.f_pos.transform(lambda x: x.groupby((x != x.shift()).cumsum()).cumsum() * x)
    p['lim_up'] = (p.pc * 1.1).round(2)
    p['ret20'] = g.close.pct_change(20); p['ret60'] = g.close.pct_change(60)
    p['hh120'] = g.high.transform(lambda x: x.shift(1).rolling(120, min_periods=120).max())
    # 市場狀態：0050 還原指數（2025-06 一拆四：跳空日只算盤中報酬）收盤 > 60 日線
    m = p[p.code == '0050'][['date', 'open', 'close', 'pc']].sort_values('date').copy()
    r = m.close / m.pc
    brk = (m.open / m.pc - 1).abs() > 0.3
    r[brk] = (m.close / m.open)[brk]
    m['m_close'] = r.fillna(1).cumprod()
    m['m_ma20'] = m.m_close.rolling(20).mean(); m['m_ma60'] = m.m_close.rolling(60).mean()
    m['m_ret20'] = m.m_close.pct_change(20)
    p = p.merge(m[['date', 'm_close', 'm_ma20', 'm_ma60', 'm_ret20']], on='date', how='left')
    p['bull'] = p.m_close > p.m_ma60
    return p.sort_values(['code', 'date']).reset_index(drop=True)


# ---------- 策略定義：signal(df) 回傳 bool Series；exit 參數 ----------
def universe(p):
    stock = p.code.str.len().eq(4) & ~p.code.str.startswith('00')
    return stock & (p.amt20 > 3e8) & (p.close >= 10)


STRATS = {
    # 1. 多頭拉回：長期多頭（> 120 日線、60 日線上彎）中短線急跌（RSI2<10），等反彈
    'pullback': dict(
        sig=lambda p: universe(p) & (p.close > p.ma120) & (p.ma60 > p.ma60_prev) & (p.rsi2 < 10) & (p.close > p.ma60 * 0.97),
        stop_atr=2.5, take=None, exit_ma='ma5', max_hold=10, rank='rsi2_asc'),
    # 2. 帶量突破：創 60 日新高、量 > 2 倍 20 日均量、大盤多頭
    'breakout': dict(
        sig=lambda p: universe(p) & (p.close > p.hh60) & (p.vol > 2 * p.vol20) & p.bull & (p.close < p.ma20 * 1.15),
        stop_atr=2.0, take=None, trail_atr=3.0, exit_ma='ma20', max_hold=30, rank='amt_desc'),
    # 3. 法人連買＋站上均線：外資連 3 買、投信 5 日淨買、收在 20 日線上方且不過熱
    'inst': dict(
        sig=lambda p: universe(p) & (p.f_streak >= 3) & (p.t5 > 0) & (p.close > p.ma20) & (p.ma20 > p.ma60) & (p.close < p.ma20 * 1.08) & p.bull,
        stop_atr=2.0, take=None, trail_atr=3.0, exit_ma='ma20', max_hold=20, rank='f5_desc'),
}


def run(p, name, cfg, start=None, end=None, max_pos=5, verbose=False):
    """組合模擬：最多 max_pos 檔、每檔等權（資金 1/max_pos），回傳交易明細與每日權益。"""
    p = p.copy()
    p['sig'] = cfg['sig'](p).fillna(False)
    if start: p = p[p.date >= pd.Timestamp(start)]
    if end: p = p[p.date <= pd.Timestamp(end)]
    by_date = {d: x.set_index('code') for d, x in p.groupby('date')}
    dates = sorted(by_date)
    pos, trades, equity, cash = {}, [], [], 1.0
    pending = []  # 前一日訊號
    for di, d in enumerate(dates):
        today = by_date[d]
        # 1) 出場檢查（持有中）
        for code in list(pos):
            h = pos[code]
            if code not in today.index: continue
            r = today.loc[code]
            h['days'] += 1
            px, why = None, None
            if h.get('exit_next'):
                px, why = r.open, h['exit_next']
            else:
                stop = h['stop']
                if r.open <= stop: px, why = r.open, '停損(跳空)'
                elif r.low <= stop: px, why = stop, '停損'
                elif h['take'] and r.open >= h['take']: px, why = r.open, '停利(跳空)'
                elif h['take'] and r.high >= h['take']: px, why = h['take'], '停利'
            if px is None:
                h['hi'] = max(h['hi'], r.high)
                if cfg.get('trail_atr') and not np.isnan(r.atr):
                    h['stop'] = max(h['stop'], h['hi'] - cfg['trail_atr'] * r.atr)
                ma = r[cfg['exit_ma']]
                if cfg['name_exit'] == 'cross_up' and r.close > ma: h['exit_next'] = f'收盤站上{cfg["exit_ma"]}（停利）'
                elif cfg['name_exit'] == 'cross_dn' and r.close < ma: h['exit_next'] = f'收盤跌破{cfg["exit_ma"]}'
                elif h['days'] >= cfg['max_hold']: h['exit_next'] = '持有天數到期'
                continue
            ret = px / h['entry'] * (1 - COST) - 1
            cash += h['alloc'] * (1 + ret)
            trades.append(dict(strat=name, code=code, name=h['name'], entry_date=h['date'], entry=h['entry'],
                               exit_date=d, exit=round(px, 2), days=h['days'], ret=ret, why=why))
            del pos[code]
        # 2) 進場（昨日訊號，今日開盤）
        slots = max_pos - len(pos)
        for code, sname in pending:
            if slots <= 0: break
            if code in pos or code not in today.index: continue
            r = today.loc[code]
            if r.open >= r.lim_up - 1e-9 and r.high == r.low: continue  # 一字漲停買不到
            atr = r.atr if not np.isnan(r.atr) else r.open * 0.03
            alloc = 1.0 / max_pos
            if cash < alloc * 0.5: break
            alloc = min(alloc, cash); cash -= alloc
            stop = r.open - cfg['stop_atr'] * atr
            take = r.open * (1 + cfg['take']) if cfg.get('take') else None
            pos[code] = dict(entry=r.open, date=d, name=sname, stop=stop, take=take, hi=r.open, days=0, alloc=alloc)
            slots -= 1
            # 進場當天也要檢查停損
            if r.low <= stop:
                px = stop if r.open > stop else r.open
                ret = px / r.open * (1 - COST) - 1
                cash += alloc * (1 + ret)
                trades.append(dict(strat=name, code=code, name=sname, entry_date=d, entry=r.open, exit_date=d,
                                   exit=round(px, 2), days=0, ret=ret, why='停損(當日)'))
                del pos[code]
        # 3) 今日訊號 → 明日進場
        s = today[today.sig]
        if len(s):
            k = cfg['rank']
            col, order = k.rsplit('_', 1)
            s = s.sort_values(col, ascending=(order == 'asc'))
        pending = [(c, s.loc[c, 'name']) for c in s.index]
        mv = sum(h['alloc'] * today.loc[c].close / h['entry'] if c in today.index else h['alloc'] for c, h in pos.items())
        equity.append((d, cash + mv))
    return pd.DataFrame(trades), pd.DataFrame(equity, columns=['date', 'eq']).set_index('date')['eq']


def stats(t, eq):
    if not len(t): return dict(n=0)
    w = t[t.ret > 0]; l = t[t.ret <= 0]
    dd = (eq / eq.cummax() - 1).min()
    yrs = max((eq.index[-1] - eq.index[0]).days / 365.25, 1e-9)
    return dict(n=len(t), win=round(len(w) / len(t) * 100, 1), avg=round(t.ret.mean() * 100, 2),
                avg_win=round(w.ret.mean() * 100, 2) if len(w) else 0, avg_loss=round(l.ret.mean() * 100, 2) if len(l) else 0,
                pf=round(w.ret.sum() / -l.ret.sum(), 2) if len(l) and l.ret.sum() < 0 else np.inf,
                total=round((eq.iloc[-1] - 1) * 100, 1), cagr=round((eq.iloc[-1] ** (1 / yrs) - 1) * 100, 1),
                mdd=round(dd * 100, 1), hold=round(t.days.mean(), 1))


for k, v in STRATS.items():
    v['name_exit'] = 'cross_up' if k == 'pullback' else 'cross_dn'

if __name__ == '__main__':
    p = features(load())
    print('資料', p.date.min().date(), '→', p.date.max().date(), '交易日', p.date.nunique(), '檔數', p.code.nunique())
    for k, v in STRATS.items():
        t, eq = run(p, k, v)
        print(k, stats(t, eq))
