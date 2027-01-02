# 規則帳本:使用者端

本檔為 `rulebook.md` 之分冊(2026-12-30 起,只搬移),總說明與索引見該檔.內文之「本檔」「上節」「下表」等為拆分前之說法,所引之條號與節依索引找到所在之檔.

以下各條原在 〈二、函數映射、驗證與重連〉、〈二之一、安全與失效安全〉、〈二之四、存取檢查、上限、監聽與使用者端錯誤〉 之下.

### R05 函數映射之往返

- 規則:使用者端 resolve 之物件映射 server `opt.funcs`(`.` 分隔之名稱成巢狀);各函數輸入為單一物件、回傳 Promise;每次呼叫以獨立 `_id` 對應其回覆;`opt.filterFuncs(token, funcs)` 過濾之函數不被映射.名單以對保留名稱 `getFuncs` 之回覆交付,`output` 為 `{ sys: 'sys', funcs: <陣列> }`(R35);自寫伺服器端者須為此形狀,否則使用者端視為取得名單失敗.
- 判準:已套.
- 測試:`api-roundtrip`.

### R07 使用者端斷線重連

- 規則:連線斷開 → 回調 `close` → 5 秒後回調 `reconn` 並建立新連線 → 成功後回調 `open`,並依該次名單重新綁定同一映射物件之函數(函數參照更新;舊名單有而新名單沒有之鍵移除,有無以自有鍵判定,故 `constructor`、`toString` 等與繼承成員同名者亦正確增減);先前取得之函數其間即可呼叫(R42);重連失敗則續行同循環.離線後只由本套件之 5 秒計時器重連,mqtt 自身者須清除:mqtt 於發出 `offline` 之後才設自己之重連計時器(1 秒),故 `offline` 處理內只做 `failPendings`(延後者會先由下一個 `close` 處理以另一訊息落定),其餘(`client.end()`、`closed` 之判斷、`opt.close`、`reconn()`)延後一個微任務(`onOffline`),且須先於 `failPendings` 排入,使 `opt.close` 先於等待回覆之呼叫失敗;同一次斷線之 `opt.close` 與 `opt.error` 先後不保證(對端回非 MQTT 之內容、CONNACK 逾時者為 `opt.error` 先),JSDoc 與 README 須載明;不可改以 `reconnectPeriod: 0` 建立連線(此時 mqtt 不發 `offline`,重連不啟動).升 mqtt 時須重核其 `build/lib/client.js` 之 `_setupReconnect` 次序.使用者端不得讀 CONNACK 後寫回 options(mqtt 5.16 起之行為,5.18.0 重驗成立);逾長之 `token` 不重連,見 R17(7);盤點:Grep `serverProperties|keepalive|connack` 於 `src/WComorMqttClient.mjs`,僅有一處被註解之 `keepalive`;Grep `onOffline` 之程式碼區 2 處(延後呼叫、定義);Grep `client\.on\('offline'` 1 處,其本體只含設定 `offlined`(R36)、延後呼叫與 `failPendings`.
- 判準:已套.
- 測試:`api-restart` A(立即重啟)、B(停機跨過一次失敗之重連);`api-heal`(離線後只重連一次、`opt.close` 內關閉者不再連線、驗證先逾時其後通過者恢復).

### R12 斷線時之呼叫

