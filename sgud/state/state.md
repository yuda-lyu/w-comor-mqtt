# 現況(state)

本檔記當前已開發功能之最新狀態(各功能做到哪裡、對應之規則帳本條目與測試檔、已知缺口與待辦、最近一次驗證或發布之版本),只記現況、不寫過程(過程見`sgud/exp/experience.md`).藍圖見`sgud/rule/rulebook.md`.

## 版本(最近驗證:2026-12-22,Node.js v26.15.1;該版上之既有失敗見缺口 14)

| 項目 | 現況 |
|---|---|
| 套件版號 | 1.1.76(本輪未動;發布由使用者之流程執行) |
| engines | `node >=22.19.0`(aedes 2.x 之硬性需求) |
| aedes | `^2.1.0`(安裝 2.1.0,附 `mqtt-packet` 10.0.0;低於 2.1.0 者有 R04、R18 所列之公告) |
| aedes-server-factory | `^0.2.1`(只使用 `aedes.handle`,與 aedes 2.x 相容,TCP 與 WebSocket 入口由 `api-roundtrip`、`api-authorize`、`api-limits` 實測;其 WebSocket 伺服器用 `ws` 7.5.x) |
| mqtt | `^5.18.0`(安裝 5.18.0;其解析伺服端資料之 `mqtt-packet` 為 9.x) |
| wsemi | `^1.9.122`(安裝 1.9.122;`getOptReader`、`cvErr`、`getDiagBriefErr`、`str2u8arr`、`o2j`、`haskey` 等取自此版) |
| 建置 | `dist/` 為發布時自動產製,本輪未動 |

## 功能

