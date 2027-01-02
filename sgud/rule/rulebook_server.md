# 規則帳本:伺服器端:啟動、關閉、連線、資源上限與監聽

本檔為 `rulebook.md` 之分冊(2026-12-30 起,只搬移),總說明與索引見該檔.內文之「本檔」「上節」「下表」等為拆分前之說法,所引之條號與節依索引找到所在之檔.

以下各條原在 〈一、broker 啟動與關閉〉、〈二之二、資源上限與協定版本〉、〈二之三、持久化讀取之失敗〉、〈二之四、存取檢查、上限、監聽與使用者端錯誤〉、〈三、測試規則〉 之下.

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
| 待送之資料逾 `opt.stallTimeoutMs` 沒有進度(R44) | 先收到不合規之框者否 | `cutConn` |
| aedes:封包過大、協定錯誤、協定版本不符、首個封包非 CONNECT、未授權之發布、DISCONNECT | 是:解析到封包時 `conn` 尚未標為已中斷;若其後才解析到緩衝內所餘之封包,以錯誤結束者仍發出上列兩事件而由 `cutClient` 中斷,DISCONNECT 則同下段由 `ws` 結束 | 不另處理 |

- 不屬上表者:對端送出 WebSocket 關閉框或不合規之框後,由 `ws` 自己等對端關閉,至多 30 秒即結束;此非本套件之中斷決定,不改(等待期間 `close()` 與上表各站點仍立即中斷,驗證前之收取量仍計).
- 盤點:Grep `cutConn\(` 之程式碼區 6 處(定義、`isOver`、`cutClient`、關閉後才到者、R44 之中斷、`close()`);Grep `cutClient` 之程式碼區 4 處(定義、`clientDisconnect`、`connectionError`、驗證結束時);Grep `\.destroy\(` 2 處(皆於 `cutConn` 內),其餘不得直接呼叫;Grep `client\.conn\.destroyed` 1 處(驗證結束時).
- 判準:已套.
- 測試:`api-close`(`close()` 於驗證前與驗證後各一、broker 自行結束之三種情形、CONNECT 與不合規之框於同一次寫入送達而其後驗證逾時、不通過、通過)、`api-size`(先送不合規之框再送逾上限之資料)、`api-failsafe`(`connectionError` 之 `client` 無值時不結束行程).

### R18 每個連線之訂閱數上限(`opt.maxSubscriptions`)

- 規則:(1)`Aedes.createBroker` 須傳 `maxSubscriptions`(aedes 之 0 為不限,不得傳 0 或不傳;GHSA-7rcr-g932-x8pv:單一 SUBSCRIBE 可含大量過濾式而全部登錄);(2)`opt.maxSubscriptions` 以 `rd.int('maxSubscriptions', 10, { min: 1 }, 'a positive integer')` 讀取,正整數(字串型整數亦可)採用,未給或給了而無效(含 0、負數、非整數)者取預設 10,不取不限(預設拒絕);(3)預設 10 之依據:本套件之使用者端每個連線只訂閱 1 個通道(`topic|<隨機id>`),10 留給自寫使用者端之餘裕且有界;(4)超出上限之行為由 aedes 決定,以測試釘住:超出者 SUBACK 128、連線不中斷、不核准(發布到該通道被拒);已訂閱者重訂不另占名額、UNSUBSCRIBE 釋出名額、被授權拒絕者不累積;同一封包內超出上限之判定早於授權、依封包順序計;(5)aedes 依序處理每個連線之 SUBSCRIBE/UNSUBSCRIBE,故 `authorizeSubscribe` 每條路徑(核准、拒絕、例外)皆須恰回呼一次,不得有不回呼之路徑,否則該連線之後續訂閱與讀取全部停滯;超出上限者不經該函數.
- 盤點:Grep `maxSubscriptions` 於 `src/WComorMqttServer.mjs`(站點:`keysOpt` 1、宣告預設 1、`rd.int` 讀取 1、傳入 `Aedes.createBroker` 1,其餘為註解與 JSDoc);讀 `authorizeSubscribe` 本體:`callback(` 恰 1 處,位於 `try/catch` 之後,故所有路徑皆到達.
- 判準:已套.
- 測試:`api-limits`(TCP 與 WebSocket:上限與名額、`authorizeSubscribe` 各路徑後同連線之下一個訂閱仍被處理、被拒之訂閱不寫入持久訂閱;選項讀取).

