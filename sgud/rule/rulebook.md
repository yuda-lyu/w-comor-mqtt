# 規則帳本

本檔為套件設計與開發階段之規則帳本(藍圖),為要求程式碼須長成什麼樣,或由規格產出之測試(項目/說明/流程)有哪些,包含軸、單一擁有者、已知限制、破壞性變更紀錄,以及對應是哪些測試檔案或指令等,由agent自行編列、擴充與維護.當前已做到哪些記於`sgud/state/state.md`.過長時依類型拆為`rulebook_<類型>.md`,本檔只留索引.

狀態欄:已套/未套/刻意不套.測試指令一律 `npm test`(mocha `--parallel`);單檔指令見末節.

## 一、broker 啟動與關閉(`src/WComorMqttServer.mjs`)

### R01 broker 以 `Aedes.createBroker` 非同步建立,不用預設匯出

- 規則:`import { Aedes } from 'aedes'`;`aedes = await Aedes.createBroker({...})`;`authenticate` 於建立時給予(不留「監聽已開而驗證函數尚未賦值」之空窗);事件綁定於建立之後、兩個 port 開始監聽之前.aedes 1.x 起預設匯出不可用(2.x 已移除);`package.json` 之 `engines.node` 須 `>=24`(wsemi 之需求;aedes 2.x 為 `>=22.19.0`).
- 盤點:Grep `from 'aedes'`(站點全集:`src/WComorMqttServer.mjs` 1 處,須為具名匯入);Grep `Aedes\(` 與 `createBroker`(僅 `Aedes.createBroker(`);Grep `"engines"` 於 `package.json`.
- 判準:已套(1/1;engines 已有).
- 測試:`api-roundtrip`(啟動回傳與往返)、`api-lifecycle`.

### R02 aedes 事件名須為實際存在者

- 規則:server 只綁定 aedes 實際發出之事件:`client`、`clientDisconnect`、`connectionError`、`publish`、`subscribe`、`unsubscribe`.`clientDisconnected` 不存在(曾為筆誤,使 `onClientChange` 不在斷線時觸發,`clients` 不縮減).
- 盤點:Grep `aedes\.on\('`(站點全集 7 處,含 R15 之 `error`);對照 `node_modules/aedes/aedes.js` 之 `emit('...')` 與 `docs/Aedes.md` 之 Event 清單.
- 判準:已套(7/7).
- 測試:`api-roundtrip`「onClientChange 回報使用者端數量減少」、`api-lifecycle`「再啟動並正常服務」.

### R03 `close()` 之流程與冪等,啟動失敗須回收

- 規則:(1)啟動成功後 resolve `{ port, portWeb, close }`;(2)`close()` 依序:停止兩個 server 接受新連線、`aedes.close()` 中斷已完成連線交握者、逐一中斷其餘仍在之連線(只建立連線、只升級為 WebSocket、CONNECT 未送完、驗證未完成者;aedes 只關閉已完成連線交握者,不補中斷則須等其逾時)、以 `closeAllConnections()` 中斷瀏覽器端 port 尚未送完 HTTP 請求者、等兩個 server 關閉;每條連線於交給 aedes 之前記入 `conns`(`Map`:交給 aedes 之連線 → 其底層之 TCP 連線),結束時移除;中斷一律作用於底層(`cutConn`,見 R33);已開始關閉後才到之連線直接中斷而不交給 aedes(先掛 `error` 監聽);關閉後驗證才完成者不送 CONNACK、不登錄、不成為未處理之 rejection;(3)`close` 由 `genClose(closeCore)` 產生:先記下 Promise 再執行關閉動作,故重複呼叫與於 `onClientChange` 內重入皆得同一個 Promise,關閉動作恰一次;於 `onClientChange` 內關閉者,該連線之離開仍會再通知一次,最後一次之 `clients` 為空陣列;(4)任一 port 無法監聽(如 `EADDRINUSE`)時,先關閉已開啟之 server 與 aedes(含其計時器)再 reject,不殘留 port 與計時器;(5)`close()` 之後才完成之函數不回覆(`publish()` 檢查 `aedes.closed`),不以 `report` 回報發佈失敗(`reason` 為 `'publish'` 者 0 筆).
- 盤點:Grep `close` 於 `src/WComorMqttServer.mjs`;站點:`close()`、`closeServer()`、`listen()` 之 catch、`publish()` 之 `aedes.closed`;Grep `conns` 之程式碼區 5 處(宣告、`cutClient` 取底層、加入、移除、`close()` 內逐一中斷);Grep `genClose\(` 於 `src/` 之程式碼區 3 處(宣告、兩端各 1);Grep `\bclosed\b` 於 Server 之程式碼區 4 處(宣告、`publish()` 之 `aedes.closed`、`handle` 之判定、`close()` 內設定).
- 判準:已套.
- 測試:`api-lifecycle` 4 案;`api-disconnect` 第 2 案(關閉後完成不回覆,無 `publish` 之回報);`api-close`(未完成連線交握之六種情形、送出不合規之框且對端不關閉、關閉後驗證才完成、重複呼叫)、`api-close-reentry`(兩個 port 於 `onClientChange` 內關閉;兩個 port 皆關閉後才完成).

### R33 中斷連線須作用於底層之 TCP 連線

- 規則:本套件決定中斷之連線,對交給 aedes 之連線(`conn`)與其底層之 TCP 連線皆 `destroy`,一律經 `cutConn(conn, socket)`.why:瀏覽器端之 `conn` 為 `ws` 之串流,`ws` 收到不合規之框時即把 `conn` 標為已中斷、送出關閉框,底層留待對端關閉(至多 30 秒,`ws` 之固定值);此後只對 `conn` 呼叫 `destroy` 沒有作用,對端不配合即不中斷.aedes 自行結束連線時只對 `conn` 呼叫 `destroy`,故於 `clientDisconnect`(已登錄者)與 `connectionError`(未登錄者)以 `cutClient` 補中斷其底層;事件之 `client` 不保證有值,`cutClient` 於無值時不拋錯(於事件監聽內拋錯會使行程結束).驗證結束時,逾時者與 `conn` 已被標為中斷者一律走 `cutClient` 而不回覆:CONNECT 與不合規之框同時到達時,`ws` 於驗證期間即把 `conn` 標為已中斷,此時尚未登錄,交 aedes 回覆或結束者不發出上列兩事件.Node 端兩者為同一物,重複中斷無害.
- 各中斷站點(2026-12-24 於瀏覽器端 port、對端不配合關閉逐一實測):

| 站點 | 底層是否必定結束 | 處置 |
|---|---|---|
| `close()` 之逐一中斷 | 先收到不合規之框者否 | `cutConn` |
| 已開始關閉後才到之連線 | 是(此時 `ws` 尚未解析任何框) | `cutConn`(同一寫法) |
| 通過驗證前之收取量逾上限(`isOver`) | 先收到不合規之框者否 | `cutConn` |
| 驗證逾時 | 不合規之框與 CONNECT 同時到達者否 | `cutClient` |
| 驗證不通過 | 不合規之框與 CONNECT 同時到達者否 | 驗證結束時 `conn` 已被標為中斷者 `cutClient`,其餘由 aedes 回 CONNACK 5 後結束 |
| aedes:未於時限內送來 CONNECT、keep-alive 逾時、同 id 接手 | 先收到不合規之框者否 | `cutClient` |
| aedes:對端遲不收取資料而逾 `drainTimeout`(aedes 之預設 60 秒,本套件不改) | 先收到不合規之框者否 | `cutClient`(由 `clientDisconnect`;只以探測縮短時限實測,未設案) |
| aedes:封包過大、協定錯誤、協定版本不符、首個封包非 CONNECT、未授權之發布、DISCONNECT | 是:解析到封包時 `conn` 尚未標為已中斷;若其後才解析到緩衝內所餘之封包,以錯誤結束者仍發出上列兩事件而由 `cutClient` 中斷,DISCONNECT 則同下段由 `ws` 結束 | 不另處理 |

- 不屬上表者:對端送出 WebSocket 關閉框或不合規之框後,由 `ws` 自己等對端關閉,至多 30 秒即結束;此非本套件之中斷決定,不改(等待期間 `close()` 與上表各站點仍立即中斷,驗證前之收取量仍計).
- 盤點:Grep `cutConn\(` 之程式碼區 5 處(定義、`isOver`、`cutClient`、關閉後才到者、`close()`);Grep `cutClient` 之程式碼區 4 處(定義、`clientDisconnect`、`connectionError`、驗證結束時);Grep `\.destroy\(` 2 處(皆於 `cutConn` 內),其餘不得直接呼叫;Grep `client\.conn\.destroyed` 1 處(驗證結束時).
- 判準:已套.
- 測試:`api-close`(`close()` 於驗證前與驗證後各一、broker 自行結束之三種情形、CONNECT 與不合規之框於同一次寫入送達而其後驗證逾時、不通過、通過)、`api-size`(先送不合規之框再送逾上限之資料)、`api-failsafe`(`connectionError` 之 `client` 無值時不結束行程).

### R04 網路輸入不得作為原型鏈上之名稱被查找或執行

- 規則:(1)broker 層:clientId、topic 為與 Object.prototype 同名之字串(`__proto__`、`constructor` 等)時 broker 不崩潰,靠 aedes >= 1.1.3(GHSA-52qw-whmv-87c5);`package.json` 之 aedes 下限須 `>=2.1.0`(另含 GHSA-7rcr-g932-x8pv、GHSA-mc7q-4fqm-xcc7、GHSA-c2x5-2w4r-hm72、GHSA-pxv9-wgpm-p888 之修補);(2)應用層:函數名稱來自網路,只有 `opt.funcs` 之 own key 白名單(`keys(opt.funcs)` 所得陣列之 `includes`)內者可執行,白名單外(含 Object.prototype 同名者)回 `{ err: 'can not find function' }` 並帶 `reject: true`(固定詞彙,不含函數名稱,見 R16、R26).
- 盤點:Grep `funcs\.includes\(` 於 Server(站點全集 2 處:`getAllowedFuncs` 之交集、`getReply` 之名稱判定);`package.json` 之 aedes 範圍.
- 判準:已套.
- 測試:`api-protokeys`(12 個名稱各一案 + 函數名稱案 + 存活案).修前紅:對 aedes 0.51.0 執行同一探測,12/12 於 CONNECT 即 `TypeError: this.clients[client.id].close is not a function`(結果記於 `sgud/exp/experience.md`).

