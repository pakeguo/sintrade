# 快速查閱（給 AI 自己用）：常用機制怎麼寫、在哪裡、有哪些限制

> 做任何修改前先查這份。細節與歷史原因在 `pitfalls.md`（#編號）與 `decisions.md`。
> 原則：**看盤為主、下單只模擬；期權帳務只在固定時段查；API 有的數字直接用 API。**

---

## 1. 行情訂閱（`src/core/hub.ts`）

| 要做的事 | 寫法 |
| --- | --- |
| 訂閱即時成交／五檔 | `hub.acquire(OWNER, contract, ['Tick', 'BidAsk'])`（OWNER＝頁面或元件名稱字串） |
| 退訂 | `hub.release(OWNER, contract, [...])`；頁面卸載一律 `hub.releaseAll(OWNER)` |
| 取報價 | `hub.quotes.get(code)` → `Q`：`last ref vol high low open bids asks mktBid mktAsk snapBid snapAsk yVol volRatio flash dir` |
| 不訂閱、只拿一次報價 | `hub.loadSnapshots(contracts)`（一次最多約 500 檔、一個請求；結果寫進 `hub.quotes`） |
| 監聽 | `hub.on('tick' \| 'bidask' \| 'index' \| 'change' \| 'fut' \| 'components', fn)`，回傳取消函式，放進 cleanups |
| 台指期近月 | `hub.fut`（合約）、`hub.futKey`（報價 key）、`hub.futName`；**不要用 TXFR1**（#1、#2） |
| 加權指數 | `hub.idx`（IndexQuote）、`hub.ixContract` |
| 目前訂閱數 | `hub.subscriptionCount` |

- **訂閱上限約 200**（shioaji）。每個合約 × 每種 quoteType 算 1 個。選擇權 T 字報價只即時訂閱價平上下 12 檔（報價頁 10 檔），其餘用快照每 5 秒更新（#33）。
- **五檔資料已在 hub 正規化**：`bids/asks` 只含有價格的掛單；永豐以「0 價」回報的市價單放 `mktBid/mktAsk`；「0 價 0 量」空檔已濾掉（#31）。五檔顯示用 `ui/book.ts` 的 `bookHtml(q)`。
- 試撮（`simtrade`）不列入。
- 頁面重繪迴圈：`frame()` 開頭 `if (!mounted) return;`，重繪前檢查 `!pointerHeld()`（#12、#34）。

## 2. 合約與資料查詢（`hub.be`＝`src/api.ts` LiveBackend／`src/mock.ts` DemoBackend）

| 方法 | 用途 |
| --- | --- |
| `resolve(code, sec?)` | 代碼 → 合約；類別猜法 `nav.guessType(code)`（數字＝STK、`TXFL6` 形式＝FUT、其餘＝OPT） |
| `contractInfo(c)` | 名稱、參考價、漲跌停（選擇權漲跌停在 DEMO 不合理，下單頁有 `limitsSane()` 保護） |
| `futuresList(root)` | 各月份期貨；近月＝`isLive(delivery_date)` 且最早到期。報價頁期貨頁籤與分析頁期權欄的商品清單 `core/futlist.ts`（`FUT_GROUPS`、`loadFutList()`），簡稱 `nav.FUT_NAME`；代碼判斷 `guessType`（`T5FL6` 這種含數字的 root 也算期貨） |
| `optionRoots()`／`optionChain(root)` | 選擇權；整理好的到期清單用 `core/optchain.ts` 的 `loadTxoExpiries()`、`rowsOf()`、`synthetic()`、`computeMetrics()` |
| `kbars(c, start, end)` | **只有 1 分 K**，以結束時間標記；K 線／技術分析一律走 `core/bars.ts` 的 `buildBars()`（1000 根、IndexedDB 快取、最多畫 `MAX_BARS`=2000，#20、#25） |
| `ticksDay(c, date)` | 某日全部逐筆（大單統計）；與即時逐筆合併一律用 `core/ticks.ts` `mergeTicks`＋`onResync`，**不可設筆數上限**（#36） |
| `scanner(type, true, n)` | 排行；**ascending:true 才是由大到小**；收盤後常為空 → 改用全市場快照排序 |
| `stockList()` | 全部股票代碼（名稱用 `core/catalog.ts`） |
| 選擇權未平倉 | `core/oi.ts` `loadOI()`／`oiOf(o)`：期交所前一交易日資料，經轉接站 `/mw/oi`；契約月週別 `monthWeekOf(o)`（月選 YYYYMM、週三 W、週五 F＋第幾週） |
| 法人買賣超 | `core/inst.ts` `loadInst()`：經轉接站 `/mw/inst`（同網域失敗再打 `http://localhost:5180`），證交所／櫃買沒開 CORS（#21） |