- 規則:當前連線之 `client.connected` 為 false 時之呼叫立即 reject(`W_COMOR_DISCONNECTED`),不排隊、重連後不補送(已連上而通道尚未訂閱完成者另依 R42 留置);已送出而等待回覆時連線 `close`/`offline`,該連線之等待中呼叫以同 code reject;輸入無法傳輸者(無法序列化,或序列化後消失之函數、Symbol、`toJSON` 回傳 `undefined`)reject `W_COMOR_INVALID_INPUT` 而不送出,`undefined` 與未給者以 `null` 送出;輸入之 `toJSON` 或存取器可於序列化時呼叫 `close()`,故 `execFunction` 於序列化之後、判定序列化是否失敗之前再判一次 `closed`,以 `W_COMOR_CLOSED` reject 而不送出.以 `pendings` 記錄 `{ idc, reject }`,依連線代號 `idc` 只處理該連線之呼叫.
- 盤點:Grep `W_COMOR_` 於 `src/WComorMqttClient.mjs` 之程式碼區 14 行(`genRemoteErr` 1、`execFunction` 內 7〔CLOSED×2、DISCONNECTED×3、INVALID_INPUT×2〕、`failPendings` 呼叫 3〔close 事件、offline 事件、`close()`〕、`connect` 內略過重複回報 1、連線被拒 1〔R36〕、未獲接受即中斷 1〔R47〕);Grep `failPendings\(` 4 處(定義 1、呼叫 3).
- 判準:已套.
- 測試:`api-disconnect`(2 案)、`api-reject`(輸入無法序列化)、`api-transfer`(輸入序列化後消失,函數執行 0 次)、`api-clientclose`(序列化途中關閉);變異 CM1、CM2、CM8 各自轉紅.

### R13 使用者端 `close()`

- 規則:`new WComorMqttClient(opt)` 回傳之 Promise 帶 `close()`;(1)冪等(`genClose`,R03;重複呼叫與於各回呼內重入皆得同一個 Promise);(2)取消全部重連計時器(`clearTimeout`)並不再排入;(3)等待回覆之呼叫以 `W_COMOR_CLOSED` reject,close 後之呼叫亦同;(4)以強制方式結束全部尚未結束之 mqtt 連線(同時停止 mqtt.js 自身之重連)並等其結束;(5)close 後不再觸發 `open/close/error/reconn` 回調,不重連,含關閉前已開始之訂閱與取得名單於關閉後才失敗者,及離線後延後執行之部分(`onOffline`):四個回呼一律經 `notify` 呼叫而由其判 `closed`(R34);首次建立連線即拋錯而停止者亦設 `closed`(R31);(6)連線從未成功者(映射 Promise 未決)close 後 Promise 維持未決,不 reject.
- 盤點:Grep `closed` 於 `src/WComorMqttClient.mjs`(判定或設定之站點:`notify`、`close`、首次建立連線之 catch、`connect` 事件、`execFunction` 2、`takeFuncs`、`message` 事件、`core` 2、`reconn`);Grep `timers`(定義、`reconn` 加入與刪除、`close` 取消).
- 判準:已套.
- 測試:`api-clientclose`(6 案,重連計時器以 `node:test` 之 `mock.timers` 與對 `setTimeout`/`clearTimeout` 之 spy 驗證被取消,不以延時)、`api-client`(`open`、`error` 回呼內關閉)、`api-heal`(`opt.close` 內關閉)、`api-callback`(各回呼內關閉,含關閉後拋錯)、`api-close-reentry`(重入關閉、通知前一刻才關閉者不通知、連線結束後才完成);變異 CM3、CM4、CM7 各自轉紅.

### R17 使用者端之選項讀取與錯誤