## 二、函數映射、驗證與重連

### R05 函數映射之往返

- 規則:使用者端 resolve 之物件映射 server `opt.funcs`(`.` 分隔之名稱成巢狀);各函數輸入為單一物件、回傳 Promise;每次呼叫以獨立 `_id` 對應其回覆;`opt.filterFuncs(token, funcs)` 過濾之函數不被映射.名單以對保留名稱 `getFuncs` 之回覆交付,`output` 為 `{ sys: 'sys', funcs: <陣列> }`(R35);自寫伺服器端者須為此形狀,否則使用者端視為取得名單失敗.
- 判準:已套.
- 測試:`api-roundtrip`.

### R06 驗證

- 規則:`opt.authenticate(token)` 之結果恰為 `true` 才通過(判定、時限與逾時之處置見 R27);不通過時 CONNACK 回 5(逾時者不回 CONNACK 而中斷連線),使用者端 `opt.error` 收到 `Connection refused: Not authorized`(code 5),不 `open`、不取得映射,其後不再重連,建構之 Promise 依 R36 失敗;server 不登錄該使用者端.mqtt 5.16 起:CONNACK 被拒一律關 socket 且不自行重連(`reconnectOnConnackError` 未設),不改寫呼叫端 options(2026-12-22 對 5.18.0 之 `build/lib/handlers/connack.js`、`connect/index.js` 重驗成立).CONNACK 與每則請求同一判斷.
- 判準:已套.
- 測試:`api-auth`、`api-access`.

### R07 使用者端斷線重連

- 規則:連線斷開 → 回調 `close` → 5 秒後回調 `reconn` 並建立新連線 → 成功後回調 `open`,並重新綁定同一映射物件之函數(函數參照更新);重連失敗則續行同循環.離線後只由本套件之 5 秒計時器重連,mqtt 自身者須清除:mqtt 於發出 `offline` 之後才設自己之重連計時器(1 秒),故 `offline` 處理內只做 `failPendings`(延後者會先由下一個 `close` 處理以另一訊息落定),其餘(`client.end()`、`closed` 之判斷、`opt.close`、`reconn()`)延後一個微任務(`onOffline`),且須先於 `failPendings` 排入,使 `opt.close` 先於等待回覆之呼叫失敗;同一次斷線之 `opt.close` 與 `opt.error` 先後不保證(對端回非 MQTT 之內容、CONNACK 逾時者為 `opt.error` 先),JSDoc 與 README 須載明;不可改以 `reconnectPeriod: 0` 建立連線(此時 mqtt 不發 `offline`,重連不啟動).升 mqtt 時須重核其 `build/lib/client.js` 之 `_setupReconnect` 次序.使用者端不得讀 CONNACK 後寫回 options(mqtt 5.16 起之行為,5.18.0 重驗成立);逾長之 `token` 不重連,見 R17(7);盤點:Grep `serverProperties|keepalive|connack` 於 `src/WComorMqttClient.mjs`,僅有一處被註解之 `keepalive`;Grep `onOffline` 之程式碼區 2 處(延後呼叫、定義);Grep `client\.on\('offline'` 1 處,其本體只含設定 `offlined`(R36)、延後呼叫與 `failPendings`.
- 判準:已套.
- 測試:`api-restart` A(立即重啟)、B(停機跨過一次失敗之重連);`api-heal`(離線後只重連一次、`opt.close` 內關閉者不再連線、驗證先逾時其後通過者恢復).

### R10 依 token 過濾函數不得影響其他使用者

- 規則:(1)`filterFuncs` 之結果以 lodash 之 `filter` 與 `funcs` 取交集(不呼叫該陣列自身之方法),只對該 token 有效,不得指派回 server 共用之 `funcs`(`funcs` 僅於啟動時賦值一次);(2)傳入 `filterFuncs` 者為複本(`funcs.slice()`),其就地修改不影響共用清單;(3)函數呼叫之白名單判斷依該請求 token 之 `getAllowedFuncs(token)` 重算,須同時在 `funcs` 與該 token 之可用清單內;不得僅依先前的 `getFuncs`;(4)`filterFuncs` 之時限與失敗之處置見 R27.
- 盤點:Grep `\bfuncs = ` 於 `src/WComorMqttServer.mjs`(不含 JSDoc 範例,3 處,皆於啟動時:`let funcs = []`、`keys(...)` 賦值、去除保留名稱〔R35〕);Grep `getAllowedFuncs\(`(站點:定義 1、`getReply` 1);Grep `allowed\.includes\(` 1 處.
- 判準:已套.
- 測試:`api-auth`「低權限先連高權限後連」「高權限先連低權限後連」「直接呼叫被過濾之函數」.修前紅:同三案於修補前 3/3 紅(輸出摘要見 `sgud/exp/experience.md` 2026-11-09 經驗 1);變異 SM8(還原原缺陷)、SM9(傳入共用本體)、SM7(不檢查白名單)各自轉紅.

### R11 伺服器端函數之結果與錯誤的傳遞

- 規則:(1)請求為物件且頂層無 `output` 鍵才處理;伺服器自己之回覆以「解析後頂層有 `output` 鍵」辨識(不以序列化字串含 `"output"` 比對);(2)函數 resolve 之值(含 `0`、`false`、`''`、`null`)原樣回傳,`undefined` 轉 `null`;(3)函數 reject/拋錯:回覆 `{ output: { err, name?, code? }, reject: true }`,使用者端呼叫以 `Error` reject(`code === 'W_COMOR_REMOTE_ERROR'`,`message` 為訊息,`remoteName`、`remoteCode`),不含 stack;回覆另組新物件,鍵只有 `_id`(取自請求)、`output` 與 `reject`(只在函數沒有正常完成時為 `true`),不以請求物件為底:請求之 `token`、`func`、`input`、`reject` 與其他鍵不出現於回覆;(4)回覆之字串一律由 `packReply(_id, rep)` 產生,結果於其內經 `packField` 只序列化一次(其 `toJSON` 只執行一次),故所判定者即所送出者;結果無法序列化者,回覆 `reject: true` 與 `can not serialize output`,含經 JSON 序列化會消失者(函數、Symbol、`toJSON` 回傳 `undefined`),因消失後回覆缺 `output` 鍵,會被 `publish` 事件當作請求再處理;不得先另行序列化一次再判定(`toJSON` 可依次數或依鍵回傳不同之值);`_id` 本身無法再序列化者(巢狀過深)一律改以不帶 `_id` 之 `can not serialize output` 回覆,不論函數之結果為何,使每則請求皆有回覆(沒有 `_id` 之回覆本來就對不上任何呼叫);(5)未知或不允許之函數與驗證不通過:以固定詞彙加 `reject: true` 回覆,使用者端之呼叫 reject(R26;1.1.77 以前為 resolve `{ err }`);(6)函數 resolve 含 `err` 鍵之資料仍為 resolve;(7)函數拋出或拒絕之值一律以 wsemi `cvErr` 轉為 `{ err, name?, code? }`(四個 w-comor-* 套件同一規則,本套件不另寫轉換):憑證樣式與名稱為 password 等之鍵值先遮蔽、函數回 `[Function]` 不傳原始碼、不含 stack 與 cause、永不拋錯、`err` 恆為非空字串;`filterFuncs` 之例外不外傳,見 R27.
- 盤點:Grep `reject: true` 於 `src/`(站點全集 3 處:`packFail`、`getReply` 之 catch〔`cvErr`〕、`packReply`);Grep `packReply\(|packField\(` 於 `src/` 5 處(定義 2、`packReply` 內 1、`publish()`、使用者端之輸入);Grep `JSON\.stringify\(` 於 `src/` 之程式碼區 4 處(皆於 `src/util/`);client `message` 之 `reject` 解析 1、`execFunction` 之 `r.reject` 1.Grep `cvErr` 於 Server 之程式碼區:匯入 1、呼叫 1;Grep `packErr|maskDiagErr` 於 `src/`:0 處.
- 判準:已套.
- 測試:`api-errreply`(逐類之值,核對連線上原始回覆與使用者端之錯誤)、`api-reject`(11 案)、`api-reply`(回覆之鍵、無法序列化之欄位)、`api-transfer`(序列化次數)、`unit-util`;變異 SM1–SM4、CM5、CM6 各自轉紅.

### R12 斷線時之呼叫

- 規則:使用者端 `client.connected` 為 false 時之呼叫立即 reject(`W_COMOR_DISCONNECTED`),不排隊、重連後不補送;已送出而等待回覆時連線 `close`/`offline`,該連線之等待中呼叫以同 code reject;輸入無法傳輸者(無法序列化,或序列化後消失之函數、Symbol、`toJSON` 回傳 `undefined`)reject `W_COMOR_INVALID_INPUT` 而不送出,`undefined` 與未給者以 `null` 送出;輸入之 `toJSON` 或存取器可於序列化時呼叫 `close()`,故 `execFunction` 於序列化之後、判定序列化是否失敗之前再判一次 `closed`,以 `W_COMOR_CLOSED` reject 而不送出.以 `pendings` 記錄 `{ idc, reject }`,依連線代號 `idc` 只處理該連線之呼叫.
- 盤點:Grep `W_COMOR_` 於 `src/WComorMqttClient.mjs` 之程式碼區 11 行(`genRemoteErr` 1、`execFunction` 內 6〔CLOSED×2、DISCONNECTED×2、INVALID_INPUT×2〕、`failPendings` 呼叫 3〔close 事件、offline 事件、`close()`〕、`connect` 內略過重複回報 1);Grep `failPendings\(` 4 處(定義 1、呼叫 3).
- 判準:已套.
- 測試:`api-disconnect`(2 案)、`api-reject`(輸入無法序列化)、`api-transfer`(輸入序列化後消失,函數執行 0 次)、`api-clientclose`(序列化途中關閉);變異 CM1、CM2、CM8 各自轉紅.

