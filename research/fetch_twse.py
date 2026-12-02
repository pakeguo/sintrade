"""下載證交所每日收盤行情（MI_INDEX）與三大法人（T86），存成精簡 CSV。只讀公開資料。"""
import csv, json, os, ssl, sys, time, datetime as dt, urllib.request
CTX = ssl.create_default_context(); CTX.verify_flags &= ~ssl.VERIFY_X509_STRICT  # 證交所憑證缺 SKI，仍驗證憑證鏈
OUT = os.path.join(os.path.dirname(__file__), 'data', 'twse')
UA = {'User-Agent': 'Mozilla/5.0'}
def get(url):
    for i in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30, context=CTX) as r:
                return json.loads(r.read().decode('utf-8'))
        except Exception as e:
            print('retry', url, e, flush=True); time.sleep(30 * (i + 1))
    return None
num = lambda s: s.replace(',', '').strip()
keep = lambda c: (len(c) == 4 and c.isdigit()) or c.startswith('00')
def price(d):
    p = os.path.join(OUT, f'p_{d:%Y%m%d}.csv')
    if os.path.exists(p): return 'skip'
    j = get(f'https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date={d:%Y%m%d}&type=ALLBUT0999&response=json')
    if not j: return 'fail'
    if j.get('stat') != 'OK': open(p, 'w').close(); return 'holiday'
    t = next((t for t in j['tables'] if t.get('fields') and t['fields'][0] == '證券代號' and '收盤價' in t['fields']), None)
    if not t: open(p, 'w').close(); return 'notable'
    with open(p, 'w', newline='', encoding='utf-8') as f:
        w = csv.writer(f); w.writerow(['code','name','vol','amt','open','high','low','close'])
        for r in t['data']:
            if keep(r[0]): w.writerow([r[0], r[1], num(r[2]), num(r[4]), num(r[5]), num(r[6]), num(r[7]), num(r[8])])
    return 'ok'
def inst(d):
    p = os.path.join(OUT, f'i_{d:%Y%m%d}.csv')
    if os.path.exists(p): return 'skip'
    j = get(f'https://www.twse.com.tw/rwd/zh/fund/T86?date={d:%Y%m%d}&selectType=ALLBUT0999&response=json')
    if not j: return 'fail'
    if j.get('stat') != 'OK': open(p, 'w').close(); return 'none'
    fl = j['fields']
    fi = next(i for i, x in enumerate(fl) if '外陸資買賣超' in x and '不含' in x)
    ti = next(i for i, x in enumerate(fl) if x.startswith('投信買賣超'))
    with open(p, 'w', newline='', encoding='utf-8') as f:
        w = csv.writer(f); w.writerow(['code','foreign','trust'])
        for r in j['data']:
            if keep(r[0].strip()): w.writerow([r[0].strip(), num(r[fi]), num(r[ti])])
    return 'ok'
if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    start = dt.date.fromisoformat(sys.argv[1]); end = dt.date.fromisoformat(sys.argv[2])
    days = [start + dt.timedelta(n) for n in range((end - start).days + 1)]
    days = [d for d in days if d.weekday() < 5][::-1]  # 由近到遠
    for d in days:
        a = price(d)
        if a not in ('skip',): time.sleep(3.2)
        b = inst(d) if a in ('ok', 'skip') and os.path.getsize(os.path.join(OUT, f'p_{d:%Y%m%d}.csv')) else '-'
        if b not in ('skip', '-'): time.sleep(3.2)
        print(d, a, b, flush=True)
