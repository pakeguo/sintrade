"""核心部位：大盤趨勢濾網＋權值標的（組合回測）。

進場：大盤（0050 還原）收盤 > MA(n) → 隔日開盤依權重買進各標的
出場：①大盤收盤 < MA(n) → 隔日開盤全出 ②個股從進場後最高收盤回落 trail → 隔日開盤出（停利／保護獲利）
      ③個股收盤較進場價跌 stop → 隔日開盤出（停損）；②③出場後冷卻 cool 個交易日才可再買
"""
import os, pickle, sys
import numpy as np, pandas as pd
sys.path.insert(0, os.path.dirname(__file__))
import explore as ex

FEE = 0.001425
tax = lambda c: 0.001 if c.startswith('00') else 0.003


def market(p):
    """0050 還原價（分割日只計盤中報酬）。"""
    m = p[p.code == '0050'].sort_values('date').set_index('date')
    pc = m.close.shift()
    r = m.close / pc
    brk = (m.open / pc - 1).abs() > 0.3
    r[brk] = (m.close / m.open)[brk]
    return r.fillna(1).cumprod()


def load_long():
    import glob
    fs = glob.glob(os.path.join(os.path.dirname(__file__), 'data', 'long', '*.csv'))
    out = []
    for f in fs:
        x = pd.read_csv(f); x['code'] = os.path.basename(f)[:-4]; x['date'] = pd.to_datetime(x.date)
        for c in ('open', 'high', 'low', 'close'): x[c] = pd.to_numeric(x[c], errors='coerce')
        out.append(x.dropna(subset=['close']).drop_duplicates('date'))
    return pd.concat(out).sort_values(['code', 'date']).reset_index(drop=True)


def run(p, start, end, w={'0050': 1.0}, ma=120, stop=None, trail=None, cool=10, hold=False):
    p = p[p.code.isin(list(w) + ['0050'])]
    mk = market(p)
    mma = mk.rolling(ma).mean()
    p = p[(p.date >= pd.Timestamp(start) - pd.Timedelta(days=1)) & (p.date <= pd.Timestamp(end))]
    by = {d: x.set_index('code') for d, x in p.groupby('date')}
    dates = sorted(by)
    cash, pos, eq, tr, last, cd, want = 1.0, {}, [], [], {}, {}, None
    for i, d in enumerate(dates):
        t = by[d]
        for c, h in pos.items():  # 分割
            if c in t.index and abs(t.loc[c].open / last[c] - 1) > 0.3:
                k = last[c] / t.loc[c].open; h['sh'] *= k; h['e'] /= k; h['hi'] /= k
        if want is not None:
            for c in list(pos):
                if c in want.get('sell', []) and c in t.index:
                    h = pos.pop(c); px = t.loc[c].open
                    cash += h['sh'] * px * (1 - FEE - tax(c))
                    tr.append(dict(code=c, ed=h['d'], xd=d, e=h['e'], x=px, ret=px * (1 - FEE - tax(c)) / (h['e'] * (1 + FEE)) - 1, why=want['why'][c]))
            buys = [c for c in want.get('buy', []) if c not in pos and c in t.index]
            if buys:
                val = cash + sum(h['sh'] * t.loc[c].open for c, h in pos.items() if c in t.index)
                for c in buys:
                    amt = min(val * w[c], cash)
                    if amt <= 0: continue
                    r = t.loc[c]; cash -= amt
                    pos[c] = dict(sh=amt / (r.open * (1 + FEE)), e=r.open, hi=r.open, d=d)
            want = None
        for c in t.index: last[c] = t.loc[c].close
        eq.append((d, cash + sum(h['sh'] * last[c] for c, h in pos.items())))
        if d < pd.Timestamp(start): continue
        bull = hold or mk.get(d, np.nan) > mma.get(d, np.nan)
        sell, why = [], {}
        for c, h in pos.items():
            if c not in t.index: continue
            cl = t.loc[c].close; h['hi'] = max(h['hi'], cl)
            if not bull: sell.append(c); why[c] = f'大盤跌破{ma}日線'
            elif stop and cl <= h['e'] * (1 - stop): sell.append(c); why[c] = '停損'; cd[c] = i + cool
            elif trail and cl <= h['hi'] * (1 - trail): sell.append(c); why[c] = '高點回落停利'; cd[c] = i + cool
        buy = [c for c in w if bull and c not in pos and cd.get(c, -1) < i] if bull else []
        if sell or buy: want = dict(sell=sell, buy=buy, why=why)
    return pd.DataFrame(tr), pd.Series(dict(eq))


def st(e, t):
    return (round((e.iloc[-1] / e.iloc[0] - 1) * 100, 1), round((e / e.cummax() - 1).min() * 100, 1), len(t))


if __name__ == '__main__':
    p = pickle.load(open(os.path.join(os.path.dirname(__file__), 'data', 'rot_feat.pkl'), 'rb'))
    combos = {
        '0050': {'0050': 1.0}, '2330': {'2330': 1.0}, '0050+2330': {'0050': .5, '2330': .5},
        '0050+2330+631L': {'0050': .4, '2330': .3, '00631L': .3}, '2330+631L': {'2330': .5, '00631L': .5},
    }
    for nm, w in combos.items():
        for ma in (60, 120, 200):
            for stop, trail in [(None, None), (0.1, None), (None, 0.15), (0.1, 0.2)]:
                a = st(*run(p, *ex.IS, w, ma, stop, trail)[::-1]); b = st(*run(p, *ex.OOS, w, ma, stop, trail)[::-1])
                print(f'{nm:16s} ma{ma:<4} stop={stop} trail={trail}  IS {a}  OOS {b}', flush=True)