### R13 使用者端 `close()`

- 規則:`new WComorMqttClient(opt)` 回傳之 Promise 帶 `close()`;(1)冪等(`genClose`,R03;重複呼叫與於各回呼內重入皆得同一個 Promise);(2)取消全部重連計時器(`clearTimeout`)並不再排入;(3)等待回覆之呼叫以 `W_COMOR_CLOSED` reject,close 後之呼叫亦同;(4)以強制方式結束全部尚未結束之 mqtt 連線(同時停止 mqtt.js 自身之重連)並等其結束;(5)close 後不再觸發 `open/close/error/reconn` 回調,不重連,含關閉前已開始之訂閱與取得名單於關閉後才失敗者,及離線後延後執行之部分(`onOffline`):四個回呼一律經 `notify` 呼叫而由其判 `closed`(R34);首次建立連線即拋錯而停止者亦設 `closed`(R31);(6)連線從未成功者(映射 Promise 未決)close 後 Promise 維持未決,不 reject.
- 盤點:Grep `closed` 於 `src/WComorMqttClient.mjs`(判定或設定之站點:`notify`、`close`、首次建立連線之 catch、`connect` 事件、`execFunction` 2、`takeFuncs`、`message` 事件、`core` 2、`reconn`);Grep `timers`(定義、`reconn` 加入與刪除、`close` 取消).
- 判準:已套.
- 測試:`api-clientclose`(6 案,重連計時器以 `node:test` 之 `mock.timers` 與對 `setTimeout`/`clearTimeout` 之 spy 驗證被取消,不以延時)、`api-client`(`open`、`error` 回呼內關閉)、`api-heal`(`opt.close` 內關閉)、`api-callback`(各回呼內關閉,含關閉後拋錯)、`api-close-reentry`(重入關閉、通知前一刻才關閉者不通知、連線結束後才完成);變異 CM3、CM4、CM7 各自轉紅.

## 二之一、安全與失效安全(2026-12-15 加入,對應 w-comor-socketio 與 w-comor-hapi 之同類規則)

### R14 通道授權:使用者端只能訂閱字面通道,只能發布到自己訂閱之通道

- 規則:(1)訂閱只准字面通道(`topic|`字首、其後非空、不含`+`與`#`),其餘各主題 SUBACK 回 128 且連線不中斷(`authorizeSubscribe` 回 `(null, null)`);核准者記入該連線自己之集合(`channels`:以 aedes 連線物件為鍵之 `WeakMap`,不以 `client.id` 為鍵,同 id 之後續連線不承接,連線物件回收即清除);(2)發布(含遺囑訊息)只准到該連線核准集合內之通道,其餘 `authorizePublish` 回錯(aedes 實測於此情形中斷該連線);遺囑訊息之 `client` 為 `null` 者一律拒絕;(3)送達前 `authorizeForward` 再以該連線核准集合檢查,涵蓋混合訂閱封包中被拒之主題與 `clean: false` 之殘留訂閱與離線佇列(aedes 2.x 只持久化核准之過濾式,還原時被拒者自持久化移除;本道為縱深,亦擋持久化層內既有之殘留);(4)`clean: false` 由持久化還原之訂閱於 CONNACK 送出前執行,不核准,判準為 `client.connackSent === true`(不用 `client.connected`:`connected` 待離線佇列清空才為 true,其間使用者端實際送出之訂閱封包會被誤拒);(5)`publish` 事件以 `topic.startsWith('topic|')` 判定請求通道,不用 `indexOf`;(6)伺服器自己之回覆經 `aedes.publish`(無 client)發出,不經 `authorizePublish`;(7)取消訂閱(`unsubscribe` 事件)即自該連線之核准集合撤銷該通道,其後對該通道之發布被拒(核准以有效訂閱為依據);(8)保留訊息(`retain: true`)一律拒絕,即使發布到自己核准之通道(本套件之請求與回覆皆不保留,保留訊息會跨連線殘留並送給其後訂閱同一通道者).
- 盤點:Grep `authorizeSubscribe|authorizePublish|authorizeForward` 於 `src/WComorMqttServer.mjs`(站點全集:定義 3、傳入 `Aedes.createBroker` 3);Grep `chPrefix`(定義 1、`isChannel` 1、`publish` 事件 1);Grep `connackSent`(1 處);Grep `channels\.`(`approveChannel`、`revokeChannel` 與 `isApproved` 之 `get`/`set`/`delete`,皆以連線物件為鍵).
- 判準:已套;三道授權各有只有它抓得到之案(見下測試).`authorizePublish` 內之 `isChannel(...)` 與 `isApproved` 互為備援(核准集合內只有字面通道),拿掉前者為等價變異;`publish` 事件之 `startsWith` 改 `indexOf` 於 `authorizePublish` 在位時為等價變異,須與 `authorizePublish` 成對移除才可觀察(`api-authorize` 之「請求內容不被當作請求執行」案).
- 測試:`api-authorize`(TCP 與 WebSocket 各 17 案,共 34):單一非字面主題、帶萬用字元之通道、混合封包、未核准發布、取消訂閱後撤銷核准、遺囑訊息、保留訊息(發布到未核准與到自己核准之通道各一案)、`clean: false` 之還原訂閱與離線佇列、離線佇列清空期間之真訂閱(防誤拒)、同 id 接管、中段含 `topic|` 之主題、端到端之攻擊者與正常使用者.
- 已知限制:通道名稱由使用端隨機產生,任何連線可訂閱它知道名稱之字面通道,故通道之保密性取決於其隨機 id(範圍外:更強之 `genID`).

### R15 遠端輸入與注入函數之結果不得使行程結束

- 規則:(1)`authenticate` 與 `filterFuncs` 經 `callCheck` 呼叫,拋錯、reject、逾時皆轉為不通過(R27);(2)`onClientChange` 拋錯或 reject 經 `report` 回報,傳入之 `clients` 為複本;(3)啟動後 server 之 `'error'`、aedes 之 `error`/`clientError`/`connectionError` 不使行程結束,啟動失敗仍為 reject;(4)提示與回報一律經 wsemi `getDiag` 所建之 `diag`,永不拋錯(`funLog` 之拋錯與回傳之 rejection 皆忽略):`report(reason, what, err)` 交 `opt.funLog('[<tag>] <what> failed', { fn, reason, errType, errCode? }, <遮憑證後之錯誤>)`,未給或非函數則 `console.warn(<標籤>, <第 2 引數>)`,`opt.logDetail` 恰為 `true` 時第 2 引數改為遮憑證後之錯誤;第 1、2 引數不含錯誤訊息與 stack,第 3 引數與 `logDetail` 之輸出含錯誤訊息;`getDiag` 只收已讀出之 `funLog` 與 `logDetail` 兩鍵,不把 `opt` 直接交給它(會讀到繼承鍵);未設 `authenticate` 者於全部選項檢查通過之後、開始監聽之前提示恰一次(`reason` 為 `'noAuthenticate'`,只有 2 引數,不受 `opt.debug` 影響);(5)`execFunction` 之 rejection 一律 `.catch`;(6)`src/` 內除啟動成功之兩行 `console.log` 外無 `console` 站點(`console.warn` 由 wsemi `getDiag` 輸出).
- 盤點:Grep `\bconsole\b` 於 `src/`(站點全集:Server 2〔啟動成功 2〕、Client 0;由 `unit-consolesites` 以 `test/tools/scanConsole.mjs` 釘住);Grep `diag\(` 於 Server 3 處(未設驗證與保留名稱之提示、`report`);Grep `report\(` 於 Server 16 行(定義 1、站點 15:`authenticate` 3、`filterFuncs` 3、`onClientChange` 2、`broker` 3、`execFunction` 1、`publish` 2、`server` 1);Grep `\.on\('error'` 於 Server 5 處(`aedes`、`serverNode`、`serverBrowser`、保留訊息之串流〔R23〕、關閉後才到之連線〔R03〕).
- 判準:已套.
- 測試:`api-failsafe`(以子行程跑被測 server,斷言離開碼、`unhandledRejection` 收集與回報內容)、`api-diag`(各站點之三引數與三種出口)、`api-start`(提示)、`unit-consolesites`.

### R16 選項檢查與固定詞彙之回覆