### R19 只接受 MQTT 3.1 與 3.1.1

- 規則:`preConnect` 只接受 `packet.protocolVersion` 為 3 或 4 者,其餘把該值改為 aedes 不支援之 6 再放行,由 aedes 回 CONNACK 1(不支援之協定版本)後中斷連線,不呼叫 `authenticate`、不登記連線、不觸發 `onClientChange`(各版本皆先使該連線停讀,見 R28(3));不以 `callback(Error, false)` 拒絕:aedes 對此不回 CONNACK,使用者端看不出原因.改寫該值之依據為 aedes 於 `preConnect` 之後才檢查協定版本,升版時須重核;why:aedes 2.x 另接受 MQTT 5.0,其被拒之發布回 0x87 而不中斷連線,並有工作階段到期、遺囑延遲等機制,R14 之通道授權未以 MQTT 5.0 定義(預設拒絕);開放 MQTT 5.0 須先定義其授權與拒絕語意並補測試.
- 盤點:Grep `preConnect` 於 `src/WComorMqttServer.mjs`(定義 1、傳入 `Aedes.createBroker` 1);Grep `protocolVersion` 於 `src/WComorMqttServer.mjs`(`preConnect` 內 2 行:判定、改寫).
- 判準:已套.
- 測試:`api-limits`〈MQTT協定版本〉、`api-connect` T-CONN-05(皆為 TCP 與 WebSocket).

### R23 保留訊息之讀取失敗須於本套件內接手

- 規則:(1)broker 建立後、兩個 port 開始監聽之前,包裝 `aedes.persistence` 之 `createRetainedStreamCombi` 與 `createRetainedStream`,對回傳之串流掛 `'error'` 監聽器,以 `report('broker', 'retained stream', err)` 回報(標籤 `retained stream failed`,錯誤本身在第 3 引數,見 R15(4)),不得吞掉;(2)該次訂閱之保留訊息中止送達,訂閱本身照常;不改 `node_modules`.why:aedes 2.2.1 `lib/handlers/subscribe.js` 以 `stream.pipe()` 取用該串流而不監聽來源之 `'error'`,讀取失敗即 `uncaughtException` 使行程結束.現行為記憶體持久化且拒收保留訊息(R14 第 8 項),正常運作下沒有可讀之保留訊息,本條為預防;深層通道名到不了該讀取(aedes 之 `maxTopicLevels` 100 先行拒絕並中斷該連線).
- 盤點:Grep `createRetainedStream` 於 `src/WComorMqttServer.mjs`(站點:包裝迴圈 1 處,兩個方法名);Grep `createRetainedStream` 於 `node_modules/aedes/lib/`(aedes 之呼叫站點,升版時核對,2.2.1 為 `handlers/subscribe.js` 之 `createRetainedStreamCombi` 1 處).
- 判準:已套.
- 測試:`api-retained-error`(T-RET-01 主題匹配器拋錯、T-RET-02 `close()` 後讀取才失敗,皆以子行程斷言離開碼與回報內容;T-RET-03 兩個方法之正常回傳與失敗回報).改動行變異 9/9 被殺.
- 未涵蓋:`delWill` 之拒絕見 R24.

### R24 刪除舊遺囑之拒絕須於本套件內接手

