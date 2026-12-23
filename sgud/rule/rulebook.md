# 規則帳本

本檔為套件設計與開發階段之規則帳本(藍圖),為要求程式碼須長成什麼樣,或由規格產出之測試(項目/說明/流程)有哪些,包含軸、單一擁有者、已知限制、破壞性變更紀錄,以及對應是哪些測試檔案或指令等,由agent自行編列、擴充與維護.當前已做到哪些記於`sgud/state/state.md`.過長時依類型拆為`rulebook_<類型>.md`,本檔只留索引.

狀態欄:已套/未套/刻意不套.測試指令一律 `npm test`(mocha `--parallel`);單檔指令見末節.

## 一、broker 啟動與關閉(`src/WComorMqttServer.mjs`)

### R01 broker 以 `Aedes.createBroker` 非同步建立,不用預設匯出

- 規則:`import { Aedes } from 'aedes'`;`aedes = await Aedes.createBroker({...})`;`authenticate` 於建立時給予(不留「監聽已開而驗證函數尚未賦值」之空窗);事件綁定於建立之後、兩個 port 開始監聽之前.aedes 1.x 起預設匯出不可用(2.x 已移除);`package.json` 之 `engines.node` 須 `>=22.19.0`(aedes 2.x 之硬性需求).
- 盤點:Grep `from 'aedes'`(站點全集:`src/WComorMqttServer.mjs` 1 處,須為具名匯入);Grep `Aedes\(` 與 `createBroker`(僅 `Aedes.createBroker(`);Grep `"engines"` 於 `package.json`.
- 判準:已套(1/1;engines 已有).
- 測試:`api-roundtrip`(啟動回傳與往返)、`api-lifecycle`.

### R02 aedes 事件名須為實際存在者

- 規則:server 只綁定 aedes 實際發出之事件:`client`、`clientDisconnect`、`publish`、`subscribe`、`unsubscribe`.`clientDisconnected` 不存在(曾為筆誤,使 `onClientChange` 不在斷線時觸發,`clients` 不縮減).
- 盤點:Grep `aedes\.on\('`(站點全集 5 處);對照 `node_modules/aedes/aedes.js` 之 `emit('...')` 與 `docs/Aedes.md` 之 Event 清單.
- 判準:已套(5/5).
- 測試:`api-roundtrip`「onClientChange 回報使用者端數量減少」、`api-lifecycle`「再啟動並正常服務」.

### R03 `close()` 之流程與冪等,啟動失敗須回收

- 規則:(1)啟動成功後 resolve `{ port, portWeb, close }`;(2)`close()` 先停止兩個 server 接受新連線,再 `aedes.close()` 中斷全部使用者端,再等兩個 server 關閉;(3)重複呼叫回同一個 Promise;(4)任一 port 無法監聽(如 `EADDRINUSE`)時,先關閉已開啟之 server 與 aedes(含其計時器)再 reject,不殘留 port 與計時器;(5)`close()` 之後才完成之函數不回覆(`publish()` 檢查 `aedes.closed`),不輸出 `publish: error`.
- 盤點:Grep `close` 於 `src/WComorMqttServer.mjs`;站點:`close()`、`closeServer()`、`listen()` 之 catch、`publish()` 之 `aedes.closed`.
- 判準:已套.
- 測試:`api-lifecycle` 4 案;`api-disconnect` 第 2 案(關閉後完成不回覆).

### R04 網路輸入不得作為原型鏈上之名稱被查找或執行

- 規則:(1)broker 層:clientId、topic 為與 Object.prototype 同名之字串(`__proto__`、`constructor` 等)時 broker 不崩潰,靠 aedes >= 1.1.3(GHSA-52qw-whmv-87c5);`package.json` 之 aedes 下限須 `>=2.1.0`(另含 GHSA-7rcr-g932-x8pv、GHSA-mc7q-4fqm-xcc7、GHSA-c2x5-2w4r-hm72、GHSA-pxv9-wgpm-p888 之修補);(2)應用層:函數名稱來自網路,只有 `opt.funcs` 之 own key 白名單(`keys(opt.funcs)` 經 `arrHas`)內者可執行,白名單外(含 Object.prototype 同名者)回 `{ err: 'can not find function' }`(固定詞彙,不含函數名稱,見 R16).
- 盤點:Grep `arrHas(funcs`(站點全集 1 處,`execFunction`);`package.json` 之 aedes 範圍.
- 判準:已套.
- 測試:`api-protokeys`(12 個名稱各一案 + 函數名稱案 + 存活案).修前紅:對 aedes 0.51.0 執行同一探測,12/12 於 CONNECT 即 `TypeError: this.clients[client.id].close is not a function`(結果記於 `sgud/exp/experience.md`).

## 二、函數映射、驗證與重連

### R05 函數映射之往返

- 規則:使用者端 resolve 之物件映射 server `opt.funcs`(`.` 分隔之名稱成巢狀);各函數輸入為單一物件、回傳 Promise;每次呼叫以獨立 `_id` 對應其回覆;`opt.filterFuncs(token, funcs)` 過濾之函數不被映射.
- 判準:已套.
- 測試:`api-roundtrip`.

### R06 驗證