- 規則:(1)`opt` 以 `getOptReader` 讀取一次;`opt` 本身未給(`undefined`、`null`)視為未給,各鍵取預設(與 `{}` 同,dspec V4;不另設「opt 必給」之檢查);給了而不可讀或非一般物件者,由嚴格讀取之 `port` 拒絕,以 Promise reject 回應(`invalid opt: must be a readable object`,不同步拋錯);(2)`opt.port` 以 `rd.strictInt('port', 8080, { use: 'listenPort' }, …)` 讀取(預設 8080,`0` 為由系統配發,見 R30),`opt.portWeb` 同,未給為 `port + 10`(預設 8090;`port` 為 `0` 時亦為 `0`),逾 65535 者拒絕(恰 65535 可用);給了而無效者拒絕,不取預設;(3)`opt.authenticate`、`opt.filterFuncs` 給了而非函數者於建構時拒絕(`undefined`、`null` 視為未給);(4)`opt.funcs` 以 `isPlainObj` 判定,非一般物件(含類別實例、`Object.create(proto)`)視為未給,模組命名空間與 `Object.create(null)` 照收;函數清單只含自有且值為函數之鍵(列舉與讀取成員於建構之 try 內,讀取 `opt.funcs` 或其成員即拋錯、取其原型即拋錯〔已撤銷之 `Proxy`〕者皆以固定訊息 `invalid opt.funcs: must be a readable object` reject(V19 詞彙):讀不到不等於沒給);`filterFuncs` 之結果須為陣列,並與函數清單取交集;(5)`func` 須為非空字串且同時為函數清單與該 token 可用者;(6)回覆之錯誤文字為固定詞彙 `can not authenticate token`、`can not filter functions`、`can not find function`、`can not serialize output`,皆帶 `reject: true`(R26),不含 token、函數名稱或原生錯誤文字;使用者函數之錯誤經 wsemi `cvErr`(R11(7)),形狀 `{ err, name, code }` 加 `reject: true`,得不到任何文字者 `err` 為 `'unknown error'`;(7)請求未帶 `func` 以空名稱處理(不被任何函數匹配);無法解析為 JSON 或解析後不是物件之訊息不處理亦不回覆,亦不呼叫 `authenticate`(`j2o` 須以 `returnWithStateAndMsg` 分辨解析失敗與空物件);(8)`report` 之訊息為 `[<tag>] <what> failed`,錯誤類別與代碼在第 2 引數(R15(4));(9)全部鍵名列於 `keysOpt` 並以 `known` 交 `getOptReader`:`opt.debug` 為 `true` 時,未宣告之鍵以固定訊息提示(不拒絕啟動).
- 盤點:Grep `rd\.|rd\(` 於 Server(讀取 `opt` 之 12 行、12 鍵〔`funcs` 為 `rd.strict` 與 `rd(` 兩行〕:`funLog` 與 `logDetail` 同行、`port`、`portWeb`、`host`、`authenticate`、`filterFuncs`、`checkTimeoutMs`、`onClientChange`、`maxMessageBytes`、`maxSubscriptions`、`funcs`;`debug` 由 `getOptReader` 自讀,合計 13 鍵,與 `keysOpt` 相同;另 3 行為無關之命中:`authorizeForward(`、`guard.isOver`、註解內之 `password.`;`debug`、`funLog`、`logDetail` 本身無效者取預設而不警告);Grep `packFail\(` 於 Server(固定詞彙站點,見 R26);Grep `cvErr`(匯入與呼叫各 1 處,見 R11).
- 判準:已套.
- 測試:`api-optcheck`(伺服器端案;使用者端案見 R17)、`api-start`(`opt.funcs` 之形狀)、`api-transfer`(讀不到之 `opt.funcs`、啟動後成員改為非函數)、`api-reply`(不是 JSON 物件之訊息);`api-failsafe` 之 `onClientChange` 案以逐字比對釘住 `report` 之訊息.

### R17 使用者端之選項讀取與錯誤

- 規則:(1)`opt` 以 `getOptReader` 讀取,每個鍵只讀一次,不寫回呼叫端之 `opt`;(2)輸入以 `packField` 與請求之其他欄位組成字串(與伺服器端之結果同一函數,R11),無法傳輸者以 `W_COMOR_INVALID_INPUT` 與固定詞彙 `can not serialize input` reject,不送出;(3)送出失敗(發布回呼之錯誤、同步拋錯)分別以 `W_COMOR_DISCONNECTED`、`W_COMOR_INVALID_INPUT` 與 `can not send: <函數名稱>` reject,不含原生錯誤文字;(4)伺服器回傳之函數清單須為陣列才採用,非非空字串之元素略過;不是名單者由 `takeFuncs` 拋出帶 `W_COMOR_REMOTE_ERROR` 之錯誤,與該次呼叫本身 reject 者同由 `connect` 之 `.catch` 經 `notifyNoFuncs`(R37)交 `opt.error`,每條連線恰一次(不得於 `takeFuncs` 內直接呼叫,否則成為兩次),連線不中斷、不自行重試、Promise 不落定;(5)函數清單只採用本連線 `getFuncs` 呼叫之回覆(經該次呼叫之 `_id` 配對,於其 `.then` 內 `takeFuncs`),一般呼叫之回傳值即使形狀同 `{ sys: 'sys', funcs: [...] }` 亦不改動函數物件;(6)`opt.token` 識別使用者(dspec 之安全相關鍵例外):先於其餘之鍵以 `rd.strict('token', '*', isEncodable, 'a non-empty well-formed string')` 讀取,未給(`undefined`、`null`)取 `'*'`;給了而無效(空字串、非字串、含孤立代理碼元、讀取拋錯;`opt` 給了而非一般物件亦同)以固定訊息(不含傳入之值)reject 建構所回傳之 Promise,不建立連線、不起計時器、不讀其餘之鍵,`close()` 仍可呼叫(故 `pm.close` 掛於任何提早返回之前);先於 `token` 讀取者只有診斷設定 `opt.debug`(為 `true` 時另讀 `opt.funLog`,並先就未宣告之鍵提示),連線類之回呼不呼叫;`opt.url` 決定 token 送往何處,於其後以同一方式讀取:`rd.strict('url', 'mqtt://localhost:8080', isestr, 'a non-empty string')`,其後再檢查網址之形式(R31(3)),給了而無效者同樣 reject,兩者皆無效時為 `token` 之訊息;送往伺服器端之身分只有 `opt.token`:網址內之使用者名稱與密碼一律不用,交給 `mqtt.connect` 之網址由 `readUrl` 重組而不含兩者(R31;留在網址內時 mqtt 以之取代 `username`,使連線與每則請求以不同身分受驗);等待名單期間斷線者只由 `opt.close` 通知(`.catch` 濾除 `W_COMOR_DISCONNECTED` 與 `W_COMOR_CLOSED`);其餘各鍵無效者取預設;(7)UTF-8 逾 65535 位元組之 `token` 超過 MQTT 欄位上限(mqtt 5.18.0 不寫出 CONNECT、下一 tick 發 `error`),該連線以 `reconnectPeriod: 0` 建立:`opt.error` 回報一次、不重連、建構之 Promise 依 R36 失敗;恰 65535 位元組照常連線.
- 盤點:Grep `rd\(` 於 Client(`open`、`close`、`error`、`reconn` 4 處);Grep `rd\.strict\(` 於 Client(`token`、`url` 2 處);Grep `opt\.` 於 Client(讀取站點,不得有賦值);Grep `W_COMOR_` 於 Client;Grep `mqtt\.connect\(` 於 Client 1 處,其第 1 引數為 `readUrl` 重組之網址.
- 判準:已套.
- 測試:`api-optcheck`(使用者端 8 案)、`api-token`(9 案:預設、合法值原樣使用、網址內之帳密不用、無效值與無效 `opt` 之 reject、65535 位元組界線與逾長不重連)、`api-client`(`opt.url` 與取得名單失敗).
- 主題長度:使用者端訂閱與發布之主題一律為自產之 `'topic|' + genID()`,伺服端回覆發布到同一主題,不受使用端輸入長度影響(Grep `topicUQid` 於兩個 src 檔).

## 二之二、資源上限與協定版本(2026-12-17 加入,aedes 2.x)

### R18 每個連線之訂閱數上限(`opt.maxSubscriptions`)

- 規則:(1)`Aedes.createBroker` 須傳 `maxSubscriptions`(aedes 之 0 為不限,不得傳 0 或不傳;GHSA-7rcr-g932-x8pv:單一 SUBSCRIBE 可含大量過濾式而全部登錄);(2)`opt.maxSubscriptions` 以 `rd.int('maxSubscriptions', 10, { min: 1 }, 'a positive integer')` 讀取,正整數(字串型整數亦可)採用,未給或給了而無效(含 0、負數、非整數)者取預設 10,不取不限(預設拒絕);(3)預設 10 之依據:本套件之使用者端每個連線只訂閱 1 個通道(`topic|<隨機id>`),10 留給自寫使用者端之餘裕且有界;(4)超出上限之行為由 aedes 決定,以測試釘住:超出者 SUBACK 128、連線不中斷、不核准(發布到該通道被拒);已訂閱者重訂不另占名額、UNSUBSCRIBE 釋出名額、被授權拒絕者不累積;同一封包內超出上限之判定早於授權、依封包順序計;(5)aedes 依序處理每個連線之 SUBSCRIBE/UNSUBSCRIBE,故 `authorizeSubscribe` 每條路徑(核准、拒絕、例外)皆須恰回呼一次,不得有不回呼之路徑,否則該連線之後續訂閱與讀取全部停滯;超出上限者不經該函數.
- 盤點:Grep `maxSubscriptions` 於 `src/WComorMqttServer.mjs`(站點:`keysOpt` 1、宣告預設 1、`rd.int` 讀取 1、傳入 `Aedes.createBroker` 1,其餘為註解與 JSDoc);讀 `authorizeSubscribe` 本體:`callback(` 恰 1 處,位於 `try/catch` 之後,故所有路徑皆到達.
- 判準:已套.
- 測試:`api-limits`(TCP 與 WebSocket:上限與名額、`authorizeSubscribe` 各路徑後同連線之下一個訂閱仍被處理、被拒之訂閱不寫入持久訂閱;選項讀取).

### R19 只接受 MQTT 3.1 與 3.1.1

- 規則:`preConnect` 只放行 `packet.protocolVersion` 為 3 或 4 者(放行前先使該連線停讀,見 R28(3)),其餘以 `callback(Error, false)` 拒絕(aedes 中斷連線、不回 CONNACK、不呼叫 `authenticate`,錯誤只經 aedes 之 `connectionError` 事件,本套件監聽該事件只為中斷底層連線(R33),不回報該錯誤);why:aedes 2.x 另接受 MQTT 5.0,其被拒之發布回 0x87 而不中斷連線,並有工作階段到期、遺囑延遲等機制,R14 之通道授權未以 MQTT 5.0 定義(預設拒絕);開放 MQTT 5.0 須先定義其授權與拒絕語意並補測試.
- 盤點:Grep `preConnect` 於 `src/WComorMqttServer.mjs`(定義 1、傳入 `Aedes.createBroker` 1);Grep `protocolVersion` 於 `src/WComorMqttServer.mjs`(`preConnect` 內 1 處).
- 判準:已套.
- 測試:`api-limits`〈MQTT協定版本〉(TCP 與 WebSocket).

## 二之三、持久化讀取之失敗(2026-12-20 加入)

### R23 保留訊息之讀取失敗須於本套件內接手

