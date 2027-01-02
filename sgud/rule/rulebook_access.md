# 規則帳本:伺服器端:驗證、授權、函數呼叫與回覆

本檔為 `rulebook.md` 之分冊(2026-12-30 起,只搬移),總說明與索引見該檔.內文之「本檔」「上節」「下表」等為拆分前之說法,所引之條號與節依索引找到所在之檔.

以下各條原在 〈一、broker 啟動與關閉〉、〈二、函數映射、驗證與重連〉、〈二之一、安全與失效安全〉、〈二之四、存取檢查、上限、監聽與使用者端錯誤〉 之下.

### R04 網路輸入不得作為原型鏈上之名稱被查找或執行

- 規則:(1)broker 層:clientId、topic 為與 Object.prototype 同名之字串(`__proto__`、`constructor` 等)時 broker 不崩潰,靠 aedes >= 1.1.3(GHSA-52qw-whmv-87c5);`package.json` 之 aedes 下限見 R38;(2)應用層:函數名稱來自網路,只有 `opt.funcs` 自有且為函數之成員(建立時取一次之 `Map`,以 `fns.has` 判定,R40)可執行,白名單外(含 Object.prototype 同名者)回 `{ err: 'can not find function' }` 並帶 `reject: true`(固定詞彙,不含函數名稱,見 R16、R26).
- 盤點:Grep `fns\.has\(` 於 Server(站點全集 2 處:`getAllowedFuncs` 之交集、`getReply` 之名稱判定);`package.json` 之 aedes 範圍.
- 判準:已套.
- 測試:`api-protokeys`(12 個名稱各一案 + 函數名稱案 + 存活案).修前紅:對 aedes 0.51.0 執行同一探測,12/12 於 CONNECT 即 `TypeError: this.clients[client.id].close is not a function`(結果記於 `sgud/exp/experience_20261222.md`).

### R06 驗證

- 規則:`opt.authenticate(token)` 之結果恰為 `true` 才通過(判定、時限與逾時之處置見 R27);不通過時 CONNACK 回 5(逾時者不回 CONNACK 而中斷連線),使用者端 `opt.error` 收到 `Connection refused: Not authorized`(code 5),不 `open`、不取得映射,其後不再重連,建構之 Promise 依 R36 失敗;server 不登錄該使用者端.mqtt 5.16 起:CONNACK 被拒一律關 socket 且不自行重連(`reconnectOnConnackError` 未設),不改寫呼叫端 options(2026-12-22 對 5.18.0 之 `build/lib/handlers/connack.js`、`connect/index.js` 重驗成立).CONNACK 與每則請求同一判斷.
- 判準:已套.
- 測試:`api-auth`、`api-access`.

### R10 依 token 過濾函數不得影響其他使用者

- 規則:(1)`filterFuncs` 之結果以 lodash 之 `filter` 與 `funcs` 取交集(不呼叫該陣列自身之方法),只對該 token 有效,不得指派回 server 共用之 `funcs`(`funcs` 僅於啟動時賦值一次);(2)傳入 `filterFuncs` 者為複本(`funcs.slice()`),其就地修改不影響共用清單;(3)函數呼叫之白名單判斷依該請求 token 之 `getAllowedFuncs(token)` 重算,須同時在 `funcs` 與該 token 之可用清單內;不得僅依先前的 `getFuncs`;(4)`filterFuncs` 之時限與失敗之處置見 R27.
- 盤點:Grep `\bfuncs = ` 於 `src/WComorMqttServer.mjs`(不含 JSDoc 範例,3 處,皆於啟動時:`let funcs = []`、`keys(...)` 賦值、去除保留名稱〔R35〕);Grep `getAllowedFuncs\(`(站點:定義 1、`getReply` 1);Grep `allowed\.includes\(` 1 處.
- 判準:已套.
- 測試:`api-auth`「低權限先連高權限後連」「高權限先連低權限後連」「直接呼叫被過濾之函數」.修前紅:同三案於修補前 3/3 紅(輸出摘要見 `sgud/exp/experience_20261222.md` 2026-11-09 經驗 1);變異 SM8(還原原缺陷)、SM9(傳入共用本體)、SM7(不檢查白名單)各自轉紅.

### R11 伺服器端函數之結果與錯誤的傳遞