| 功能 | 現況 | 規則帳本 | 測試 |
|---|---|---|---|
| Server 啟動(`new WComorMqttServer(opt)` 回傳 Promise → `{ port, portWeb, close }`) | 完成;`Aedes.createBroker` + nodejs port(net)+ web port(aedes-server-factory ws);`opt` 本身未給(`undefined`、`null`)同 `{}` 取預設;`opt` 無效(給了而不可讀或非一般物件、`port`/`portWeb` 給了而無效、`authenticate`/`filterFuncs` 給了而非函數、`opt.funcs` 之成員讀取即拋錯)以 Promise reject 拒絕,啟動失敗(如埠被占用)亦 reject 且回收已開之資源 | R01,R03,R16 | `api-roundtrip`,`api-lifecycle`,`api-optcheck` |
| Server 關閉(`close()`) | 完成;冪等,關閉全部連線與兩個 port;關閉後函數才完成者不回覆 | R03 | `api-lifecycle`,`api-disconnect` |
| 函數映射往返(getFuncs → 映射 → 呼叫,含巢狀名稱、並行呼叫) | 完成;函數清單只含 `opt.funcs` 之自有且為函數之鍵;`func` 須為非空字串 | R05,R16 | `api-roundtrip`,`api-optcheck` |
| `filterFuncs` 依 token 過濾可用函數 | 完成;結果只對該 token 有效,須為陣列並與函數清單取交集,否則該次呼叫以錯誤回覆 | R05,R10,R16 | `api-roundtrip`,`api-auth`,`api-optcheck` |
| 使用者身份驗證(`authenticate`) | 完成;拒絕時 CONNACK 5,使用者端 `opt.error`;`authenticate` 同步拋錯或 reject 視為驗證失敗,回傳非 Promise 者依其真假 | R06,R15 | `api-auth`,`api-failsafe` |
| 通道授權(訂閱、發布、送達) | 完成;只准訂閱字面通道(`topic|` 字首、其後非空、不含 `+`/`#`),只准發布到該連線核准之通道,送達前再檢查;被拒之訂閱 SUBACK 128 且連線不中斷,被拒之發布(含遺囑、保留訊息一律拒絕)aedes 中斷該連線;核准集合以連線物件為鍵,連線結束即清除,取消訂閱(UNSUBSCRIBE)即撤銷該通道之核准 | R14 | `api-authorize`(TCP 與 WS) |
| `onClientChange`(連線與斷線皆觸發) | 完成;拋錯或 reject 交 `opt.funLog`(未給則 `console.warn`),傳入之 `clients` 為複本 | R02,R15 | `api-roundtrip`,`api-lifecycle`,`api-failsafe` |
| 失效安全(遠端輸入與注入函數之結果不使行程結束) | 完成;啟動後 server 之 `error`、aedes 之 `error`/`clientError`/`connectionError`、不合規之位元組、`funLog` 本身之失敗皆不使行程結束;`src/` 之 `console` 站點只剩 3 處 | R15 | `api-failsafe`,`unit-consolesites` |
| 回覆訊息 | 完成;固定詞彙 `can not authenticate token`/`can not find function`/`can not serialize output`,不含 token、函數名稱與原生錯誤文字;輸出無法序列化或經 JSON 序列化會被省略(函數、Symbol、`toJSON` 回傳 undefined)者亦以 `can not serialize output` 加 `reject: true` 回覆,函數只執行一次;函數(含 `filterFuncs`)拋出或拒絕之值經 wsemi `cvErr`,形狀 `{ err, name?, code? }` 加 `reject: true`,憑證遮蔽、函數回 `[Function]`、不含 stack | R11,R16 | `api-errreply`,`api-optcheck`,`api-reject`,`api-roundtrip` |
| 使用者端斷線重連(Node.js) | 完成;斷線 → `close` → 5 秒 → `reconn` → 重連 → 映射重綁 | R07 | `api-restart` |
| 伺服器端函數 reject/拋錯 → 使用者端呼叫 reject | 完成;`W_COMOR_REMOTE_ERROR`,帶訊息、`remoteName`、`remoteCode`,不含 stack | R11 | `api-reject` |
| 函數回傳 0/false/''/null/undefined | 完成;皆 resolve(undefined 轉 null);回覆以頂層 `output` 鍵辨識 | R11 | `api-reject` |
| 斷線期間之呼叫、等待回覆時斷線 | 完成;立即以 `W_COMOR_DISCONNECTED` reject,不排隊不補送,訊息不帶原生錯誤文字 | R12,R17 | `api-disconnect`,`api-optcheck` |
| 使用者端 `close()` | 完成;冪等,取消重連計時器,結束連線,等待回覆之呼叫以 `W_COMOR_CLOSED` reject,close 後不再觸發回調 | R13 | `api-clientclose` |
| 使用者端選項讀取與輸入序列化 | 完成;`opt` 以 `getOptReader` 各鍵只讀一次、不寫回呼叫端之 `opt`;輸入先 `o2j` 序列化,失敗以 `W_COMOR_INVALID_INPUT` reject;函數清單只採用本次 `getFuncs` 呼叫(以 `_id` 配對)之回覆,且須為陣列,只綁定其中非空字串之名稱(一般呼叫之回傳值即使形狀同函數清單亦不被採用);`opt.token` 給了而無效(含 `opt` 非一般物件)即 reject 建構之 Promise 且不連線;逾 65535 位元組之 `token` 只回報一次 `opt.error`、不重連、Promise 不落定 | R17 | `api-token`,`api-optcheck`,`api-reject` |
| 以 Object.prototype 同名字串為 clientId/topic/函數名稱 | 不使 broker 崩潰(靠 aedes >= 1.1.3);裸名稱之訂閱被拒(SUBACK 128) | R04,R14 | `api-protokeys` |
| 每連線訂閱數上限(`opt.maxSubscriptions`) | 完成;預設 10,給了而無效者取預設;超出者 SUBACK 128、不中斷連線、不核准;同一個 SUBSCRIBE 封包內,被授權拒絕之主題仍先占用該封包之名額(aedes 先計名額再授權,2026-12-21 本機實測 `[#, a, b]` 於上限 2 得 `[128, 1, 128]`),但不留為訂閱,後續封包不計(已載於 README 與 JSDoc) | R18 | `api-limits` |
| MQTT 協定版本 | 完成;只接受 3.1 與 3.1.1,其餘(含 5.0)之 CONNECT 直接中斷、不呼叫 `authenticate` | R19 | `api-limits` |
| 保留訊息之讀取失敗 | 完成(2026-12-20);以 `opt.funLog`(reason `'broker'`)回報、不使行程結束,該次訂閱照常;現行記憶體持久化且拒收保留訊息,屬預防 | R23 | `api-retained-error` |
| 刪除舊遺囑之失敗 | 完成(2026-12-20);以 `opt.funLog`(reason `'broker'`)回報、不使行程結束,連線與斷線照常;記憶體持久化現行不會失敗,屬預防 | R24 | `api-will-error` |
| Browser 端(UMD,mqtt.js over ws) | 以 Node 端 ws 連線之測試涵蓋通道;瀏覽器本身未測 | R01 | `api-roundtrip`(ws 案例) |