- 規則:(1)broker 建立後、兩個 port 開始監聽之前,包裝 `aedes.persistence` 之 `createRetainedStreamCombi` 與 `createRetainedStream`,對回傳之串流掛 `'error'` 監聽器,以 `report('broker', 'retained stream', err)` 回報(標籤 `retained stream failed`,錯誤本身在第 3 引數,見 R15(4)),不得吞掉;(2)該次訂閱之保留訊息中止送達,訂閱本身照常;不改 `node_modules`.why:aedes 2.1.0 `lib/handlers/subscribe.js` 以 `stream.pipe()` 取用該串流而不監聽來源之 `'error'`,讀取失敗即 `uncaughtException` 使行程結束.現行為記憶體持久化且拒收保留訊息(R14 第 8 項),正常運作下沒有可讀之保留訊息,本條為預防;深層通道名到不了該讀取(aedes 之 `maxTopicLevels` 100 先行拒絕並中斷該連線).
- 盤點:Grep `createRetainedStream` 於 `src/WComorMqttServer.mjs`(站點:包裝迴圈 1 處,兩個方法名);Grep `createRetainedStream` 於 `node_modules/aedes/lib/`(aedes 之呼叫站點,升版時核對,2.1.0 為 `handlers/subscribe.js` 之 `createRetainedStreamCombi` 1 處).
- 判準:已套.
- 測試:`api-retained-error`(T-RET-01 主題匹配器拋錯、T-RET-02 `close()` 後讀取才失敗,皆以子行程斷言離開碼與回報內容;T-RET-03 兩個方法之正常回傳與失敗回報).改動行變異 9/9 被殺.
- 未涵蓋:`delWill` 之拒絕見 R24.

### R24 刪除舊遺囑之拒絕須於本套件內接手

- 規則:broker 建立後、兩個 port 開始監聽之前,包裝 `aedes.persistence.delWill`,接住後以 `report('broker', 'will deletion', err)` 回報(標籤 `will deletion failed`,錯誤本身在第 3 引數,見 R15(4);不得吞掉)並回傳 `undefined`;成功時回傳值照原.不改 `node_modules`.why:aedes 2.1.0 `lib/handlers/connect.js` `storeWill` 於每個 CONNECT 以 `delWill(client).finally(...)` 刪舊遺囑而無 `catch`,拒絕即 `unhandledRejection` 使行程結束.記憶體持久化現行不會拒絕,本條為預防.回傳 `undefined` 之依據:aedes 各呼叫處皆不取用 `delWill` 之回傳值(與「無舊遺囑」同).
- 盤點:Grep `delWill` 於 `src/WComorMqttServer.mjs`(站點:包裝 1 處);Grep `delWill\(` 與 `\.finally\(` 於 `node_modules/aedes/`(升版時核對各呼叫是否取用回傳值、是否接 reject;2.1.0 僅 `connect.js` 一處未接).
- 判準:已套.
- 測試:`api-will-error`(T-WILL-01 CONNECT 時拒絕、T-WILL-02 `close()` 後才拒絕,皆以子行程斷言離開碼與回報內容;T-WILL-03 回傳值與回報;T-WILL-04 正常路徑照舊).改動行變異全部被殺(含逾時重跑).
- 已知限制(既有行為,與本條無關):clean session 之連線斷線時 aedes 先移除訂閱(觸發 `unsubscribe`,本套件撤銷核准,R14)才發布遺囑,故其遺囑一律被 `authorizePublish` 拒絕;`clean: false` 之連線 aedes 不發 `unsubscribe` 事件,核准未撤銷,發往其已訂閱通道之遺囑仍會發布.現行為已載於 README 通道授權表與 JSDoc(2026-12-20 裁示不改行為);`clean: false` 是否一併使遺囑不發布待裁示.

## 二之四、存取檢查、上限、監聽與使用者端錯誤(2026-12-24 加入,四個 w-comor-* 套件同一規則)

### R26 失敗只有一種表達:固定訊息之回覆必帶 `reject: true`

- 規則:凡函數沒有正常完成者(驗證不通過、取不到可用函數名單、找不到函數或該 token 不可用、結果無法序列化、函數拋錯或 reject),回覆一律帶 `reject: true`,使用者端之呼叫一律 reject,不得以成功通道回 `{ err }`.伺服器自身之固定訊息,驗證、名單與函數名稱三者一律經 `packFail(<訊息>)` 產生,無法傳輸者由 `packReply` 產生,`output` 與 `reject` 於其內一併設定,不逐處各寫,以免日後新增者漏帶旗標.why:以成功通道回 `{ err }` 時,呼叫端漏看 `r.err` 即把被拒當成成功結果.函數自己 resolve 含 `err` 鍵之資料仍為正常完成.
- 盤點:Grep `packFail\(` 於 Server 4 行(定義 1、站點 3:`can not authenticate token`、`can not filter functions`、`can not find function` 各 1);Grep `err: 'can not` 於 `src/` 1 處(`packReply`;不得繞過兩者自組);Grep `reject: true` 於 `src/` 3 處(`packFail`、`packReply`、`cvErr` 之回覆).
- 判準:已套.
- 測試:`api-reply`(各失敗與成功之回覆鍵)、`api-access`、`api-heal`(取得映射後驗證或名單改變者 reject,條件恢復後同一映射物件可用)、`api-client`(名單取得失敗、對端以 `reject` 旗標回覆)、`api-optcheck`、`api-auth`、`api-failsafe`.

### R27 存取檢查:恰為 `true` 才通過,且有時限

- 規則:(1)`authenticate` 之結果(直接回傳或 resolve)恰為 `true` 才通過,不以真假值判定;`filterFuncs` 之結果須為陣列才採用,與函數清單取交集,取不到者該次請求以 `can not filter functions` 回覆而函數一律不執行(含 `getFuncs` 與不存在之函數名稱),其例外文字不外傳;(2)兩者皆經 `callCheck`(`pm2resolve` 加 `pmTimeout`)呼叫,各別以 `opt.checkTimeoutMs`(預設 10000 毫秒)限時,只會 resolve;失敗以 `state !== 'success'` 判定,不以 `=== 'error'`;(3)驗證與逾時之辨識不得因拒絕值本身而拋錯:`isTimeout` 以 `try/catch` 讀 `code`(拒絕值可為已撤銷之 Proxy 或 `code` 為拋錯之存取器),`filterFuncs` 之陣列於讀取元素時拋錯者亦視為失敗;(4)連線時不通過者 CONNACK 5,逾時者不回 CONNACK 而中斷該連線(使用者端收到 CONNACK 5 後不再重連,檢查短暫停頓不得使其永久停擺),驗證結束時連線已被標為中斷者亦同(R33);(5)結果為 `true`、`false` 者不留紀錄,其餘每次以 `report` 一筆,標籤依情形區分(`… failed`、`… (timeout) failed`、`… (result is not a boolean) failed`、`… (result is not an array) failed`),第 3 引數為固定文字者不含使用方之回傳值;(6)每則請求之次序:驗證 → 取得名單 → 判定函數名稱 → 執行.
- 盤點:Grep `callCheck\(` 於 Server 3 處(定義、`verify`、`getAllowedFuncs`);Grep `verify\(` 3 處(定義、每則請求、CONNECT);Grep `fnAuth\(|fnFilter\(` 0 處(不得繞過 `callCheck`);Grep `isTimeout\(` 3 處(定義 1、使用 2).
- 判準:已套(CONNECT 與每則請求皆經 `verify`).
- 測試:`api-access`(結果 15 種與拒絕值 4 種 × 直接回傳與 Promise × CONNECT 與請求;永不完成;`checkTimeoutMs` 逐格;`filterFuncs` 之失敗)、`api-heal`(第一次逾時、其後通過).

### R28 大小上限:單一封包與通過驗證前之收取量

- 規則:(1)`opt.maxMessageBytes`(預設 104857600,範圍 1～2147483647,無效取預設,不取不限)傳入 `Aedes.createBroker` 之 `maximumPacketSize`,以封包之線上大小(固定標頭加其後全部)計,恰等於者照收,超過者中斷該連線而函數不執行;對帶 token 之連線封包同樣生效;伺服器之回覆不受限;(2)通過驗證前,每條連線至多收取 `PRE_AUTH_BYTES_MAX`(524288)位元組且至多分 `PRE_AUTH_READS_MAX`(4096)次取得,超過即中斷(含底層,R33;先送出不合規之 WebSocket 框者亦同),不回任何封包、不呼叫 `authenticate`;兩者為固定常數,不設選項;依據為五個欄位皆達 65535 位元組之 CONNECT 共 327,699 位元組,平均每段不少於 81 位元組者皆裝得下;分段更碎,或經 WebSocket 拆成極小訊息者會因次數而中斷;(3)只計 CONNECT 本身:`preConnect` 於放行前即停讀(MQTT 允許不等 CONNACK 即接著送訊息),通過驗證時解除並續讀;Node 端以 `client.pause()` 停讀、由 aedes 續讀,於 `conn.read` 之包裝內計量;瀏覽器端須於底層 TCP socket 計量與停讀(`ws` 收完整則訊息才交出),停讀期間 `ws` 自身對該 socket 之 `pause`、`resume` 只記下最後之意願,續讀時依該意願決定(`holdSocket`),兩者互不蓋掉.
- 盤點:Grep `maximumPacketSize|maxMessageBytes` 於 Server 之程式碼區 4 處(`keysOpt`、宣告預設、讀取、傳入 `createBroker`);Grep `PRE_AUTH_` 之程式碼區 3 行(兩個常數、判定 1);Grep `guardPreAuth\(` 2 處(定義、`handle`);Grep `\.hold\(|\.release\(` 2 處(`preConnect`、驗證通過);Grep `holdSocket\(` 2 處(定義、瀏覽器端之 `hold`).
- 判準:已套(兩個 port).
- 測試:`api-size`(兩個 port:上限之界線、超過後重連、回覆不受限;驗證前位元組與次數之界線;先送不合規之框再送逾上限之資料;最大之 CONNECT;CONNECT 與其後資料同時送達)、`api-limits`(大型往返).

### R29 瀏覽器 port 對一般 HTTP 請求之回應