- 規則:(1)請求為物件且頂層無 `output` 鍵才處理;伺服器自己之回覆以「解析後頂層有 `output` 鍵」辨識(不以序列化字串含 `"output"` 比對);(2)函數 resolve 之值(含 `0`、`false`、`''`、`null`)原樣回傳,`undefined` 轉 `null`;(3)函數 reject/拋錯:回覆 `{ output: { err, name?, code? }, reject: true }`,使用者端呼叫以 `Error` reject(`code === 'W_COMOR_REMOTE_ERROR'`,`message` 為訊息,`remoteName`、`remoteCode`),不含 stack;回覆另組新物件,鍵只有 `_id`(取自請求)、`output` 與 `reject`(只在函數沒有正常完成時為 `true`),不以請求物件為底:請求之 `token`、`func`、`input`、`reject` 與其他鍵不出現於回覆;(4)回覆之字串一律由 `packReply(_id, rep)` 產生,結果於其內經 `packField` 只序列化一次(其 `toJSON` 只執行一次),故所判定者即所送出者;結果無法序列化者,回覆 `reject: true` 與 `can not serialize output`,含經 JSON 序列化會消失者(函數、Symbol、`toJSON` 回傳 `undefined`),因消失後回覆缺 `output` 鍵,會被 `publish` 事件當作請求再處理;不得先另行序列化一次再判定(`toJSON` 可依次數或依鍵回傳不同之值);`_id` 本身無法再序列化者(巢狀過深)一律改以不帶 `_id` 之 `can not serialize output` 回覆,不論函數之結果為何,使每則請求皆有回覆(沒有 `_id` 之回覆本來就對不上任何呼叫);(5)未知或不允許之函數與驗證不通過:以固定詞彙加 `reject: true` 回覆,使用者端之呼叫 reject(R26;1.1.77 以前為 resolve `{ err }`);(6)函數 resolve 含 `err` 鍵之資料仍為 resolve;(7)函數拋出或拒絕之值一律以 wsemi `cvErr` 轉為 `{ err, name?, code? }`(四個 w-comor-* 套件同一規則,本套件不另寫轉換):憑證樣式與名稱為 password 等之鍵值先遮蔽、函數回 `[Function]` 不傳原始碼、不含 stack 與 cause、永不拋錯、`err` 恆為非空字串;`filterFuncs` 之例外不外傳,見 R27.
- 盤點:Grep `reject: true` 於 `src/`(站點全集 3 處:`packFail`、`getReply` 之 catch〔`cvErr`〕、`packReply`);Grep `packReply\(|packField\(` 於 `src/` 5 處(定義 2、`packReply` 內 1、`publish()`、使用者端之輸入);Grep `JSON\.stringify\(` 於 `src/` 之程式碼區 4 處(皆於 `src/util/`);client `message` 之 `reject` 解析 1、`execFunction` 之 `r.reject` 1.Grep `cvErr` 於 Server 之程式碼區:匯入 1、呼叫 1;Grep `packErr|maskDiagErr` 於 `src/`:0 處.
- 判準:已套.
- 測試:`api-errreply`(逐類之值,核對連線上原始回覆與使用者端之錯誤)、`api-reject`(11 案)、`api-reply`(回覆之鍵、無法序列化之欄位)、`api-transfer`(序列化次數)、`unit-util`;變異 SM1–SM4、CM5、CM6 各自轉紅.

### R14 通道授權:使用者端只能訂閱字面通道,只能發布到自己訂閱之通道