- 規則:(1)`opt` 以 `getOptReader` 讀取,每個鍵只讀一次,不寫回呼叫端之 `opt`;(2)輸入以 `packField` 與請求之其他欄位組成字串(與伺服器端之結果同一函數,R11),無法傳輸者以 `W_COMOR_INVALID_INPUT` 與固定詞彙 `can not serialize input` reject,不送出;(3)送出失敗(發布回呼之錯誤、同步拋錯)分別以 `W_COMOR_DISCONNECTED`、`W_COMOR_INVALID_INPUT` 與 `can not send: <函數名稱>` reject,不含原生錯誤文字;(4)伺服器回傳之函數清單須為陣列才採用,非非空字串之元素略過;不是名單者由 `takeFuncs` 拋出帶 `W_COMOR_REMOTE_ERROR` 之錯誤,與該次呼叫本身 reject 者同由 `connect` 之 `.catch` 經 `notifyNoFuncs`(R37)交 `opt.error`,每條連線恰一次(不得於 `takeFuncs` 內直接呼叫,否則成為兩次),連線不中斷、不自行重試、Promise 不落定;(5)函數清單只採用本連線 `getFuncs` 呼叫之回覆(經該次呼叫之 `_id` 配對,於其 `.then` 內 `takeFuncs`),一般呼叫之回傳值即使形狀同 `{ sys: 'sys', funcs: [...] }` 亦不改動函數物件;(6)`opt.token` 識別使用者(dspec 之安全相關鍵例外):先於其餘之鍵以 `rd.strict('token', '*', isEncodable, 'a non-empty well-formed string')` 讀取,未給(`undefined`、`null`)取 `'*'`;給了而無效(空字串、非字串、含孤立代理碼元、讀取拋錯;`opt` 給了而非一般物件亦同)以固定訊息(不含傳入之值)reject 建構所回傳之 Promise,不建立連線、不起計時器、不讀其餘之鍵,`close()` 仍可呼叫(故 `pm.close` 掛於任何提早返回之前);先於 `token` 讀取者只有診斷設定 `opt.debug`(為 `true` 時另讀 `opt.funLog`,並先就未宣告之鍵提示),連線類之回呼不呼叫;`opt.url` 決定 token 送往何處,於其後以同一方式讀取:`rd.strict('url', 'mqtt://localhost:8080', isestr, 'a non-empty string')`,其後再檢查網址之形式(R31(3)),給了而無效者同樣 reject,兩者皆無效時為 `token` 之訊息;送往伺服器端之身分只有 `opt.token`:網址內之使用者名稱與密碼一律不用,交給 `mqtt.connect` 之網址由 `readUrl` 重組而不含兩者(R31;留在網址內時 mqtt 以之取代 `username`,使連線與每則請求以不同身分受驗);等待名單期間斷線者只由 `opt.close` 通知(`.catch` 濾除 `W_COMOR_DISCONNECTED` 與 `W_COMOR_CLOSED`);其餘各鍵無效者取預設;(7)UTF-8 逾 65535 位元組之 `token` 超過 MQTT 欄位上限(mqtt 5.18.0 不寫出 CONNECT、下一 tick 發 `error`),該連線以 `reconnectPeriod: 0` 建立:`opt.error` 回報一次、不重連、建構之 Promise 依 R36 失敗;恰 65535 位元組照常連線.
- 盤點:Grep `rd\(` 於 Client(`open`、`close`、`error`、`reconn` 4 處);Grep `rd\.strict\(` 於 Client(`token`、`url` 2 處);Grep `opt\.` 於 Client(讀取站點,不得有賦值);Grep `W_COMOR_` 於 Client;Grep `mqtt\.connect\(` 於 Client 1 處,其第 1 引數為 `readUrl` 重組之網址.
- 判準:已套.
- 測試:`api-optcheck`(使用者端 8 案)、`api-token`(9 案:預設、合法值原樣使用、網址內之帳密不用、無效值與無效 `opt` 之 reject、65535 位元組界線與逾長不重連)、`api-client`(`opt.url` 與取得名單失敗).
- 主題長度:使用者端訂閱與發布之主題一律為自產之 `'topic|' + genID()`,伺服端回覆發布到同一主題,不受使用端輸入長度影響(Grep `topicUQid` 於兩個 src 檔).

### R31 使用者端之錯誤物件與字串檢核用 wsemi