- 規則:broker 建立後、兩個 port 開始監聽之前,包裝 `aedes.persistence.delWill`,接住後以 `report('broker', 'will deletion', err)` 回報(標籤 `will deletion failed`,錯誤本身在第 3 引數,見 R15(4);不得吞掉)並回傳 `undefined`;成功時回傳值照原.不改 `node_modules`.why:aedes 2.2.1 `lib/handlers/connect.js` `storeWill` 於每個 CONNECT 以 `delWill(client).finally(...)` 刪舊遺囑而無 `catch`,拒絕即 `unhandledRejection` 使行程結束.記憶體持久化現行不會拒絕,本條為預防.回傳 `undefined` 之依據:aedes 各呼叫處皆不取用 `delWill` 之回傳值(與「無舊遺囑」同).
- 盤點:Grep `delWill` 於 `src/WComorMqttServer.mjs`(站點:包裝 1 處);Grep `delWill\(` 與 `\.finally\(` 於 `node_modules/aedes/`(升版時核對各呼叫是否取用回傳值、是否接 reject;2.2.1 僅 `connect.js` 一處未接).
- 判準:已套.
- 測試:`api-will-error`(T-WILL-01 CONNECT 時拒絕、T-WILL-02 `close()` 後才拒絕,皆以子行程斷言離開碼與回報內容;T-WILL-03 回傳值與回報;T-WILL-04 正常路徑照舊).改動行變異全部被殺(含逾時重跑).
- 已知限制(既有行為,與本條無關):clean session 之連線斷線時 aedes 先移除訂閱(觸發 `unsubscribe`,本套件撤銷核准,R14)才發布遺囑,故其遺囑一律被 `authorizePublish` 拒絕;`clean: false` 之連線 aedes 不發 `unsubscribe` 事件,核准未撤銷,發往其已訂閱通道之遺囑仍會發布.現行為已載於 README 通道授權表與 JSDoc(2026-12-20 裁示不改行為);`clean: false` 是否一併使遺囑不發布待裁示.

### R28 大小上限:單一封包與通過驗證前之收取量

- 規則:(1)`opt.maxMessageBytes`(預設 104857600,範圍 1～2147483647,無效取預設,不取不限)傳入 `Aedes.createBroker` 之 `maximumPacketSize`,以封包之線上大小(固定標頭加其後全部)計,恰等於者照收,超過者中斷該連線而函數不執行;對帶 token 之連線封包同樣生效;伺服器之回覆不受限;(2)通過驗證前,每條連線至多收取 `PRE_AUTH_BYTES_MAX`(524288)位元組且至多分 `PRE_AUTH_READS_MAX`(4096)次取得,超過即中斷(含底層,R33;先送出不合規之 WebSocket 框者亦同),不回任何封包、不呼叫 `authenticate`;兩者為固定常數,不設選項;依據為五個欄位皆達 65535 位元組之 CONNECT 共 327,699 位元組,平均每段不少於 81 位元組者皆裝得下;分段更碎,或經 WebSocket 拆成極小訊息者會因次數而中斷;(3)只計 CONNECT 本身:`preConnect` 一開始即停讀(MQTT 允許不等 CONNACK 即接著送訊息),通過驗證時解除並續讀,故 CONNACK 前送達之封包於其後依序執行(aedes 對該等封包另有則數上限,見 R39);Node 端以 `client.pause()` 停讀、由 aedes 續讀,於 `conn.read` 之包裝內計量;瀏覽器端須於底層 TCP socket 計量與停讀(`ws` 收完整則訊息才交出),停讀期間 `ws` 自身對該 socket 之 `pause`、`resume` 只記下最後之意願,續讀時依該意願決定(`holdSocket`),兩者互不蓋掉.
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

### R25 交給 aedes 之連線須能一次讀出緩衝之全部位元組

