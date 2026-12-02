"""下載少數標的的長期日線（證交所 STOCK_DAY，按月）。輸出 research/data/long/{code}.csv。只讀公開資料。"""
import csv, datetime as dt, os, sys, time
sys.path.insert(0, os.path.dirname(__file__))
from fetch_twse import get, num

OUT = os.path.join(os.path.dirname(__file__), 'data', 'long')


def month(code, y, m):
    j = get(f'https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date={y}{m:02d}01&stockNo={code}&response=json')
    if not j or j.get('stat') != 'OK': return []
    rows = []
    for r in j['data']:
        yy, mm, dd = r[0].split('/')
        try:
            rows.append([f'{int(yy) + 1911}-{mm}-{dd}', num(r[1]), num(r[2]), num(r[3]), num(r[4]), num(r[5]), num(r[6])])
        except ValueError:
            pass
    return rows


if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    y0 = int(sys.argv[1]); codes = sys.argv[2:]
    today = dt.date.today()
    for code in codes:
        f = os.path.join(OUT, f'{code}.csv')
        done = set()
        if os.path.exists(f):
            done = {r[0][:7] for r in csv.reader(open(f, encoding='utf-8')) if r and r[0] != 'date'}
        new = not os.path.exists(f)
        with open(f, 'a', newline='', encoding='utf-8') as fh:
            w = csv.writer(fh)
            if new: w.writerow(['date', 'vol', 'amt', 'open', 'high', 'low', 'close'])
            for y in range(y0, today.year + 1):
                for m in range(1, 13):
                    if (y, m) > (today.year, today.month) or f'{y}-{m:02d}' in done: continue
                    rows = month(code, y, m)
                    w.writerows(rows); fh.flush()
                    print(code, y, m, len(rows), flush=True)
                    time.sleep(3.2)
