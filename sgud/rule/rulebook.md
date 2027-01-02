# 規則帳本

本檔為套件設計與開發階段之規則帳本(藍圖),為要求程式碼須長成什麼樣,或由規格產出之測試(項目/說明/流程)有哪些,包含軸、單一擁有者、已知限制、破壞性變更紀錄,以及對應是哪些測試檔案或指令等,由agent自行編列、擴充與維護.當前已做到哪些記於`sgud/state/state.md`.過長時依類型拆為`rulebook_<類型>.md`,本檔只留索引.

狀態欄:已套/未套/刻意不套.測試指令一律 `npm test`(mocha `--parallel`);單檔指令見末節.

## 分冊索引

2026-12-30 起依類型分冊(只搬移,條號、節號、標題與內容不變).他處所引之「rulebook.md 之某條」依下表找到所在之檔.新增時編號續用、寫入所屬分冊,並更新本表.

| 檔 | 內容 | 條號或節 |
|---|---|---|
| `rulebook.md`(本檔) | 總說明、已知限制(R26～R37)、相依宣告、單檔指令、變更紀錄(含破壞性變更) | 〈已知限制〉、R41、〈單檔指令〉、〈四、變更紀錄〉 |
| `rulebook_server.md` | 伺服器端:broker 之建立與事件名、`close()` 與啟動失敗之回收、中斷底層連線、訂閱數上限、協定版本、保留訊息與舊遺囑之持久化失敗、連線緩衝一次讀完、大小上限、一般 HTTP 請求之回應、監聽位址與埠 0、下層傳輸套件之最低版本、連線時之遺囑與 CONNACK 前之封包、待送資料沒有進度之連線、元素數上限 | R01～R03、R18、R19、R23～R25、R28～R30、R33、R38、R39、R44、R46 |
| `rulebook_access.md` | 伺服器端:原型鏈名稱、驗證、依 token 過濾函數、函數結果與錯誤之傳遞、通道授權、遠端輸入不使行程結束、選項檢查與固定詞彙之回覆、失敗只有一種表達、存取檢查恰為 `true` 且有時限、`getFuncs` 為保留名稱、函數於建立時取一次、函數得知呼叫者 | R04、R06、R10、R11、R14～R16、R26、R27、R35、R40、R45 |
| `rulebook_client.md` | 使用者端:函數映射之往返、斷線重連、斷線時之呼叫、`close()`、選項讀取與錯誤、錯誤物件與 `opt.url` 等字串檢核、函數名單逐名綁定、使用端回呼拋錯、建構之 Promise 之落定、沒有可用之 `opt.error` 之提示、呼叫恆經當前之連線、錯誤與網址之內容、未獲接受即中斷之通知 | R05、R07、R12、R13、R17、R31、R32、R34、R36、R37、R42、R43、R47 |
| `rulebook_test.md` | 測試:埠一律取空埠、以事件同步而不以固定延時、`node:test` 之 `mock` 須明確還原 | R20～R22 |

## 一、broker 啟動與關閉(`src/WComorMqttServer.mjs`)

本節各條已分冊,所在之檔見〈分冊索引〉.

## 二、函數映射、驗證與重連

本節各條已分冊,所在之檔見〈分冊索引〉.

## 二之一、安全與失效安全(2026-12-15 加入,對應 w-comor-socketio 與 w-comor-hapi 之同類規則)

本節各條已分冊,所在之檔見〈分冊索引〉.

## 二之二、資源上限與協定版本(2026-12-17 加入,aedes 2.x)

本節各條已分冊,所在之檔見〈分冊索引〉.

## 二之三、持久化讀取之失敗(2026-12-20 加入)

本節各條已分冊,所在之檔見〈分冊索引〉.

## 二之四、存取檢查、上限、監聽與使用者端錯誤(2026-12-24 加入,四個 w-comor-* 套件同一規則)

本節之 R26～R32、R34～R37 已分冊,所在之檔見〈分冊索引〉.

### 已知限制(R26～R37)