- 規則:(1)訂閱只准字面通道(`topic|`字首、其後非空、不含`+`與`#`),其餘各主題 SUBACK 回 128 且連線不中斷(`authorizeSubscribe` 回 `(null, null)`);核准者記入該連線自己之集合(`channels`:以 aedes 連線物件為鍵之 `WeakMap`,不以 `client.id` 為鍵,同 id 之後續連線不承接,連線物件回收即清除);(2)發布(含遺囑訊息)只准到該連線核准集合內之通道,其餘 `authorizePublish` 回錯(aedes 實測於此情形中斷該連線);遺囑訊息之 `client` 為 `null` 者一律拒絕(連線時即可判定不可能發布之遺囑先行移除,見 R39);(3)送達前 `authorizeForward` 再以該連線核准集合檢查,涵蓋混合訂閱封包中被拒之主題與 `clean: false` 之殘留訂閱與離線佇列(aedes 2.x 只持久化核准之過濾式,還原時被拒者自持久化移除;本道為縱深,亦擋持久化層內既有之殘留);(4)`clean: false` 由持久化還原之訂閱於 CONNACK 送出前執行,不核准,判準為 `client.connackSent === true`(不用 `client.connected`:`connected` 待離線佇列清空才為 true,其間使用者端實際送出之訂閱封包會被誤拒);(5)`publish` 事件以 `topic.startsWith('topic|')` 判定請求通道,不用 `indexOf`;(6)伺服器自己之回覆經 `aedes.publish`(無 client)發出,不經 `authorizePublish`;(7)取消訂閱(`unsubscribe` 事件)即自該連線之核准集合撤銷該通道,其後對該通道之發布被拒(核准以有效訂閱為依據);(8)保留訊息(`retain: true`)一律拒絕,即使發布到自己核准之通道(本套件之請求與回覆皆不保留,保留訊息會跨連線殘留並送給其後訂閱同一通道者).
- 盤點:Grep `authorizeSubscribe|authorizePublish|authorizeForward` 於 `src/WComorMqttServer.mjs`(站點全集:定義 3、傳入 `Aedes.createBroker` 3);Grep `chPrefix`(定義 1、`isChannel` 1、`publish` 事件 1);Grep `connackSent`(1 處);Grep `channels\.`(`approveChannel`、`revokeChannel` 與 `isApproved` 之 `get`/`set`/`delete`,皆以連線物件為鍵).
- 判準:已套;三道授權各有只有它抓得到之案(見下測試).`authorizePublish` 內之 `isChannel(...)` 與 `isApproved` 互為備援(核准集合內只有字面通道),拿掉前者為等價變異;`publish` 事件之 `startsWith` 改 `indexOf` 於 `authorizePublish` 在位時為等價變異,須與 `authorizePublish` 成對移除才可觀察(`api-authorize` 之「請求內容不被當作請求執行」案).
- 測試:`api-authorize`(TCP 與 WebSocket 各 17 案,共 34):單一非字面主題、帶萬用字元之通道、混合封包、未核准發布、取消訂閱後撤銷核准、遺囑訊息、保留訊息(發布到未核准與到自己核准之通道各一案)、`clean: false` 之還原訂閱與離線佇列、離線佇列清空期間之真訂閱(防誤拒)、同 id 接管、中段含 `topic|` 之主題、端到端之攻擊者與正常使用者.
- 已知限制:通道名稱由使用端隨機產生,任何連線可訂閱它知道名稱之字面通道,故通道之保密性取決於其隨機 id(範圍外:更強之 `genID`).

### R15 遠端輸入與注入函數之結果不得使行程結束

- 規則:(1)`authenticate`、`filterFuncs` 與 `getUserIdByToken` 經 `callCheck` 呼叫,拋錯、reject、逾時皆轉為不通過(R27、R45);(2)`onClientChange` 以 `pm2resolve` 呼叫,拋錯或 reject 經 `report` 回報,傳入之 `clients` 為複本;(3)啟動後 server 之 `'error'`、aedes 之 `error`/`clientError`/`connectionError` 不使行程結束,啟動失敗仍為 reject;(4)提示與回報一律經 wsemi `getDiag` 所建之 `diag`,永不拋錯(`funLog` 之拋錯與回傳之 rejection 皆忽略):`report(reason, what, err)` 交 `opt.funLog('[<tag>] <what> failed', { fn, reason, errType, errCode? }, <遮憑證後之錯誤>)`,未給或非函數則 `console.warn(<標籤>, <第 2 引數>)`,`opt.logDetail` 恰為 `true` 時第 2 引數改為遮憑證後之錯誤;第 1、2 引數不含錯誤訊息與 stack,第 3 引數與 `logDetail` 之輸出含錯誤訊息;`getDiag` 只收已讀出之 `funLog` 與 `logDetail` 兩鍵,不把 `opt` 直接交給它(會讀到繼承鍵);未設 `authenticate` 者於全部選項檢查通過之後、開始監聽之前提示恰一次(`reason` 為 `'noAuthenticate'`,只有 2 引數,不受 `opt.debug` 影響);(5)`execFunction` 之 rejection 一律 `.catch`;(6)`src/` 內除啟動成功之兩行 `console.log` 外無 `console` 站點(`console.warn` 由 wsemi `getDiag` 輸出).
- 盤點:Grep `\bconsole\b` 於 `src/`(站點全集:Server 2〔啟動成功 2〕、Client 0;由 `unit-consolesites` 以 `test/tools/scanConsole.mjs` 釘住);Grep `diag\(` 於 Server 4 處(未設驗證與保留名稱之提示、沒有進度而中斷之警告〔R44〕、`report`);Grep `report\(` 於 Server 18 行(定義 1、站點 17:`authenticate` 3、`filterFuncs` 3、`getUserIdByToken` 2、`onClientChange` 1、`broker` 3、`execFunction` 2、`publish` 2、`server` 1);Grep `\.on\('error'` 於 Server 5 處(`aedes`、`serverNode`、`serverBrowser`、保留訊息之串流〔R23〕、關閉後才到之連線〔R03〕).
- 判準:已套.
- 測試:`api-failsafe`(以子行程跑被測 server,斷言離開碼、`unhandledRejection` 收集與回報內容)、`api-diag`(各站點之三引數與三種出口)、`api-start`(提示)、`unit-consolesites`.