- 規則:`opt.authenticate(token)` resolve(true) 通過、resolve(false) 拒絕;拒絕時 CONNACK 回 5,使用者端 `opt.error` 收到 `Connection refused: Not authorized`(code 5),不 `open`、不取得映射;server 不登錄該使用者端.mqtt 5.16 起:CONNACK 被拒一律關 socket 且不自行重連(`reconnectOnConnackError` 未設),不改寫呼叫端 options(2026-12-22 對 5.18.0 之 `build/lib/handlers/connack.js`、`connect/index.js` 重驗成立).`authenticate` 同步拋錯或 reject 亦視為驗證失敗(CONNACK 與每則請求同一判斷),見 R15.
- 判準:已套.
- 測試:`api-auth`.

### R07 使用者端斷線重連

- 規則:連線斷開 → 回調 `close` → 5 秒後回調 `reconn` 並建立新連線 → 成功後回調 `open`,並重新綁定同一映射物件之函數(函數參照更新);重連失敗則續行同循環.使用者端不得讀 CONNACK 後寫回 options(mqtt 5.16 起之行為,5.18.0 重驗成立);逾長之 `token` 不重連,見 R17(7);盤點:Grep `serverProperties|keepalive|connack` 於 `src/WComorMqttClient.mjs`,僅有一處被註解之 `keepalive`.
- 判準:已套.
- 測試:`api-restart` A(立即重啟)、B(停機跨過一次失敗之重連).

### R10 依 token 過濾函數不得影響其他使用者

- 規則:(1)`filterFuncs` 之結果只對該 token 有效,不得指派回 server 共用之 `funcs`(`funcs` 僅於啟動時賦值一次);(2)傳入 `filterFuncs` 者為複本(`funcs.slice()`),其就地修改不影響共用清單;(3)函數呼叫之白名單判斷依該請求 token 之 `getAllowedFuncs(token)` 重算,須同時在 `funcs` 與該 token 之可用清單內;不得僅依先前的 `getFuncs`.
- 盤點:Grep `funcs = ` 於 `src/WComorMqttServer.mjs`(不含 JSDoc 範例,應僅 `let funcs = []` 與其 `keys(...)` 賦值 2 處);Grep `getAllowedFuncs`(站點:定義 1、`execFunction` 1);Grep `arrHas(allowed`.
- 判準:已套.
- 測試:`api-auth`「低權限先連高權限後連」「高權限先連低權限後連」「直接呼叫被過濾之函數」.修前紅:同三案於修補前 3/3 紅(輸出摘要見 `sgud/exp/experience.md` 2026-11-09 經驗 1);變異 SM8(還原原缺陷)、SM9(傳入共用本體)、SM7(不檢查白名單)各自轉紅.

### R11 伺服器端函數之結果與錯誤的傳遞

- 規則:(1)請求為物件且頂層無 `output` 鍵才處理;伺服器自己之回覆以「解析後頂層有 `output` 鍵」辨識(不以序列化字串含 `"output"` 比對);(2)函數 resolve 之值(含 `0`、`false`、`''`、`null`)原樣回傳,`undefined` 轉 `null`;(3)函數 reject/拋錯、`filterFuncs` reject:回覆 `{ output: { err, name?, code? }, reject: true }`,使用者端呼叫以 `Error` reject(`code === 'W_COMOR_REMOTE_ERROR'`,`message` 為訊息,`remoteName`、`remoteCode`),不含 stack;(4)結果無法序列化:回覆 `reject: true` 與 `can not serialize output`,含經 JSON 序列化會被省略者(函數、Symbol、`toJSON` 回傳 `undefined`),因省略後回覆缺 `output` 鍵,會被 `publish` 事件當作請求再處理且使用者端無從結束該次呼叫(`isOmitted`);(5)未知或不允許之函數:仍 resolve `{ err: 'can not find function' }`(固定詞彙,不加 reject 旗標,不含函數名稱);(6)函數 resolve 含 `err` 鍵之資料仍為 resolve;(7)函數(含 `filterFuncs`)拋出或拒絕之值一律以 wsemi `cvErr` 轉為 `{ err, name?, code? }`(四個 w-comor-* 套件同一規則,本套件不另寫轉換):憑證樣式與名稱為 password 等之鍵值先遮蔽、函數回 `[Function]` 不傳原始碼、不含 stack 與 cause、永不拋錯、`err` 恆為非空字串.
- 盤點:Grep `reject` 於兩個 src 檔;站點:server `execFunction` 之 catch(`cvErr`)、`publish()` 之序列化 catch;client `message` 之 `reject` 解析、`execFunction` 之 `r.reject`.Grep `cvErr` 於 Server:匯入 1、呼叫 1;Grep `packErr|maskDiagErr` 於 `src/`:0 處.
- 判準:已套.
- 測試:`api-errreply`(逐類之值,核對連線上原始回覆與使用者端之錯誤)、`api-reject`(11 案);變異 SM1–SM4、CM5、CM6 各自轉紅.

### R12 斷線時之呼叫

