# v0.11.0 Talk 即時收訊與主動延遲恢復

本機開發版基準為 v0.10.0（`d325eab`）。所有測試使用隔離的合成帳號及上游替身。沒有啟用正式帳號的探查、傳送測試訊息、變更正式設定或部署。實際 LINE 的通知行為與舊事件的唯一根因仍待確認。

## 六項改善與驗收條件

1. **跨輪延遲**　訊息時間早於取回它的輪詢，且保有上一輪證據時，在本輪通過封存與游標確認後才記錄。前輪結果、時間、首次看見進度領先的時間、重試等待及恢復原因都屬診斷資訊。跨輪時間已包含於封存延遲，時鐘偏差也會影響數值。以舊版合成資料庫升級、寫入跨輪樣本並重開，原有密文與分段資料一致。刪除原訊息會連動刪除診斷。
2. **自動探查**　預設關閉。比較同一時序下關閉、僅觀察與主動恢復的請求次數。自動探查只針對等待中的 Talk 同步，已錯過的 30、60、90 秒時點不集中補跑。探查只看帳號進度，不取得聊天正文。手動探查不會觸發提前取消。
3. **提前重新同步**　只有主動模式且自動探查顯示進度領先時，才給原回應短暫的優先時間。取消只針對該次等待，舊請求實際落定後才用原有游標重拉。收到有效原回應就正常處理。中斷本身不更新成功時間、不寫游標、不清除缺口。驗證停止、撤銷、模式切換、同房重選、晚到回應、解密與封存等待及 OpenChat 並行。
4. **HTTP 410**　以真正 LineJS 傳輸邊界和替身網路驗證。只有符合條件的長時間空 410，且重新確認上游進度前進，主動模式才可縮短首次重試。持續失敗要退避，限流與較長的 Retry-After 優先。上游進度相同仍須持久化確認後才能列為閒置。
5. **本機傳送提示**　只接受當代已授權 Talk 發送的成功回執。約四秒後仍未封存才可能探查。提示會合併，已封存、重播、未知結果或過期狀態均不觸發重送。發送成功和收到同步訊息分開驗證。
6. **風險防護及回歸**　管理模式只能由本機管理員控制，檢查工作階段、來源、欄位與設定版本。覆蓋相同游標追趕、捕捉後才確認、失敗及重複事件、不相關進度、跨代、停用及未授權要求。變更僅適用本次監聽，重連或重啟監聽需重新設定。

## 失效情境比較

使用 [benchmark-talk-recovery.mjs](scripts/benchmark-talk-recovery.mjs) 驅動實際 LiveMonitor、LineDriver 和 SDK。虛擬時間中第一輪未被喚醒時，經 110.050 秒才回傳空 HTTP 410。進度查詢花 100 ms，重拉花 50 ms，第一則訊息建立後 654 ms 建立第二則，模擬每筆寫入 1 ms。第一筆在輪詢後 7.706 秒建立是按歷史時間反推的測試輸入，不能據此認定當時的實際輪詢起點。

表格各格為「第一則 / 第二則」從 LINE 建立到開始封存的秒數，括號內為該情境的同步和進度查詢合計次數。兩版 Node 的模擬結果一致。寫入完成時間另加每筆 1 ms。最後一欄模擬收到本機發送成功提示，沒有真的派送。30 秒邊界可能在同一頁取得兩筆之前就先取回第一筆，因此計入額外同步。

| 建立時點（秒） | v0.10.0 | 關閉 | 僅觀察 | 主動恢復 | 主動恢復加傳送提示 |
| ---: | --- | --- | --- | --- | --- |
| 5.0 | 107.400 / 106.747 （3） | 107.400 / 106.747 （3） | 107.400 / 106.747 （6） | 25.300 / 24.647 （3） | 4.300 / 3.647 （3） |
| 7.706 | 104.694 / 104.041 （3） | 104.694 / 104.041 （3） | 104.694 / 104.041 （6） | 22.594 / 21.941 （3） | 4.300 / 3.647 （3） |
| 30.0 | 82.400 / 81.747 （3） | 82.400 / 81.747 （3） | 82.400 / 81.747 （6） | 0.300 / 0.050 （4） | 0.300 / 0.050 （4） |
| 75.0 | 37.400 / 36.747 （3） | 37.400 / 36.747 （3） | 37.400 / 36.747 （6） | 15.300 / 14.647 （5） | 4.300 / 3.647 （5） |
| 95.0 | 17.400 / 16.747 （3） | 17.400 / 16.747 （3） | 17.400 / 16.747 （6） | 15.575 / 14.922 （6） | 5.300 / 4.647 （6） |
| 105.0 | 7.400 / 6.747 （3） | 7.400 / 6.747 （3） | 7.400 / 6.747 （6） | 5.575 / 4.922 （6） | 4.300 / 3.647 （6） |

此模型假設進度查詢在訊息建立後能看見更新，且取消後重拉可取回事件。若進度尚未可見、上游限流、傳輸不配合取消、解密卡住或本機休眠，等待仍可能較長。帳號進度也可能來自其他聊天室。單一模擬情境無法推算真實改善比例。

## 正常收訊與儲存成本

快速路徑每組暖機 20 輪、量測 100 輪。表內為實際執行耗時（微秒），包含測試框架與 SDK，排除暖機，模擬網路及寫入為固定 51 ms。依序執行各組，JIT、垃圾回收與背景負載會影響時間，請勿將微小差異解讀為網路加速。

| Node | 模式 | 中位數 µs | P95 µs | 同步次數 | 進度查詢 |
| --- | --- | ---: | ---: | ---: | ---: |
| 26 | baseline | 171.13 | 254.04 | 100 | 0 |
| 26 | off | 141.79 | 189.25 | 100 | 0 |
| 26 | observe | 122.04 | 180.08 | 100 | 0 |
| 26 | active | 102.48 | 155.96 | 100 | 0 |
| 26 | active+send | 107.10 | 169.92 | 100 | 0 |
| 24 | baseline | 169.00 | 216.42 | 100 | 0 |
| 24 | off | 145.02 | 204.21 | 100 | 0 |
| 24 | observe | 128.65 | 214.71 | 100 | 0 |
| 24 | active | 105.83 | 152.67 | 100 | 0 |
| 24 | active+send | 104.40 | 117.38 | 100 | 0 |

原有對帳預覽與 100 筆逐筆交易封存採 SQLite WAL，交替量測 21 次，暖機 4 次。每格為中位數 / P95，單位毫秒。

| Node | 基準預覽 | 新版預覽 | 基準封存 | 新版封存 |
| --- | ---: | ---: | ---: | ---: |
| 26 | 0.5311 / 0.6000 | 0.5202 / 0.5867 | 21.2370 / 27.0231 | 22.6196 / 33.2390 |
| 24 | 0.5256 / 0.6306 | 0.5268 / 0.6586 | 21.0889 / 22.7745 | 20.6272 / 28.1594 |

第一組的兩版 Node 封存 P95 都高於基準，因此保留原始結果並以相同設定各重跑五組。以下取六組各自中位數與 P95 的中位數，單位為每 100 筆毫秒。這是分組統計，沒有把六組樣本合成一次測量。

| Node | 基準中位數 → 新版 | 基準 P95 → 新版 | P95 變化 |
| --- | ---: | ---: | ---: |
| 24 | 21.1294 → 21.0157 | 22.8845 → 24.2367 | +5.9% |
| 26 | 20.7997 → 21.1775 | 24.1448 → 25.7031 | +6.5% |

一般封存中位數變化在 2% 以內。兩個環境的分組 P95 均有上升，應保留為回歸追蹤點。兩版本共用原封存程式，測量有磁碟與背景負載波動，不能把差異直接歸因於探查。原始統計見驗收包的 `logs/capture-repeats.json`、`wal-*.json`、`repeat-*.json`。

另以驗收包內的 `storage.mjs` 量測每批 100 筆分段診斷。使用獨立的磁碟 WAL、每組暖機 6 次，輪換順序量測 31 次。baseline 是舊版、normal 為新版一般紀錄、cross 為整批都有跨輪證據的情況。診斷寫入在游標確認後才進行，與前表封存交易分開計時。