## 測試(`npm test`,mocha `--parallel`)

案數共 258 案(2026-12-22,Node 26.15.1):全套全綠;改動檔 eslint 0 問題.Node 26 之連線讀取停滯見 R25.
埠一律為空埠(執行時向作業系統取得,見 R20),下表「埠」欄之「空埠」即此;寫死之數值只剩 `api-optcheck` 之選項界線案.

| 檔 | 案數 | 埠 | 驗證之行為 |
|---|---|---|---|
| `test/all.test.mjs` | 1 | — | 佔位案(`1===1`),不驗證任何行為,屬舊檔 |
| `test/api-roundtrip.test.mjs` | 8 | 空埠 | 啟動回傳物件、函數映射與 filterFuncs、呼叫與並行、token 傳遞、ws 通道、不存在函數(固定詞彙)、onClientChange 增減 |
| `test/api-restart.test.mjs` | 2 | 空埠(案內重用) | A:關閉後立即重啟,使用者端重連並以同一映射物件再呼叫;B:停機跨過一次失敗重連,重啟後恢復 |
| `test/api-protokeys.test.mjs` | 15 | 空埠 | 12 個 Object.prototype 同名字串作 clientId 與 topic;`__proto__`/`constructor` 作函數名稱;裸名稱訂閱被拒;探測後 broker 仍服務 |
| `test/api-auth.test.mjs` | 5 | 空埠 | 驗證拒絕與其後他人可用;filterFuncs:低權限先連、高權限先連、直接呼叫被過濾之函數被拒且不影響他 token |
| `test/api-lifecycle.test.mjs` | 4 | 空埠(案內重用) | close 釋放 port 並中斷連線、冪等;再啟動;nodejs port 被占用 reject;web port 被占用 reject 且回收 nodejs port |
| `test/api-errreply.test.mjs` | 62 | 空埠 | 函數拋出或拒絕之值經 `cvErr` 之逐類回覆(連線上原始回覆與使用者端之錯誤)、不含憑證原文、函數原始碼與 stack、同步拋錯 |
| `test/api-token.test.mjs` | 8 | 空埠 | `opt.token` 之預設、合法值原樣使用、無效值與無效 `opt` 之 reject(不連線、不讀其餘之鍵)、65535 位元組界線、逾長不重連不落定 |
| `test/api-reject.test.mjs` | 11 | 空埠 | 函數 reject(Error/字串/物件/同步拋錯)、不含 stack、resolve 含 err 鍵之資料、0/false/''/null/undefined、輸入含 "output"、輸出或輸入無法序列化、非物件請求、filterFuncs reject |
| `test/api-clientclose.test.mjs` | 5 | 空埠(無 server 案亦然) | close 結束連線與冪等與 close 後呼叫;等待回覆者被 reject;以 `mock.timers` 驗重連計時器被取消;驗證被拒者可 close |
| `test/api-disconnect.test.mjs` | 2 | 空埠(案內重用) | 斷線期間呼叫立即 reject 且重連後不補送;等待回覆時停機 reject,函數之後完成不產生錯誤 |
| `test/api-authorize.test.mjs` | 34(TCP 與 WS 各 17) | 空埠 | 訂閱(單一非字面、帶萬用字元、混合封包)、取消訂閱後撤銷核准、發布(未核准、遺囑、保留:含發布到自己核准之通道)、`clean: false` 之還原訂閱與離線佇列、離線佇列清空期間之真訂閱(防誤拒)、同 id 接管、中段含 `topic|` 之主題、端到端之攻擊者與正常使用者 |
| `test/api-limits.test.mjs` | 27 | 空埠 | 訂閱數上限(TCP 與 WS)、`maxSubscriptions` 之選項讀取、`authorizeSubscribe` 各路徑後下一個訂閱仍被處理、被拒之訂閱不寫入持久訂閱、MQTT 協定版本(TCP 與 WS)、大型訊息不受封包大小限制 |
| `test/api-failsafe.test.mjs` | 9 | 空埠(父行程取得後傳給子行程) | 以子行程跑被測 server:`authenticate` 拋錯/拒絕/非 Promise、`onClientChange` 拋錯/reject/複本、`funLog` 自身失敗、啟動後 server 與 broker 之 error 事件、不合規之位元組(兩個 port)、各形狀之請求內容、啟動失敗維持 reject |
| `test/api-optcheck.test.mjs` | 30(server 22、client 8) | 空埠;界線與預設值案另用固定值(R20) | `opt` 與各鍵之建構時檢查、`funcs` 與 `filterFuncs` 之處理、函數名稱、固定詞彙之回覆、使用者函數錯誤之遮罩、請求內容之位元組、使用者端之 `opt` 讀取與錯誤 |
| `test/api-retained-error.test.mjs` | 3 | 空埠(父行程取得後傳給子行程) | 保留訊息讀取失敗:主題匹配器拋錯與 `close()` 後才失敗皆不使行程結束並回報一次(子行程 `test/tools/retainedChild.mjs`);兩個讀取方法之正常回傳與失敗回報 |
| `test/api-will-error.test.mjs` | 4 | 空埠(父行程取得後傳給子行程) | 刪除舊遺囑失敗:CONNECT 時與 `close()` 後才失敗皆不使行程結束並回報一次(子行程 `test/tools/willChild.mjs`);回傳值與回報;正常斷線與異常斷線後遺囑紀錄移除、無回報 |
| `test/unit-consolesites.test.mjs` | 18 | — | `console` 站點掃描器之自測(盲點寫法各有正例、含 CRLF)與兩個原始檔之站點數 |
| `test/unit-helper.test.mjs` | 4 | — | 測試輔助 `waitUntil`:async 判定以結算之值為準(恆假即逾時、第 3 次為真才放行、拒絕即向外拋出)、同步判定維持原行為 |
| `test/tools/` | — | — | `helper.mjs`(事件記錄器、`waitUntil`、啟動輔助、`getFreePorts`/`startServerFree`、`closeClients`)、`protoAttack.mjs`、`rawMqtt.mjs`(原始 MQTT 編解碼;`halfClose()` 送 FIN 而不銷毀套接字,供「伺服器已處理完」之同步)、`failChild.mjs`(失效安全之子行程場景)、`retainedChild.mjs`(保留訊息讀取失敗之子行程場景)、`willChild.mjs`(刪除舊遺囑失敗之子行程場景)、`scanConsole.mjs`(站點掃描器) |