- 規則:使用者端 `client.connected` 為 false 時之呼叫立即 reject(`W_COMOR_DISCONNECTED`),不排隊、重連後不補送;已送出而等待回覆時連線 `close`/`offline`,該連線之等待中呼叫以同 code reject;輸入無法序列化 reject `W_COMOR_INVALID_INPUT`.以 `pendings` 記錄 `{ idc, reject }`,依連線代號 `idc` 只處理該連線之呼叫.
- 盤點:Grep `W_COMOR_` 於 `src/WComorMqttClient.mjs`(站點:`execFunction` 內 5 處〔CLOSED、DISCONNECTED×2、REMOTE_ERROR、INVALID_INPUT〕、`failPendings` 呼叫 3 處〔close 事件、offline 事件、`close()`〕、`connect` 內略過重複回報 1 處);Grep `failPendings`.
- 判準:已套.
- 測試:`api-disconnect`(2 案)、`api-reject`(輸入無法序列化);變異 CM1、CM2、CM8 各自轉紅.

### R13 使用者端 `close()`

- 規則:`new WComorMqttClient(opt)` 回傳之 Promise 帶 `close()`;(1)冪等(回同一個 Promise);(2)取消全部重連計時器(`clearTimeout`)並不再排入;(3)等待回覆之呼叫以 `W_COMOR_CLOSED` reject,close 後之呼叫亦同;(4)以強制方式結束全部尚未結束之 mqtt 連線(同時停止 mqtt.js 自身之重連)並等其結束;(5)close 後不再觸發 `open/close/error/reconn` 回調,不重連;(6)連線從未成功者(映射 Promise 未決)close 後 Promise 維持未決,不 reject.
- 盤點:Grep `closed` 於 `src/WComorMqttClient.mjs`(站點:`connect`/`message`/`offline`/`error` 事件、`core`、`reconn`、`execFunction`、`close`);Grep `timers`(定義、`reconn` 加入與刪除、`close` 取消).
- 判準:已套.
- 測試:`api-clientclose`(5 案,重連計時器以 `node:test` 之 `mock.timers` 與對 `setTimeout`/`clearTimeout` 之 spy 驗證被取消,不以延時);變異 CM3、CM4、CM7 各自轉紅.

## 二之一、安全與失效安全(2026-12-15 加入,對應 w-comor-socketio 與 w-comor-hapi 之同類規則)

### R14 通道授權:使用者端只能訂閱字面通道,只能發布到自己訂閱之通道

- 規則:(1)訂閱只准字面通道(`topic|`字首、其後非空、不含`+`與`#`),其餘各主題 SUBACK 回 128 且連線不中斷(`authorizeSubscribe` 回 `(null, null)`);核准者記入該連線自己之集合(`channels`:以 aedes 連線物件為鍵之 `WeakMap`,不以 `client.id` 為鍵,同 id 之後續連線不承接,連線物件回收即清除);(2)發布(含遺囑訊息)只准到該連線核准集合內之通道,其餘 `authorizePublish` 回錯(aedes 實測於此情形中斷該連線);遺囑訊息之 `client` 為 `null` 者一律拒絕;(3)送達前 `authorizeForward` 再以該連線核准集合檢查,涵蓋混合訂閱封包中被拒之主題與 `clean: false` 之殘留訂閱與離線佇列(aedes 2.x 只持久化核准之過濾式,還原時被拒者自持久化移除;本道為縱深,亦擋持久化層內既有之殘留);(4)`clean: false` 由持久化還原之訂閱於 CONNACK 送出前執行,不核准,判準為 `client.connackSent === true`(不用 `client.connected`:`connected` 待離線佇列清空才為 true,其間使用者端實際送出之訂閱封包會被誤拒);(5)`publish` 事件以 `topic.startsWith('topic|')` 判定請求通道,不用 `indexOf`;(6)伺服器自己之回覆經 `aedes.publish`(無 client)發出,不經 `authorizePublish`;(7)取消訂閱(`unsubscribe` 事件)即自該連線之核准集合撤銷該通道,其後對該通道之發布被拒(核准以有效訂閱為依據);(8)保留訊息(`retain: true`)一律拒絕,即使發布到自己核准之通道(本套件之請求與回覆皆不保留,保留訊息會跨連線殘留並送給其後訂閱同一通道者).
- 盤點:Grep `authorizeSubscribe|authorizePublish|authorizeForward` 於 `src/WComorMqttServer.mjs`(站點全集:定義 3、傳入 `Aedes.createBroker` 3);Grep `chPrefix`(定義 1、`isChannel` 1、`publish` 事件 1);Grep `connackSent`(1 處);Grep `channels\.`(`approveChannel`、`revokeChannel` 與 `isApproved` 之 `get`/`set`/`delete`,皆以連線物件為鍵).
- 判準:已套;三道授權各有只有它抓得到之案(見下測試).`authorizePublish` 內之 `isChannel(...)` 與 `isApproved` 互為備援(核准集合內只有字面通道),拿掉前者為等價變異;`publish` 事件之 `startsWith` 改 `indexOf` 於 `authorizePublish` 在位時為等價變異,須與 `authorizePublish` 成對移除才可觀察(`api-authorize` 之「請求內容不被當作請求執行」案).
- 測試:`api-authorize`(TCP 與 WebSocket 各 17 案,共 34):單一非字面主題、帶萬用字元之通道、混合封包、未核准發布、取消訂閱後撤銷核准、遺囑訊息、保留訊息(發布到未核准與到自己核准之通道各一案)、`clean: false` 之還原訂閱與離線佇列、離線佇列清空期間之真訂閱(防誤拒)、同 id 接管、中段含 `topic|` 之主題、端到端之攻擊者與正常使用者.
- 已知限制:通道名稱由使用端隨機產生,任何連線可訂閱它知道名稱之字面通道,故通道之保密性取決於其隨機 id(範圍外:更強之 `genID`).