- 規則:(1)使用者端之錯誤一律以 wsemi `genErr(code, message, extra)` 產生,不自寫;其 `message` 不得為空字串,故遠端錯誤經 `genRemoteErr`,訊息為 `getErrorMessage(<output.err>) || 'unknown error'`(對端之 `err` 可為任何 JSON 值,不得使訊息處理拋錯而令該次與其後之呼叫不落定);`remoteName`、`remoteCode` 只在 `output.name`、`output.code` 不為 `undefined` 時才放;(2)收到之訊息只處理 `_id` 為等待回覆中之呼叫者(`pendings.has(_id)`);帶 `reject: true` 或有 `output` 者為回覆,兩者皆無者以是否帶 `func` 分辨:有者為本端發布於同一通道之請求,不處理,其餘以 `invalid reply` 使該次呼叫失敗而不永遠等待;(3)**檢查之主機與連線之主機須為同一個**:`readUrl` 把網址拆為協定、主機、埠、其餘部分,去頭尾空白後任何一處含空白、控制字元或格式字元(`[\s\p{Cc}\p{Cf}]`,後者如零寬空格)者最先拒絕(對所寫之原字串判定,早於解析;四套件同一寫法),主機以 `new URL()` 解析,`mqtt.connect` 只收由解析後之主機重新組出之網址,不收使用端之原字串;why:mqtt 於 Node.js 與瀏覽器各用一份網址解析,與 `new URL()` 對特殊字元、過長之主機、網址內之帳密所得不同,逐一列舉會被截斷之字元必有遺漏;網址須為〔協定://主機〕(`RE_URL`:協定只收 `mqtt`、`mqtts`、`tcp`、`ssl`、`tls`、`ws`、`wss` 七種而不分大小寫,其後恰兩條斜線且不接斜線或反斜線;主機不含 `%`),解析後之主機只含英數、`-`、`_`、`.` 或為方括號內之 IPv6 位址(`RE_HOST`),總長不逾 253、各段不逾 63,埠為 1 至 65535 或不寫(mqtt 把埠 0 當成未寫),使用者名稱與密碼不取用,惟其內之 `/`、`\`、`?`、`#` 須以百分比編碼(未編碼者即為主機段之結束,依其餘部分判定),不符者於建立連線之前即以固定訊息 `invalid opt.url: can not create a connection`(`ERR_URL`,不含傳入之值)reject;why:漏寫協定之 `localhost:8080`,下層把冒號前當成協定而改連主機 `8080` 並送出 token,不含主機者與 `ws:/主機`、`ws:///主機` 等斜線數不對者則改連 `localhost`(`new URL()` 視後者為含主機,故須另驗形式);協定以列舉判定:所列七種於 Node.js 與 mqtt 之瀏覽器建置檔皆連往所寫之主機(後者一律走 WebSocket),其餘由 mqtt 自行猜測傳輸方式(`http:` 等當成 `mqtt:`,`mqtt+unix:` 連本機 socket),寫錯協定應得到明確之錯誤而不靠猜;主機含其餘字元者拒絕,因為底層套件會把主機截斷(範本字串忘了代入之 `mqtt://${host}:8080` 即屬之);設計上即無主機之網址(`mqtt+unix:` 之 Unix socket、瀏覽器之相對網址)因此不可用;解析前先把協定換成 `http:`,不倚賴執行環境對非標準協定(`mqtt:` 等)之 `hostname`(較舊之瀏覽器得空字串);主機為 IPv6 者,`mqtt.connect` 另給 `transformWsUrl`,由它以帶方括號之主機組出 WebSocket 網址(mqtt 自網址取得者不帶方括號,用以組網址即無法解析),每次重連皆為同一網址;是否給不看協定(瀏覽器建置檔將 `mqtt:` 等亦改走 WebSocket;不經 WebSocket 者 mqtt 不呼叫它),不另給 `hostname`,主機不是 IPv6 者兩者皆不給;首次建立連線物件即同步拋錯者(網址可解析而無法使用)以同一訊息 reject 並停止,不起計時器、不呼叫回呼;其後重連中再遇者維持重連;(4)`isEncodable` 以 `isestr` 加 `chkOrmStr(v, { nul: false }) === null` 判定(函數名帶 Orm,實為通用之字串良構檢核;NUL 可編碼故不檢),不以 `encodeURIComponent` 試拋.
- 盤點:Grep `genErr\(` 於 Client 10 行(`failPendings`、`genRemoteErr`、`execFunction` 7、連線被拒 1〔R36〕),Grep `function genErr` 0 處;Grep `genRemoteErr\(` 3 處(定義、`execFunction`、`takeFuncs`);Grep `new Error\(` 於 Client 2 處(網址之檢查、首次建立連線拋錯),皆用 `ERR_URL`;Grep `readUrl\(` 2 處(定義、使用);Grep `RE_URL` 與 `RE_HOST` 之程式碼區各 2 處(定義、判定);Grep `new URL\(` 1 處;Grep `transformWsUrl` 之程式碼區 2 處(定義、傳入 `mqtt.connect`,後者以主機起首為 `[` 為前提);Grep `encodeURIComponent` 於 `src/` 之程式碼區 0 處(只見於註解).
- 判準:已套.
- 測試:`api-transfer`(兩者皆無之回覆)、`api-client`(對端 `output` 之各種形狀、空白與控制字元於各部分、帳密內之四種字元、不是〔協定://主機〕之形式、協定不在所列七種、主機含不收之字元或過長、埠為 0 或無法解析之網址;所列七種協定連往所寫之主機,且以解析後之形式連線;主機含會被截斷之字元者所寫之埠與其他位址皆收 0 次連線;執行環境不解析非標準協定之主機者;IPv6 主機實際開啟之網址與重連時相同,及實際連上〔本機無 IPv6 迴路者後者以固定理由略過〕;以 mqtt 之瀏覽器建置檔加替身 WebSocket 執行者〔子行程,`test/tools/browserChild.mjs`〕;首次與重連中之拋錯)、`api-token`.

### R32 函數名單逐名綁定:以路徑判斷,結果與名單之次序無關

- 規則(同族四套件同一份 `bindFuncs(funcs, genFunc)`,只用 `lodash-es` 與傳入之 `genFunc`,修改須四者同改):同一名單任意排列,操作物件須相同.(1)名單內不是非空字串者(以 `typeof` 判定,字串之包裝物件亦不取)不取;每個名稱以 `toPath` 剖析成路徑,其後一律看路徑,不看原字串(`a.b` 與 `a["b"]` 為同一處);剖析時拋錯者(名稱過長)不取;(2)以 `sortBy` 依路徑段數、名稱長度、名稱排序:段數使上層名稱(`user`、`["user"]`)先於其下層(`user.group`)而兩者皆可呼叫,後兩鍵使同一處有多種寫法時取用固定者;(3)沿路徑逐段只走自有屬性:沒有者於該處建立,中間段為一般物件(下一段為數字者亦同,不建立陣列,故 `a.0`、`a.2`、`a[0]`、`a.length` 可並存),最後一段為函數;建立時用 `Object.defineProperty`,同名之繼承屬性為唯讀或存取器者仍可建立;(4)下列名稱不提供:路徑已存在者(先到者保留;含與函數本身之屬性同名之 `user.name`、`user.length`)、上一段為函數本身之屬性而無法再往下者(`user.name.x`)、任一段為 `constructor`、`prototype`、`__proto__` 者(於走訪之前以整條路徑判定,不留下空的上層)、路徑只有 `then` 或 `toJSON` 一段者(含 `["then"]`、`["toJSON"]`):操作物件由 Promise 交出,含名為 `then` 之函數者會被當成 Promise,建構永不落定且伺服器端之該函數被自動執行;含名為 `toJSON` 之函數者,以 `JSON.stringify` 處理該物件(如寫入紀錄)即送出一次呼叫(`then.x`、`toJSON.x`、`a.then`、`a.toJSON` 照綁);(5)不提供者一律略過而不拋錯,不呼叫 `opt.error`,其餘照綁,建構之 Promise 照常 resolve;(6)每次連線(含重連)皆以該次之名單重新建立操作物件.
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

### R36 連線永久終止時,建構之 Promise 須落定

- 規則(四套件同一段):連線已永久終止(不會再自動重連)而名單尚未取得者,建構之 Promise 以 `code` 為 `W_COMOR_DISCONNECTED` 之 Error reject,訊息為固定詞彙,不含網址與 token;已取得名單者不受影響;已呼叫 `close` 者(含於 `opt.close`、`opt.error` 內呼叫者)維持不落定;`opt.close`、`opt.error` 之通知次數與先後不因此改變.名單被拒而連線仍在或仍會重連者不屬之:維持其通知與其後之重試,Promise 不落定(伺服器端可能稍後才可用,改為 reject 會使原可自行恢復者失敗).
- 本套件之站點:永久終止只發生於連線時被拒絕,有兩種:CONNACK 回非 0 者(驗證不通過、伺服器暫不可用等;mqtt 不再重連),與 `opt.token` 逾 65535 位元組者(R17(7)).兩者皆不發 `offline`,只發 `error` 與其後之 `close`;本套件之重連只由 `offline` 起,而會重連之中斷其 `offline` 必先於本套件所收之 `close`,故以 `close` 事件時未曾 `offline`(`offlined` 為 `false`)判定,不逐一列舉原因.訊息為 `connection is refused and will not reconnect`(與同族之 w-comor-socketio 同字).升 mqtt 時須重核 `offline` 與 `close` 之先後,及 CONNACK 回非 0 者不自行重連.
- 盤點:Grep `offlined|pm\.reject\(` 於 Client 之程式碼區(`offlined` 3 處:宣告、`offline` 設定、`close` 判定;`pm.reject(` 3 處:選項無效、首次建立連線即拋錯、`close` 事件).
- 判準:已套.
- 測試:`api-nofuncs`(五種拒絕 × 未關閉、先關閉、於 `opt.error` 內關閉;重連時才被拒絕者;對照:名單已取得者、連不上而重連者;名單已取得後重連時才被拒絕而不再重連者,其後之呼叫立即以 `W_COMOR_DISCONNECTED` 失敗,關閉後為 `W_COMOR_CLOSED`)、`api-token`、`api-auth`、`api-client`.

### R37 沒有可用之 `opt.error` 而取得名單失敗者之提示

- 規則(四套件同一段):取得函數名單失敗一律經 `notifyNoFuncs(err)` 一處處理:已關閉者不做任何事;沒有可用之 `opt.error`(未給或給了而無效,即 `fError` 為 `null`)者先提示,再通知 `opt.error`.提示以 `rd.warn('error', 'a function to receive why the function list can not be obtained', 'none')` 輸出:只於 `opt.debug` 恰為 `true` 時輸出,每個行程一次(由 `rd.warn` 去除重複),訊息為固定詞彙,不含對端之文字、網址與 token.`opt.error` 給了而無效者,讀取選項時另有一則無效值之提示.未給 `opt.error` 又未開 `opt.debug` 者看不出原因.名單尚未取得時之連線失敗(連不上、握手或連線被拒)亦為取得名單失敗,同經此處;連線與取名單分開之套件(`w-comor-socketio`、`w-comor-mqtt`、`w-comor-websocket`)以同一份 `notifyError(err)` 依 `gotFuncs`(是否已取得過名單)判定:已取得者之重連失敗只通知 `opt.error`,不提示.只有中斷而沒有錯誤者不屬之,不提示(未獲接受即中斷者另依 R47 視為連線失敗).函數名、變數名、鍵與字樣四套件相同,修改須四者同改.
- 盤點:Grep `notifyNoFuncs\(|notifyError\(|gotFuncs|fError === null` 於 Client 之程式碼區(`notifyNoFuncs(` 為定義 1、呼叫 2:名單失敗之 `.catch`、`notifyError` 內;`notifyError(` 為定義 1、呼叫 2:`error` 事件、未獲接受即中斷〔R47〕;`gotFuncs` 4 處:宣告、`notifyError` 內判定、首次取得名單處之判定與設定;`fError === null` 1 處).
- 判準:已套.訂閱回覆通道失敗者無從取得名單,屬之.
- 測試:`api-nofuncs`(`debug` 為真、假、未給 × `opt.error` 有效、未給、無效 × 失敗一次、多次;連線失敗之各種原因;名單已取得後之重連失敗、只有中斷者不提示).

### R42 操作物件之函數恆經當前之連線送出

- 規則:`bindFuncs` 所用之 `genFunc(func)` 於呼叫當下取用 `execNow`(每次建立連線物件後即指向該連線之 `execFunction`),不綁定取得名單時之連線:重連後先前取得之函數(含已另存之參照)立即可用,於 `opt.open` 內呼叫亦成功,不待重新取得名單;該次取得名單失敗者亦同,能否執行由伺服器端判定(同 `w-comor-socketio`、`w-comor-websocket`;`w-comor-hapi` 之使用者端沒有 `opt.open`).已連上而通道尚未訂閱完成(`canSend` 為 `null`)之呼叫存入 `waits`,訂閱成功後依發出次序送出、各恰一次;訂閱不成者以 `W_COMOR_DISCONNECTED` 失敗而不送出,其間斷線或 `close()` 者依 R12 失敗而不送出:`send()` 送出前先判該呼叫是否仍在等待(`pendings.has(_id)`),訂閱成功之通知送達後、送出前已失敗者亦不送出.why:伺服器端只收發布到已核准通道之訊息,先送者會使連線被中斷(R14(2)).
- 盤點:Grep `execNow` 於 Client 之程式碼區 3 處(宣告、`genFunc`、`NewConn`);Grep `settleChannel\(` 3 處(定義、訂閱成功、訂閱失敗);Grep `waits` 4 處(宣告、逐一處理、清空、存入).
- 判準:已套.
- 測試:`api-rebind`(TCP 與 WebSocket 各 T-REB-01～05,T-REB-06).

### R43 交給使用端之錯誤不含憑證,非 ASCII 之網址兩種環境相同

- 規則:(1)`opt.error` 與各呼叫收到之錯誤不含 token 與網址所帶之憑證(查詢參數等),其訊息或代碼仍可辨識原因;mqtt 之連線錯誤本身只含主機與埠.經 WebSocket 而握手被拒者沒有 `code`,mqtt 不交出錯誤,由本套件以固定訊息通知(R47);(2)網址之路徑與查詢含非 ASCII 文字者,Node.js 與瀏覽器送出者相同(以 UTF-8 百分比編碼,`#` 之後不送出),由 `ws` 為之,本套件不另編碼.
- 盤點:Grep `notify\(fError|notifyError\(` 於 Client,交出者須為本套件所產生者(固定詞彙)或 mqtt 之錯誤;Grep `encodeURI` 於 `src/` 之程式碼區 0 處.
- 判準:已套.
- 測試:`api-client-error`(以 `leaks` 走訪錯誤之各層屬性,含不可列舉者)、`api-client` T23.

### R47 未獲接受即中斷之連線須通知 `opt.error`

- 規則(用語同 `w-comor-websocket`):連線離線時,該次連線未曾連上(`connect` 事件)亦未收到 mqtt 之錯誤者,為未獲接受即中斷(WebSocket 握手被反向代理拒絕、對端接受 TCP 連線後隨即關閉、伺服器端未回應即中斷〔含驗證逾時〕);於每一段連不上之期間以 `code` 為 `W_COMOR_DISCONNECTED`、訊息為 `connection is closed before it is accepted, will reconnect` 之 `Error` 經 `notifyError` 通知一次,先於該次之 `opt.close`,其後照常重連;連上後重新起算.已有其他通知者(連線被拒、驗證不通過)不另通知;連上後才中斷者不通知.why:mqtt 只交出帶 `code` 之串流錯誤,此類中斷只有 `close`.
- 盤點:Grep `\bunaccepted\b` 於 Client 之程式碼區 4 處(宣告、連上時重設、判定、設定);Grep `\banswered\b` 4 處(宣告、連上、判定、收到錯誤).升 mqtt 時重核 `build/lib/client.js` 之 `streamErrorHandler`.
- 判準:已套.
- 測試:`api-client-error`(T-ERR-03～07)、`api-heal`(驗證逾時).