- 規則:未要求升級之請求,不分路徑與方法一律回 426(`CONNECT` 除外:Node.js 於沒有 `connect` 監聽時不回應而直接關閉連線)、`Content-Type: text/plain`、內文 `Upgrade Required`,並以 `Connection: close` 關閉該連線而不收其本體;升級請求走 `upgrade` 事件,不受影響.狀態碼與內文以字面值寫入,不為此匯入 `http`(否則發布腳本之 external 須同改).
- 盤點:Grep `\.on\('request'` 於 Server 1 處(`serverBrowser`);Grep `writeHead\(` 1 處.
- 判準:已套.
- 測試:`api-close`〈瀏覽器端 port 之一般 HTTP 請求〉(各種路徑與方法、`CONNECT`).

### R30 監聽位址與埠 0

- 規則:(1)`opt.host` 以 `rd.strict('host', null, isestr, 'a non-empty string')` 讀取,兩個 port 同用;未給者不把 `host` 傳給 `listen`(監聽全部網路介面),給了而無效者拒絕,不得改為監聽全部介面;(2)`port`、`portWeb` 收 `0`(由系統配發),回傳物件與啟動輸出皆取 `server.address().port`;`onClientChange` 之第 2 引數為呼叫端所給之原物件,其值仍為 `0`(JSDoc 已寫明);(3)啟動輸出之主機:未給 `host` 為 `localhost`,IPv6 加方括號.
- 盤點:Grep `server\.listen\(` 於 Server 2 處(同一 `if` 之兩支,只有給了 `host` 者傳入);Grep `address\(\)` 1 處;Grep `listenPort` 2 處(`port`、`portWeb`).
- 判準:已套.
- 測試:`api-start`、`api-optcheck`(訊息與界線).

### R31 使用者端之錯誤物件與字串檢核用 wsemi