### R15 遠端輸入與注入函數之結果不得使行程結束

- 規則:(1)`authenticate` 同步拋錯或 reject 視為驗證失敗(CONNACK 與每則請求同一判斷),回傳非 Promise 者 `await` 後以其真假判定;(2)`onClientChange` 拋錯或 reject 經 `report` 回報,傳入之 `clients` 為複本;(3)啟動後 server 之 `'error'`、aedes 之 `error`/`clientError`/`connectionError` 不使行程結束,啟動失敗仍為 reject;(4)`report` 永不拋錯,訊息只含固定詞彙與錯誤之安全摘要(`getDiagBriefErr`,不含錯誤訊息與 stack),交 `opt.funLog`,未給則 `console.warn`;(5)`execFunction` 之 rejection 一律 `.catch`;(6)`src/` 內除啟動成功之兩行 `console.log` 與 `report` 之 `console.warn` 外無 `console` 站點.
- 盤點:Grep `\bconsole\b` 於 `src/`(站點全集:Server 3〔啟動成功 2、`report` 1〕、Client 0;由 `unit-consolesites` 以 `test/tools/scanConsole.mjs` 釘住);Grep `\.on\('error'` 於 Server(`aedes`、`serverNode`、`serverBrowser` 3 處).
- 判準:已套.
- 測試:`api-failsafe`(以子行程跑被測 server,斷言離開碼、`unhandledRejection` 收集與回報內容)、`unit-consolesites`.

### R16 選項檢查與固定詞彙之回覆

- 規則:(1)`opt` 以 `getOptReader` 讀取一次;`opt` 本身未給(`undefined`、`null`)視為未給,各鍵取預設(與 `{}` 同,dspec V4;不另設「opt 必給」之檢查);給了而不可讀或非一般物件者,由嚴格讀取之 `port` 拒絕,以 Promise reject 回應(`invalid opt: must be a readable object`,不同步拋錯);(2)`opt.port` 以 `rd.strictInt('port', 8080, { use: 'port' })` 讀取(預設 8080),`opt.portWeb` 同,未給為 `port + 10`(預設 8090),逾 65535 者拒絕(恰 65535 可用);給了而無效者拒絕,不取預設;(3)`opt.authenticate`、`opt.filterFuncs` 給了而非函數者於建構時拒絕(`undefined`、`null` 視為未給);(4)`opt.funcs` 非物件視為未給,函數清單只含自有且值為函數之鍵(列舉與讀取成員於建構之 try 內,存取器或代理物件拋錯以固定訊息 `invalid opt.funcs: must be a readable object` reject(V19 詞彙));`filterFuncs` 之結果須為陣列,並與函數清單取交集;(5)`func` 須為非空字串且同時為函數清單與該 token 可用者;(6)回覆之錯誤文字為固定詞彙 `can not authenticate token`、`can not find function`、`can not serialize output`,不含 token、函數名稱或原生錯誤文字;使用者函數之錯誤經 wsemi `cvErr`(R11(7)),形狀 `{ err, name, code }` 加 `reject: true`,得不到任何文字者 `err` 為 `'unknown error'`;(7)請求未帶 `func` 以空名稱處理(不被任何函數匹配);(8)`report` 之訊息為 `[<tag>] <what> failed (<錯誤類別>)`,類別取 `getDiagBriefErr(err, { format: 'text' })`(未指定 `format` 時回物件,不可省).
- 盤點:Grep `rd\.|rd\(` 於 Server(站點:`port`、`portWeb`、`authenticate`、`filterFuncs`、`onClientChange`、`funLog`、`funcs` 共 7 處);Grep `err: '` 於 Server(固定詞彙站點);Grep `cvErr`(匯入與呼叫各 1 處,見 R11).
- 判準:已套.
- 測試:`api-optcheck`(伺服器端 22 案,見 R17 之使用者端案另計);`api-failsafe` 之 `onClientChange` 案以逐字比對釘住 `report` 之訊息.

### R17 使用者端之選項讀取與錯誤