- 規則:緩衝內之各區塊由 aedes(2.2.0 起)自行讀到空,本套件不另合併;兩個 port 之連線皆經同一個 `handle(conn, socket, req)`,先掛上通過驗證前之逐塊計量(`guardPreAuth`,R28)與進度檢查(R44)再 `aedes.handle`,不得把連線直接交給 `aedes.handle`.
- why:Node 26 起 `Readable.read()` 與 `read(null)` 每次只回緩衝中第一個區塊,aedes 2.1.0 每次 `'readable'` 只讀一次,2.2.0 起自行讀到空(下限見 R38);一次只取第一個區塊者,封包分成多則 WebSocket 訊息同時到達時,其餘部分留在緩衝而不再觸發讀取,連線停住(Node 端經 `ws://` 者 `connack timeout`).實測瀏覽器端與 TCP 不受影響,仍走同一入口以免日後分歧.
- 盤點:Grep `aedes\.handle`(站點全集 1 處,於 `handle` 內);Grep `conn\.read` 於 Server 3 處(皆於 `guardPreAuth`:取用、逐塊計量、解除).
- 判準:已套(由 aedes 為之).
- 測試:`api-splitpacket`(WebSocket 與 TCP:同時到達者各 3 種段長,CONNECT 分 3、8 塊先後到達者各一案);升 aedes 時重跑.

### R38 下層傳輸套件之最低版本

- 規則:`aedes` 下限 2.2.1、`ws` 下限 7.5.16.`ws` 雖不由 `src` 匯入(瀏覽器端 port 由 `aedes-server-factory` 以之服務),仍列為本套件之 `dependencies`:使用端更新本套件時一併取得此版以上,不受其鎖定檔內之舊版影響.升級請求中途斷線時,兩個 port 之服務照常.不得以「沒有匯入」為由移除;`aedes`、`aedes-server-factory` 升版而其所需之版本已高於此下限者,下限隨之提高.公開文件只寫最低版本與「服務照常」.
- 盤點:`npm ls aedes ws`(`aedes-server-factory` 之下只有一個 `ws`,為 7.x 且不低於下限;`mqtt` 自帶之 8.x 只用於使用者端);`git grep -n -e '"ws"' -e '"aedes"' package.json`(2 處).
- 判準:已套.
- 測試:`api-floor`(以子行程起伺服器,升級請求 9 次中途斷線,其後兩個 port 之連線與呼叫照常;另驗 `package.json` 之下限,與瀏覽器端 port 實際所用之 `ws` 即該版).

### R39 連線時之遺囑、CONNACK 前之封包與未完成之 QoS 2 訊息

- 規則:(1)不可能發布之遺囑(主題不是字面通道,或層數超過 aedes 之 `maxTopicLevels`)於 `preConnect` 移除,連線照常驗證:aedes 2.2 起對主題含 `+`、`#`、為空或層數過多者於驗證前即中斷而不回 CONNACK,本套件之可觀察結果維持為 CONNACK 0(通過)或 5(不通過),該遺囑不寫入亦不發布;主題為字面通道者照舊寫入,是否發布依 R14(2);(2)CONNACK 前送達之封包:通過驗證者於 CONNACK 之後依送出次序全部執行,不通過(CONNACK 5)與協定版本不受支援(CONNACK 1)者一則也不執行;同一批至多 42 則(aedes 之 `queueLimit`),逾者中斷該連線而不回 CONNACK.本套件之使用者端待 CONNACK 後才送,不受影響;(3)自寫 MQTT 用戶端以 `clean: false` 連線者,未完成之 QoS 2 訊息於重連後仍計入 aedes 之上限(1000 則),已滿者再送新訊息即中斷;以 `clean: true` 重連者重新計數.本套件之使用者端為 `clean: true`.
- 盤點:Grep `packet\.will` 於 Server 1 處;Grep `maxTopicLevels` 1 處;Grep `clean` 於 Client 之程式碼區 0 處(沿用 mqtt 之預設 `true`);升 aedes 時重核 `lib/client.js` 之 `queueLimit` 與 `lib/handlers/connect.js` 檢查協定版本、遺囑主題之次序.
- 判準:已套.
- 測試:`api-connect`(TCP 與 WebSocket 各 T-CONN-01～06)、`api-authorize`(遺囑之授權).

### R44 待送之資料沒有進度之連線須中斷