- 所有請求在 `req()` 都有逾時（kbars/ticks 90 秒、其他 30 秒，#24）。
- 時間：`Bar.t`／`Tick.t` 都是「台北時間當 UTC」的秒數。工具在 `core/session.ts`（`sessionDay`、`isDayBar`、`derivBucket`、`shiftWeekday`）與 `core/util.ts`（`tpeNow`、`tpeToday`、`session()`、`isLive`）。
- 日期一律 `normDate()` 統一成 YYYY-MM-DD（永豐期權帳戶回 `20261118`，#23）。

## 3. 帳務（`src/core/account.ts`）

| 帳戶 | 查詢頻率 | 內容 |
| --- | --- | --- |
| 證券 S | 每 15 秒（`account.use(OWNER)` 期間） | `position_unit`、今日 `profit_loss`、`settlements` |
| 期權 F | **只在台北 05:00、08:45、13:45、14:45 各一輪**（`refreshF`） | `margin`、`position_unit`、今日 `profit_loss` |

- **期權帳務閘門 `core/fgate.ts`**：`portfolio()` 遇到 `account_type: 'F'` 會先 `fGate.check()`，只有 `refreshF` 用 `fGate.run(() => ...)` 同步發出的那一輪放行。**不得新增其他期權帳務查詢**；改帳務後跑 `node tests/ui/fquery.cjs`。
- F 結果快取在 localStorage `mw.acctF`（多分頁共用），`mw.acctFLock` 防多分頁同時查；`account.state.fQueriedAt` 是資料時間。
- 自選期間已實現損益 `queryRealized()` **只查證券**。
- 未實現損益：證券 `account.stockPnl(p)` ＝ **API 的 `p.pnl`**；期權 `account.futPnl(p)` ＝ 均價與即時價推算（帳務不即時）。
- 今日損益（`stockDayPnl`、`futDayPnl`、`totals()`）是程式計算（API 沒有）。
- 期權部位代碼 → 實際合約：`account.mapped.get(p.code)`（`contract`、`kind`、`mult`）。
- 手續費折讓：`core/fees.ts` `monthFees(YYYY-MM)`（證券；規則對過 8 月對帳單）。
- 庫存明細（點證券庫存列）：`ui/stockdetail.ts` `openStockDetail(code)`；只查證券 `position_detail`（還在庫存的買進，**要帶 detail_id，用 `fees.ts` `openLots()`**，#39）＋期間 `profit_loss`（賣出）；累計領息＝每筆庫存明細的 `ex_dividends` 合計（`fees.ts` `dividendsByCode`），`unit: 'Share'`，若回傳仍是張（明細合計＝庫存張數）就 ×1000。

## 4. 下單（只有模擬）