- 規則:(1)`opt` 以 `getOptReader` 讀取,每個鍵只讀一次,不寫回呼叫端之 `opt`;(2)輸入先 `o2j` 序列化,失敗以 `W_COMOR_INVALID_INPUT` 與固定詞彙 `can not serialize input` reject,不送出;(3)送出失敗(發布回呼之錯誤、同步拋錯)分別以 `W_COMOR_DISCONNECTED`、`W_COMOR_INVALID_INPUT` 與 `can not send: <函數名稱>` reject,不含原生錯誤文字;(4)伺服器回傳之函數清單須為陣列才採用,非非空字串之元素略過;(5)函數清單只採用本連線 `getFuncs` 呼叫之回覆(經該次呼叫之 `_id` 配對,於其 `.then` 內 `bindFuncs`),一般呼叫之回傳值即使形狀同 `{ sys: 'sys', funcs: [...] }` 亦不改動函數物件;(6)`opt.token` 識別使用者(dspec 之安全相關鍵例外):先於其餘之鍵以 `rd.strict('token', '*', isEncodable, 'a non-empty well-formed string')` 讀取,未給(`undefined`、`null`)取 `'*'`;給了而無效(空字串、非字串、含孤立代理碼元、讀取拋錯;`opt` 給了而非一般物件亦同)以固定訊息(不含傳入之值)reject 建構所回傳之 Promise,不建立連線、不起計時器、不讀其餘之鍵,`close()` 仍可呼叫(故 `pm.close` 掛於任何提早返回之前);其餘各鍵無效者取預設;(7)UTF-8 逾 65535 位元組之 `token` 超過 MQTT 欄位上限(mqtt 5.18.0 不寫出 CONNECT、下一 tick 發 `error`),該連線以 `reconnectPeriod: 0` 建立:`opt.error` 回報一次、不重連、建構之 Promise 不落定(與其他初始化失敗同,不另立通道);恰 65535 位元組照常連線.
- 盤點:Grep `rd\(` 於 Client(`url`、`open`、`close`、`error`、`reconn` 5 處);Grep `rd\.strict` 於 Client(`token` 1 處);Grep `opt\.` 於 Client(讀取站點,不得有賦值);Grep `W_COMOR_` 於 Client.
- 判準:已套.
- 測試:`api-optcheck`(使用者端 8 案)、`api-token`(8 案:預設、合法值原樣使用、無效值與無效 `opt` 之 reject、65535 位元組界線與逾長不重連).
- 主題長度:使用者端訂閱與發布之主題一律為自產之 `'topic|' + genID()`,伺服端回覆發布到同一主題,不受使用端輸入長度影響(Grep `topicUQid` 於兩個 src 檔).

## 二之二、資源上限與協定版本(2026-12-17 加入,aedes 2.x)

### R18 每個連線之訂閱數上限(`opt.maxSubscriptions`)

- 規則:(1)`Aedes.createBroker` 須傳 `maxSubscriptions`(aedes 之 0 為不限,不得傳 0 或不傳;GHSA-7rcr-g932-x8pv:單一 SUBSCRIBE 可含大量過濾式而全部登錄);(2)`opt.maxSubscriptions` 以 `rd.int('maxSubscriptions', 10, { min: 1 }, 'a positive integer')` 讀取,正整數(字串型整數亦可)採用,未給或給了而無效(含 0、負數、非整數)者取預設 10,不取不限(預設拒絕);(3)預設 10 之依據:本套件之使用者端每個連線只訂閱 1 個通道(`topic|<隨機id>`),10 留給自寫使用者端之餘裕且有界;(4)超出上限之行為由 aedes 決定,以測試釘住:超出者 SUBACK 128、連線不中斷、不核准(發布到該通道被拒);已訂閱者重訂不另占名額、UNSUBSCRIBE 釋出名額、被授權拒絕者不累積;同一封包內超出上限之判定早於授權、依封包順序計;(5)aedes 依序處理每個連線之 SUBSCRIBE/UNSUBSCRIBE,故 `authorizeSubscribe` 每條路徑(核准、拒絕、例外)皆須恰回呼一次,不得有不回呼之路徑,否則該連線之後續訂閱與讀取全部停滯;超出上限者不經該函數.
- 盤點:Grep `maxSubscriptions` 於 `src/WComorMqttServer.mjs`(站點:宣告預設 1、`rd.int` 讀取 1、傳入 `Aedes.createBroker` 1,其餘為註解與 JSDoc);讀 `authorizeSubscribe` 本體:`callback(` 恰 1 處,位於 `try/catch` 之後,故所有路徑皆到達.
- 判準:已套.
- 測試:`api-limits`(TCP 與 WebSocket:上限與名額、`authorizeSubscribe` 各路徑後同連線之下一個訂閱仍被處理、被拒之訂閱不寫入持久訂閱;選項讀取).

### R19 只接受 MQTT 3.1 與 3.1.1

- 規則:`preConnect` 只放行 `packet.protocolVersion` 為 3 或 4 者,其餘以 `callback(Error, false)` 拒絕(aedes 中斷連線、不回 CONNACK、不呼叫 `authenticate`,錯誤只經 aedes 之 `connectionError` 事件,本套件未監聽,非 `'error'` 事件故不使行程結束);why:aedes 2.x 另接受 MQTT 5.0,其被拒之發布回 0x87 而不中斷連線,並有工作階段到期、遺囑延遲等機制,R14 之通道授權未以 MQTT 5.0 定義(預設拒絕);開放 MQTT 5.0 須先定義其授權與拒絕語意並補測試.
- 盤點:Grep `preConnect` 於 `src/WComorMqttServer.mjs`(定義 1、傳入 `Aedes.createBroker` 1);Grep `protocolVersion` 於 `src/WComorMqttServer.mjs`(`preConnect` 內 1 處).
- 判準:已套.
- 測試:`api-limits`〈MQTT協定版本〉(TCP 與 WebSocket).

## 二之三、持久化讀取之失敗(2026-12-20 加入)