| Node | 樣本 | 批次寫入 ms 中位數 / P95 | 查詢 ms 中位數 / P95 |
| --- | --- | ---: | ---: |
| 26 | baseline | 0.4160 / 0.5567 | 0.3032 / 0.4120 |
| 26 | normal | 0.4290 / 0.5728 | 0.3508 / 0.4510 |
| 26 | cross | 0.8410 / 1.1764 | 0.4610 / 0.6085 |
| 24 | baseline | 1.0425 / 1.2285 | 0.4270 / 0.5403 |
| 24 | normal | 1.0871 / 1.4015 | 0.3508 / 0.4113 |
| 24 | cross | 1.5978 / 1.9531 | 0.4787 / 0.7331 |

## 實際時鐘與操作驗收

- 在隔離的真實 Node 子程序與 SQLite 上，以網路替身驗證兩條恢復路徑。一般長輪詢在 30006 ms 啟動探查、30157 ms 重拉。本機模擬發送則在成功後 4002 ms 探查、4155 ms 重拉。兩個帳號各自最多一條同步，原三個游標值完整保留到新批次。刻意給予重複事件後各只封存一筆，重播相同冪等鍵沒有第二次派送。
- 另外兩個舊行為案例獨立計時。預設關閉下第 80 秒仍是 `stale / long_polling`，第 95 秒原接收器可完成封存與確認。5、30、75、95、105 秒各一則加上三則連發，合計 8 則均在 ±3 秒內通過。
- 使用本機隨機埠及隔離瀏覽器，在 1180 像素桌面及 375 像素窄螢幕驗證切換、同意、明細與深淺色。另以 HTTP 測試操作回應遺失時必須明確復位。拒絕跨來源、非管理員與過期設定，不因錯誤重送訊息。

## 測試環境與重現

在 macOS ARM64 使用 Node 24.24.0、26.15.1，兩版均通過語法檢查、HTTP 與 MCP 煙霧測試，每版 `npm test` 共 984 項，通過 982 項、失敗 0、跳過 2 項 Windows 專用測試。另驗證 npm 安裝與 macOS ARM64 可攜版，未驗證其他原生平台。下列基準路徑必須是已安裝對應相依套件的可信任 v0.10.0 快照，基準工具會載入其模組。

```sh
npm run check
npm test
npm run test:smoke
node tests/talk-recovery-smoke.mjs
node tests/talk-wall-smoke.mjs
node tests/talk-acceptance-smoke.mjs
node scripts/benchmark-talk-recovery.mjs --baseline /path/to/LineBridge-d325eab
node scripts/benchmark-integrity.mjs --baseline /path/to/LineBridge-d325eab --disk
npm run package
npm run test:package-cli
npm run package:portable
npm run test:portable
```

# Talk 歷史比對、逐筆延遲、受控驗收及排程報告 — 2026-12-31

本機開發版以 v0.9.0（`e2b827e`）為基準。以下均使用隔離的合成資料，未向真實 LINE 查詢、補存或傳送，未開啟正式排程。真實帳號的歷史缺件與延遲成因仍待驗證。

## 功能驗收

1. **歷史 ID 比對**　以真正的私有子程序及 SDK 欄位映射、替身上游重現六筆都早於監控起點。相同 ID 為相符 6、缺件 0，延遲中位數 407 ms，超過 75 秒有 2 筆。兩邊總數同為 6，替換一筆 ID 後為相符 5、缺件 1、僅本機 1。監控前缺件不授予補存權。另測重複、無效時間、負時差、已刪除、保留期限及整頁錯房拒絕。單頁最多 100 筆，邊界同時刻可能被截斷。
2. **逐筆收訊延遲**　新收訊完成封存及游標確認後才能記錄分段。重播、跨代、假回執、失敗重試與舊封存不會憑空產生樣本。IPC 是封存往返扣除主程序交易耗時的估算。LINE 訊息時間與本機時間可能有偏差。分段資料最多保留 30 天、每帳號上限 10,000 筆，原訊息刪除時連動刪除。以舊資料表、合成密文、搜尋、排程及分段樣本走過重開、完整備份、驗證、還原和刪帳號。
3. **受控收訊驗收**　六個合成帳號共用真正的 Node 子程序，以實際時鐘等待 5、30、75、95、105 秒，另在第 5 秒連發三則。共 8 則全數依序封存及完成游標確認，均在 ±3 秒內，驗收重複 0，發送 0。獨立的 95 秒案例在第 80 秒確認 `stale / long_polling`，第 95 秒確認 `healthy / recovered`，同一子程序完成一次封存及游標 5 → 6。測試替換上游與解密，不測 LINE 伺服器、網路或真實金鑰。
4. **日報與週報**　預設關閉。測試正式排程計時器、UTC+8 日／週切換、跨零時異常、同一期去重、離線、停用、撤權、換帳、鎖競爭、重啟及每房最近 30 份上限。收訊異常看執行前 24 小時／7 天，ID 核對只看執行當下最近一頁。中斷時不發布舊結果，手動比對與排程都不解密、不補存、不發送或標為已讀。

## 回歸與封裝

- macOS arm64，Node 24.24.0、26.15.1 各自執行 `npm run check`、`npm test`、`npm run test:smoke`。每版共 926 項，通過 924、失敗 0、跳過 2 項 Windows 原生權限測試。慢速實際計時案例另計。
- 隨機回環埠驗證工作階段、請求來源、管理路由、AI 閘道拒絕、去敏與不自動發送。獨立瀏覽器以合成站台檢查歷史比對、排程啟閉、三則驗收、舊新資料分段、切房重置、桌面淺色與深色、375 像素窄螢幕。
- 隔離副本離線建置 npm 套件及 macOS arm64 可攜版，通過 `test:package-cli`、`test:portable` 與兩份 SHA-256 清單。未發布、未更改版號、未部署。未測 Windows、Intel Mac、Linux 原生環境及真實 LINE 收送。

## 本機效能比較

使用 `scripts/benchmark-integrity.mjs` 交替量測同一批合成訊息，暖機 4 輪，取 21 輪。每格為中位數 / P95，單位毫秒，箭頭為基準 → 開發版。每輪先對全頁缺件跑原有預覽，再逐筆交易封存，接著核對相符頁、批次寫入及查詢分段。計時排除建立測資與斷言。

| Node | SQLite | 則數 | 原有預覽 | 原有封存 | 歷史比對 | 寫入分段 | 查詢分段 |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| 24 | 記憶體 | 1 | 0.1190 / 0.1617 → 0.1154 / 0.1662 | 0.1035 / 0.1784 → 0.1059 / 0.2338 | 0.0966 / 0.1505 | 0.0564 / 0.0927 | 0.0614 / 0.1176 |
| 24 | 記憶體 | 100 | 0.4797 / 0.6060 → 0.4646 / 0.6107 | 8.9855 / 10.7830 → 8.6995 / 11.3498 | 0.5953 / 2.4128 | 1.0547 / 1.1709 | 0.4348 / 0.5021 |
| 24 | 磁碟 WAL | 1 | 0.3473 / 0.4642 → 0.3440 / 0.4547 | 0.3383 / 0.5240 → 0.3345 / 0.4501 | 0.1661 / 0.2009 | 0.2039 / 0.2354 | 0.1136 / 0.1587 |
| 24 | 磁碟 WAL | 100 | 0.5553 / 0.6264 → 0.5777 / 0.6500 | 22.8527 / 28.7579 → 23.4354 / 27.2173 | 0.6158 / 0.7288 | 1.1422 / 1.3637 | 0.4623 / 0.5435 |
| 26 | 記憶體 | 1 | 0.1294 / 0.2509 → 0.1291 / 0.1694 | 0.0994 / 0.1774 → 0.1027 / 0.1680 | 0.1006 / 0.1575 | 0.0527 / 0.0742 | 0.0661 / 0.0912 |
| 26 | 記憶體 | 100 | 0.4565 / 0.5666 → 0.4412 / 0.5395 | 8.6657 / 10.8822 → 8.7846 / 10.4532 | 0.5965 / 2.9034 | 0.3425 / 0.3954 | 0.3107 / 0.3630 |
| 26 | 磁碟 WAL | 1 | 0.3132 / 0.4520 → 0.3108 / 0.3683 | 0.2584 / 0.4310 → 0.2760 / 0.3690 | 0.1603 / 0.1765 | 0.1686 / 0.1838 | 0.0912 / 0.1264 |
| 26 | 磁碟 WAL | 100 | 0.6002 / 0.7270 → 0.5640 / 0.6983 | 27.5108 / 36.9132 → 26.3591 / 33.4839 | 0.6697 / 0.9740 | 0.4630 / 0.5248 | 0.3628 / 0.4430 |