- 規則:(1)使用者端之錯誤一律以 wsemi `genErr(code, message, extra)` 產生,不自寫;其 `message` 不得為空字串,故遠端錯誤經 `genRemoteErr`,訊息為 `getErrorMessage(<output.err>) || 'unknown error'`(對端之 `err` 可為任何 JSON 值,不得使訊息處理拋錯而令該次與其後之呼叫不落定);`remoteName`、`remoteCode` 只在 `output.name`、`output.code` 不為 `undefined` 時才放;(2)收到之訊息只處理 `_id` 為等待回覆中之呼叫者(`pendings.has(_id)`);帶 `reject: true` 或有 `output` 者為回覆,兩者皆無者以是否帶 `func` 分辨:有者為本端發布於同一通道之請求,不處理,其餘以 `invalid reply` 使該次呼叫失敗而不永遠等待;(3)**檢查之主機與連線之主機須為同一個**:`readUrl` 把網址拆為協定、主機、埠、其餘部分,去頭尾空白後任何一處含空白或控制字元者最先拒絕(對所寫之原字串判定,早於解析),主機以 `new URL()` 解析,`mqtt.connect` 只收由解析後之主機重新組出之網址,不收使用端之原字串;why:mqtt 於 Node.js 與瀏覽器各用一份網址解析,與 `new URL()` 對特殊字元、過長之主機、網址內之帳密所得不同,逐一列舉會被截斷之字元必有遺漏;網址須為〔協定://主機〕(`RE_URL`:協定只收 `mqtt`、`mqtts`、`tcp`、`ssl`、`tls`、`ws`、`wss` 七種而不分大小寫,其後恰兩條斜線且不接斜線或反斜線;主機不含 `%`),解析後之主機只含英數、`-`、`_`、`.` 或為方括號內之 IPv6 位址(`RE_HOST`),總長不逾 253、各段不逾 63,埠為 1 至 65535 或不寫(mqtt 把埠 0 當成未寫),使用者名稱與密碼不取用,惟其內之 `/`、`\`、`?`、`#` 須以百分比編碼(未編碼者即為主機段之結束,依其餘部分判定),不符者於建立連線之前即以固定訊息 `invalid opt.url: can not create a connection`(`ERR_URL`,不含傳入之值)reject;why:漏寫協定之 `localhost:8080`,下層把冒號前當成協定而改連主機 `8080` 並送出 token,不含主機者與 `ws:/主機`、`ws:///主機` 等斜線數不對者則改連 `localhost`(`new URL()` 視後者為含主機,故須另驗形式);協定以列舉判定:所列七種於 Node.js 與 mqtt 之瀏覽器建置檔皆連往所寫之主機(後者一律走 WebSocket),其餘由 mqtt 自行猜測傳輸方式(`http:` 等當成 `mqtt:`,`mqtt+unix:` 連本機 socket),寫錯協定應得到明確之錯誤而不靠猜;主機含其餘字元者拒絕,因為底層套件會把主機截斷(範本字串忘了代入之 `mqtt://${host}:8080` 即屬之);設計上即無主機之網址(`mqtt+unix:` 之 Unix socket、瀏覽器之相對網址)因此不可用;解析前先把協定換成 `http:`,不倚賴執行環境對非標準協定(`mqtt:` 等)之 `hostname`(較舊之瀏覽器得空字串);主機為 IPv6 者,`mqtt.connect` 另給 `transformWsUrl`,由它以帶方括號之主機組出 WebSocket 網址(mqtt 自網址取得者不帶方括號,用以組網址即無法解析),每次重連皆為同一網址;是否給不看協定(瀏覽器建置檔將 `mqtt:` 等亦改走 WebSocket;不經 WebSocket 者 mqtt 不呼叫它),不另給 `hostname`,主機不是 IPv6 者兩者皆不給;首次建立連線物件即同步拋錯者(網址可解析而無法使用)以同一訊息 reject 並停止,不起計時器、不呼叫回呼;其後重連中再遇者維持重連;(4)`isEncodable` 以 `isestr` 加 `chkOrmStr(v, { nul: false }) === null` 判定(函數名帶 Orm,實為通用之字串良構檢核;NUL 可編碼故不檢),不以 `encodeURIComponent` 試拋.
- 盤點:Grep `genErr\(` 於 Client 8 行(`failPendings`、`genRemoteErr`、`execFunction` 6),Grep `function genErr` 0 處;Grep `genRemoteErr\(` 3 處(定義、`execFunction`、`takeFuncs`);Grep `new Error\(` 於 Client 2 處(網址之檢查、首次建立連線拋錯),皆用 `ERR_URL`;Grep `readUrl\(` 2 處(定義、使用);Grep `RE_URL` 與 `RE_HOST` 之程式碼區各 2 處(定義、判定);Grep `new URL\(` 1 處;Grep `transformWsUrl` 之程式碼區 2 處(定義、傳入 `mqtt.connect`,後者以主機起首為 `[` 為前提);Grep `encodeURIComponent` 於 `src/` 之程式碼區 0 處(只見於註解).
- 判準:已套.
- 測試:`api-transfer`(兩者皆無之回覆)、`api-client`(對端 `output` 之各種形狀、空白與控制字元於各部分、帳密內之四種字元、不是〔協定://主機〕之形式、協定不在所列七種、主機含不收之字元或過長、埠為 0 或無法解析之網址;所列七種協定連往所寫之主機,且以解析後之形式連線;主機含會被截斷之字元者所寫之埠與其他位址皆收 0 次連線;執行環境不解析非標準協定之主機者;IPv6 主機實際開啟之網址與重連時相同,及實際連上〔本機無 IPv6 迴路者後者以固定理由略過〕;以 mqtt 之瀏覽器建置檔加替身 WebSocket 執行者〔子行程,`test/tools/browserChild.mjs`〕;首次與重連中之拋錯)、`api-token`.

### R32 函數名單逐名綁定:以路徑判斷,結果與名單之次序無關

- 規則(同族四套件同一份 `bindFuncs(funcs, genFunc)`,只用 `lodash-es` 與傳入之 `genFunc`,修改須四者同改):同一名單任意排列,操作物件須相同.(1)名單內不是非空字串者(以 `typeof` 判定,字串之包裝物件亦不取)不取;每個名稱以 `toPath` 剖析成路徑,其後一律看路徑,不看原字串(`a.b` 與 `a["b"]` 為同一處);剖析時拋錯者(名稱過長)不取;(2)以 `sortBy` 依路徑段數、名稱長度、名稱排序:段數使上層名稱(`user`、`["user"]`)先於其下層(`user.group`)而兩者皆可呼叫,後兩鍵使同一處有多種寫法時取用固定者;(3)沿路徑逐段只走自有屬性:沒有者於該處建立,中間段為一般物件(下一段為數字者亦同,不建立陣列,故 `a.0`、`a.2`、`a[0]`、`a.length` 可並存),最後一段為函數;建立時用 `Object.defineProperty`,同名之繼承屬性為唯讀或存取器者仍可建立;(4)下列名稱不提供:路徑已存在者(先到者保留;含與函數本身之屬性同名之 `user.name`、`user.length`)、上一段為函數本身之屬性而無法再往下者(`user.name.x`)、任一段為 `constructor`、`prototype`、`__proto__` 者(於走訪之前以整條路徑判定,不留下空的上層)、路徑只有 `then` 一段者(含 `["then"]`):操作物件由 Promise 交出,含名為 `then` 之函數者會被當成 Promise,建構永不落定且伺服器端之該函數被自動執行(`then.x`、`a.then` 照綁);(5)不提供者一律略過而不拋錯,不呼叫 `opt.error`,其餘照綁,建構之 Promise 照常 resolve;(6)每次連線(含重連)皆以該次之名單重新建立操作物件.
- 盤點:Grep `lodash-es/set\.js` 於 `src/` 0 處;Grep `bindFuncs\(` 於 Client 2 處(定義、`takeFuncs`);Grep `takeFuncs\(` 2 處(定義、取得名單之 `.then`);Grep `attempt\(toPath` 1 處;Grep `sortBy\(` 1 處;Grep `Object\.defineProperty\(o, key` 1 處,以 `!has(o, [key])` 為前提.
- 判準:已套.
- 測試:`api-client`(名單逐表之全部排列〔15 種名單〕、各層為一般物件、不留空上層〔584 種路徑之列舉〕、非字串〔含包裝物件〕與過長之名稱、只由函數或物件繼承而來之名稱與其下層〔子行程,`test/tools/bindHelper.mjs`〕;真實伺服器之首次與重連;重連後名單改變者,操作物件之鍵恰為該次名單,頂層與巢狀皆驗).

### R34 使用端之回呼拋錯:例外照樣浮現,不打斷本套件之步驟

- 規則(同族四套件同一份 `callUser(fn, ...args)`,修改須四者同改):(1)`opt.open`、`opt.close`、`opt.error`、`opt.reconn` 一律經 `notify(fn, ...args)` 呼叫(先判 `closed`,已關閉者不通知,再交 `callUser`),不得直接呼叫,亦不逐處各判 `closed`,以免漏判;(2)回呼拋錯者,於下一輪事件迴圈原樣拋出(同一個物件),不吞掉、不改寫、不轉為 rejection:Node.js 預設仍結束行程,由使用端自行攔下;(3)其後之步驟照常:重連、訂閱與取得名單、各呼叫之落定;(4)回呼內可呼叫 `close()`,故呼叫回呼之後仍須判 `closed` 才往下做,各站點之判定處見下表.why:直接呼叫者,`open` 拋錯即不取得名單,`close`、`reconn` 拋錯即不再重連,建構之 Promise 與其後之呼叫永不落定;於瀏覽器或自行處理 `uncaughtException` 之行程,看似仍在執行而已停住.

| 回呼 | 站點 | 其後之步驟 | 回呼內已 `close()` 者停於 |
|---|---|---|---|
| `open` | `connect` 事件 | 訂閱、取得名單 | 訂閱即失敗,由 `notify` 之 `closed` 略過 |
| `close` | `onOffline` | `reconn()` | `reconn` 首行之 `closed` |
| `error` | 取得名單之 `.catch`(經 `notifyNoFuncs`) | 無 | — |
| `error` | `error` 事件(經 `notifyError`) | 下層之連線結束處理 | `notify` 與 `reconn` 之 `closed` |
| `reconn` | 重連計時器 | `core()` | `core` 首行之 `closed` |

- 盤點:Grep `callUser\(` 於 Client 2 行(定義、`notify` 內);Grep `notify\(` 6 行(定義 1、站點 5);Grep `fOpen|fClose|fError|fReconn` 之程式碼區,除讀取之 4 行與 `notifyNoFuncs` 內判定 `fError === null` 之 1 行外皆為 `notify` 之引數,不得有 `fOpen(` 之類直接呼叫.
- 判準:已套(5/5).
- 測試:`api-callback`(子行程 `test/tools/callbackChild.mjs`:五個站點各以拋錯、關閉、關閉後拋錯執行,核對回呼之次序、連線數、其後之呼叫與浮現之例外)、`api-client`(未給 `opt.error` 者、`opt.error` 收到之引數).

### R35 `getFuncs` 為保留名稱

- 規則:使用者端以 `getFuncs` 取得函數名單.`opt.funcs` 內有同名之函數者不列入名單(不傳給 `filterFuncs`,亦不可呼叫),啟動時經 `diag` 輸出恰一次固定提示(`reason` 為 `'reservedName'`,時機與形式同未設驗證之提示,R15(4)),不拒絕啟動,其餘函數照常.
- 盤點:Grep `getFuncs` 於 `src/` 之程式碼區 5 處(使用者端取得名單 1;伺服器端判定有無、去除、提示、回覆名單各 1).
- 判準:已套.
- 測試:`api-transfer`.

### R36 連線永久終止時,建構之 Promise 須落定

- 規則(四套件同一段):連線已永久終止(不會再自動重連)而名單尚未取得者,建構之 Promise 以 `code` 為 `W_COMOR_DISCONNECTED` 之 Error reject,訊息為固定詞彙,不含網址與 token;已取得名單者不受影響;已呼叫 `close` 者(含於 `opt.close`、`opt.error` 內呼叫者)維持不落定;`opt.close`、`opt.error` 之通知次數與先後不因此改變.名單被拒而連線仍在或仍會重連者不屬之:維持其通知與其後之重試,Promise 不落定(伺服器端可能稍後才可用,改為 reject 會使原可自行恢復者失敗).
- 本套件之站點:永久終止只發生於連線時被拒絕,有兩種:CONNACK 回非 0 者(驗證不通過、伺服器暫不可用等;mqtt 不再重連),與 `opt.token` 逾 65535 位元組者(R17(7)).兩者皆不發 `offline`,只發 `error` 與其後之 `close`;本套件之重連只由 `offline` 起,而會重連之中斷其 `offline` 必先於本套件所收之 `close`,故以 `close` 事件時未曾 `offline`(`offlined` 為 `false`)判定,不逐一列舉原因.訊息為 `connection is refused and will not reconnect`(與同族之 w-comor-socketio 同字).升 mqtt 時須重核 `offline` 與 `close` 之先後,及 CONNACK 回非 0 者不自行重連.
- 盤點:Grep `offlined|pm\.reject\(` 於 Client 之程式碼區(`offlined` 3 處:宣告、`offline` 設定、`close` 判定;`pm.reject(` 3 處:選項無效、首次建立連線即拋錯、`close` 事件).
- 判準:已套.
- 測試:`api-nofuncs`(五種拒絕 × 未關閉、先關閉、於 `opt.error` 內關閉;重連時才被拒絕者;對照:名單已取得者、連不上而重連者;名單已取得後重連時才被拒絕而不再重連者,其後之呼叫立即以 `W_COMOR_DISCONNECTED` 失敗,關閉後為 `W_COMOR_CLOSED`)、`api-token`、`api-auth`、`api-client`.

### R37 沒有可用之 `opt.error` 而取得名單失敗者之提示

- 規則(四套件同一段):取得函數名單失敗一律經 `notifyNoFuncs(err)` 一處處理:已關閉者不做任何事;沒有可用之 `opt.error`(未給或給了而無效,即 `fError` 為 `null`)者先提示,再通知 `opt.error`.提示以 `rd.warn('error', 'a function to receive why the function list can not be obtained', 'none')` 輸出:只於 `opt.debug` 恰為 `true` 時輸出,每個行程一次(由 `rd.warn` 去除重複),訊息為固定詞彙,不含對端之文字、網址與 token.`opt.error` 給了而無效者,讀取選項時另有一則無效值之提示.未給 `opt.error` 又未開 `opt.debug` 者看不出原因.名單尚未取得時之連線失敗(連不上、握手或連線被拒)亦為取得名單失敗,同經此處;連線與取名單分開之套件(`w-comor-socketio`、`w-comor-mqtt`、`w-comor-websocket`)以同一份 `notifyError(err)` 依 `gotFuncs`(是否已取得過名單)判定:已取得者之重連失敗只通知 `opt.error`,不提示.只有中斷而沒有錯誤者不屬之,不提示.函數名、變數名、鍵與字樣四套件相同,修改須四者同改.
- 盤點:Grep `notifyNoFuncs\(|notifyError\(|gotFuncs|fError === null` 於 Client 之程式碼區(`notifyNoFuncs(` 為定義 1、呼叫 2:名單失敗之 `.catch`、`notifyError` 內;`notifyError(` 為定義 1、呼叫 1:`error` 事件;`gotFuncs` 4 處:宣告、`notifyError` 內判定、首次取得名單處之判定與設定;`fError === null` 1 處).
- 判準:已套.訂閱回覆通道失敗者無從取得名單,屬之.
- 測試:`api-nofuncs`(`debug` 為真、假、未給 × `opt.error` 有效、未給、無效 × 失敗一次、多次;連線失敗之各種原因;名單已取得後之重連失敗、只有中斷者不提示).

### 已知限制(R26～R37)

1. **JSON 之元素數與深度沒有獨立上限**,只由位元組數上限間接限制;「請求大小須有上限」之要求僅部分滿足,待 wsemi 提供計數函數後四套件同改.
2. **連線數不設上限**:單一來源之連線數由部署端(反向代理、防火牆)限制.
3. **CONNECT 與其後之資料裝在同一則 WebSocket 訊息,且合計逾通過驗證前之上限者會被中斷**:`ws` 收完整則訊息才交出,無從於其間停讀.本套件之使用者端待 CONNACK 後才送,不受影響.
4. 瀏覽器端 port 另受 `ws` 單則訊息 100 MiB 之限制(`aedes-server-factory` 不能傳入設定):`opt.maxMessageBytes` 設更大之值於該 port 無效,設較小之值者仍先收完一則 WebSocket 訊息再判定.
5. **遠端函數(`opt.funcs`)之執行不設時限**,由函數自行負責;同步之 `authenticate`、`filterFuncs` 執行中無法中斷,時限對其無效;逾時之非同步者仍跑完,`close()` 不取消其計時器(行程至多再存活 `checkTimeoutMs`).
6. 使用方之檢查函數自己以 `code` 為 `'TIMEOUT'` 之錯誤拒絕者,會被記為逾時,連線時亦以中斷處理(兩者皆為不通過).
7. 首次以外之重連而取得名單失敗者:`opt.error` 收到原因,而既有映射物件不更新,其函數仍綁在前一條連線,呼叫得 `W_COMOR_DISCONNECTED`,至下次重連成功為止.
8. `opt.funLog` 回傳自製之 thenable(非 Promise)而 reject 者,`getDiag` 只處理原生 Promise,不另包裝.
9. 名單失敗與連線失敗之原因只經 `opt.error` 通知;未給 `opt.error` 又未開 `opt.debug` 者看不出原因(R37).

## 三、測試規則

### R25 交給 aedes 之連線須能一次讀出緩衝之全部位元組

- 規則:兩個 port 之連線皆經同一個 `handle(conn, socket, req)`(先 `readAll(conn, isOver)` 再 `aedes.handle`;`isOver` 為通過驗證前之計量,見 R28,讀到空之途中超過即停),不得把連線直接交給 `aedes.handle`.
- why:Node 26 起 `Readable.read()` 與 `read(null)` 每次只回緩衝中第一個區塊,aedes 2.1.0 每次 `'readable'` 只讀一次;封包分成多則 WebSocket 訊息同時到達時,其餘部分留在緩衝而不再觸發讀取,連線停住(Node 端經 `ws://` 者 `connack timeout`).實測瀏覽器端與 TCP 不受影響,仍走同一入口以免日後分歧.
- 盤點:Grep `aedes\.handle`(站點全集 1 處,於 `handle` 內);Grep `readAll\(`(定義 1 處、使用 1 處).
- 測試:`api-splitpacket`(WebSocket 與 TCP 各 3 種段長);修前紅:WebSocket 3 案與 `api-roundtrip` 之 web port 案.
- 移除條件:aedes 改為讀到空之版本,且本規則之測試於移除 `readAll` 後仍綠.

### R20 測試埠:一律取空埠,不寫死

- 規則:(1)測試啟動被測 server 用之埠一律於執行時向作業系統取得:`test/tools/helper.mjs` 之 `startServerFree`(取得並啟動)或 `getFreePorts`(只取得;逐一 `listen(0)` 後才一併關閉,故互不相同),亦可直接給 `port: 0`(晚於 1.1.77,由被測物自己取得,見 R30;實際之埠取自回傳值);`startServer(port, extra)` 須同時給 `port` 與 `extra.portWeb`(不給即拋錯,避免被測物取未確認可用之預設 `port + 10`).(2)「關閉後以同埠再啟動」之案,取得一次後於案內重用.(3)子行程(`test/tools/*Child.mjs`)不自行寫死埠,由父行程取得後以引數或情境參數傳入.(4)需要「埠被占用」之案,占用者須不帶主機位址監聽.(5)用到使用者端之案例於結束時以 `closeClients()` 關閉.
- 緣由:寫死之埠可能被他行程占用.Windows 上只綁 `127.0.0.1` 或 `::1` 之占用者不阻擋不帶主機位址之綁定(2026-12-20 實測),被測 server 啟動成功而客戶端連到占用者,案例以斷言失敗呈現(例:「close 後應拒絕連線」卻連得上),不是啟動錯誤.`listen(0)` 不配發占用中之埠(同日以占用者綁 `127.0.0.1`、`::1`、萬用位址三種各取 20000 次,0 次取到),故取空埠即可避開.
- 刻意保留之固定值(全在 `api-optcheck`,受測對象即埠號之檢查與預設值):無效值清單與 65535、65526(於選項檢查階段即拒絕、不監聽);65525(實際綁定 65525 與 65535,驗「預設 portWeb = port + 10」之上界;綁定失敗時只要不是 portWeb 範圍之拒絕即可);「port 與 portWeb 皆未給」之預設值案實際綁定 8080 與 8090(被他行程占用時以啟動錯誤所指之埠為 8080 或 8090 為準).另 `api-client` 有下列數類,皆不實際連上他人之埠:「未給 `opt.url` 者連預設網址」以替身攔下 `MqttClient.prototype.connect` 後斷言 `localhost:8080`;只供被拒或建立失敗之網址字串(埠 1、8080、8090、99999),與以替身攔下連線之網址檢查案(埠 1);供重連計時與觀察所開啟網址之案者連 `127.0.0.1:1`、`[::1]:1`(無人監聽);以替身 WebSocket 於子行程執行者不連線(埠 1,與未寫埠時之 80、443);主機會被截斷之網址,連線以攔截改導至案內之收取者.`api-token` 以攔截把預設網址之 8080 改指向本案之伺服器.`api-start` 之 65530 於選項檢查階段即拒絕.範例 `srv.mjs` 之固定埠不屬測試.
- 盤點:Grep `localhost:[0-9]|127\.0\.0\.1:[0-9]|[Pp]ort(Web)?['"]?\s*[:=]\s*[0-9]|PORT[A-Z0-9_]*\s*=\s*[0-9]|listen\(\s*[1-9]|occupy\(\s*[0-9]|startServer\(\s*[0-9]` 於 `test/` 之 `*.mjs`,2026-12-24 實跑 37 處、4 檔:`api-optcheck` 3 處(65535、65525、65526)、`api-client` 28 處(網址檢查之輸入,與 `portWeb: 0` 1 處)、`api-start` 5 處(其中 4 處為 `port: 0` 或無效值)、`api-token` 1 處(案名),皆屬上列;預設值之斷言另 Grep `\b80[89]0\b`,15 處、3 檔(`api-client` 5、`api-optcheck` 6、`api-token` 4).判準:已套.

### R21 以事件同步,不以固定延時同步

- 規則:重連、斷線等時序以使用者端回調事件(`open/close/error/reconn`)與 server 之 `onClientChange`/`authenticate` 為同步點(`test/tools/helper.mjs` 之 `createEventLog().wait`);「映射已重綁」「持久化之狀態已改變(如遺囑紀錄已移除)」以可觀察之條件為準(`waitUntil`,判定函數可為 async,以結算之值為準;由 `unit-helper` 釘住;測試檔不自寫輪詢迴圈);重連計時器之取消以 `mock.timers`(虛擬時間 `tick`)與 `clearTimeout` spy 斷言;逾時上限僅為防懸置,使用載入時取得之真實計時器(`helper.mjs` 之 `realSetTimeout`),不受 `mock.timers` 影響.另兩類(2026-12-21 起):(1)「送出不合規位元組後等伺服器處理完」:本端 `halfClose()`(`test/tools/rawMqtt.mjs`,送完已寫入之位元組後送 FIN),以伺服器結束該連線(`closedPm`)為同步點(`api-failsafe` 之 `settle`),不等固定窗口;(2)「確認某事仍未發生」而無事件可等其不發生者:改等一個必然晚於該事件之事件,再斷言前者未發生——`api-optcheck` 之函數清單不採用案:假伺服器於函數清單回覆交付後再發布一則 QoS 1 之標記訊息(不含 `_id` 與 `output`,使用者端略過),以使用者端對它回送之 PUBACK 為同步點(同一連線依序處理,其前之回覆與綁定之微任務必已跑完),讓出一輪事件迴圈後才斷言映射仍未決.PUBACK 於持久化之 `outgoingClearMessageId` 以 `packet.cmd === 'puback'` 判定(aedes 2.1.0 之 `'ack'` 事件不帶被確認之封包,實測為 `undefined`;使用者端之請求以 QoS 2 回送給自己,其確認為 `pubcomp`,故 `puback` 只有該標記).此類案之 `finally` 須關閉使用者端,否則斷言失敗後行程不結束.(3)「某段時間內不發生」本身即為規格、且沒有必然較晚之事件可等者,才准用真實時間窗,窗長寫明依據(2026-12-24 起):離線後不另行連線(窗長逾 mqtt 自身重連間隔之兩期)、關閉後不再重連(窗長逾本套件之重連間隔)、驗證完成前停讀(未停讀者於窗內即被中斷).(4)「於 N 毫秒內結算」本身即為規格者(`api-close` 之 `settleWithin`):時限到時先讓已排入之事件執行完才判定,使整機停頓不被誤判為未結算.
- 盤點:Grep `-i` `setTimeout|setInterval|\bsleep\b|\bdelay\b|timers/promises|Atomics\.wait` 於 `test/`(`*.mjs`),2026-12-24 實跑 30 處、10 檔,皆為已套,刻意不套 0 處.①依規則 (3) 之時間窗 4 處:`test/api-heal.test.mjs` 1(`quiet`)、`test/tools/callbackChild.mjs` 1(`quiet`)、`test/api-size.test.mjs` 1、`test/api-token.test.mjs` 1(另 4 處為計時器之觀察與還原);②被測函數自己之耗時 1 處:`test/api-access.test.mjs`(檢查函數於時限內完成);③計時器之觀察與還原:`test/api-client.test.mjs` 3 處(`watchTimers`)、`test/tools/kit.mjs` 4 處(`withMockTimers`,含註解 1);④餘同 2026-12-21:`test/api-clientclose.test.mjs` 9 處(載入時原函數 `origSetTimeout` 1、還原 1、`mock.timers.enable` 1、`mock.method(globalThis, 'setTimeout')` 1,其餘 5 處為註解;虛擬時間,無真實等待);`test/tools/helper.mjs` 4 處(載入時取得之 `realSetTimeout` 宣告 1;防懸置上限 2:`createEventLog().wait`、`withTimeout`;`waitUntil` 之輪詢間隔 1,只影響偵測延遲,斷言不依其值);`test/tools/rawMqtt.mjs` 1 處(`waitFor` 之防懸置上限).不計:`setImmediate`(讓出一輪事件迴圈,非時間;`api-clientclose`、`api-disconnect`、`api-optcheck`、`failChild.mjs`).命中數與上列不符時是盤點式或站點有變,須先查明.
- 判準:已套(逐處見盤點);刻意不套 0 處.
- 鑑別力(2026-12-21,改寫後各處之等待,詳見 `sgud/exp/experience.md` 同日條):移除被等待之事件來源(`settle` 不送 FIN、不發布標記、遺囑紀錄不移除)皆轉紅(逾時或 `waitUntil` 逾時);事件來源延遲 1 秒(伺服器 1 秒後才處理連線、標記 1 秒後才發布、遺囑 1 秒後才刪除)仍綠;使用者端改為採用非陣列之函數清單(`bindFuncs` 去掉 `isarr`)則新舊寫法皆紅.

### R22 `node:test` 之 `mock` 須明確還原計時器

- 規則:`mock.timers.enable`/`mock.method(globalThis, 'setTimeout')` 在 Node 24 實測於多次「啟用 → `mock.restoreAll()` → `mock.timers.reset()`」後 `globalThis.setTimeout` 不會回到原函數(殘留包裝),會影響同行程之後續測試;故須在 `finally` 內還原並把 `globalThis.setTimeout`/`clearTimeout` 指回載入時之原函數(`api-clientclose.test.mjs` 之 `restoreTimers`/`withMockTimers`;其餘檔用 `test/tools/kit.mjs` 之 `withMockTimers`).
- 盤點:Grep `mock\.` 於 `test/` 之 `*.mjs`,2026-12-24 實跑 17 處、4 檔:`api-clientclose` 11、`api-limits` 2(方法之替身,於 `finally` 還原)、`tools/kit.mjs` 3、`tools/helper.mjs` 1(註解).
- 判準:已套.

### 單檔指令

`npx mocha "test/api-<名>.test.mjs" --no-parallel --timeout 180000`(使用者端皆已可 `close()`,不需 `--exit`;全套 `npm test`).

## 四、變更紀錄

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