### R23 保留訊息之讀取失敗須於本套件內接手

- 規則:(1)broker 建立後、兩個 port 開始監聽之前,包裝 `aedes.persistence` 之 `createRetainedStreamCombi` 與 `createRetainedStream`,對回傳之串流掛 `'error'` 監聽器,以 `report('broker', 'retained stream', err)` 回報,不得吞掉;(2)該次訂閱之保留訊息中止送達,訂閱本身照常;不改 `node_modules`.why:aedes 2.1.0 `lib/handlers/subscribe.js` 以 `stream.pipe()` 取用該串流而不監聽來源之 `'error'`,讀取失敗即 `uncaughtException` 使行程結束.現行為記憶體持久化且拒收保留訊息(R14 第 8 項),正常運作下沒有可讀之保留訊息,本條為預防;深層通道名到不了該讀取(aedes 之 `maxTopicLevels` 100 先行拒絕並中斷該連線).
- 盤點:Grep `createRetainedStream` 於 `src/WComorMqttServer.mjs`(站點:包裝迴圈 1 處,兩個方法名);Grep `createRetainedStream` 於 `node_modules/aedes/lib/`(aedes 之呼叫站點,升版時核對,2.1.0 為 `handlers/subscribe.js` 之 `createRetainedStreamCombi` 1 處).
- 判準:已套.
- 測試:`api-retained-error`(T-RET-01 主題匹配器拋錯、T-RET-02 `close()` 後讀取才失敗,皆以子行程斷言離開碼與回報內容;T-RET-03 兩個方法之正常回傳與失敗回報).改動行變異 9/9 被殺.
- 未涵蓋:`delWill` 之拒絕見 R24.

### R24 刪除舊遺囑之拒絕須於本套件內接手

- 規則:broker 建立後、兩個 port 開始監聽之前,包裝 `aedes.persistence.delWill`,接住後以 `report('broker', 'will deletion', err)` 回報(不得吞掉)並回傳 `undefined`;成功時回傳值照原.不改 `node_modules`.why:aedes 2.1.0 `lib/handlers/connect.js` `storeWill` 於每個 CONNECT 以 `delWill(client).finally(...)` 刪舊遺囑而無 `catch`,拒絕即 `unhandledRejection` 使行程結束.記憶體持久化現行不會拒絕,本條為預防.回傳 `undefined` 之依據:aedes 各呼叫處皆不取用 `delWill` 之回傳值(與「無舊遺囑」同).
- 盤點:Grep `delWill` 於 `src/WComorMqttServer.mjs`(站點:包裝 1 處);Grep `delWill\(` 與 `\.finally\(` 於 `node_modules/aedes/`(升版時核對各呼叫是否取用回傳值、是否接 reject;2.1.0 僅 `connect.js` 一處未接).
- 判準:已套.
- 測試:`api-will-error`(T-WILL-01 CONNECT 時拒絕、T-WILL-02 `close()` 後才拒絕,皆以子行程斷言離開碼與回報內容;T-WILL-03 回傳值與回報;T-WILL-04 正常路徑照舊).改動行變異全部被殺(含逾時重跑).
- 已知限制(既有行為,與本條無關):clean session 之連線斷線時 aedes 先移除訂閱(觸發 `unsubscribe`,本套件撤銷核准,R14)才發布遺囑,故其遺囑一律被 `authorizePublish` 拒絕;`clean: false` 之連線 aedes 不發 `unsubscribe` 事件,核准未撤銷,發往其已訂閱通道之遺囑仍會發布.現行為已載於 README 通道授權表與 JSDoc(2026-12-20 裁示不改行為);`clean: false` 是否一併使遺囑不發布待裁示.

## 三、測試規則

### R25 交給 aedes 之連線須能一次讀出緩衝之全部位元組

- 規則:兩個 port 之連線皆經同一個 `handle`(先 `readAll(conn)` 再 `aedes.handle`),不得把連線直接交給 `aedes.handle`.
- why:Node 26 起 `Readable.read()` 與 `read(null)` 每次只回緩衝中第一個區塊,aedes 2.1.0 每次 `'readable'` 只讀一次;封包分成多則 WebSocket 訊息同時到達時,其餘部分留在緩衝而不再觸發讀取,連線停住(Node 端經 `ws://` 者 `connack timeout`).實測瀏覽器端與 TCP 不受影響,仍走同一入口以免日後分歧.
- 盤點:Grep `aedes\.handle`(站點全集 1 處,於 `handle` 內);Grep `readAll\(`(定義 1 處、使用 1 處).
- 測試:`api-splitpacket`(WebSocket 與 TCP 各 3 種段長);修前紅:WebSocket 3 案與 `api-roundtrip` 之 web port 案.
- 移除條件:aedes 改為讀到空之版本,且本規則之測試於移除 `readAll` 後仍綠.

### R20 測試埠:一律取空埠,不寫死

