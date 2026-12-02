"""策略參數探索：只用樣本內（IS）挑參數，再看樣本外（OOS）是否仍成立。

IS = 2024-01 ～ 2025-06（含 2025-04 關稅急跌）；OOS = 2025-07 ～ 最新（未參與挑選）。
用法：research\\.venv\\Scripts\\python.exe research\\explore.py [is|oos]
"""
import itertools, os, pickle, sys
import pandas as pd
sys.path.insert(0, os.path.dirname(__file__))
import backtest as bt

IS = ('2024-01-01', '2025-06-30'); OOS = ('2025-07-01', '2099-12-31')
CACHE = os.path.join(os.path.dirname(__file__), 'data', 'features.pkl')


def get():
    src = max(os.path.getmtime(f) for f in __import__('glob').glob(os.path.join(bt.D, '*.csv')))
    if os.path.exists(CACHE) and os.path.getmtime(CACHE) > src:
        return pickle.load(open(CACHE, 'rb'))
    p = bt.features(bt.load()); pickle.dump(p, open(CACHE, 'wb')); return p


U = bt.universe


def breakout(hh='hh60', vm=2.0, stop=2.0, trail=3.0, ex='ma20', bull=True, hold=30):
    def sig(p):
        s = U(p) & (p.close > p[hh]) & (p.vol > vm * p.vol20) & (p.close < p.ma20 * 1.15)
        return s & (p.m_close > p.m_ma60) if bull else s
    return dict(sig=sig, stop_atr=stop, trail_atr=trail, exit_ma=ex, max_hold=hold, rank='amt_desc', name_exit='cross_dn')


def inst(streak=3, trust=True, stop=2.0, trail=3.0, ex='ma20', bull=True, hold=20):
    def sig(p):
        s = U(p) & (p.f_streak >= streak) & (p.close > p.ma20) & (p.ma20 > p.ma60) & (p.close < p.ma20 * 1.08)
        if trust: s &= p.t5 > 0
        return s & (p.m_close > p.m_ma60) if bull else s
    return dict(sig=sig, stop_atr=stop, trail_atr=trail, exit_ma=ex, max_hold=hold, rank='f5_desc', name_exit='cross_dn')


def mom(top=10, stop=2.0, trail=3.0, ex='ma20', bull=True, hold=40, near=0.05):
    def sig(p):
        base = U(p) & (p.close > p.ma20) & (p.ma20 > p.ma60) & (p.close >= p.hh20 * (1 - near))
        rk = p.ret60.where(base).groupby(p.date).rank(ascending=False)
        s = base & (rk <= top)
        return s & (p.m_close > p.m_ma60) if bull else s
    return dict(sig=sig, stop_atr=stop, trail_atr=trail, exit_ma=ex, max_hold=hold, rank='ret60_desc', name_exit='cross_dn')


def pullback(rsi=10, stop=2.5, ex='ma5', hold=10, bull=True):
    def sig(p):
        s = U(p) & (p.close > p.ma120) & (p.ma60 > p.ma60_prev) & (p.rsi2 < rsi) & (p.close > p.ma60 * 0.97)
        return s & (p.m_close > p.m_ma60) if bull else s
    return dict(sig=sig, stop_atr=stop, take=None, exit_ma=ex, max_hold=hold, rank='rsi2_asc', name_exit='cross_up')


GRID = {
    'breakout': (breakout, dict(hh=['hh20', 'hh60', 'hh120'], vm=[1.5, 2.5], stop=[1.5, 2.5], trail=[2.5, 4.0], ex=['ma10', 'ma20'])),
    'inst': (inst, dict(streak=[2, 4], trust=[True, False], stop=[1.5, 2.5], trail=[2.5, 4.0], ex=['ma10', 'ma20'])),
    'mom': (mom, dict(top=[5, 20], stop=[1.5, 2.5], trail=[2.5, 4.0], ex=['ma10', 'ma20'], near=[0.03, 0.1])),
    'pullback': (pullback, dict(rsi=[5, 15], stop=[1.5, 3.0], ex=['ma5', 'ma10'], bull=[True, False])),
}


def bench(p, a, b):
    m = p[(p.code == '0050') & (p.date >= a) & (p.date <= b)].drop_duplicates('date').set_index('date').m_close
    return round((m.iloc[-1] / m.iloc[0] - 1) * 100, 1), round((m / m.cummax() - 1).min() * 100, 1)


if __name__ == '__main__':
    mode = sys.argv[1] if len(sys.argv) > 1 else 'is'
    p = get()
    a, b = IS if mode == 'is' else OOS
    print('期間', a, b, '0050 還原 報酬/最大回撤', bench(p, a, b))
    rows = []
    for name, (fn, grid) in GRID.items():
        keys = list(grid)
        for vals in itertools.product(*grid.values()):
            kw = dict(zip(keys, vals))
            t, eq = bt.run(p, name, fn(**kw), a, b)
            st = bt.stats(t, eq); st.update(strat=name, params=kw); rows.append(st)
            print(name, kw, {k: st.get(k) for k in ('n', 'win', 'avg', 'pf', 'total', 'mdd')}, flush=True)
    r = pd.DataFrame(rows)
    r.to_pickle(os.path.join(os.path.dirname(__file__), 'data', f'grid_{mode}.pkl'))


_MK = {}
def get_mma(n):
    """大盤（0050 還原）n 日均線，依日期索引。"""
    if 'm' not in _MK:
        _MK['m'] = get().query("code == '0050'").set_index('date').m_close
    return _MK['m'].rolling(n).mean()