原有封存欄只量到本機交易。分段寫入是游標確認後另一次批次交易，應另外估算成本。基準未包含真實網路、解密、整條 IPC 管道或正式資料量。P95 取自 21 次樣本的第 20 筆，易受系統背景工作影響。以原有操作中位數同時增加超過 20% 且超過 0.5 ms 作為本輪複查門檻，這次沒有達到此門檻。結果不能用來宣稱上游延遲下降或真實收訊沒有漏失。

### 重現方式

使用有相同相依套件的可信任 `e2b827e` 原始碼副本。基準腳本會執行該副本中的模組。兩個慢速案例使用替身上游，需分別預留約兩分鐘。

```sh
npm run check
npm test
npm run test:smoke
node tests/talk-wall-smoke.mjs
node tests/talk-acceptance-smoke.mjs
node scripts/benchmark-integrity.mjs --baseline /path/to/LineBridge-e2b827e
node scripts/benchmark-integrity.mjs --baseline /path/to/LineBridge-e2b827e --disk
npm run package
npm run test:package-cli
npm run package:portable
npm run test:portable
```

# Talk 長輪詢、收訊品質與補存驗收 — 2026-12-31

基準為 `6a38d32`（0.8.0）。這是未部署的本機開發版，驗收環境為 macOS ARM64。功能驗證使用隔離的 SQLite 資料與合成帳號。未調整現行服務、啟動額外的真實 LINE 同步、使用正式訊息做比對或補存。

| 版本 | 語法檢查 | 完整測試 | 服務整合 |
|---|---:|---:|---|
| Node 24.24.0 | 215 檔通過 | 833 項，831 通過、0 失敗、2 跳過 | 通過 |
| Node 26.15.1 | 215 檔通過 | 833 項，831 通過、0 失敗、2 跳過 | 通過 |

兩項跳過均為 Windows 原生測試（備份目錄 DACL 和 Codex 原生設定檔）。未驗收 Windows、Linux 或 Intel Mac 原生環境，也沒有將本地測試結果視為真實 LINE 上游的完整性保證。

## 七項驗收

1. **等待與逾時**　保留 `health` 與 `lastSuccessAt`。驗證恰好 75 秒、超過 75 秒、請求逾時、重試、跨代、MID 變更、時鐘異常及同時有其他房間異常。等待不顯示綠燈，接收健康與本機授權狀態各自呈現。
2. **收訊歷史**　完成前仍為未知。只有同一輪等待及游標確認的證據吻合，才標記 `confirmed_idle` 或 `recovered`。舊歷史不回填。測試重啟、慢速本機處理、完整同步、異常中止、跨房交易回滾及查詢裁切。
3. **人工對帳**　管理工作階段、來源與要求標頭均須通過驗證。限制指定 Talk 單房最近一頁，上限 100 則。錯房整頁拒絕、超量拒絕、超過私有管道長度只拒絕該頁，原接收程序仍可使用。AI 閘道無此入口。
4. **明確補存**　確認識別 120 秒有效且只接受一次。確認時重讀，重驗設定、保存範圍、登入及內容。合成故障驗證插入、搜尋索引、稽核任何一步失敗都回滾。手動補存後自然重播不重複。既有刪除紀錄、游標、成功時間、漏訊警示與傳送權限保留。
5. **品質統計**　30 個 UTC 日按帳號彙總，含重試、逾時、完整同步、階段耗時與對帳等計數。驗證重新開啟、跨日、刪帳號、重疊未知區間、寫鎖忙碌讓步與整批重試。管理頁百分位採分桶上限，故障時未寫入的統計可能遺失。
6. **管理頁**　以獨立瀏覽器驗證等待提示、時間、品質摘要、明確選房、勾選確認、跨房失效和再次比對。3 則測試訊息中原有 1 則，補入 2 則，重查缺件為 0。另驗證 340–1,440 px 的 17 種寬度、深色模式、知識庫閒置區間及表格末欄。合成站沒有派送訊息。
7. **相容與復原**　舊庫升級保留既有收訊證據與原密文。離線備份、驗證、還原、搜尋及刪帳號均使用合成副本。npm 全新離線安裝與 macOS ARM64 可攜版解壓測試通過，兩種套件各自通過 SHA-256 校驗。

### 跨程序實測

另以 Node 26 執行 `node tests/talk-wall-smoke.mjs`，不使用假時鐘。合成網路及解密輸入經過實際 Node 子程序、私有通訊、加密 SQLite 封存與游標持久化。第 80 秒確認 `health=stale` 且 `activity=long_polling`，上次成功時間未變。第 95 秒收到合成訊息後，原子程序完成一次封存、游標 5→6、歷史改為 `recovered`、健康恢復，派送 0 次。此慢速測試獨立於上表。自動化套件另以模擬時鐘走過 95、170 秒及確認失敗重試情境。

## 同機效能比較

每個 Node 版本分別測記憶體與暫存檔案 SQLite。檔案模式沿用 WAL 及 `synchronous=FULL`。兩版在同一行程使用獨立資料庫，每組暖身 4 輪、交替取樣 21 輪，以高精度時鐘計算處理耗時。表中數字依序為中位數／p95，單位毫秒。模擬的 110 秒等待、LINE 網路及外部資料傳輸不計入。

### 實體檔案 SQLite

| 房間數 | 操作 | Node 24 基準 → 開發版 | Node 26 基準 → 開發版 |
|---:|---|---:|---:|
| 1 | 一般輪詢完成回報 | 0.0323／0.0461 → 0.0444／0.0635 | 0.0341／0.0425 → 0.0507／0.0737 |
| 1 | 封存一則 | 0.2611／0.3481 → 0.2689／0.3444 | 0.2431／0.3550 → 0.2357／0.3480 |
| 1 | 查詢監控狀態 | 0.1071／0.1292 → 0.1147／0.1570 | 0.1094／0.1380 → 0.1144／0.1514 |
| 1 | 長輪詢閒置完成回報 | 0.1759／0.2249 → 0.1994／0.3630 | 0.1711／0.1916 → 0.1923／0.2241 |
| 50 | 一般輪詢完成回報 | 0.1042／0.1196 → 0.1238／0.1392 | 0.1030／0.1279 → 0.1226／0.1511 |
| 50 | 封存一則 | 0.3117／0.6947 → 0.2743／0.3773 | 0.2731／0.3790 → 0.2475／0.3299 |
| 50 | 查詢監控狀態 | 0.6397／0.6807 → 0.6300／0.7143 | 0.2868／0.3330 → 0.2815／0.3438 |
| 50 | 長輪詢閒置完成回報 | 4.1480／4.6460 → 1.6772／1.9430 | 4.2932／4.6921 → 1.8595／2.0426 |

### 記憶體 SQLite

| 房間數 | 操作 | Node 24 基準 → 開發版 | Node 26 基準 → 開發版 |
|---:|---|---:|---:|
| 1 | 一般輪詢完成回報 | 0.0241／0.0355 → 0.0323／0.0554 | 0.0280／0.0432 → 0.0382／0.0558 |
| 1 | 封存一則 | 0.1195／0.1668 → 0.1225／0.2188 | 0.1225／0.2789 → 0.1216／0.1817 |
| 1 | 查詢監控狀態 | 0.0793／0.0981 → 0.0828／0.0989 | 0.0780／0.1221 → 0.0911／0.1191 |
| 1 | 長輪詢閒置完成回報 | 0.0473／0.0535 → 0.0610／0.0735 | 0.0592／0.1291 → 0.0760／0.1266 |
| 50 | 一般輪詢完成回報 | 0.0856／0.1113 → 0.0985／0.1098 | 0.0890／0.0981 → 0.1079／0.1247 |
| 50 | 封存一則 | 0.1271／0.1970 → 0.1247／0.1914 | 0.1525／0.1918 → 0.1291／0.2013 |
| 50 | 查詢監控狀態 | 0.4688／0.5309 → 0.4775／0.5157 | 0.1971／0.2415 → 0.2014／0.2400 |
| 50 | 長輪詢閒置完成回報 | 1.0498／1.0922 → 1.2797／1.3365 | 1.2582／1.3726 → 1.5456／1.6588 |

