"""透過看盤軟體轉接站（127.0.0.1:5180）取得即時快照。只讀行情，不下單。

一次全市場上市約 1,350 檔 ≈ 0.5 秒、530 KB（2026-12-02 實測，收盤價與證交所 100% 一致）。
轉接站連不上＝看盤軟體沒開（npm.cmd run phone），呼叫端要能退回用證交所日線。
"""
import json, urllib.request

BASE = 'http://127.0.0.1:5180/api/v1'


def _post(path, body, timeout=60):
    req = urllib.request.Request(BASE + path, json.dumps(body).encode(), {'Content-Type': 'application/json'})
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read())


def snapshots(codes, exchange='TSE'):
    """codes → {code: snapshot dict}（open high low close total_volume total_amount change_rate datetime …）"""
    out = {}
    codes = list(codes)
    for i in range(0, len(codes), 400):
        part = _post('/data/snapshots', {'contracts': [
            {'security_type': 'STK', 'exchange': exchange, 'code': c} for c in codes[i:i + 400]]})
        for s in part: out[s['code']] = s
    return out


def taiex():
    return _post('/data/snapshots', {'contracts': [{'security_type': 'IND', 'exchange': 'TSE', 'code': '001'}]})[0]


def ok():
    try:
        urllib.request.urlopen(BASE + '/info', timeout=5); return True
    except Exception:
        return False


if __name__ == '__main__':
    import sys
    print(ok(), taiex()['close'])
    for c, s in snapshots(sys.argv[1:] or ['2330']).items():
        print(c, s['datetime'], s['open'], s['high'], s['low'], s['close'], s['change_rate'])