- **防堵四層不可移除**：`core/guard.ts`（攔 fetch／XHR／sendBeacon／EventSource／WebSocket）、`api.ts req()`、`vite.config.ts` 建置掃描、`phone-server.mjs` 白名單。改下單頁跑 `node tests/ui/trade.cjs`。
- 模擬委託：`core/simorder.ts` `simBook`（存 `mw.simOrders`、每天清空）；`place / cancel / onTick(code, price, vol, unit)`。
- 個股規則：`tickOf`、手續費原價 0.1425% 捨去、證交稅（當沖 0.15%、現股 0.3%）；損益試算以 API 損益為錨點（`trade.ts` `pnlAt`）。
- 期權規則：`core/fop.ts`（乘數、升降單位、手續費 `fopFee`（可改，`mw.fopFee`）、期交稅、單筆上限）；條件自動／新倉／平倉。
- 帶商品到下單頁：`nav.openTrade(contract)`；到分析頁：`nav.openTA(contract)`（合約會記在 `nav.known`）。

## 5. 畫面共用元件（`src/ui/`）

| 檔案 | 用途 |
| --- | --- |
| `intraday.ts` | 分時走勢查價線（錨定該分鐘成交價）＋最高／最低標示（標在實際價位）；建圖加 `INTRADAY_CROSSHAIR` |
| `taview.ts` | 技術分析 1 主 2 副、十字線同步、停留查價框；設定 `mw.taCfg` |
| `book.ts` | 五檔（含「市價」一檔） |
| `chartfmt.ts` | 時間軸中文格式 `zhTimeOptions(minute)` |
| `zoom.ts` | 分時縮放限制與重置 |
| `tchain.ts` | 報價頁精簡 T 字報價 |
| `picker.ts` | 報價頁搜尋＋選股視窗（類股、量／值排行、法人買賣超） |
| `sharecard.ts` | 損益分享圖卡（Canvas 1080 寬）＋預覽視窗 |
| `stockdetail.ts` | 帳務庫存明細視窗：日 K＋買賣標記（成交價）＋成本線＋成交明細 |
| `heatmap.ts` | 類股熱力圖 |

- 價格顯示一律 `fmtP()`（依數值顯示需要的小數，#30）；漲跌顏色 `cls()`（紅漲綠跌）。
- 頁面專屬 CSS 類別加前綴：`stk- ov- pd- ac- td-`（#16、#22）。圖表放絕對定位容器或 `autoSize`（#15、#29）。

## 6. localStorage 鍵（前綴 `mw.`）

`page` 目前頁｜`names` 股票名稱快取｜`store` 自選群組（轉接站同步，`core/store.ts` 三方合併）｜`storeBase` 上次同步版本｜`storeBak` 清單備份（30 份）｜`stkCode stkMode stkUnit stkTog stkGroup stkExpOpen stkFutClosed` 分析頁｜`taCfg` 技術指標｜`tdCode tdCond tdFCond tdTif` 下單頁｜`simOrders` 模擬委託｜`fopFee` 期權手續費｜`acctF acctFLock` 期權帳務快取／鎖｜`expiryRoot range` 期權頁｜`pcExpiry pcRange pdTab pkTab pkCat` 報價頁｜`sectorsClose sectorWeights weights` 熱力圖｜`catalog` 股票目錄（7 天）。IndexedDB `mw-bars`：K 棒歷史。
緊急重設：網址加 `?reset=1`（清分析／下單頁狀態與 K 棒快取，#25）。

## 7. 測試與預覽

- 預覽：`npx vite --port 5173`，網址加 `?demo=1`（假資料）。DEMO 旗標：`&nopos=1` 無期權部位、`&noweight=1` 類股權重不推送、`&quiet=1` 收盤後無類股資料、`&noscan=1` 排行為空、`&limitup=1` 漲停鎖死五檔。
- DEMO 測試用全域：`globalThis.__pf`（帳務查詢次數）、`__fBlocked`（期權閘門擋下次數）、`__subs`（目前訂閱數）。
- 回歸測試（1920×912，全部都要跑）：`node tests/ui/layout.cjs`、`clicks.cjs`、`trade.cjs`、`fquery.cjs`；再 `npx tsc --noEmit`、`npx vite build`。
- 使用者更新：雙擊 `2-更新伺服器.bat`（或 `git pull` → `npm.cmd run deploy`），瀏覽器 Ctrl+F5。