- 規則:(1)待送給使用者端之資料連續 `opt.stallTimeoutMs` 毫秒(預設 20000,1～2147483647 之整數,未給或給了而無效者取預設,沒有「不檢查」之值)沒有任何進度之連線即中斷(`cutConn`,含底層,R33);有進度者不論送多久皆不中斷.時限自最後一次進度起計,於其後一個檢查間隔(時限之五分之一,至多 1 秒)內中斷;(2)進度由 `genStallGuard` 判定,兩個 port 皆作用於底層之 TCP 連線:每次只交一塊(至多 65535 位元組)給 `net.Socket`,送完才交下一塊,送完一塊即為有進度;Linux 另以 `/proc/net/tcp`、`/proc/net/tcp6` 所載對端尚未確認之位元組數是否改變判定(一塊可等數十秒),讀不到者只用前者.不用 Node.js 之私有屬性;`bytesWritten` 含尚未送出者,不可用;(3)資料之內容與次序不變;尚未送完者不逾一塊時,其後一次交來之資料不論多少皆先收下(`write()` 之回呼與 `drain` 於收下時發出),否則待不逾一塊才收下,不得改為全部送完才發出(由 `api-stall` T-STALL-06、`unit-stallguard` T-STALL-U08、U10 釘住);(4)aedes 之 `drainTimeout` 給 0(關閉):其自第一次未排空起計到全部排空,不看進度,會中斷仍在收取者;(5)檢查用之計時器全部連線共用一個,只在有資料等待送出時存在、不使行程無法結束,`close()` 後為 0 個;(6)中斷時於 `opt.debug` 為 `true` 者以固定訊息警告,每個行程一次(`reason` 為 `'stallTimeoutMs'`),不含使用者端之識別碼、主題與內容.
- 預設值之依據(2027-01-02 於 Windows 與 Linux 實測):收取速度每秒 32 KB 以上者,單則 1 KB、100 KB、10 MB 於時限 15 秒與 20 秒皆不被中斷,10 秒者於 Linux 有被中斷者;每秒 16 KB 以下者於 20 秒可能被中斷.
- 盤點:Grep `stall\.` 於 Server 之程式碼區 2 處(`handle` 內之 `watch`,先於 `aedes.handle`;`close()` 末之 `stop`);Grep `drainTimeout` 1 處;Grep `stallWarned` 3 處;Grep `bytesWritten|_handle|writeQueueSize` 於 `src/` 之程式碼區 0 處.`src/util/genStallGuard.mjs` 與 w-pubsub 之同名檔為同一份,修改須兩者同改.
- 判準:已套(兩個 port).
- 測試:`api-stall`(TCP 與 WebSocket 各 T-STALL-01～06,選項、計時器與警告 T-STALL-11～16)、`unit-stallguard`(T-STALL-U01～U14).改動 `genStallGuard` 者另於 Linux 跑此二檔(未確認位元組數只有該平台有,系統緩衝之大小亦不同).

### R46 訊息之元素數上限

- 規則(四套件同一規則):使用者端送來之單則訊息,其元素數(訊息文字中字串以外之 `{`、`[`、`,` 之個數,由 wsemi `j2o` 於解析前計)至多 `opt.maxNodes`(預設 5000000,正整數,未給或給了而無效者取預設,不取不限),恰等於者照收;超過者不解析、函數不執行,以固定訊息 `too many elements in message`(帶 `reject: true`,R26)回覆該次呼叫,連線不中斷,不影響其他呼叫,並回報一筆(`reason` 為 `'execFunction'`,不含內容).`_id` 只自 `input` 之前之部分取得(使用者端以 `{ token, _id, func, input }` 之次序組成;該部分本身為 3 個元素,故解析它之上限至少取 3,`maxNodes` 給 1 或 2 者仍回覆);取不到者同無法解析之訊息,不回覆而只回報.伺服器端自己之回覆不受此限.
- 盤點:Grep `j2o\(` 於 Server 之程式碼區 2 處(請求給 `maxNodes`;取 `_id` 給 `Math.max(maxNodes, 3)`);Grep `refuseOverNodes` 2 處(定義、使用);Grep `MSG_OVER_NODES` 2 處(宣告、比對):其值為 wsemi `j2o` 之訊息全文,升 wsemi 時由 T-NOD-01 驗.
- 判準:已套.
- 測試:`api-nodes`(T-NOD-01～05).
