# 規則帳本:測試規則

本檔為 `rulebook.md` 之分冊(2026-12-30 起,只搬移),總說明與索引見該檔.內文之「本檔」「上節」「下表」等為拆分前之說法,所引之條號與節依索引找到所在之檔.

以下各條原在 〈三、測試規則〉 之下.

### R20 測試埠:一律取空埠,不寫死

- 規則:(1)測試啟動被測 server 用之埠一律於執行時向作業系統取得:`test/tools/helper.mjs` 之 `startServerFree`(取得並啟動)或 `getFreePorts`(只取得;逐一 `listen(0)` 後才一併關閉,故互不相同),亦可直接給 `port: 0`(晚於 1.1.77,由被測物自己取得,見 R30;實際之埠取自回傳值);`startServer(port, extra)` 須同時給 `port` 與 `extra.portWeb`(不給即拋錯,避免被測物取未確認可用之預設 `port + 10`).(2)「關閉後以同埠再啟動」之案,取得一次後於案內重用.(3)子行程(`test/tools/*Child.mjs`)不自行寫死埠,由父行程取得後以引數或情境參數傳入.(4)需要「埠被占用」之案,占用者須不帶主機位址監聽.(5)用到使用者端之案例於結束時以 `closeClients()` 關閉.
- 緣由:寫死之埠可能被他行程占用.Windows 上只綁 `127.0.0.1` 或 `::1` 之占用者不阻擋不帶主機位址之綁定(2026-12-20 實測),被測 server 啟動成功而客戶端連到占用者,案例以斷言失敗呈現(例:「close 後應拒絕連線」卻連得上),不是啟動錯誤.`listen(0)` 不配發占用中之埠(同日以占用者綁 `127.0.0.1`、`::1`、萬用位址三種各取 20000 次,0 次取到),故取空埠即可避開.
- 刻意保留之固定值(全在 `api-optcheck`,受測對象即埠號之檢查與預設值):無效值清單與 65535、65526(於選項檢查階段即拒絕、不監聽);65525(實際綁定 65525 與 65535,驗「預設 portWeb = port + 10」之上界;綁定失敗時只要不是 portWeb 範圍之拒絕即可);「port 與 portWeb 皆未給」之預設值案實際綁定 8080 與 8090(被他行程占用時以啟動錯誤所指之埠為 8080 或 8090 為準).另 `api-client` 有下列數類,皆不實際連上他人之埠:「未給 `opt.url` 者連預設網址」以替身攔下 `MqttClient.prototype.connect` 後斷言 `localhost:8080`;只供被拒或建立失敗之網址字串(埠 1、8080、8090、99999),與以替身攔下連線之網址檢查案(埠 1);供重連計時與觀察所開啟網址之案者連 `127.0.0.1:1`、`[::1]:1`(無人監聽);以替身 WebSocket 於子行程執行者不連線(埠 1,與未寫埠時之 80、443);主機會被截斷之網址,連線以攔截改導至案內之收取者.`api-token` 以攔截把預設網址之 8080 改指向本案之伺服器.`api-start` 之 65530 於選項檢查階段即拒絕.範例 `srv.mjs` 之固定埠不屬測試.
- 盤點:Grep `localhost:[0-9]|127\.0\.0\.1:[0-9]|[Pp]ort(Web)?['"]?\s*[:=]\s*[0-9]|PORT[A-Z0-9_]*\s*=\s*[0-9]|listen\(\s*[1-9]|occupy\(\s*[0-9]|startServer\(\s*[0-9]` 於 `test/` 之 `*.mjs`,2026-12-24 實跑 37 處、4 檔:`api-optcheck` 3 處(65535、65525、65526)、`api-client` 28 處(網址檢查之輸入,與 `portWeb: 0` 1 處)、`api-start` 5 處(其中 4 處為 `port: 0` 或無效值)、`api-token` 1 處(案名),皆屬上列;預設值之斷言另 Grep `\b80[89]0\b`,15 處、3 檔(`api-client` 5、`api-optcheck` 6、`api-token` 4).判準:已套.

### R21 以事件同步,不以固定延時同步