### 新功能成本

以 50 個指定聊天室中的一間做對帳。每次處理 100 則新訊息，呼叫兩次合成讀取。核對原串流狀態未變且每批只新增 100 則。以下為本機核心耗時，未涵蓋 LINE 回應時間。

| 新操作 | Node 24 檔案 | Node 26 檔案 | Node 24 記憶體 | Node 26 記憶體 |
|---|---:|---:|---:|---:|
| 預覽 100 則 | 0.4980／0.5755 | 0.5056／0.5385 | 0.4036／0.4630 | 0.4283／0.4641 |
| 重讀並補存 100 則 | 13.2840／16.0821 | 12.6781／13.9852 | 10.1758／11.9560 | 9.9082／12.1033 |
| 讀取 30 日統計 | 0.1497／0.1603 | 0.1565／0.1662 | 0.1507／0.1550 | 0.1553／0.1769 |

每組 50 房 × 21 輪的 1,050 個等待區間在完成前兩版皆為 `unknown`。確認閒置後，基準版仍有 1,050 段未知，開發版皆可判讀為 `confirmed_idle`。這是合成案例的狀態判斷結果，不能換算成避免漏訊的比例。磁碟模式多房間共用一次交易可減少同步成本。單房和記憶體模式有額外檢核成本，不能推論所有操作都加速。

### 重現

請先在兩份可信且分開的本機目錄完成相依套件安裝，基準目錄使用 `6a38d32`。在開發版目錄各以 Node 24、26 執行下列指令。慢速跨程序驗收可單獨執行，不需要正式服務或帳號。

```sh
npm run check
npm test
npm run test:smoke
node tests/talk-wall-smoke.mjs
node scripts/benchmark-talk.mjs --baseline /path/to/LineBridge-6a38d32
node scripts/benchmark-talk.mjs --baseline /path/to/LineBridge-6a38d32 --disk
npm run package
npm run test:package-cli
npm run package:portable
npm run test:portable
```

# 方向 A｜AI 訊息整理與個人知識管理驗收 — 2026-12-31

基準為 `51faffd`。以下是 macOS ARM64 的隔離驗收，全程使用合成資料與暫存設定。沒有替換正在執行的服務、存取個人聊天內容或呼叫外部模型。

| 執行環境 | `npm run check` | `npm test` | `npm run test:smoke` |
|---|---:|---:|---|
| Node 24.24.0 | 202 個檔案通過 | 769 項，767 通過，0 失敗，2 跳過 | 通過 |
| Node 26.15.1 | 202 個檔案通過 | 769 項，767 通過，0 失敗，2 跳過 | 通過 |

- 兩項跳過僅適用於 Windows，分別為備份目錄 DACL 與 Codex 原生設定檔保護。沒有在 Windows、Linux、Intel Mac 或實際 LINE 帳號上驗收。未測試模型摘要品質、原生憑證庫或公網通道。

## 功能與資料保護

| 功能 | 主要驗收內容 |
|---|---|
| 1. 逐聊天室收訊歷史 | 一般聊天及 OpenChat 分流。已觀察、未知、中斷、停用和可能漏訊皆有區間，涵蓋斷線、登入失效、重啟、逾時、同毫秒重新同步及未來時間。最長查詢 366 天。 |
| 2. 引用回查 | 只接受本批有效引用，記錄聊天室與序號。點擊來源會顯示同房前後文。驗證跨帳號、跨房、跨權杖與已失效來源的拒絕行為。 |
| 3. 增量摘要 | 分帳號、聊天室、權杖與日週時差處理。測試延遲到達、稀疏序號、交易回滾、原批次重送、身分變動、清除後重建及空頁續查。 |
| 4. 儲存與清除 | Vault 加密內容及修訂歷程，核對主檔和 WAL、調換密文、相依來源、獨立清除、保留期限、刪除帳號及備份還原。清除不回收已匯出或外部取回的資料。 |
| 5. 日報與週報 | 預設停用。逐房啟用後從當日或當週開始，驗證跨年、週一邊界、正負時差、交錯收訊、閒置後恢復、停用及停止服務。 |
| 6. 待辦 | 解析人名、期限，人工更新狀態。同一來源的待辦在日報與週報共用一個狀態。 |
| 7. 待回覆 | 測試多個問題、自己後續發言、本人不明與跨批次的情況。跨批只提示後續發言，實際是否已答覆仍需核對。 |
| 8. 客戶需求 | 產生含來源的需求變更候選，支援修訂、確認及跨日期篩選。驗證長句與連續笑聲後接工作內容仍可處理。 |
| 9. 歷史報價 | 測試不同貨幣、千分位、小數、中文單位、型號與稅率排除。人工確認相同客戶、品項及幣別的新報價後，原確認價保留為已被取代。 |
| 10. 知識管理頁 | 實測選房、時間、進度、篩選、來源、授權、修訂、衝突防護及清除確認。來源文字以資料顯示，預設不發送訊息。 |

### 實際操作與相容性

- 從原版建立 83 則合成訊息及讀取權杖，以兩個 Node 版本分別開啟新版。三批各處理 40、40、3 則，重開後新增 0 則。清除衍生資料前後，原始密文、讀取範圍、事件、游標及搜尋結果一致，SQLite 快速檢查與外鍵檢查通過。
- CLI、HTTP、HTTP MCP 及受保護的 MCP 轉接器均測試準備、明確提交、讀取和拒絕流程。測試亦涵蓋過期、撤權、寫入資格、驗證碼遮罩、過大或不明欄位、錯誤內容保護，以及人工修訂後的管理員限定可見性。外部宿主不共享不同權杖的草稿，共用同一權杖時則共享。
- 以隔離的 Codex 設定執行 `npm run test:codex:host` 與 `npm run test:codex:native`。已安裝的 Codex 能辨識原有讀取模式與新增的 `read-knowledge` 工具清單。驗證移除後還原原始檔案與權限，未寫入使用者設定。
- 獨立 Chromium 測試使用記憶體資料庫。日報分兩批處理 48 則，週報處理 49 則。核對跨日三筆報價、依欄位比對同一客戶或品項、未儲存的編輯內容、展開來源、人工確認、清除與切換房間。檢查 360–1,440 px 共 23 種寬度，未發現橫向溢位或週期與日期重疊。另查深色模式及 UTC−03:30，瀏覽器沒有主控台錯誤。
- 離線執行 `npm run package`、`npm run test:package-cli`、`npm run package:portable` 和 `npm run test:portable`。全新 npm 安裝與 macOS ARM64 可攜版均通過，含可攜版重啟後引用與進度。兩份 SHA-256 核對一致。封裝未發布，版本沿用 0.7.18。

## 效能對照

以同一組合成輸入分別建立新舊版記憶體 SQLite，固定時鐘。每項暖身 4 次，量測 21 次，舊版和新版交替先測，並比對原有 API 的關鍵結果。表內為中位數／p95，單位毫秒。

| 原有操作 | Node 24 基準 → 新版 | Node 26 基準 → 新版 |
|---|---:|---:|
| 單則封存 | 0.1957／0.2941 → 0.1998／0.3469 | 0.1794／0.2258 → 0.1810／0.2302 |
| 搜尋前 30 筆 | 0.7063／1.2351 → 0.6948／1.0985 | 0.6762／0.7769 → 0.6714／0.7243 |
| 讀取 30 筆事件 | 0.2212／0.4363 → 0.2261／0.3278 | 0.1943／0.2184 → 0.1910／0.2252 |
| 監控統計 | 2.5465／3.1455 → 2.5271／2.9570 | 2.5695／2.8481 → 2.5491／2.7761 |
| 50 個一般聊天室的一次成功回報 | 0.0013／0.0028 → 0.0790／0.0920 | 0.0012／0.0028 → 0.0825／0.0927 |

前四項使用 10 萬則合成封存起測。收訊回報以合成驅動器呼叫實際 Hub 處理函式，量測同狀態回報，排除網路及初次建立區間。新增歷史紀錄後，50 間一般聊天室的成功回報中位數增加 0.0777–0.0813 ms。單則封存中位數增加 0.0016–0.0041 ms，搜尋中位數下降 0.0048–0.0115 ms。差異很小，不能推論整體服務加速。