1. **JSON 之深度沒有獨立上限**,只由位元組數與元素數(R46)之上限間接限制.元素數逾上限之訊息,於 `input` 之前取不到 `_id` 者(非本套件之使用者端)無從得知是哪一次呼叫,不回覆,只於伺服器端回報.
2. **連線數不設上限**:單一來源之連線數由部署端(反向代理、防火牆)限制.
3. **CONNECT 與其後之資料裝在同一則 WebSocket 訊息,且合計逾通過驗證前之上限者會被中斷**:`ws` 收完整則訊息才交出,無從於其間停讀.本套件之使用者端待 CONNACK 後才送,不受影響.
4. 瀏覽器端 port 另受 `ws` 單則訊息 100 MiB 之限制(`aedes-server-factory` 不能傳入設定):`opt.maxMessageBytes` 設更大之值於該 port 無效,設較小之值者仍先收完一則 WebSocket 訊息再判定.
5. **遠端函數(`opt.funcs`)之執行不設時限**,由函數自行負責;同步之 `authenticate`、`filterFuncs` 執行中無法中斷,時限對其無效;逾時之非同步者仍跑完,`close()` 不取消其計時器(行程至多再存活 `checkTimeoutMs`).
6. 使用方之檢查函數自己以 `code` 為 `'TIMEOUT'` 之錯誤拒絕者,會被記為逾時,連線時亦以中斷處理(兩者皆為不通過).
7. 首次以外之重連而取得名單失敗者:`opt.error` 收到原因,而既有映射物件不更新(新增或減少之函數看不到);先前取得之函數經當前之連線送出,照常可呼叫(R42),能否執行由伺服器端於每次呼叫判定.
8. `opt.funLog` 回傳自製之 thenable(非 Promise)而 reject 者,`getDiag` 只處理原生 Promise,不另包裝.
9. 名單失敗與連線失敗之原因只經 `opt.error` 通知;未給 `opt.error` 又未開 `opt.debug` 者看不出原因(R37).
10. 未獲接受即中斷者(R47)之通知為固定訊息,不分原因(握手被拒之狀態碼、對端關閉、驗證逾時皆同一則):mqtt 不交出沒有 `code` 之錯誤,本套件無從得知原因.
11. 函數名稱之各段若為 `then`、`toJSON` 而不在最上層(如 `a.then`、`a.toJSON`)則照綁(R32):使用端不可把 `wo.a` 直接交給 `await`、由 Promise 回傳或交給 `JSON.stringify`.
12. 待送資料之進度以作業系統交付之位元組為準(R44):收取速度低於約每秒 32 KB 者,相鄰兩次進度可能相隔逾 `opt.stallTimeoutMs` 之預設(20 秒)而被中斷,須加大該值;刻意以極慢之速度持續收取者有進度,不中斷.對端送出不合規之 WebSocket 框後由 `ws` 等其關閉者,至多 30 秒(R33).

### R41 相依宣告與實際載入一致

- 規則(四套件同一規則):`src/` 載入之外部套件皆列於 `package.json` 之 `dependencies`,或由所列之自有套件帶入;`dependencies` 所列者皆由 `src/` 載入,不載入而仍須列出者於測試之 `ALLOW` 附理由.現有例外只有 `ws`(以定其最低版本,R38).
- 盤點:測試以 AST 取得全部載入(`import`、`export from`、`import()`、`require()`),不以文字搜尋.
- 判準:已套.
- 測試:`unit-deps`.

## 三、測試規則

本節之 R20～R22、R25 已分冊,所在之檔見〈分冊索引〉.

### 單檔指令

`npx mocha "test/api-<名>.test.mjs" --no-parallel --timeout 180000`(使用者端皆已可 `close()`,不需 `--exit`;全套 `npm test`).

## 四、變更紀錄