### R16 選項檢查與固定詞彙之回覆

- 規則:(1)`opt` 以 `getOptReader` 讀取一次;`opt` 本身未給(`undefined`、`null`)視為未給,各鍵取預設(與 `{}` 同,dspec V4;不另設「opt 必給」之檢查);給了而不可讀或非一般物件者,由嚴格讀取之 `port` 拒絕,以 Promise reject 回應(`invalid opt: must be a readable object`,不同步拋錯);(2)`opt.port` 以 `rd.strictInt('port', 8080, { use: 'listenPort' }, …)` 讀取(預設 8080,`0` 為由系統配發,見 R30),`opt.portWeb` 同,未給為 `port + 10`(預設 8090;`port` 為 `0` 時亦為 `0`),逾 65535 者拒絕(恰 65535 可用);給了而無效者拒絕,不取預設;(3)`opt.authenticate`、`opt.filterFuncs`、`opt.getUserIdByToken` 給了而非函數者於建構時拒絕(`rd.strictFun`)(`undefined`、`null` 視為未給);(4)`opt.funcs` 以 `isPlainObj` 判定,非一般物件(含類別實例、`Object.create(proto)`)視為未給,模組命名空間與 `Object.create(null)` 照收;函數清單只含自有且值為函數之鍵(列舉與讀取成員於建構之 try 內,讀取 `opt.funcs` 或其成員即拋錯、取其原型即拋錯〔已撤銷之 `Proxy`〕者皆以固定訊息 `invalid opt.funcs: must be a readable object` reject(V19 詞彙):讀不到不等於沒給);`filterFuncs` 之結果須為陣列,並與函數清單取交集(次序與重複者維持);名單與函數本體於建立時取一次(R40);(5)`func` 須為非空字串且同時為函數清單與該 token 可用者;(6)回覆之錯誤文字為固定詞彙 `can not authenticate token`、`can not filter functions`、`can not find function`、`can not identify user`(R45)、`too many elements in message`(R46)、`can not serialize output`,皆帶 `reject: true`(R26),不含 token、函數名稱或原生錯誤文字;使用者函數之錯誤經 wsemi `cvErr`(R11(7)),形狀 `{ err, name, code }` 加 `reject: true`,得不到任何文字者 `err` 為 `'unknown error'`;(7)請求未帶 `func` 以空名稱處理(不被任何函數匹配);無法解析為 JSON 或解析後不是物件之訊息不處理亦不回覆,亦不呼叫 `authenticate`(`j2o` 須以 `returnWithStateAndMsg` 分辨解析失敗與空物件);(8)`report` 之訊息為 `[<tag>] <what> failed`,錯誤類別與代碼在第 2 引數(R15(4));(9)全部鍵名列於 `keysOpt` 並以 `known` 交 `getOptReader`:`opt.debug` 為 `true` 時,未宣告之鍵以固定訊息提示(不拒絕啟動).
- 盤點:Grep `\brd\.|\brd\(` 於 Server 之程式碼區(讀取 `opt` 之 15 行、15 鍵〔`funcs` 為 `rd.strict` 與 `rd(` 兩行〕:`funLog` 與 `logDetail` 同行、`port`、`portWeb`、`host`、`authenticate`、`filterFuncs`、`getUserIdByToken`、`checkTimeoutMs`、`onClientChange`、`maxMessageBytes`、`maxNodes`、`maxSubscriptions`、`stallTimeoutMs`、`funcs`;`debug` 由 `getOptReader` 自讀、`rd.debug` 取用 1 行,合計 16 鍵,與 `keysOpt` 相同;`debug`、`funLog`、`logDetail` 本身無效者取預設而不警告);Grep `packFail\(` 於 Server(固定詞彙站點,見 R26);Grep `cvErr`(匯入與呼叫各 1 處,見 R11).
- 判準:已套.
- 測試:`api-optcheck`(伺服器端案;使用者端案見 R17)、`api-start`(`opt.funcs` 之形狀)、`api-transfer`(讀不到之 `opt.funcs`、啟動後成員改為非函數)、`api-reply`(不是 JSON 物件之訊息);`api-failsafe` 之 `onClientChange` 案以逐字比對釘住 `report` 之訊息.