- 規則:(1)測試啟動被測 server 用之埠一律於執行時向作業系統取得:`test/tools/helper.mjs` 之 `startServerFree`(取得並啟動)或 `getFreePorts`(只取得;逐一 `listen(0)` 後才一併關閉,故互不相同);`startServer(port, extra)` 須同時給 `port` 與 `extra.portWeb`(不給即拋錯,避免被測物取未確認可用之預設 `port + 10`).(2)「關閉後以同埠再啟動」之案,取得一次後於案內重用.(3)子行程(`test/tools/*Child.mjs`)不自行寫死埠,由父行程取得後以引數或情境參數傳入.(4)需要「埠被占用」之案,占用者須不帶主機位址監聽.(5)用到使用者端之案例於結束時以 `closeClients()` 關閉.
- 緣由:寫死之埠可能被他行程占用.Windows 上只綁 `127.0.0.1` 或 `::1` 之占用者不阻擋不帶主機位址之綁定(2026-12-20 實測),被測 server 啟動成功而客戶端連到占用者,案例以斷言失敗呈現(例:「close 後應拒絕連線」卻連得上),不是啟動錯誤.`listen(0)` 不配發占用中之埠(同日以占用者綁 `127.0.0.1`、`::1`、萬用位址三種各取 20000 次,0 次取到),故取空埠即可避開.
- 刻意保留之固定值(全在 `api-optcheck`,受測對象即埠號之檢查與預設值):無效值清單與 65535、65526(於選項檢查階段即拒絕、不監聽);65525(實際綁定 65525 與 65535,驗「預設 portWeb = port + 10」之上界;綁定失敗時只要不是 portWeb 範圍之拒絕即可);「port 與 portWeb 皆未給」之預設值案實際綁定 8080 與 8090(被他行程占用時以啟動錯誤所指之埠為 8080 或 8090 為準);`opt.url` 無效案之警告字串含預設 URL `mqtt://localhost:8080`(該客戶端會嘗試連線該埠後即關閉).範例 `srv.mjs` 之固定埠不屬測試.
- 盤點:Grep `localhost:[0-9]|127\.0\.0\.1:[0-9]|[Pp]ort(Web)?['"]?\s*[:=]\s*[0-9]|PORT[A-Z0-9_]*\s*=\s*[0-9]|listen\(\s*[1-9]|occupy\(\s*[0-9]|startServer\(\s*[0-9]` 於 `test/`,命中只能是上列 `api-optcheck` 之 4 處(65535、65525、65526、預設 URL;預設值 8080/8090 之斷言以陣列或 `strictEqual` 寫,不在此樣式內,另 Grep `\b80[89]0\b`).判準:已套.

### R21 以事件同步,不以固定延時同步

- 規則:重連、斷線等時序以使用者端回調事件(`open/close/error/reconn`)與 server 之 `onClientChange`/`authenticate` 為同步點(`test/tools/helper.mjs` 之 `createEventLog().wait`);「映射已重綁」「持久化之狀態已改變(如遺囑紀錄已移除)」以可觀察之條件為準(`waitUntil`,判定函數可為 async,以結算之值為準;由 `unit-helper` 釘住;測試檔不自寫輪詢迴圈);重連計時器之取消以 `mock.timers`(虛擬時間 `tick`)與 `clearTimeout` spy 斷言;逾時上限僅為防懸置,使用載入時取得之真實計時器(`helper.mjs` 之 `realSetTimeout`),不受 `mock.timers` 影響.另兩類(2026-12-21 起):(1)「送出不合規位元組後等伺服器處理完」:本端 `halfClose()`(`test/tools/rawMqtt.mjs`,送完已寫入之位元組後送 FIN),以伺服器結束該連線(`closedPm`)為同步點(`api-failsafe` 之 `settle`),不等固定窗口;(2)「確認某事仍未發生」而無事件可等其不發生者:改等一個必然晚於該事件之事件,再斷言前者未發生——`api-optcheck` 之函數清單不採用案:假伺服器於函數清單回覆交付後再發布一則 QoS 1 之標記訊息(不含 `_id` 與 `output`,使用者端略過),以使用者端對它回送之 PUBACK 為同步點(同一連線依序處理,其前之回覆與綁定之微任務必已跑完),讓出一輪事件迴圈後才斷言映射仍未決.PUBACK 於持久化之 `outgoingClearMessageId` 以 `packet.cmd === 'puback'` 判定(aedes 2.1.0 之 `'ack'` 事件不帶被確認之封包,實測為 `undefined`;使用者端之請求以 QoS 2 回送給自己,其確認為 `pubcomp`,故 `puback` 只有該標記).此類案之 `finally` 須關閉使用者端,否則斷言失敗後行程不結束.
- 盤點:Grep `-i` `setTimeout|setInterval|\bsleep\b|\bdelay\b|timers/promises|Atomics\.wait` 於 `test/`(`*.mjs`),2026-12-21 實跑 14 處、3 檔,皆為已套,刻意不套 0 處:`test/api-clientclose.test.mjs` 9 處(載入時原函數 `origSetTimeout` 1、還原 1、`mock.timers.enable` 1、`mock.method(globalThis, 'setTimeout')` 1,其餘 5 處為註解;虛擬時間,無真實等待);`test/tools/helper.mjs` 4 處(載入時取得之 `realSetTimeout` 宣告 1;防懸置上限 2:`createEventLog().wait`、`withTimeout`;`waitUntil` 之輪詢間隔 1,只影響偵測延遲,斷言不依其值);`test/tools/rawMqtt.mjs` 1 處(`waitFor` 之防懸置上限).`test/*.test.mjs` 除 `api-clientclose` 外應為 0 處(2026-12-21 前之 4 處:`api-failsafe` 兩處 300 毫秒之窗口、`api-optcheck` 一處 1.5 秒之窗口、`api-will-error` 一處 20 毫秒之輪詢,已依上列改寫).不計:`setImmediate`(讓出一輪事件迴圈,非時間;`api-clientclose`、`api-disconnect`、`api-optcheck`、`failChild.mjs`).命中數與上列不符時是盤點式或站點有變,須先查明.
- 判準:已套(逐處見盤點);刻意不套 0 處.
- 鑑別力(2026-12-21,改寫後各處之等待,詳見 `sgud/exp/experience.md` 同日條):移除被等待之事件來源(`settle` 不送 FIN、不發布標記、遺囑紀錄不移除)皆轉紅(逾時或 `waitUntil` 逾時);事件來源延遲 1 秒(伺服器 1 秒後才處理連線、標記 1 秒後才發布、遺囑 1 秒後才刪除)仍綠;使用者端改為採用非陣列之函數清單(`bindFuncs` 去掉 `isarr`)則新舊寫法皆紅.