- 規則:重連、斷線等時序以使用者端回調事件(`open/close/error/reconn`)與 server 之 `onClientChange`/`authenticate` 為同步點(`test/tools/helper.mjs` 之 `createEventLog().wait`);「映射已重綁」「持久化之狀態已改變(如遺囑紀錄已移除)」以可觀察之條件為準(`waitUntil`,判定函數可為 async,以結算之值為準;由 `unit-helper` 釘住;測試檔不自寫輪詢迴圈);重連計時器之取消以 `mock.timers`(虛擬時間 `tick`)與 `clearTimeout` spy 斷言;逾時上限僅為防懸置,使用載入時取得之真實計時器(`helper.mjs` 之 `realSetTimeout`),不受 `mock.timers` 影響.另兩類(2026-12-21 起):(1)「送出不合規位元組後等伺服器處理完」:本端 `halfClose()`(`test/tools/rawMqtt.mjs`,送完已寫入之位元組後送 FIN),以伺服器結束該連線(`closedPm`)為同步點(`api-failsafe` 之 `settle`),不等固定窗口;(2)「確認某事仍未發生」而無事件可等其不發生者:改等一個必然晚於該事件之事件,再斷言前者未發生——`api-optcheck` 之函數清單不採用案:假伺服器於函數清單回覆交付後再發布一則 QoS 1 之標記訊息(不含 `_id` 與 `output`,使用者端略過),以使用者端對它回送之 PUBACK 為同步點(同一連線依序處理,其前之回覆與綁定之微任務必已跑完),讓出一輪事件迴圈後才斷言映射仍未決.PUBACK 於持久化之 `outgoingClearMessageId` 以 `packet.cmd === 'puback'` 判定(aedes 2.1.0 之 `'ack'` 事件不帶被確認之封包,實測為 `undefined`;使用者端之請求以 QoS 2 回送給自己,其確認為 `pubcomp`,故 `puback` 只有該標記).此類案之 `finally` 須關閉使用者端,否則斷言失敗後行程不結束.(3)「某段時間內不發生」本身即為規格、且沒有必然較晚之事件可等者,才准用真實時間窗,窗長寫明依據(2026-12-24 起):離線後不另行連線(窗長逾 mqtt 自身重連間隔之兩期)、關閉後不再重連(窗長逾本套件之重連間隔)、驗證完成前停讀(未停讀者於窗內即被中斷).(4)「於 N 毫秒內結算」本身即為規格者(`api-close` 之 `settleWithin`):時限到時先讓已排入之事件執行完才判定,使整機停頓不被誤判為未結算.
- 盤點:Grep `-i` `setTimeout|setInterval|\bsleep\b|\bdelay\b|timers/promises|Atomics\.wait` 於 `test/`(`*.mjs`),2026-12-24 實跑 30 處、10 檔,皆為已套,刻意不套 0 處.①依規則 (3) 之時間窗 4 處:`test/api-heal.test.mjs` 1(`quiet`)、`test/tools/callbackChild.mjs` 1(`quiet`)、`test/api-size.test.mjs` 1、`test/api-token.test.mjs` 1(另 4 處為計時器之觀察與還原);②被測函數自己之耗時 1 處:`test/api-access.test.mjs`(檢查函數於時限內完成);③計時器之觀察與還原:`test/api-client.test.mjs` 3 處(`watchTimers`)、`test/tools/kit.mjs` 4 處(`withMockTimers`,含註解 1);④餘同 2026-12-21:`test/api-clientclose.test.mjs` 9 處(載入時原函數 `origSetTimeout` 1、還原 1、`mock.timers.enable` 1、`mock.method(globalThis, 'setTimeout')` 1,其餘 5 處為註解;虛擬時間,無真實等待);`test/tools/helper.mjs` 4 處(載入時取得之 `realSetTimeout` 宣告 1;防懸置上限 2:`createEventLog().wait`、`withTimeout`;`waitUntil` 之輪詢間隔 1,只影響偵測延遲,斷言不依其值);`test/tools/rawMqtt.mjs` 1 處(`waitFor` 之防懸置上限).不計:`setImmediate`(讓出一輪事件迴圈,非時間;`api-clientclose`、`api-disconnect`、`api-optcheck`、`failChild.mjs`).命中數與上列不符時是盤點式或站點有變,須先查明.
- 判準:已套(逐處見盤點);刻意不套 0 處.
- 鑑別力(2026-12-21,改寫後各處之等待,詳見 `sgud/exp/experience_20261222.md` 同日條):移除被等待之事件來源(`settle` 不送 FIN、不發布標記、遺囑紀錄不移除)皆轉紅(逾時或 `waitUntil` 逾時);事件來源延遲 1 秒(伺服器 1 秒後才處理連線、標記 1 秒後才發布、遺囑 1 秒後才刪除)仍綠;使用者端改為採用非陣列之函數清單(`bindFuncs` 去掉 `isarr`)則新舊寫法皆紅.

### R22 `node:test` 之 `mock` 須明確還原計時器

- 規則:`mock.timers.enable`/`mock.method(globalThis, 'setTimeout')` 在 Node 24 實測於多次「啟用 → `mock.restoreAll()` → `mock.timers.reset()`」後 `globalThis.setTimeout` 不會回到原函數(殘留包裝),會影響同行程之後續測試;故須在 `finally` 內還原並把 `globalThis.setTimeout`/`clearTimeout` 指回載入時之原函數(`api-clientclose.test.mjs` 之 `restoreTimers`/`withMockTimers`;其餘檔用 `test/tools/kit.mjs` 之 `withMockTimers`).
- 盤點:Grep `mock\.` 於 `test/` 之 `*.mjs`,2026-12-24 實跑 17 處、4 檔:`api-clientclose` 11、`api-limits` 2(方法之替身,於 `finally` 還原)、`tools/kit.mjs` 3、`tools/helper.mjs` 1(註解).
- 判準:已套.