### R26 失敗只有一種表達:固定訊息之回覆必帶 `reject: true`

- 規則:凡函數沒有正常完成者(驗證不通過、取不到可用函數名單、找不到函數或該 token 不可用、結果無法序列化、函數拋錯或 reject),回覆一律帶 `reject: true`,使用者端之呼叫一律 reject,不得以成功通道回 `{ err }`.伺服器自身之固定訊息,驗證、名單與函數名稱三者一律經 `packFail(<訊息>)` 產生,無法傳輸者由 `packReply` 產生,`output` 與 `reject` 於其內一併設定,不逐處各寫,以免日後新增者漏帶旗標.why:以成功通道回 `{ err }` 時,呼叫端漏看 `r.err` 即把被拒當成成功結果.函數自己 resolve 含 `err` 鍵之資料仍為正常完成.
- 盤點:Grep `packFail\(` 於 Server 6 行(定義 1、站點 5:`can not authenticate token`、`can not filter functions`、`can not find function`、`can not identify user`、`too many elements in message` 各 1);Grep `err: 'can not` 於 `src/` 1 處(`packReply`;不得繞過兩者自組);Grep `reject: true` 於 `src/` 3 處(`packFail`、`packReply`、`cvErr` 之回覆).
- 判準:已套.
- 測試:`api-reply`(各失敗與成功之回覆鍵)、`api-access`、`api-heal`(取得映射後驗證或名單改變者 reject,條件恢復後同一映射物件可用)、`api-client`(名單取得失敗、對端以 `reject` 旗標回覆)、`api-optcheck`、`api-auth`、`api-failsafe`.

### R27 存取檢查:恰為 `true` 才通過,且有時限

- 規則:(1)`authenticate` 之結果(直接回傳或 resolve)恰為 `true` 才通過,不以真假值判定;`filterFuncs` 之結果須為陣列才採用,與函數清單取交集,取不到者該次請求以 `can not filter functions` 回覆而函數一律不執行(含 `getFuncs` 與不存在之函數名稱),其例外文字不外傳;(2)兩者皆經 `callCheck`(`pm2resolve` 加 `pmTimeout`)呼叫,各別以 `opt.checkTimeoutMs`(預設 10000 毫秒)限時,只會 resolve;失敗以 `state !== 'success'` 判定,不以 `=== 'error'`;(3)驗證與逾時之辨識不得因拒絕值本身而拋錯:`isTimeout` 以 `try/catch` 讀 `code`(拒絕值可為已撤銷之 Proxy 或 `code` 為拋錯之存取器),`filterFuncs` 之陣列於讀取元素時拋錯者亦視為失敗;(4)連線時不通過者 CONNACK 5,逾時者不回 CONNACK 而中斷該連線(使用者端收到 CONNACK 5 後不再重連,檢查短暫停頓不得使其永久停擺),驗證結束時連線已被標為中斷者亦同(R33);(5)結果為 `true`、`false` 者不留紀錄,其餘每次以 `report` 一筆,標籤依情形區分(`… failed`、`… (timeout) failed`、`… (result is not a boolean) failed`、`… (result is not an array) failed`),第 3 引數為固定文字者不含使用方之回傳值;(6)每則請求之次序:驗證 → 取得名單 → 判定函數名稱 → 取得執行者(R45) → 執行.
- 盤點:Grep `callCheck\(` 於 Server 4 處(定義、`verify`、`getAllowedFuncs`、`getUserId`〔R45〕);Grep `verify\(` 3 處(定義、每則請求、CONNECT);Grep `fnAuth\(|fnFilter\(|fnUserId\(` 0 處(不得繞過 `callCheck`);Grep `isTimeout\(` 4 處(定義 1、使用 3).
- 判準:已套(CONNECT 與每則請求皆經 `verify`).
- 測試:`api-access`(結果 15 種與拒絕值 4 種 × 直接回傳與 Promise × CONNECT 與請求;永不完成;`checkTimeoutMs` 逐格;`filterFuncs` 之失敗)、`api-heal`(第一次逾時、其後通過).