變異驗證:各輪之紀錄見 `sgud/exp/experience.md`;2026-12-15 輪以主控之變異工具對兩個 src 檔跑自訂與機器變異,結果與處置見該輪回報.2026-12-17 輪對本輪改動列跑 31 個變異,殺 28、存活 3 皆為等價(`preConnect` 之 `callback` 引數與錯誤訊息字串).

## 已知缺口與待辦(範圍外,未修)

1. **回覆仍帶 `token` 與 `func`**:回覆沿用請求之 `_id`、`token`、`func` 鍵(線上格式,使用者端依 `_id` 配對);`token` 於通道上隨回覆出現,通道之保密性取決於其隨機 id(R14 已知限制).建議下一個次版本不再回傳 `token`.
2. **通道 id 之隨機性**:使用者端之 `genID` 決定通道之不可猜測性,未強化(範圍外).
3. **連線數與封包大小無上限**:每個連線之訂閱數已設上限(R18),惟單一來源之連線數與封包大小(`maximumPacketSize` 未設,認證前即可送至 MQTT 之最大封包,與 aedes 1.x 時同)仍未設上限(待使用者裁示).
4. **函數之錯誤訊息會傳給使用者端**:函數拋出或拒絕之值經 wsemi `cvErr` 遮蔽憑證後傳送(不含 stack、不含函數原始碼),其餘文字由函數自行負責(README 已寫明).另 `cvErr` 於非錯誤物件仍帶其 `cause` 之訊息(錯誤物件之 `cause` 則不帶),屬 wsemi 之行為.
5. **`filterFuncs` 以 token 字串為單位**:每個請求都呼叫一次;函數昂貴者宜自行快取.
6. (已於 2026-12-22 處理)README 之瀏覽器範例與 `web.html` 之 `mqtt` 已改為 5.18.0;日後升 `mqtt` 時此兩處須一併改.
7. `test/all.test.mjs` 為佔位案,待決定保留或移除.
8. **注入函數永不結算(`authenticate`、`filterFuncs`、`opt.funcs` 之函數)無逾時**:該次呼叫在使用者端永遠等待;`authenticate` 永不結算時,該連線卡在握手,伺服端 `close()` 亦不完成(改前版同,於 `tmp` 以原始 TCP 連線實測:8 秒內 `close()` 未結算).是否加逾時與預設值待裁示(範圍外).
9. **使用者端初始化失敗時建構之 Promise 維持未決**:首次 `getFuncs` 失敗、被拒訂閱(SUBACK 128 經 mqtt.js 轉為錯誤)或首次函數清單到達前即 `close()`,皆經 `opt.error` 通知而 `pm` 不結算(README 與 `api-clientclose` 已明定,維持).
10. **`clean: false` 之持久工作階段仍可用**:aedes 2.x 只持久化核准之過濾式(還原時被拒者自持久化移除,`api-limits` 釘住),核准過之通道於該工作階段離線期間仍累積離線佇列(記憶體,本套件未設上限).是否禁止 `clean: false` 待裁示(範圍外).
11. **連線之遺囑**(2026-12-20 本機實測;已載於 README 通道授權表與 JSDoc,裁示不改行為):clean session(MQTT 預設,本套件之使用者端亦然)之遺囑一律不發布——aedes 斷線時先移除訂閱,本套件撤銷核准後才發布遺囑;`clean: false` 之連線核准未撤銷,發往其已訂閱通道之遺囑仍會送達.後者是否一併不發布待裁示.另(2026-12-21 起載於 README 與 JSDoc):不論工作階段型態,遺囑只在連線未經 DISCONNECT 封包而結束時才發布(斷線、保活逾時、協定錯誤),正常 DISCONNECT 不發布(aedes 2.1.0 `lib/client.js:481-499`、`lib/handlers/index.js:90`).
12. **`api-failsafe` 之「第一個埠已釋放」斷言無鑑別力**(啟動失敗須回收之案,以 `probe.listen(p1, '127.0.0.1')` 驗):Windows 上 server 仍以不帶主機位址占用時,綁 `127.0.0.1` 照樣成功.同一行為由 `api-lifecycle` 之 web port 被占用案以連線判定釘住.宜改 `probe.listen(p1, …)` 不帶主機位址(未改).
13. (已於 2026-12-21 處理,見 R21)原列之 4 處固定延時(`api-failsafe` 兩處 300 毫秒、`api-optcheck` 一處 1.5 秒、`api-will-error` 一處 20 毫秒輪詢)皆已改為事件或條件同步;R21 之盤點式(`Grep -i "setTimeout|setInterval|\bsleep\b|\bdelay\b|timers/promises|Atomics\.wait"` 掃 `test/` 之 `*.mjs`)實跑命中 14 處、3 檔,皆為逾時守門、計時器之模擬與其還原、輪詢間隔、註解(刻意不套 0).
14. (已於 2026-12-22 處理,見 R25)Node 26 上之連線讀取停滯.