### R22 `node:test` 之 `mock` 須明確還原計時器

- 規則:`mock.timers.enable`/`mock.method(globalThis, 'setTimeout')` 在 Node 24 實測於多次「啟用 → `mock.restoreAll()` → `mock.timers.reset()`」後 `globalThis.setTimeout` 不會回到原函數(殘留包裝),會影響同行程之後續測試;故須在 `finally` 內還原並把 `globalThis.setTimeout`/`clearTimeout` 指回載入時之原函數(`api-clientclose.test.mjs` 之 `restoreTimers`/`withMockTimers`).
- 盤點:Grep `mock\.` 於 `test/`(站點:`api-clientclose`、`api-disconnect` 之 `console.log` spy 於 `finally` 還原).
- 判準:已套.

### 單檔指令

`npx mocha "test/api-<名>.test.mjs" --no-parallel --timeout 180000`(使用者端皆已可 `close()`,不需 `--exit`;全套 `npm test`).

## 四、變更紀錄

- 2026-12-22:新增 R25(Node 26 上之連線讀取停滯,於本套件內處理);非破壞性.新增 `test/api-splitpacket.test.mjs`,`rawMqtt.mjs` 新增 `sendParts()`.README 瀏覽器範例與 `web.html` 之 `mqtt` 改為 5.18.0.
- 2026-12-22(mqtt `^5.17.0` → `^5.18.0`、wsemi `^1.9.120` → `^1.9.122`):R11、R16 之函數錯誤轉換改用 wsemi `cvErr`(刪除自寫之 `packErr`);R17 新增 `opt.token` 給了而無效即拒(K3 例外)與逾 65535 位元組不重連.破壞性變更見 README〈Upgrade notes: error replies and client token (after 1.1.76)〉.新增 `test/api-errreply.test.mjs`、`test/api-token.test.mjs`.
- 2026-12-21:R21 盤點式改為含 `-i` 與 `setInterval|delay|timers/promises|Atomics.wait`,站點全集 14 處已逐處列出;測試之 4 處固定延時改為事件或條件同步(`api-failsafe` 兩處、`api-optcheck` 一處、`api-will-error` 一處,`rawMqtt.mjs` 新增 `halfClose()`).另補 README 與 JSDoc 兩條說明:正常 DISCONNECT 不發布遺囑(只有異常斷線才發布);`maxSubscriptions` 於同一 SUBSCRIBE 封包內被授權拒絕者仍先占用名額.`src/` 只改 JSDoc 註解,行為不變.
- 2026-12-20:R20 改為「一律取空埠,不寫死」(原:既有檔固定埠、新增檔由作業系統配發);R21 之 `waitUntil` 改為等待判定函數之結算值(原:async 判定之 Promise 恆為真而立即放行),新增 `test/unit-helper.test.mjs`.只改測試,`src/` 行為不變.
- 2026-12-20:新增 R24(`delWill` 之拒絕改以 `report` 回報,原為 `unhandledRejection`;正常斷線之拒絕原靜默,現回報一次);非破壞性.新增 `test/api-will-error.test.mjs`、`test/tools/willChild.mjs`(埠由 `getFreePorts` 取得).
- 2026-12-20:新增 R23(保留訊息之讀取失敗改以 `report` 回報,原為 `uncaughtException`);非破壞性,正常之發布、訂閱與函數呼叫行為不變.新增 `test/api-retained-error.test.mjs`、`test/tools/retainedChild.mjs`(埠由 `getFreePorts` 取得).
- 2026-12-17(aedes `^1.2.0` → `^2.1.0`):R01 之 `engines.node` 改 `>=22.19.0`;R04 之 aedes 下限改 `>=2.1.0`;R14(3) 依 aedes 2.x 之持久化行為改寫;新增 R18(`maxSubscriptions`,預設 10)與 R19(只接受 MQTT 3.1/3.1.1).破壞性變更:Node.js 需求提高;單一連線訂閱逾上限者得 SUBACK 128;其他協定版本之 CONNECT 由回 CONNACK 1 改為直接中斷(README〈Breaking changes〉).