- 2027-01-02(晚於 1.1.81):新增 R44(待送資料沒有進度之連線)、R45(函數得知呼叫者)、R46(元素數上限)、R47(未獲接受即中斷之通知);R12、R15、R16、R25(移除合併讀取)、R26～R28、R33、R37、R40、R43 與〈已知限制〉1、10、12 更新.破壞性變更見 README〈Upgrade notes: stalled connections, message elements, caller id (after 1.1.81)〉.新增 `src/util/genStallGuard.mjs`、`test/api-stall.test.mjs`、`api-nodes`、`api-caller`、`unit-stallguard` 與 `test/tools/stallClock.mjs`.
- 2027-01-01(晚於 1.1.80;aedes `^2.2.1`、mqtt `^5.18.1`、ws `^7.5.16`):新增 R38(下層最低版本)、R39(連線時之遺囑與 CONNACK 前之封包)、R40(函數於建立時取一次)、R41(相依宣告)、R42(呼叫恆經當前之連線)、R43(錯誤與網址之內容);R04、R07、R12、R14、R16、R19、R23～R25、R28、R31、R32 與〈已知限制〉7 更新.行為改變見 README〈Upgrade notes: aedes 2.2, calls after a reconnect, names and addresses (after 1.1.80)〉:重連後於 `opt.open` 內即可呼叫、重連而取得名單失敗者先前之函數照常可呼叫、名稱 `toJSON` 不綁定、`opt.url` 不收格式字元、函數於建立時取一次、協定版本不受支援者回 CONNACK 1.新增 `test/api-connect.test.mjs`、`api-floor`、`api-funcs`、`api-json`、`api-rebind`、`api-client-error`、`unit-deps` 與 `test/tools/upgradeAbortChild.mjs`、`leak.mjs`.
- 2026-12-26(晚於 1.1.78):新增 R36(連線永久終止而名單尚未取得者,建構之 Promise 由不落定改為 reject;原 R17(7)所定逾長 `token` 之不落定隨之取代)與 R37(沒有可用之 `opt.error` 而名單失敗之提示);R06、R07、R17、R34 更新.破壞性變更見 README〈Upgrade notes: a refused connection rejects (after 1.1.78)〉.新增 `test/api-nofuncs.test.mjs`,`kit.mjs` 之 `startFakeBroker` 新增 `drop`.
- 2026-12-26(晚於 1.1.77,第七輪):新增 R35(保留名稱);新增 `src/util/`(`packField`、`packReply`、`genClose`,同族四套件同一份);R03、R13(關閉之重入)、R05、R10～R12、R16、R17、R26、R28、R29、R31(空白與控制字元、不完整之回覆)、R32(包裝物件、不留空上層)、R34(經 `notify`)改寫或更新盤點.破壞性變更(已併入 README 同一節):輸入無法傳輸者 reject;`opt.funcs` 讀不到者拒絕啟動;`opt.url` 含空白或控制字元者拒絕;不完整之回覆使該次呼叫 reject;`getFuncs` 不列入名單.新增 `test/api-transfer.test.mjs`、`test/api-close-reentry.test.mjs`、`test/unit-util.test.mjs`.
- 2026-12-24(晚於 1.1.77,第六輪):新增 R34(使用端之四個回呼改經 `callUser` 呼叫,拋錯不再使重連與取得名單停住,例外仍浮現);R12 增列序列化途中關閉者以 `W_COMOR_CLOSED` reject(原為 `W_COMOR_DISCONNECTED` 或 `W_COMOR_INVALID_INPUT`,已併入 README 同一節);R32 之名單測試補「一段之內含點號」;R13、R21、R31 更新盤點.新增 `test/api-callback.test.mjs`、`test/tools/callbackChild.mjs`.
- 2026-12-24(晚於 1.1.77,第五輪):R31 之 `opt.url` 改為解析一次、以解析後之主機重新組出網址再交給 mqtt(原為逐一排除會被截斷之字元,瀏覽器建置檔另有九種字元未涵蓋);主機改為列舉可用字元並限長度,埠 0 拒絕;網址內之帳密不再交給 mqtt,`auth: null` 隨之移除(R17).破壞性變更已併入 README 同一節之同一列.
- 2026-12-24(晚於 1.1.77,第四輪):R31 之 `opt.url` 改為只收所列七種協定、主機含 `%`、`{`、`}`、`"`、`'`、`` ` ``、`;` 者拒絕;IPv6 主機改以 `transformWsUrl` 組 WebSocket 網址而不看協定,瀏覽器之 `mqtt:` 等亦可用;〈已知限制〉原第 7 項(協定種類不檢查)隨之刪除,其後遞補;R20 更新盤點.破壞性變更(已併入 README 同一節):其他協定與主機含上列字元之 `opt.url` 即拒.新增 `test/tools/browserChild.mjs`,`kit.mjs` 新增 `runChild`(自 `bindHelper.mjs` 抽出)與 `startReceiver`.
- 2026-12-24(晚於 1.1.77,第三輪):R32 改為名稱以路徑判斷、各層皆為一般物件,並列明不提供之名稱(使用端之綁定改用同族套件共用之 `bindFuncs`,取得名單之一段改名 `takeFuncs`);R31 之 `opt.url` 改為須為〔協定://主機〕,WebSocket 之 IPv6 位址可用;R17 增列網址內之帳密不用;R33 改正驗證逾時與不通過兩列並補列 aedes 之 drain 逾時;R13、R20、R27 與〈已知限制〉7 隨之更新.破壞性變更(已併入 README 同一節):網址內之帳密不再取代 `opt.token`;斜線數不對之 `opt.url` 即拒;名稱含數字段者之上層不再是陣列;名稱含方括號者一律以路徑解讀.新增 `test/tools/bindHelper.mjs`.
- 2026-12-24(晚於 1.1.77,第二輪):新增 R33(中斷作用於底層之 TCP 連線);R32 改為依名稱長度排序後綁定並略過頂層名稱 `then`;R31 之 `opt.url` 增為須可解析且含主機;R02、R03、R07、R13、R17、R20～R22、R26、R28 與〈已知限制〉7 隨之更新.破壞性變更(已併入 README 同一節):漏寫協定或不含主機之 `opt.url` 即拒;同一次斷線之 `opt.close` 與 `opt.error` 先後不保證.非破壞性:上層與下層名稱並存時皆可呼叫、`then` 不再使建構懸置、`close()` 不等待不配合關閉之對端.`test/tools/rawMqtt.mjs` 之 `openRaw` 新增 `stay`(本端不配合關閉)與 `closeFramePm`,另匯出 `WS_BAD_FRAME`.
- 2026-12-24(晚於 1.1.77,第一輪):新增 R26～R32 與其〈已知限制〉;R03、R04、R06、R07、R10～R13、R15～R25 改寫或更新盤點.破壞性變更(詳見 README〈Upgrade notes: access checks, limits and fixed replies (after 1.1.77)〉):①驗證不通過與找不到函數由 resolve `{ err }` 改為 reject(R26),兩端須同時升級;②`authenticate` 只認 `true`,與 `filterFuncs` 各有 10 秒時限(R27);③`filterFuncs` 失敗改為固定訊息;④單一封包預設上限 100 MiB,通過驗證前之收取量有上限(R28);⑤`opt.funcs` 不收類別實例;⑥回覆不再帶請求之其他欄位,非 JSON 之訊息不回覆;⑦`opt.funLog` 之引數改為三個;⑧使用者端 `opt.url` 無效即 reject;⑨取得名單失敗時 `opt.error` 必有通知.非破壞性:`opt.host`、埠 `0`、`opt.logDetail`、未設驗證之提示、離線後不再另行連線一次、名稱衝突者只略過該名稱.新增測試檔 `api-access`、`api-reply`、`api-size`、`api-close`、`api-start`、`api-diag`、`api-client`、`api-heal` 與 `test/tools/kit.mjs`、`nsFuncs.mjs`.
- 2026-12-22:新增 R25(Node 26 上之連線讀取停滯,於本套件內處理);非破壞性.新增 `test/api-splitpacket.test.mjs`,`rawMqtt.mjs` 新增 `sendParts()`.README 瀏覽器範例與 `web.html` 之 `mqtt` 改為 5.18.0.
- 2026-12-22(mqtt `^5.17.0` → `^5.18.0`、wsemi `^1.9.120` → `^1.9.122`):R11、R16 之函數錯誤轉換改用 wsemi `cvErr`(刪除自寫之 `packErr`);R17 新增 `opt.token` 給了而無效即拒(K3 例外)與逾 65535 位元組不重連.破壞性變更見 README〈Upgrade notes: error replies and client token (after 1.1.76)〉.新增 `test/api-errreply.test.mjs`、`test/api-token.test.mjs`.
- 2026-12-21:R21 盤點式改為含 `-i` 與 `setInterval|delay|timers/promises|Atomics.wait`,站點全集 14 處已逐處列出;測試之 4 處固定延時改為事件或條件同步(`api-failsafe` 兩處、`api-optcheck` 一處、`api-will-error` 一處,`rawMqtt.mjs` 新增 `halfClose()`).另補 README 與 JSDoc 兩條說明:正常 DISCONNECT 不發布遺囑(只有異常斷線才發布);`maxSubscriptions` 於同一 SUBSCRIBE 封包內被授權拒絕者仍先占用名額.`src/` 只改 JSDoc 註解,行為不變.
- 2026-12-20:R20 改為「一律取空埠,不寫死」(原:既有檔固定埠、新增檔由作業系統配發);R21 之 `waitUntil` 改為等待判定函數之結算值(原:async 判定之 Promise 恆為真而立即放行),新增 `test/unit-helper.test.mjs`.只改測試,`src/` 行為不變.
- 2026-12-20:新增 R24(`delWill` 之拒絕改以 `report` 回報,原為 `unhandledRejection`;正常斷線之拒絕原靜默,現回報一次);非破壞性.新增 `test/api-will-error.test.mjs`、`test/tools/willChild.mjs`(埠由 `getFreePorts` 取得).
- 2026-12-20:新增 R23(保留訊息之讀取失敗改以 `report` 回報,原為 `uncaughtException`);非破壞性,正常之發布、訂閱與函數呼叫行為不變.新增 `test/api-retained-error.test.mjs`、`test/tools/retainedChild.mjs`(埠由 `getFreePorts` 取得).
- 2026-12-17(aedes `^1.2.0` → `^2.1.0`):R01 之 `engines.node` 改 `>=22.19.0`;R04 之 aedes 下限改 `>=2.1.0`;R14(3) 依 aedes 2.x 之持久化行為改寫;新增 R18(`maxSubscriptions`,預設 10)與 R19(只接受 MQTT 3.1/3.1.1).破壞性變更:Node.js 需求提高;單一連線訂閱逾上限者得 SUBACK 128;其他協定版本之 CONNECT 由回 CONNACK 1 改為直接中斷(README〈Breaking changes〉).
- 2026-12-24(wsemi `^1.9.126`):R01 之 `engines.node` 改 `>=24`