### R35 `getFuncs` 為保留名稱

- 規則:使用者端以 `getFuncs` 取得函數名單.`opt.funcs` 內有同名之函數者不列入名單(不傳給 `filterFuncs`,亦不可呼叫),啟動時經 `diag` 輸出恰一次固定提示(`reason` 為 `'reservedName'`,時機與形式同未設驗證之提示,R15(4)),不拒絕啟動,其餘函數照常.
- 盤點:Grep `getFuncs` 於 `src/` 之程式碼區 5 處(使用者端取得名單 1;伺服器端判定有無、去除、提示、回覆名單各 1).
- 判準:已套.
- 測試:`api-transfer`.

### R40 函數名單與函數本體於建立時取一次

- 規則(同族四套件同一寫法):`fns` 為 `Map`(名稱 → 函數),由 `opt.funcs` 之自有可列舉成員取其為函數者一次建立,其後之名單(`funcs`)、可呼叫之判定(`fns.has`)與所執行之函數(`fns.get`)皆取自該處:建立後增加、刪除、改寫 `opt.funcs` 之成員者不影響已建立之服務,以存取器給之成員只讀一次.函數以 `Reflect.apply(fns.get(func), optFuncs, args)` 呼叫(`args` 為 `[input]`,給了 `opt.getUserIdByToken` 者為 `[input, { userId }]`,R45),`this` 為所給之 `opt.funcs` 本身(`w-comor-hapi` 為其淺層複本).
- 盤點:Grep `fns\.get\(` 於 Server 1 處;Grep `fns\.has\(` 2 處;Grep `optFuncs\[` 1 處(建立 `fns` 時).
- 判準:已套.
- 測試:`api-funcs`、`api-transfer`.

### R45 函數得知呼叫者(`opt.getUserIdByToken`)

- 規則(四套件同一規則):`(token) => userId`,可同步或非同步.(1)未給(`undefined`、`null`)者函數只收到 `input`(`arguments.length` 為 1);給了而非函數者拒絕建構;(2)於該次呼叫通過 `opt.authenticate`、`opt.filterFuncs` 與函數名稱之判定之後、執行函數之前,以該則請求之 token 執行一次,不快取;`getFuncs` 不執行;(3)結果為非空字串者,函數以 `(input, { userId })` 執行,第 2 引數每次為新物件,不含 token,不受 `input` 內自報之身分影響;(4)其他結果、拋錯、reject、逾 `opt.checkTimeoutMs` 者函數不執行,以固定訊息 `can not identify user` 失敗,並以 `report` 回報一筆(`reason` 為 `'getUserIdByToken'`,標籤之形式同 `filterFuncs`,不含 token);(5)未給 `opt.authenticate` 而給本項者可用,未設驗證之提示照舊.本項只回答「是誰」,能動哪些資料仍由各函數自行判定(README 與 JSDoc 須寫明).
- 盤點:Grep `getUserId\(` 於 Server 之程式碼區 2 處(定義、`getReply`);Grep `fnUserId` 4 處(宣告、讀取、是否給了之判定、`callCheck`).
- 判準:已套.
- 測試:`api-caller`(T-CAL-01～07).
