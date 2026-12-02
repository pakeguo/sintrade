"""盤中監看（Windows 工作排程每 5 分鐘、09:00–13:35）。只讀行情、不下單、不耗 Claude token。

每次執行：
- 透過轉接站抓 加權指數＋持股＋待進場股 的快照，附加到 projectdocs/模擬回報/盤中監看/YYYY-MM-DD.csv
- 觸發事件就附加到 警示_YYYY-MM-DD.md：持股觸及停損／停利、加權跌幅 ≤ -2.5%、持股盤中跌幅 ≤ -5%、待進場股開盤一字漲停
- 盤中決策（Claude 寫的 盤中決策_*.json）以「決策檔寫入後的第一筆監看快照價」成交，見 README
"""
import csv, datetime as dt, glob, json, os, sys

sys.path.insert(0, os.path.dirname(__file__))
import live

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'projectdocs', '模擬回報')
MON = os.path.join(OUT, '盤中監看')
TZ = dt.timezone(dt.timedelta(hours=8))


def targets():
    """持股（交易紀錄.csv 的持有中）與待進場（最新訊號檔的 buys）。停損線＝進場價×(1−STOP)。"""
    from sim import STOP
    held, pend = {}, {}
    tf = os.path.join(OUT, '交易紀錄.csv')
    if os.path.exists(tf):
        for r in csv.DictReader(open(tf, encoding='utf-8-sig')):
            if r['status'] == '持有中':
                e = float(r['entry']); held[r['code']] = dict(name=r['name'], stop=round(e * (1 - STOP), 2), take=None, entry=e)
    sf = sorted(glob.glob(os.path.join(OUT, '訊號', '訊號_*.json')))
    if sf:
        for p in json.load(open(sf[-1], encoding='utf-8')).get('buys', []): pend[p['code']] = p['name']
    return held, pend


def main():
    now = dt.datetime.now(TZ)
    if os.environ.get('MONITOR_FORCE') != '1' and now.weekday() >= 5 or os.environ.get('MONITOR_FORCE') != '1' and not (dt.time(8, 59) <= now.time() <= dt.time(13, 40)): return
    os.makedirs(MON, exist_ok=True)
    day = now.strftime('%Y-%m-%d')
    logf, alertf = os.path.join(MON, f'{day}.csv'), os.path.join(MON, f'警示_{day}.md')
    stamp = now.strftime('%H:%M:%S')
    if not live.ok():
        open(alertf, 'a', encoding='utf-8').write(f'- {stamp} 轉接站連不上（看盤軟體可能沒開），本次未監看\n'); return
    held, pend = targets()
    ix = live.taiex()
    snaps = live.snapshots(set(held) | set(pend)) if (held or pend) else {}
    new = not os.path.exists(logf)
    with open(logf, 'a', newline='', encoding='utf-8') as f:
        w = csv.writer(f)
        if new: w.writerow(['time', 'code', 'role', 'open', 'high', 'low', 'close', 'chg_pct', 'volume', 'snap_time'])
        w.writerow([stamp, 'TAIEX', 'index', ix['open'], ix['high'], ix['low'], ix['close'], ix['change_rate'], ix['total_volume'], ix['datetime']])
        for c, s in snaps.items():
            w.writerow([stamp, c, 'held' if c in held else 'pending', s['open'], s['high'], s['low'], s['close'], s['change_rate'], s['total_volume'], s['datetime']])
    seen = open(alertf, encoding='utf-8').read() if os.path.exists(alertf) else ''
    alerts = []
    def add(key, msg):
        if f'[{key}]' not in seen: alerts.append(f'- {stamp} [{key}] {msg}')
    if ix['change_rate'] <= -2.5: add('大盤急跌', f'加權 {ix["close"]}（{ix["change_rate"]:+.2f}%）')
    for c, h in held.items():
        s = snaps.get(c)
        if not s: continue
        if h['stop'] and s['low'] <= h['stop']: add(f'停損{c}', f'{h["name"]} {c} 最低 {s["low"]} 觸及停損 {h["stop"]}（收盤後依規則結算）')
        if h['take'] and s['high'] >= h['take']: add(f'停利{c}', f'{h["name"]} {c} 最高 {s["high"]} 觸及停利 {h["take"]}')
        if s['change_rate'] <= -5: add(f'急跌{c}', f'{h["name"]} {c} 盤中 {s["change_rate"]:+.2f}%，現價 {s["close"]}')
    for c, n in pend.items():
        s = snaps.get(c)
        if s and s['open'] == s['high'] == s['low'] and s['change_rate'] >= 9.5:
            add(f'漲停{c}', f'待進場 {n} {c} 開盤一字漲停，買不到')
    if alerts:
        with open(alertf, 'a', encoding='utf-8') as f:
            if not seen: f.write(f'# 盤中警示 {day}\n\n')
            f.write('\n'.join(alerts) + '\n')


if __name__ == '__main__':
    main()