| 新功能 | Node 24 | Node 26 |
|---|---:|---:|
| 準備 40 則 | 0.3398／0.3499 | 0.2707／0.2863 |
| 規則整理並儲存 40 則的結果 | 0.9647／1.0701 | 0.9315／0.9770 |
| 列出已存項目 | 0.4076／0.4846 | 0.3249／0.3834 |
| 查一筆引用的前後文 | 0.2604／0.3557 | 0.2932／0.3135 |
| 沒有新增訊息時重跑 | 0.0487／0.0520 | 0.0612／0.0656 |
| 已有 40 則後增量整理 1 則 | 0.1832／0.1922 | 0.2110／0.2209 |

| 大量封存單次處理 | 訊息數 | 批數 | 新增項目 | 總秒數 | 再增 1 則（ms） |
|---|---:|---:|---:|---:|---:|
| Node 24 | 100,026 | 2,501 | 12,520 | 3.0537 | 0.8150 |
| Node 26 | 100,026 | 2,501 | 12,520 | 2.9011 | 0.8373 |

大量測試含 100,000 則種子資料、1 則去重驗證及 25 則封存操作。每批最多 40 則，連續呼叫核心整理函式，確認再執行時處理 0 則。此數據不包含磁碟同步、HTTP、背景排程讓步、模型推論和網路等待，不代表使用者端的完成時間。舊版沒有相同的知識整理功能。

可在同一台電腦以兩份已安裝相依套件的可信本機目錄重現。請讓目前的 Node 指向欲量測版本，目錄參數指向獨立的 `51faffd` 基準。

```sh
node scripts/benchmark-knowledge.mjs --baseline /path/to/LineBridge-51faffd --rows 100000
```

# 封存查詢、監控統計與離線備份驗收 — 2026-12-31

本次在 macOS ARM64 測試以 `da5ab63` 為基準的本機整合版。所有測試均使用合成資料，未將變更部署至日常服務。

| 環境 | `npm run check` | `npm test` | `npm run test:smoke` |
|---|---:|---:|---|
| Node 24.24.0 | 183 個檔案通過 | 694 項，692 項通過，0 失敗，2 跳過 | 通過 |
| Node 26.15.1 | 183 個檔案通過 | 694 項，692 項通過，0 失敗，2 跳過 | 通過 |

- 兩項跳過的是 Windows 原生備份目錄 ACL 與 Codex 原生設定檔測試。本機未實測 Windows、Linux 或 Intel Mac。
- CLI 子程序、管理端、HTTP 和 MCP 驗證最新事件接續游標、時間邊界、發送者與類型、空頁續查及同聊天室前後文。越權列不解密，回傳仍套用驗證碼遮罩。
- 部分清理後保留一則可讀訊息，無法解密計數歸零。測試也涵蓋既有資料升級、第二批回填失敗整筆回滾、逐房起點及舊接收器回報。
- 獨立瀏覽器測試以 133 則可見與 102 則已取消指定的訊息驗證管理頁能列出最近 100 則。額外驗證純時間搜尋、發送者和類型篩選、展開與收合共 11 則前後文，390 px 寬度無水平溢位。
- 隔離服務實測維護關閉、備份、驗證、還原到新目錄及啟動副本。比對訊息、事件游標、讀取授權及傳送回執。另測 WAL 尚未寫回、錯誤金鑰、清單損壞、缺少索引、異常中斷及原始備份不變。
- npm 全新離線安裝及 macOS ARM64 可攜版解壓測試通過。兩份套件的 SHA-256 均符合各自的校驗檔。另從兩個壓縮檔解出 CLI，分別以合成資料完成建立備份、驗證與還原。未執行真實 LINE 收發、正式資料遷移、外部通道或發布。

## 搜尋效能合成測試

以下是 `scripts/benchmark-search.mjs` 在記憶體 SQLite 以合成密文交替測試新舊版各 21 次的比較。基準為本機 `da5ab63`，下表使用 Node 26.15.1。表內格式為「基準中位數/p95 → 最新中位數/p95（最新−基準，毫秒）」；負值代表成本下降，正值代表成本增加。

| 規模（`--rows`／總數） | 查詢 | 結果（ms） |
|---|---|---|
| 10 萬（99,920／100,000） | 舊聊天室 `old` | 14.1542/14.4970 → 0.7117/0.7736（−13.4425/−13.7234） |
|  | 最新 `recent` | 0.2484/0.3161 → 0.2649/0.3500（+0.0165/+0.0339） |
|  | 整體 `any` | 0.2434/0.2464 → 0.2443/0.2725（+0.0009/+0.0261） |
|  | 深分頁 `oldNext` | 2.3913/2.5259 → 0.5713/0.6382（−1.8200/−1.8877） |
|  | 罕見 `rare` | 0.1710/0.1887 → 0.1705/0.1823（−0.0005/−0.0064） |
| 50 萬（499,920／500,000） | 舊聊天室 `old` | 73.8216/75.5866 → 0.7199/0.8563（−73.1017/−74.7303） |
|  | 最新 `recent` | 0.2676/0.3926 → 0.2746/0.3502（+0.0070/−0.0424） |
|  | 整體 `any` | 0.2323/0.2719 → 0.2306/0.2509（−0.0017/−0.0210） |
|  | 深分頁 `oldNext` | 11.3831/11.7008 → 0.5622/0.6325（−10.8209/−11.0683） |
|  | 罕見 `rare` | 0.1827/0.2564 → 0.1787/0.2241（−0.0040/−0.0323） |
| 100 萬（999,920／1,000,000） | 舊聊天室 `old` | 149.1720/151.1358 → 0.5564/0.5935（−148.6156/−150.5423） |
|  | 最新 `recent` | 0.2691/0.3155 → 0.2943/0.3422（+0.0252/+0.0267） |
|  | 整體 `any` | 0.2509/0.3305 → 0.2569/0.3357（+0.0060/+0.0052） |
|  | 深分頁 `oldNext` | 22.6718/23.3397 → 0.4711/0.5561（−22.2007/−22.7836） |
|  | 罕見 `rare` | 0.1821/0.2267 → 0.1801/0.1919（−0.0020/−0.0348） |

另以 `--rows 50000`（總數 50,080）在 Node 24.24.0 與 26.15.1 執行，趨勢一致：較久未活躍的聊天室與深分頁改善最大，最近活躍的聊天室多了兩次索引邊界查詢。探針在暫存 `messages` view 以 `visit()` 回呼計數 SQLite 掃描的資料列，並同時記錄 `results`/`scanned`；此計數反映查詢期間的探針呼叫次數，無法換算實體磁碟 I/O。100 萬筆時舊聊天室由 999,991 次降至 33 次，深分頁由 1,000,000 降至 12 次；罕見查詢兩版皆 31 次。

可重現步驟（只使用本機可信舊 checkout，不連網、不使用實際資料或服務）：

```sh
cd /path/to/LineBridge
for n in 99920 499920 999920; do
  node scripts/benchmark-search.mjs --baseline /path/to/old-checkout-da5ab63 --rows "$n" > "perf-$n.json"
done
```

執行前，當前 checkout 與基準 checkout 都須已在本機完成相依套件安裝；`--baseline` 必須指向本機、可信且與目前版本分開的 `da5ab63` checkout。`--rows` 是活躍聊天室（`busy`）的訊息數量，不是總數，三個房間另加 40 + 40，因此總數為 `--rows + 80`。輸出僅為合成資料的比較結果，不代表正式效能承諾或完整測試覆蓋率。

# Dependency refresh, LineJS 3.6.13 and review fixes - 2026-12-10

On Windows 11 x64, with the local Node 26.5.0 and the new portable runtime Node 24.24.0:

- **Dependencies.** Every direct dependency is at its latest release, and `npm audit`
  reports 0 vulnerabilities (previously 10: undici, ws, zod, cross-spawn, body-parser,
  hono and others, pulled in through LineJS and the MCP SDK).
  - LineJS moved from JSR 3.4.2 to the npm build `@evex-dev/linejs` 3.6.13 (Thrift
    0.25.0). The JSR registry entry and the Thrift override are gone.
  - The portable runtime is Node 24.24.0 LTS.
