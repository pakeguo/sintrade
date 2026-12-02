"""大型強勢股輪動＋大盤擇時（組合回測）。

每 reb 個交易日（收盤後）重新排名：
  股票池＝近 60 日平均成交值前 pool 名的上市普通股
  分數＝lookback 日報酬（跳過最近 skip 日），須 收盤 > ma60
  選前 top 名等權；大盤（0050 還原）收盤 < 大盤 ma 時改持現金（或 0050：hedge='0050'）
個股停損：進場價 −stop（盤中觸價成交，跳空以開盤價），停損後該格持現金到下次重排。
成本：買 0.1425%、賣 0.1425%+0.3%（ETF 稅 0.1%）。
"""
import itertools, os, sys
import numpy as np, pandas as pd
sys.path.insert(0, os.path.dirname(__file__))
import backtest as bt, explore as ex

FEE, TAX = 0.001425, 0.003


def prep(p):
    p = p.copy()
    g = p.groupby(['code', 'seg'], group_keys=False)
    p['amt60'] = g.amt.transform(lambda x: x.rolling(60, min_periods=60).mean())
    for n in (20, 60, 120, 250):
        p[f'r{n}'] = g.close.transform(lambda x, n=n: x.shift(5) / x.shift(5 + n) - 1)
    p['vol60'] = g.close.transform(lambda x: x.pct_change().rolling(60).std())
    for n in (20, 120):
        p[f'm_ma{n}'] = p.groupby('code').m_close.transform(lambda x, n=n: x.rolling(n).mean())  # 每檔同值
    return p


def run(p, start, end, pool=100, top=5, look='r120', reb=10, stop=0.10, mkt_ma='m_ma60', hedge=None, minvol=False, log=False, etf=False, hold_always=False):
    p = p[(p.date >= pd.Timestamp(start) - pd.Timedelta(days=1)) & (p.date <= pd.Timestamp(end))]
    by = {d: x.set_index('code') for d, x in p.groupby('date')}
    dates = sorted(by)
    cash, pos, eq, trades = 1.0, {}, [], []
    target = None
    for i, d in enumerate(dates):
        t = by[d]
        # 0) 分割／減資：開盤相對前收跳動 >30% 視為股本變動，按比例調整股數（0050 2025-06 一拆四）
        for c, h in pos.items():
            if c in t.index and h.get('last') and abs(t.loc[c].open / h['last'] - 1) > 0.3:
                k = h['last'] / t.loc[c].open; h['sh'] *= k; h['e'] /= k; h['stop'] /= k
        # 1) 開盤執行前一日決定的目標
        if target is not None:
            for c in list(pos):
                if c not in target and c in t.index:
                    h = pos.pop(c); px = t.loc[c].open
                    tax = 0.001 if c.startswith('00') else TAX
                    cash += h['sh'] * px * (1 - FEE - tax)
                    trades.append(dict(code=c, name=h['name'], ed=h['d'], xd=d, e=h['e'], x=px, ret=px / h['e'] * (1 - FEE) / (1 + FEE) * (1 - tax) - 1, why='重排出場'))
            free = [c for c in target if c not in pos and c in t.index]
            if free:
                val = cash + sum(h['sh'] * t.loc[c].open for c, h in pos.items() if c in t.index)
                per = val / len(target)
                for c in free:
                    r = t.loc[c]
                    if r.open >= round(r.pc * 1.1, 2) - 1e-9 and r.high == r.low: continue
                    amt = min(per, cash)
                    if amt <= 0: break
                    sh = amt / (r.open * (1 + FEE)); cash -= amt
                    pos[c] = dict(sh=sh, e=r.open, d=d, name=r['name'], stop=r.open * (1 - stop) if stop and not c.startswith('00') else 0)
            target = None
        # 2) 停損
        for c in list(pos):
            if c not in t.index: continue
            r = t.loc[c]; h = pos[c]
            if h['stop'] and r.low <= h['stop']:
                px = min(r.open, h['stop'])
                cash += h['sh'] * px * (1 - FEE - TAX); pos.pop(c)
                trades.append(dict(code=c, name=h['name'], ed=h['d'], xd=d, e=h['e'], x=px, ret=px / h['e'] * (1 - FEE) / (1 + FEE) * (1 - TAX) - 1, why='停損'))
        for c, h in pos.items():
            if c in t.index: h['last'] = t.loc[c].close
        mv = sum(h['sh'] * (t.loc[c].close if c in t.index else h.get('last', h['e'])) for c, h in pos.items())
        eq.append((d, cash + mv))
        # 3) 收盤後重排
        if i % reb == 0 and d >= pd.Timestamp(start):
            any_ = t.iloc[0]
            if any_.m_close < any_[mkt_ma]:
                target = ([hedge] if hedge else []) if not (etf and hold_always) else [etf]
            elif etf:
                target = [etf if isinstance(etf, str) else '0050']
            else:
                u = t[(t.index.str.len() == 4) & ~t.index.str.startswith('00') & t.amt60.notna()]
                u = u.sort_values('amt60', ascending=False).head(pool)
                u = u[(u.close > u.ma60) & u[look].notna()]
                if minvol: u = u.sort_values('vol60').head(max(top * 3, 15))
                target = list(u.sort_values(look, ascending=False).head(top).index)
            if log: print(d.date(), target)
    e = pd.Series(dict(eq))
    return pd.DataFrame(trades), e


def st(e, t):
    yrs = (e.index[-1] - e.index[0]).days / 365.25
    return dict(total=round((e.iloc[-1] / e.iloc[0] - 1) * 100, 1), cagr=round(((e.iloc[-1] / e.iloc[0]) ** (1 / yrs) - 1) * 100, 1),
                mdd=round((e / e.cummax() - 1).min() * 100, 1), n=len(t), win=round((t.ret > 0).mean() * 100, 1) if len(t) else 0)


if __name__ == '__main__':
    mode = sys.argv[1] if len(sys.argv) > 1 else 'is'
    p = prep(ex.get())
    a, b = ex.IS if mode == 'is' else ex.OOS
    print('0050', ex.bench(p, a, b))
    for ma in ('m_ma20', 'm_ma60', 'm_ma120'):
        t, e = run(p, a, b, etf=True, mkt_ma=ma, reb=1, stop=0)
        print('0050 擇時', ma, st(e, t))
    rows = []
    grid = dict(pool=[50, 150], top=[5, 10], look=['r60', 'r120', 'r250'], reb=[5, 20], stop=[0.08, 0.15], mkt_ma=['m_ma20', 'm_ma60'])
    for v in itertools.product(*grid.values()):
        kw = dict(zip(grid, v))
        t, e = run(p, a, b, **kw)
        s = st(e, t); s.update(kw); rows.append(s)
        print(kw, s, flush=True)
    pd.DataFrame(rows).to_pickle(os.path.join(os.path.dirname(__file__), 'data', f'rot_{mode}.pkl'))