- **LineJS 3.6.13 E2EE break, fixed.** 3.6.13 moved E2EE decryption into ES private
  methods. That broke the existing `Object.create` key views: every Letter Sealing
  read and E2EE media download failed with "Receiver must be an instance of class
  E2EE". The existing tests stubbed decryption and did not catch it.
  - The views are now real SDK instances.
  - New tests round-trip real SDK ciphertext for sent and received 1:1 text, a group
    key generation, and E2EE image metadata.
- **Review fixes:**
  - A U+2028/U+2029 character no longer kills the shared LINE worker.
  - Automatic discovery no longer widens another client's scope; it runs every 5
    minutes and audits only additions.
  - Transient login failures retry instead of disconnecting the account. Transient
    decryption failures retry instead of archiving a placeholder.
  - One failing OpenChat room no longer blocks the others.
  - A failed drain still completes shutdown.
  - Validation errors name the field, rate limits count each request once, and a
    paused gateway exits 7.
  - Codex installation works for non-elevated Windows users.
- **Measurements** on a 200k-message archive:

  | Operation | Before | After |
  |---|---|---|
  | Search, first page | up to 412 ms | about 2.5 ms |
  | Account status | 108 ms | 11 ms |
  | MCP `tools/list` | 17.6 KB | 8.2 KB |

  Data-command startup is about half (47 ms instead of 94 ms).
- **Passed:**
  - `npm run check`.
  - The full suite on both Node 26.5.0 and Node 24.24.0: 464 tests, 462 pass, 2
    POSIX-only skips. This includes the native Windows Codex helper test as a
    standard user.
  - `test:smoke`.
  - `package` and `test:package-cli`: a fresh install with no registry or override
    configuration.
  - The Windows portable build and `test:portable`, with Node 24.24.0.
  - `test:credentials:native` (synthetic DPAPI).
- **Not run:**
  - A live LINE account with LineJS 3.6.13: login, Talk/OpenChat reception, Letter
    Sealing sends and media against real LINE servers.
  - macOS and Linux portable builds (left to CI).
  - `test:codex:native` (macOS only) and `test:tunnel`.

# Native macOS Codex acceptance - 2026-10-08

On Ryan's Apple Silicon Mac, macOS 27.0.1, using Node 26.5.0:

- The initial native first-install check correctly refused a new temporary file
  because macOS automatically attached `com.apple.provenance`. The installer now
  supports that one opaque OS attribute without stripping or rewriting it.
  Existing-file replacement requires identical native metadata, including the
  exact provenance bytes. Mismatches, ACLs, BSD flags and all other xattrs still
  fail closed before publication.
- `npm run test:codex:native` exercises actual `ls`, `stat`, `xattr`, `chmod` and
  atomic file operations on disposable project/user files. First install, static
  verification, no-op detection, consent-bound replacement and uninstall passed;
  existing content, owner/group/mode and xattrs were retained exactly. Native ACL
  and unrelated-xattr rejection also passed.
- The 27 Codex/adapter regression tests passed on native macOS. MCP uses synthetic
  in-memory credentials and a loopback fixture, including the real stdio/HTTP
  protocol, a fixed read allowlist and refused send tools. No production LINE
  gateway or credential store was used by these tests.
- Installed `codex-cli 0.160.1` parsed the generated command and read allowlist with
  a disposable host configuration; removal restored the original bytes. This is
  a configuration parse check, not Codex desktop connection activation or a model
  request. Native Keychain enrollment and Windows/DPAPI acceptance were not run.

The real Codex configuration, protected profiles and grants were not modified.
Portable build and release results are recorded separately by the release run.

# Codex MCP integration review - 2026-10-08

Review branch `cloud/codex-mcp-integration` starts from the preserved
README checkpoint `96d2b239802a07ba81567bc9fa0e0a4f05e22c44`, on refreshed main
`9fb0a5fc7db582e4df3ca4f2a548dae372b9310b` (v0.7.13). This is unreleased
engineering evidence from Linux/Node 24.19.0; Linux remains unsupported for the
LineBridge CLI/service. The ordinary Luna/Medium README recommendation is intact.

- `npm run test:codex`: **25/25 passed** on disposable files, synthetic protected
  stores and synthetic MCP traffic. Coverage includes scope/consent, byte and
  profile preservation, stale writes, foreign/edited entries, fixed read/send
  allowlists, no retries/redirects, version-only verification, POSIX ownership,
  and fail-closed metadata boundaries. The Windows helper is inspected/mocked;
  its PowerShell and native ACL APIs were not executed on Linux. Including the
  protected-helper suite, affected checks passed **30/30**.
- First-install regressions exercise the real `runCodex` path with modeled
  native helpers. Unavailable/refusing helpers, inherited custom protection and
  a protection change before publication leave `config.toml` absent and remove
  the temporary/lock. Supported modeled macOS/Windows cases complete install,
  verify and uninstall. The empty candidate is checked before writing and the
  completed candidate is validated again before publication; these are
  synthetic regression checks, not native Windows acceptance evidence.
- Full regression after the helper and first-install corrections: **390/390 passed**,
  no skips, using a test-only `darwin`
  platform preload and writable `/tmp` npm cache. Processes, IPC and SQLite are
  real Linux execution; the preload is not evidence of native macOS/Windows
  behavior. An earlier run without the required cache passed 385/386 and failed
  only the packaging test because the default npm cache was unwritable. An
  earlier unmodeled targeted run passed 24/25; the existing portable-host test
  rejects Linux as designed.
- JavaScript syntax and diff whitespace checks passed. The actual esbuild
  bundle completed preview/install/static verify/uninstall in a disposable
  project, using modeled macOS policy/metadata commands. Intermittent metadata
  refusals were traced to a successful fast helper exiting before a zero-byte
  stdin write (`EPIPE`). The shared helper now uses closed stdin for empty input;
  nonempty credential pipes still fail closed. A real-process regression and
  **30 disposable install/uninstall round-trips** passed after the correction.
  The local npm
  archive and fresh disposable installation checks cover shipped files,
  dependency inclusion, installed Codex preview/help and MCP-only stdout.
- Actual installed `codex-cli 0.159.0-alpha.3` parsed the generated stdio
  configuration and seven-tool read allowlist using `mcp get --json` in an
  isolated `CODEX_HOME`; uninstall restored the original bytes. This did not
  launch an MCP server in Codex, open credentials, make a model request, or
  prove project trust/effective configuration or desktop UI activation.
- Existing custom protection is not silently rewritten: macOS ACLs/xattrs/BSD
  flags and Windows custom DACLs/SACLs/special attributes are refused. Missing
  metadata permissions also block edits. In particular, Windows audit metadata
  may be unreadable to ordinary users; the installer does not elevate, relax
  protection or offer a bypass. Native Keychain/DPAPI access, actual Codex launch,
  macOS metadata commands and Windows ACL/ReplaceFile behavior remain required
  acceptance checks. An unconfirmed Windows replacement retains its protected
  candidate for manual recovery, without an automatic retry.

No live user Codex configuration, protected profile, LINE account/session or
gateway grant was changed. No real LINE read/send/login, credential enrollment,
merge, release or workflow activation was performed. The branch is published as
[draft PR #19](https://github.com/ryantsai/LineBridge/pull/19) for independent review.
See [CODEX.md](CODEX.md)
for the official Codex contract, supported command flow and local/cloud limits.

# Central OpenChat sync and official LineJS migration - 2026-10-07

Isolated Windows x64 development branch based on main `5f66ee9962a9f764e0d6b902375dedb812a21ca2` (v0.7.10). These are synthetic checks of the proposed code, not a released version or live LINE reception evidence.

- Official upstream: GitHub `evex-dev/linejs` stable tag v3.4.2 resolves to `ef6c3d9f70dd41fa51053615d47f071f58cf8db3`; official JSR metadata reports 3.4.2. `@evex/linejs` uses the exact JSR npm alias and lockfile tarball integrity. The upstream MIT notice omitted from JSR's npm archive is retained in the distribution.
- Full Node suite: **337 tests passed**, with no skips (the initial `3f7f912` review head passed 334). New coverage includes account-feed scope, bounded room hydration, baseline/backfill, durable room/account ACK failure and restart replay through encrypted SQLite, ordering/deduplication, selection cancellation, account Retry-After, safe HTTP/body diagnostics, real SDK plain/LEGY deadlines, existing token/key/cursor compatibility, and prevention of automatic key enrollment. Actual private worker tests cover overlapping monitor replacements, pending durable ACKs, and cancellable login.
- Independent review regressions: nonempty account continuation pages cannot renew untouched rooms before catch-up; real room hydration preserves its own success. Encrypted LEGY responses with outer HTTP 200 and inner 429/503 are rejected before Thrift parsing, preserve Retry-After, and cannot ACK a successful poll. A separate pinned-SDK test reproduces the documented token-refresh timeout reduction from 180 to 30 seconds; no overall refresh-chain deadline is claimed or patched in this change.
- Talk checks verify 250 ms rearm after durable success, bounded anti-spin on rapid valid empty pages, recovery after an operation-bearing or held response, and a separate 180-second request deadline. Square checks verify quiet decoded empty polls as successes; malformed/zero-byte HTTP, pending requests and incomplete catch-up do not become healthy empty polls.
- JavaScript syntax, HTTP with the official MCP client, fresh npm archive installation, and Windows portable build/smoke passed. Portable smoke used an extracted path containing spaces/Unicode and no Node/npm on PATH; it checked the bundled runtime and worker, scoped CLI access, synthetic sends, archive persistence and shutdown. npm validation used checksum-verified npm 11.6.0 in an isolated tool directory. Native macOS builds were not run.
- The installed application, existing credentials/data and live LINE sessions were not changed or used for these checks. No real messages, key registration, grant changes, release, merge or workflow run occurred. GitHub Actions remained disabled. The roughly 110-second live Talk failures remain unexplained by the prior sanitized evidence; these tests do not establish that migration fixes them.
- Traffic/recovery limits are documented in [CLI.md](CLI.md#central-openchat-sync-and-recovery): a default of 15 seconds with jitter can increase total quiet requests for a small room count, account notifications still need selected-room hydration, a failing room stalls its account batch, and five-minute reconciliation is subject to backlog/delay and LINE retention. Existing saved intervals, including 60 seconds, are preserved. A future approved installation still requires checking authenticated scope and every stream using its actual freshness fields.

# Windows operational validation - 2026-10-06

Documentation baseline: main `c8fa570bebf4fa1000e2f0b63ee7525fbcf0aaf0`, official v0.7.9. These anonymous observations are bounded evidence, not a guarantee for other accounts or versions. Production identifiers, credentials, message contents and logs are deliberately omitted.

- Official Windows x64 bundle: release asset SHA-256 and build metadata checked; installed CLI version/help and authenticated profile scope verified. Existing data, protected profile and durable send ledger were preserved during upgrade. A merge, published release, installed CLI and running gateway are separate versions to check.
- Reception: all four configured streams had completed durable successes within the returned `staleAfterMs` at the verification instant. This is point-in-time receiver evidence, not continuous uptime or proof every possible chat receives messages. Empty completed polls count; pending polls alone do not prove success or failure. Use each installed version’s actual fields and threshold.
- OA text: one approved v0.7.8 attempt failed before dispatch during capability preparation. After the narrow LINE_AT capability fix, one newly authorized v0.7.9 text intent returned `accepted_by_line` and a message ID, with transport protection. No receipt/read claim is made.
- Flex: one approved v0.7.8 minimal bubble to an OA recipient was explicitly refused with `INCOMPATIBLE_APP_VERSION`; durable state was rejected and no message ID was returned. No retry/fallback occurred. Successful rendering remains unverified; this is not evidence that every recipient rejects Flex. The v0.7.9 CLI still maps this HTTP 502 class to exit 8; see [diagnosis](CLI.md#send-outcome-evidence-and-current-limitation).
- Group E2EE: a read-only `NOT_FOUND` investigation remains unresolved; another key lookup alone did not prove a send. No forced registration, reset or group send was used as a repair.
- Image download/interpretation and successful live Flex rendering remain unverified. The synthetic suite passed 298 tests at v0.7.9; mocks are not live transport or rendering evidence.

The records below are historical validations of their named versions and do not replace current installed-version checks.

# LineBridge validation history

## 2026-10-05 portable tray migration

- Removed the Tauri/Rust app, installer builds, and desktop release pipeline. Portable Windows/macOS bundles now build small native tray launchers; Linux support was subsequently removed from portable targets, release plans, npm platforms, and CI; Windows and macOS remain supported.
- Verified Windows native launcher/controller IPC from an extracted bundle with spaces/Unicode in its path and no Node/npm on PATH. It attached to an existing service, reported the verified custom admin URL, quit without stopping reception, and separately started and gracefully stopped a detached synthetic service. The smoke mode does not display the icon or launch a browser.
- The full unit suite passed, followed by targeted tray checks including crash-metadata recovery. JavaScript syntax, HTTP/official MCP service smoke, and portable package smoke passed. All accounts and sends used by these checks were synthetic.
- Fixed Express 5 listen error handling: occupied admin/gateway ports must fail startup rather than publish false readiness. Tests verify both port conflicts, preservation of the existing listener, and retry after release. Ports are not automatically reassigned.
- macOS AppKit/Swift implementation and packaging are included in native CI, but compilation, signing and GUI behavior have not been verified from this Windows host.

## Earlier desktop runtime validation (historical)

Verified locally on macOS Apple Silicon, 2026-10-03 (Asia/Taipei):

- Desktop preparation and packaging completed without Go installed. The delivered app's executable directory contains only `LineBridge`, `node` and `cloudflared`.
- JavaScript syntax checks, all **112 tests**, HTTP/official MCP service smoke, and Rust formatting/build checks passed. A regression test verifies that retired saved providers fall back to local access without starting a connector or losing Cloudflare named-tunnel settings.
- `npm run verify:macos` mounted the delivered DMG read-only and passed checksum, strict signatures, native architecture and helper-version checks, private worker startup, scoped authentication, multilingual archive search, encrypted persistence across restart, restored monitoring and owned-process shutdown. All accounts and sends were synthetic.
- Artifact: `release/macos-arm64/LineBridge_0.6.2_aarch64.dmg`, SHA-256 `e5824cce7a313cd3fe61acd21bcdc59c827ab287083ff1f2bd8f8adbebd48ef1`. This is a local build; the previous release's Windows/Intel results below do not verify this artifact on those platforms.

# LineBridge 0.6 portable Node bundle validation

Verified locally on Windows x64, 2026-10-03 (Asia/Taipei):

- `npm run package:portable` produced a Windows ZIP containing checksum-verified Node 26.5.0, bundled CLI/service/private worker, dashboard, documentation and licenses. Node/npm installation is not required on the target PC.
- `npm run test:portable` passed from an extracted folder outside the checkout, with spaces, Unicode and `!` in its path and an empty executable PATH. Checks cover launcher version/help/exit codes, the private worker, Windows DPAPI startup, scoped authentication, file/stdin sends, replay, search/read/events, persistence across restart and graceful stop. All accounts/messages were synthetic; no LINE or tunnel connection was started.
- JavaScript syntax and all **78 tests** passed. The shared desktop bundling command also completed. Native macOS/Linux portable builds have CI jobs but have not been run from this Windows session. Private-repository Linux ARM64 CI needs an available runner configured via `LINEBRIDGE_LINUX_ARM64_RUNNER`.
- The portable bundle retains the runtime next to the app; it does not register autostart or install a system service. Existing user data remains outside the release folder. This work does not publish a release or rebuild/sign the desktop installers.

# LineBridge 0.6 provider validation

Verified on 2026-10-03 (Asia/Taipei). Added ngrok and Tailscale Funnel to the separate cloud connection page, with local encrypted ngrok token storage and cloud AI probe instructions.

- JavaScript syntax, **56 tests** and HTTP/official MCP integration passed on Windows Node 26.5.0. New tests cover encrypted ngrok tokens, URL validation, Funnel route conflicts and ownership, authorization and pinned download rejection.
- Live Funnel passed token enforcement, scoped HTTP/MCP, multilingual archive search, admin isolation and process cleanup using a public DNS resolver and TLS hostname verification, and removed only its newly created port-443 route. The existing private port-8443 route remained unchanged.
- Official ngrok 3.39.11 download, SHA-256 verification, extraction, reported version and YAML configuration validation passed. The real ngrok endpoint requires the user to enter their Authtoken locally; it has not yet been claimed as live-verified.
- The dependency-free cloud probe passed anonymous and authenticated checks against a synthetic service: health, token enforcement, admin isolation and all six MCP tools. The provider form was inspected in an isolated browser session, including Funnel's default port 443 and ngrok's password field. [Connection form preview](design/connections-ngrok.jpg).
- Rust formatting, its Windows path regression and Clippy passed. The 0.6.0 NSIS installer built and installed successfully; native startup, encrypted multilingual search across restart and owned-process shutdown passed. The installed app preserves all 6 accounts and 3 tokens, preserves the enabled monitoring preference and retains the existing private Tailscale route. Read-only counts confirm the original messages/index remain intact.
- [Portable verification](https://github.com/ryantsai/LineBridge/actions/runs/37081141679) passed all 56 tests, HTTP/MCP integration and archive validation on Node 24/26 across Linux and Windows at commit `3887757`.
- [Native installer verification](https://github.com/ryantsai/LineBridge/actions/runs/37081141673) passed Windows x64 NSIS and both Mac DMGs at that same commit. All three checked native startup, scoped authentication, encrypted multilingual archive persistence, restored monitoring preferences and shutdown. Mac checks additionally verified the delivered DMG checksum, signatures and native helper versions/architectures.
- These checks run from this PC. The blocked cloud VM must run the supplied probe against each address; no provider is claimed reachable from that VM yet.

The previous restoration/data validation follows for historical reference; its 0.5 installer hashes/runs are not evidence for 0.6 artifacts.

# LineBridge 0.5 validation

Verified on 2026-10-03 (Asia/Taipei). The main distribution is again a Windows/macOS desktop app with a local LINE service and tunnel. Rust owns the Tauri window and process lifetime; the shared Node service owns policy, LINE, encrypted SQLite and search.

## Local Windows verification

- Windows x64 / Node 26.5.0: JavaScript syntax checks and **52 tests passed**. The suite covers grants, revocation/expiry/pause, idempotency, aliases, Talk/OpenChat normalization, durable capture acknowledgements, migration, encrypted storage, private worker lifetime and tunnel/Access/OAuth fixtures.
- Unicode search tests cover traditional/simplified Chinese, Japanese, Korean, Thai, Arabic, Hebrew, Hindi, Cyrillic, Greek, accented Latin text, compatibility characters, mixed scripts and emoji. One-character search, literal operators, phrase/all-term matching, false-positive pagination, repair/backfill and scope enforcement pass.
- The archive retains more than the previous 1,000-message ceiling. Message/index failures roll back together, successful replay is deduplicated, and deleting an account clears both tables. Database/WAL checks and the contentless FTS table contain no message plaintext. Queries are excluded from audit records.
- Rust 1.98.1: formatting, the Windows path regression test and Clippy with warnings denied passed. Tauri library 2.12.0 and CLI 2.12.1 are pinned. The Windows installer bundles SHA-256-verified Node 26.5.0 and cloudflared 2026.9.3.
- Native desktop and bundled-service integration passed: strict token authentication, a fresh Quick Tunnel default, multilingual archive search across restart, restored monitoring preferences, private worker startup, graceful shutdown and abrupt-parent cleanup without an orphan Node service. Sends were synthetic only.
- The native zh-TW UI was inspected in an isolated synthetic account. The welcome wizard, separate monitoring/search/connection pages and Japanese archive query worked. [Native archive view](design/native-archive.png).
- A live disposable Quick Tunnel passed HTTPS readiness, unauthenticated rejection, scoped HTTP/official MCP search, six-tool discovery, inaccessible admin routes and stop/URL cleanup. A per-process DoH resolver handled newly issued test hostnames; TLS hostname verification stayed enabled and no OS DNS setting changed.
- The NSIS installer installed successfully under the current Windows user. The installed executable launched its bundled service on loopback ports 3210/3211 with strict token authentication.

## Existing local data

The previous service was not running when a consistent SQLite snapshot and its current-user DPAPI vault were copied from the development data folder into `%LOCALAPPDATA%/LineBridgeData`. The original folder remains a backup. Before startup, read-only comparisons verified preserved account identities, all chat metadata/designations, token hashes/grants/expiry/revocation, send records and provider/monitor preferences. All stored secrets and messages still decrypt.

The copied database contains **6 accounts, 310 chat records, 2 token records, 3 encrypted messages and 6 encrypted credential/cache records**. The archive migration created a separate `backups/before-archive-*.sqlite` snapshot and indexed the existing messages. Quick Tunnel was selected for the restored app+tunnel setup; other saved permissions and credentials were retained. General upgrades preserve an existing store's provider choice, including the legacy local default when no provider setting exists.

LINE's saved session now returns `NOT_AUTHORIZED_DEVICE`; the same response was reproduced with the unbundled adapter. The app presents this as requiring a fresh phone QR login. Archive search remains available offline. No real LINE message was sent, no new chat was designated, and live capture must not be claimed until the account is reauthorized and its monitor is running.

The installed service's final read-only state check reports version 0.5.0, token authentication and AI access enabled. All account monitors are disabled, and Quick Tunnel is selected but not started. Reauthorize the LINE account with the phone, enable its monitor and start the connector to begin collecting new messages for a remote AI.

## Distribution and limits

Verified remote results:

- [Portable verification](https://github.com/ryantsai/LineBridge/actions/runs/37048547455): Node 24 and 26 on Linux and Windows all passed the tests, HTTP/MCP smoke and package validation.
- [Windows native job](https://github.com/ryantsai/LineBridge/actions/runs/37048547461): the Windows x64 NSIS job passed, including native startup, encrypted multilingual archive persistence across restart and shutdown. The downloaded installer matches its SHA-256 manifest.
- [Mac native verification](https://github.com/ryantsai/LineBridge/actions/runs/37050789266): both Apple Silicon and Intel DMGs passed checksum, strict code signatures, helper architectures/versions, private worker and native startup/archive/shutdown checks. The downloaded DMGs match their SHA-256 manifests.

The native builds bundle the same shared service. Mac verification mounts and launches the delivered DMG read-only; it does not rely on Tauri's removed intermediate app folder. Test sends and archived messages use isolated synthetic accounts.

Windows installers are unsigned. Mac apps use ad-hoc signatures and JIT entitlements, with no Developer ID signature or notarization. Production signing needs the developer's credentials. The operator npm archive is not published to the registry. Fixed-hostname Cloudflare DNS/Access provisioning remains deferred because no hostname was chosen.

Search is normalized literal substring search of saved text, without translation, stemming or attachment extraction. LINE replay availability limits offline recovery and initial OpenChat baselines; the archive is not a full history importer. Previously pruned messages cannot be recovered by the new index. Non-text or decryption-failed messages retain available metadata.

## Account binding and receiver health — 2026-10-03

- Setup now ends after account binding. Tunnel and API-key configuration stay in their separate sidebar pages. The completion screen and API access page provide a copyable cloud-agent CLI prompt, using a placeholder until a remote connection is available.
- Browser QA used a disposable local service and synthetic sandbox account: new/stored account completion, canceling another-account setup, clipboard equality, Unicode/case-normalized chat-name search, chat-ID search, empty results, draft preservation, chat-scoped archive filters and a matching Chinese archive query. Browser error/warning logs were empty. See [wizard and CLI prompt](design/account-binding-cli.jpg) and [manual archive search](design/manual-chat-archive-search.jpg).
- All 76 automated tests passed, plus JavaScript syntax and diff whitespace checks. Added receiver tests cover empty-poll success, failure/checkpoint timestamps, missing/stale/disconnected/disabled streams and scoped CLI status propagation. The final stopped-stream guard passed the focused inbox tests.
- Poll success is recorded after durable processing, independently of message arrival. Per-stream freshness uses a 60-second threshold; timestamps reset with the receiver. Sandbox health explicitly states that it does not poll LINE. No live LINE reauthorization, tunnel provisioning or native installer rebuild was performed in this change. The disposable QA service was stopped; its temporary data folder was retained because automatic approval review blocked recursive deletion.
