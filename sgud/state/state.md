# 現況(state)

本檔記當前已開發功能之最新狀態(各功能做到哪裡、對應之規則帳本條目與測試檔、已知缺口與待辦、最近一次驗證或發布之版本),只記現況、不寫過程(過程見`sgud/exp/experience.md`).藍圖見`sgud/rule/rulebook.md`.

## 版本(最近驗證:2027-01-01,Node.js v26.15.1)

| 項目 | 現況 |
|---|---|
| 套件版號 | 1.1.80(發布由使用者之流程執行);下列「晚於 1.1.77」「晚於 1.1.78」者已含於其中,「晚於 1.1.80」者為其後之改動 |
| engines | `node >=24`(wsemi 之需求;aedes 2.x 為 `>=22.19.0`) |
| aedes | `^2.2.1`(安裝 2.2.1,附 `mqemitter` 7.2.0;最低版本見 R38) |
| aedes-server-factory | `^0.2.1`(只使用 `aedes.handle`,與 aedes 2.x 相容,TCP 與 WebSocket 入口由 `api-roundtrip`、`api-authorize`、`api-limits` 實測;其 WebSocket 伺服器用 `ws` 7.5.x) |
| ws | `^7.5.16`(安裝 7.5.16),`src` 不載入,列為本套件之依賴以定瀏覽器端 port 所用之下限(R38) |
| mqtt | `^5.18.1`(安裝 5.18.1;其解析伺服端資料之 `mqtt-packet` 為 9.x) |
| wsemi | `^1.9.135`(安裝 1.9.135;`getOptReader`、`cvErr`、`getDiag`、`pm2resolve`、`pmTimeout`、`isPlainObj`、`str2u8arr`、`haskey` 等取自此版) |
| 建置 | `dist/` 為發布時自動產製,本輪未動 |

## 功能

| 功能 | 現況 | 規則帳本 | 測試 |
|---|---|---|---|
| Server 啟動(`new WComorMqttServer(opt)` 回傳 Promise → `{ port, portWeb, close }`) | 完成;`Aedes.createBroker` + nodejs port(net)+ web port(aedes-server-factory ws);`opt` 本身未給(`undefined`、`null`)同 `{}` 取預設;`opt` 無效(給了而不可讀或非一般物件、`port`/`portWeb`/`host` 給了而無效、`authenticate`/`filterFuncs` 給了而非函數、`opt.funcs` 或其成員讀不到)以 Promise reject 拒絕,啟動失敗(如埠被占用)亦 reject 且回收已開之資源;晚於 1.1.77:`opt.funcs` 只收一般物件、`Object.create(null)` 與模組命名空間 | R01,R03,R16 | `api-roundtrip`,`api-lifecycle`,`api-optcheck`,`api-start` |
| 監聽位址(`opt.host`)與埠 0 | 完成(晚於 1.1.77);未給 `host` 者監聽全部介面;`port`、`portWeb` 給 0 者由系統配發,未給 `portWeb` 而 `port` 為 0 者亦同;回傳值與啟動輸出為實際之埠 | R30 | `api-start` |
| Server 關閉(`close()`) | 完成;冪等(重入,含於 `onClientChange` 內,得同一個 Promise),立即中斷全部連線(晚於 1.1.77:含尚未完成連線交握與驗證未完成者;伺服器端自行決定之中斷一律作用於底層之 TCP 連線,不等待不配合關閉之對端,含驗證逾時與不通過)並關閉兩個 port,不等待未完成之驗證;關閉後函數才完成者不回覆,亦不回報發佈失敗 | R03,R33 | `api-lifecycle`,`api-disconnect`,`api-close`,`api-close-reentry` |
| 函數映射往返(getFuncs → 映射 → 呼叫,含巢狀名稱、並行呼叫) | 完成;函數清單只含 `opt.funcs` 之自有且為函數之鍵;`func` 須為非空字串;`getFuncs` 為保留名稱,不列入清單並提示一次;清單與函數本體於建立時取一次,其後增刪改 `opt.funcs` 不影響已建立之服務(晚於 1.1.80) | R05,R16,R35,R40 | `api-roundtrip`,`api-optcheck`,`api-transfer`,`api-funcs` |
| `filterFuncs` 依 token 過濾可用函數 | 完成;結果只對該 token 有效,須為陣列並與函數清單取交集;拋錯、reject、逾時或非陣列者該次呼叫以固定訊息 `can not filter functions` 失敗(晚於 1.1.77),原因只於伺服器端回報 | R05,R10,R16,R27 | `api-roundtrip`,`api-auth`,`api-optcheck`,`api-access` |
| 使用者身份驗證(`authenticate`) | 完成;晚於 1.1.77:結果恰為 `true` 才通過(直接回傳或 resolve 皆可),連線時與每則請求以同一判定;不通過之連線 CONNACK 5、使用者端 `opt.error`;逾 `opt.checkTimeoutMs`(預設 10000)視為不通過,連線直接中斷而由使用者端照常重連;未給者全部放行並於啟動時提示一次 | R06,R15,R27 | `api-auth`,`api-failsafe`,`api-access`,`api-start`,`api-heal` |
| 通道授權(訂閱、發布、送達) | 完成;只准訂閱字面通道(`topic|` 字首、其後非空、不含 `+`/`#`),只准發布到該連線核准之通道,送達前再檢查;被拒之訂閱 SUBACK 128 且連線不中斷,被拒之發布(含遺囑、保留訊息一律拒絕)aedes 中斷該連線;核准集合以連線物件為鍵,連線結束即清除,取消訂閱(UNSUBSCRIBE)即撤銷該通道之核准 | R14 | `api-authorize`(TCP 與 WS) |
| `onClientChange`(連線與斷線皆觸發) | 完成;拋錯或 reject 交 `opt.funLog`(未給則 `console.warn`),傳入之 `clients` 為複本 | R02,R15 | `api-roundtrip`,`api-lifecycle`,`api-failsafe` |
| 失效安全(遠端輸入與注入函數之結果不使行程結束) | 完成;啟動後 server 之 `error`、aedes 之 `error`/`clientError`/`connectionError`、不合規之位元組、`funLog` 本身之失敗皆不使行程結束;回報為 `opt.funLog(訊息, { fn, reason, errType, errCode }, 錯誤)`,未給者以 `console.warn` 輸出前二者,`opt.logDetail` 恰為 `true` 時改輸出遮蔽憑證後之錯誤;`src/` 之 `console` 站點只剩 2 處 | R15 | `api-failsafe`,`api-diag`,`unit-consolesites` |
| 回覆訊息 | 完成;失敗之回覆皆帶 `reject: true`(晚於 1.1.77:含驗證不通過與找不到函數),固定詞彙 `can not authenticate token`/`can not find function`/`can not filter functions`/`can not serialize output`,不含 token、函數名稱與原生錯誤文字;回覆只含 `_id`、`output` 與(失敗時)`reject`;輸出無法序列化或經 JSON 序列化會被省略(函數、Symbol、`toJSON` 回傳 undefined)者以 `can not serialize output` 回覆,函數只執行一次,結果只序列化一次;`_id` 無法再序列化者回不帶 `_id` 之固定回覆;非 JSON 之請求不回覆;函數拋出或拒絕之值經 wsemi `cvErr`,形狀 `{ err, name?, code? }`,憑證遮蔽、函數回 `[Function]`、不含 stack | R11,R16,R26 | `api-errreply`,`api-optcheck`,`api-reject`,`api-roundtrip`,`api-reply`,`api-transfer`,`unit-util` |
| 大小上限(`opt.maxMessageBytes`)與驗證前之收取量 | 完成(晚於 1.1.77);單則訊息預設上限 104857600 位元組,逾者中斷該連線;驗證完成前每個連線之收取量與分段次數另有上限,逾者中斷(含底層之 TCP 連線),通過後解除;伺服器之回覆不受此限 | R28,R33 | `api-size`,`api-limits` |
| 瀏覽器端 port 收到一般 HTTP 請求 | 完成(晚於 1.1.77);任何路徑與方法皆回 426 `Upgrade Required` 並關閉該連線,不收其本體;`CONNECT` 不回應而直接關閉 | R29 | `api-close` |
| 使用者端斷線重連(Node.js) | 完成;斷線 → `close` → 5 秒 → `reconn` → 重連 → 映射重綁;先前取得之函數恆經當前之連線送出,於 `opt.open` 內即可呼叫,重連後取得清單失敗者亦可(晚於 1.1.80);晚於 1.1.77:離線後只由本套件重連一次,不再另由 mqtt 自行重連;連線時被拒絕(CONNACK 回非 0,或 `opt.token` 逾長)者不重連,晚於 1.1.78:其時尚未取得名單者,建構之 Promise 以 `W_COMOR_DISCONNECTED` 失敗 | R07,R36,R42 | `api-restart`,`api-heal`,`api-nofuncs`,`api-rebind` |
| 使用者端取得函數名稱清單失敗 | 完成(晚於 1.1.77);`opt.error` 每條連線恰收到一次(`W_COMOR_REMOTE_ERROR`),連線不中斷,建構之 Promise 不落定;等待清單期間斷線者只有 `opt.close` 通知,重連後重新取得;晚於 1.1.78:沒有可用之 `opt.error` 者(含尚未取得清單時之連線失敗),`debug` 為 `true` 時每個行程提示一次 | R13,R17,R37 | `api-client`,`api-nofuncs` |
| 使用者端綁定函數名稱 | 完成(晚於 1.1.77);名稱以路徑解讀,各層皆為一般物件(`a.0` 之 `a` 亦同),上層名稱與其下層(如 `user` 與 `user.group`)皆可呼叫,結果與清單之次序無關;與函數本身之屬性同名者(如 `user.name`)、任一段為 `constructor`、`prototype`、`__proto__` 者、路徑只有 `then` 或 `toJSON`(後者晚於 1.1.80)一段者、不是字串者(含包裝物件)略過而不留空的上層,其餘照綁,不通知 `opt.error` | R32 | `api-client` |
| 被拒之呼叫 → 使用者端呼叫 reject | 完成;函數 reject 或拋錯、驗證不通過、找不到函數、過濾失敗皆為 `W_COMOR_REMOTE_ERROR`;函數自身之錯誤另帶 `remoteName`、`remoteCode`,不含 stack;無文字者訊息為 `unknown error`;不完整之回覆(無 `output` 亦無 `reject`)為 `invalid reply`;函數自己 resolve 含 `err` 之資料仍為 resolve | R11,R26,R31 | `api-reject`,`api-client`,`api-heal`,`api-transfer` |
| 函數回傳 0/false/''/null/undefined | 完成;皆 resolve(undefined 轉 null);回覆以頂層 `output` 鍵辨識 | R11 | `api-reject` |
| 斷線期間之呼叫、等待回覆時斷線 | 完成;立即以 `W_COMOR_DISCONNECTED` reject,不排隊不補送,訊息不帶原生錯誤文字 | R12,R17 | `api-disconnect`,`api-optcheck` |
| 使用者端 `close()` | 完成;冪等,取消重連計時器,結束連線,等待回覆之呼叫以 `W_COMOR_CLOSED` reject,close 後不再觸發回調(含於任一回呼內關閉者);晚於 1.1.77:於輸入序列化途中關閉者,該次呼叫亦以 `W_COMOR_CLOSED` reject | R12,R13 | `api-clientclose`,`api-callback`,`api-close-reentry` |
| 使用端之回呼(`open`、`close`、`error`、`reconn`)拋錯 | 完成(晚於 1.1.77);不影響重連、取得函數名稱清單與各呼叫之落定,例外於下一輪事件迴圈原樣拋出(Node.js 預設會使行程結束) | R34 | `api-callback` |
| 使用者端選項讀取與輸入序列化 | 完成;`opt` 以 `getOptReader` 各鍵只讀一次、不寫回呼叫端之 `opt`;輸入無法傳輸者(含序列化後消失之函數、Symbol、`toJSON` 回傳 `undefined`)不送出,以 `W_COMOR_INVALID_INPUT` reject;函數清單只採用本次 `getFuncs` 呼叫(以 `_id` 配對)之回覆,且須為陣列,只綁定其中非空字串之名稱(一般呼叫之回傳值即使形狀同函數清單亦不被採用);`opt.token`、`opt.url`(後者晚於 1.1.77)給了而無效(含 `opt` 非一般物件)即 reject 建構之 Promise 且不連線;`url` 不是〔協定://主機〕(如漏寫協定之 `localhost:8080`、斜線數不對之 `ws:/主機`)、協定不是 `mqtt`、`mqtts`、`tcp`、`ssl`、`tls`、`ws`、`wss` 之一、主機含英數、`-`、`_`、`.` 以外之字元或過長、任何一處含空白、控制字元或格式字元(晚於 1.1.80)、埠為 0、無法解析或首次建立連線即拋錯者亦同;檢查後以解析後之主機重新組出網址連線;網址內之帳密一律不用,識別只用 `opt.token`;主機可為 IPv6(Node.js 之兩個 port 實際連上;瀏覽器以 mqtt 之瀏覽器建置檔加替身 WebSocket 驗所開啟之網址,未以真瀏覽器測);逾 65535 位元組之 `token` 只回報一次 `opt.error`、不重連、Promise 以 `W_COMOR_DISCONNECTED` 失敗;交給使用端之錯誤不含 token 與網址所帶之憑證 | R17,R31,R36,R43 | `api-token`,`api-optcheck`,`api-reject`,`api-client`,`api-client-error` |
| 以 Object.prototype 同名字串為 clientId/topic/函數名稱 | 不使 broker 崩潰(靠 aedes >= 1.1.3);裸名稱之訂閱被拒(SUBACK 128) | R04,R14 | `api-protokeys` |
| 每連線訂閱數上限(`opt.maxSubscriptions`) | 完成;預設 10,給了而無效者取預設;超出者 SUBACK 128、不中斷連線、不核准;同一個 SUBSCRIBE 封包內,被授權拒絕之主題仍先占用該封包之名額(aedes 先計名額再授權,2026-12-21 本機實測 `[#, a, b]` 於上限 2 得 `[128, 1, 128]`),但不留為訂閱,後續封包不計(已載於 README 與 JSDoc) | R18 | `api-limits` |
| MQTT 協定版本 | 完成;只接受 3.1 與 3.1.1,其餘(含 5.0)之 CONNECT 回 CONNACK 1 後中斷、不呼叫 `authenticate`、不登記連線(晚於 1.1.80) | R19 | `api-limits`,`api-connect` |
| 連線時之遺囑與 CONNACK 前之封包 | 完成;不可能發布之遺囑於驗證前移除而連線照常;CONNACK 前送達之封包於通過驗證後依序執行(至多 42 則),不通過者一則也不執行 | R39 | `api-connect` |
| 下層最低版本(aedes、ws) | 完成;升級請求中途斷線時兩個 port 之服務照常 | R38 | `api-floor` |
| 保留訊息之讀取失敗 | 完成(2026-12-20);以 `opt.funLog`(reason `'broker'`)回報、不使行程結束,該次訂閱照常;現行記憶體持久化且拒收保留訊息,屬預防 | R23 | `api-retained-error` |
| 刪除舊遺囑之失敗 | 完成(2026-12-20);以 `opt.funLog`(reason `'broker'`)回報、不使行程結束,連線與斷線照常;記憶體持久化現行不會失敗,屬預防 | R24 | `api-will-error` |
| Browser 端(UMD,mqtt.js over ws) | 以 Node 端 ws 連線之測試涵蓋通道;瀏覽器本身未測 | R01 | `api-roundtrip`(ws 案例) |

## 測試(`npm test`,mocha `--parallel`)

全套(2027-01-01,Node 26.15.1,wsemi 1.9.134,aedes 2.2.1,mqtt 5.18.1):618 passing、0 failing,連跑 2 次;依賴升為 wsemi 1.9.135 後主控另跑一次相同;改動檔 eslint 0 問題.Node 26 之連線讀取停滯見 R25.
埠一律為空埠(執行時向作業系統取得,見 R20),下表「埠」欄之「空埠」即此;寫死之數值見 R20 之刻意保留清單.

| 檔 | 案數 | 埠 | 驗證之行為 |
|---|---|---|---|
| `test/all.test.mjs` | 1 | — | 佔位案(`1===1`),不驗證任何行為,屬舊檔 |
| `test/api-roundtrip.test.mjs` | 9 | 空埠 | 啟動回傳物件、函數映射與 filterFuncs、呼叫與並行、token 傳遞、ws 通道、不存在函數(固定詞彙)、onClientChange 增減 |
| `test/api-restart.test.mjs` | 2 | 空埠(案內重用) | A:關閉後立即重啟,使用者端重連並以同一映射物件再呼叫;B:停機跨過一次失敗重連,重啟後恢復 |
| `test/api-protokeys.test.mjs` | 15 | 空埠 | 12 個 Object.prototype 同名字串作 clientId 與 topic;`__proto__`/`constructor` 作函數名稱;裸名稱訂閱被拒;探測後 broker 仍服務 |
| `test/api-auth.test.mjs` | 5 | 空埠 | 驗證拒絕與其後他人可用;filterFuncs:低權限先連、高權限先連、直接呼叫被過濾之函數被拒且不影響他 token |
| `test/api-lifecycle.test.mjs` | 4 | 空埠(案內重用) | close 釋放 port 並中斷連線、冪等;再啟動;nodejs port 被占用 reject;web port 被占用 reject 且回收 nodejs port |
| `test/api-errreply.test.mjs` | 62 | 空埠 | 函數拋出或拒絕之值經 `cvErr` 之逐類回覆(連線上原始回覆與使用者端之錯誤)、不含憑證原文、函數原始碼與 stack、同步拋錯 |
| `test/api-token.test.mjs` | 9 | 空埠 | `opt.token` 之預設、合法值原樣使用、網址內之帳密不用、無效值與無效 `opt` 之 reject(不連線、不讀其餘之鍵)、65535 位元組界線、逾長者不重連而建構之 Promise 失敗 |
| `test/api-reject.test.mjs` | 11 | 空埠 | 函數 reject(Error/字串/物件/同步拋錯)、不含 stack、resolve 含 err 鍵之資料、0/false/''/null/undefined、輸入含 "output"、輸出或輸入無法序列化、非物件請求、filterFuncs reject |
| `test/api-clientclose.test.mjs` | 6 | 空埠(無 server 案亦然) | close 結束連線與冪等與 close 後呼叫;等待回覆者被 reject;輸入序列化途中關閉者被 reject;以 `mock.timers` 驗重連計時器被取消;驗證被拒者可 close |
| `test/api-disconnect.test.mjs` | 2 | 空埠(案內重用) | 斷線期間呼叫立即 reject 且重連後不補送;等待回覆時停機 reject,函數之後完成不產生錯誤,亦無發佈失敗之回報 |
| `test/api-authorize.test.mjs` | 34(TCP 與 WS 各 17) | 空埠 | 訂閱(單一非字面、帶萬用字元、混合封包)、取消訂閱後撤銷核准、發布(未核准、遺囑、保留:含發布到自己核准之通道)、`clean: false` 之還原訂閱與離線佇列、離線佇列清空期間之真訂閱(防誤拒)、同 id 接管、中段含 `topic|` 之主題、端到端之攻擊者與正常使用者 |
| `test/api-limits.test.mjs` | 27 | 空埠 | 訂閱數上限(TCP 與 WS)、`maxSubscriptions` 之選項讀取、`authorizeSubscribe` 各路徑後下一個訂閱仍被處理、被拒之訂閱不寫入持久訂閱、MQTT 協定版本(TCP 與 WS)、小於封包大小上限之大型訊息正常 |
| `test/api-failsafe.test.mjs` | 9 | 空埠(父行程取得後傳給子行程) | 以子行程跑被測 server:`authenticate` 拋錯/拒絕/非 Promise、`onClientChange` 拋錯/reject/複本、`funLog` 自身失敗、啟動後 server 與 broker 之 error 事件、不合規之位元組(兩個 port)、各形狀之請求內容、啟動失敗維持 reject |
| `test/api-optcheck.test.mjs` | 30(server 22、client 8) | 空埠;界線與預設值案另用固定值(R20) | `opt` 與各鍵之建構時檢查、`funcs` 與 `filterFuncs` 之處理、函數名稱、固定詞彙之回覆、使用者函數錯誤之遮罩、請求內容之位元組、使用者端之 `opt` 讀取與錯誤 |
| `test/api-retained-error.test.mjs` | 3 | 空埠(父行程取得後傳給子行程) | 保留訊息讀取失敗:主題匹配器拋錯與 `close()` 後才失敗皆不使行程結束並回報一次(子行程 `test/tools/retainedChild.mjs`);兩個讀取方法之正常回傳與失敗回報 |
| `test/api-will-error.test.mjs` | 4 | 空埠(父行程取得後傳給子行程) | 刪除舊遺囑失敗:CONNECT 時與 `close()` 後才失敗皆不使行程結束並回報一次(子行程 `test/tools/willChild.mjs`);回傳值與回報;正常斷線與異常斷線後遺囑紀錄移除、無回報 |
| `test/api-access.test.mjs` | 9 | 空埠 | `authenticate` 之各種結果(連線與每則請求)、逐名呼叫不透露函數是否存在、`checkTimeoutMs` 之讀取與到期、`filterFuncs` 之各種失敗 |
| `test/api-reply.test.mjs` | 5 | 空埠 | 無法再序列化之請求欄位、非 JSON 之請求不回覆、回覆之鍵只含 `_id`、`output`、`reject` |
| `test/api-size.test.mjs` | 23 | 空埠 | 單則訊息上限與驗證前收取量之界線(兩個 port;含先送不合規之 WebSocket 框者)、上限於驗證後解除、`maxMessageBytes` 之讀取 |
| `test/api-close.test.mjs` | 28 | 空埠 | `close()` 不等待未完成交握或驗證之連線與不配合關閉之對端、broker 自行結束之連線其底層即中斷、CONNECT 與不合規之框同時送達而其後驗證逾時、不通過或通過、關閉後才到之連線、瀏覽器端 port 對一般 HTTP 請求(含 `CONNECT`)之處置 |
| `test/api-start.test.mjs` | 12 | 空埠與 0 | 未設驗證之提示、`host` 與埠 0、`opt.funcs` 之收拒 |
| `test/api-diag.test.mjs` | 28 | 空埠 | 各回報站點之 `funLog` 三引數與 `console.warn` 之輸出、`logDetail`、只讀自有之鍵 |
| `test/api-client.test.mjs` | 52(本機無 IPv6 迴路者其中 1 案以固定理由略過) | 空埠 | `opt.url` 之檢查(形式、七種協定、主機之字元、舊瀏覽器之解析、IPv6、瀏覽器建置檔所開啟之網址)、遠端錯誤之各種內容、取得清單失敗與等待清單期間斷線、`error` 回呼內關閉、重連後以新名單更新同一操作物件、名稱綁定(15 種名單之全部排列) |
| `test/api-nofuncs.test.mjs` | 81 | 空埠 | 尚未取得名單之使用者端:連線永久終止時建構之 Promise 之落定(五種拒絕 × 關閉之時機、重連時才被拒絕)、永久終止後之呼叫、名單失敗與連線失敗而沒有可用之 `opt.error` 之提示 |
| `test/api-callback.test.mjs` | 11 | 空埠(由子行程取得) | 四個回呼(`error` 分取得名單失敗與連線被拒)拋錯後仍重連並可呼叫、例外浮現且為同一個物件;於回呼內關閉(含其後拋錯)者不再有回呼與重連 |
| `test/api-transfer.test.mjs` | 32 | 空埠 | 輸入與結果之傳輸(序列化次數、無法傳輸者)、不完整之回覆、訂閱回覆通道失敗、保留名稱、讀不到之 `opt.funcs` 與啟動後改為非函數之成員、`filterFuncs` 結果之讀取 |
| `test/api-close-reentry.test.mjs` | 12 | 空埠 | 兩端重入關閉得同一個 Promise 而動作恰一次、於 `onClientChange` 內關閉、於各通知前一刻關閉者不再通知、伺服器端待兩個 port 皆關閉與使用者端待連線結束後才完成 |
| `test/api-splitpacket.test.mjs` | 6 | 空埠 | 封包分成多段到達(兩個 port)時連線與呼叫照常(R25) |
| `test/api-heal.test.mjs` | 6 | 空埠(案內重用) | 驗證逾時後之恢復、同埠重開、離線後只重連一次、被拒之呼叫一律 reject |
| `test/api-connect.test.mjs` | 12 | 空埠 | 連線成立前收到之封包、不可能發布之遺囑、MQTT 5 之拒絕、`clean: false` 之未完成 QoS 2 訊息(R39) |
| `test/api-rebind.test.mjs` | 10 | 空埠(案內重用) | 重連後於 `opt.open` 內呼叫既有函數、名單縮減與名單失敗後之既有函數(R42) |
| `test/api-floor.test.mjs` | 2 | 空埠(子行程取得) | 升級請求中途斷線而服務照常、下層套件之最低版本(R38) |
| `test/api-funcs.test.mjs` | 6 | 空埠 | 函數名單與本體於建立時取一次、`this`、名單之次序與重複(R40) |
| `test/api-json.test.mjs` | 10 | 空埠 | README 傳輸表各列作為輸入與結果、無法表示者、`__proto__` 鍵 |
| `test/api-client-error.test.mjs` | 7 | 空埠 | `opt.error` 之錯誤不含憑證、握手被拒之通知、非 ASCII 之網址(R43) |
| `test/unit-deps.test.mjs` | 3 | — | `src` 之匯入與 `dependencies` 相符(R41) |
| `test/unit-consolesites.test.mjs` | 18 | — | `console` 站點掃描器之自測(盲點寫法各有正例、含 CRLF)與兩個原始檔之站點數 |
| `test/unit-helper.test.mjs` | 4 | — | 測試輔助 `waitUntil`:async 判定以結算之值為準(恆假即逾時、第 3 次為真才放行、拒絕即向外拋出)、同步判定維持原行為 |
| `test/unit-util.test.mjs` | 8 | — | `packField`、`packReply`、`genClose` |
| `test/tools/` | — | — | `helper.mjs`(事件記錄器、`waitUntil`、啟動輔助、`getFreePorts`/`startServerFree`、`closeClients`)、`protoAttack.mjs`、`rawMqtt.mjs`(原始 MQTT 編解碼;`halfClose()` 送 FIN 而不銷毀套接字,供「伺服器已處理完」之同步;`stay` 為本端不配合關閉)、`failChild.mjs`(失效安全之子行程場景)、`retainedChild.mjs`(保留訊息讀取失敗之子行程場景)、`willChild.mjs`(刪除舊遺囑失敗之子行程場景)、`scanConsole.mjs`(站點掃描器)、`kit.mjs`(記錄回報之啟動、模擬計時器、攔下伺服器端之 server 與 broker、假伺服器、只收取之伺服器、子行程之執行)、`nsFuncs.mjs`(以模組命名空間當 `opt.funcs` 之夾具)、`bindHelper.mjs`(名稱綁定案之假伺服器、逐一呼叫與子行程)、`browserChild.mjs`(以 mqtt 之瀏覽器建置檔與替身 WebSocket 建立使用者端之子行程)、`callbackChild.mjs`(回呼拋錯與回呼內關閉之子行程)、`upgradeAbortChild.mjs`(升級請求中途中斷之子行程)、`leak.mjs`(查物件內是否含指定字串) |

### cm1884(2027-01-01)

- 範圍:下層最低版本(R38)、遺囑與 CONNACK 前之封包(R39)、`opt.funcs` 於建立時取一次(R40)、相依宣告之守門(R41)、重連後之函數恆經當前連線(R42)、錯誤不含憑證(R43).
- 機械變異(本輪改動行,不抽樣):127 項,首輪被殺 104,補選測試檔重跑後轉被殺 18,等價 5(理由:canSend 之兩處比較、協定版本 6 與 7 同一支、沒有遺囑者之預設值二項、回呼之 null 與 undefined),未處置 0.

變異驗證(2026-12-26,當日改動之行):191 項機械變異,轉紅 187、等價 4(未使用之預設值、關閉後不再讀取之計時器集合、強制結束時不使用之選項、`slice` 之起點),逾時 0;逐項改回 17 項皆轉紅.連線永久終止之落定(R36)與名單失敗之提示(R37)另以逐項改回 15 項驗證,皆轉紅.

較早之變異驗證:各輪之紀錄見 `sgud/exp/experience.md`;2026-12-15 輪以主控之變異工具對兩個 src 檔跑自訂與機器變異,結果與處置見該輪回報.2026-12-17 輪對本輪改動列跑 31 個變異,殺 28、存活 3 皆為等價(`preConnect` 之 `callback` 引數與錯誤訊息字串).2026-12-24 第一輪之自訂變異涵蓋 R26～R32 各要點,存活者皆已補案或為等價(選項讀取器恆視 `debug`、`funLog` 為已宣告之鍵);機器變異未跑完(現況見本段末).2026-12-24 第二輪之自訂變異 22 項涵蓋 R31～R33 與所補各案,殺 21 項,存活 1 項為等價(關閉後才到之連線只中斷 `conn`:此時 `ws` 尚未解析任何框,底層必隨之結束);機器變異未跑.2026-12-24 第三輪之自訂變異 35 項涵蓋 R17、R31～R33 本輪所改各點(含整段改回),殺 34 項,存活 1 項為等價(WebSocket 之主機不是 IPv6 時亦給 `hostname`:給的就是同一個主機);機器變異未跑.2026-12-24 第四輪之自訂變異 51 項涵蓋 R31 之協定列舉、主機字元與 IPv6 網址(含整段改回與每個字元、每種協定各一項),全殺;機器變異未跑.2026-12-24 第五輪之自訂變異 26 項涵蓋 `readUrl` 各條件與重組,結果見 `sgud/exp/experience.md`.2026-12-24 第六輪之自訂變異 16 項涵蓋 R34 之五個站點、`callUser`、關閉後之判定、序列化途中關閉與含點號之名稱段(含逐站點改回),全殺;機器變異未跑.**2026-12-25 之機器變異尚未跑完**:對最近一次提交之改動行重列為 659 項(不抽樣,先前所跑者因其後測試改過而不沿用),已跑 77 項,殺 76 項,存活 1 項為等價(`isTimeout` 讀取拋錯時回 `undefined` 或 `false`,結果只用於條件),其中 1 項原存活而於 `api-client` 補案後轉紅(重連後移除名單已無之名稱);未跑 582 項,不得視為已驗.已跑者為伺服器端之驗證與過濾函數之呼叫、結果判定與回報,請求之權限判斷,CONNECT 之版本檢查與驗證結果之處置,關閉後才到之連線與關閉時之中斷,使用者端綁定所建立之屬性與序列化途中關閉之錯誤;未跑者以引數改為 `undefined` 之 258 項為最多,續跑時先跑關閉、清理、逾時與錯誤通報所餘者.

晚於 1.1.77 之改動(2026-12-24):被拒之呼叫一律 reject、`authenticate` 只認 `true` 並有時限、單則訊息與驗證前收取量設上限、`opt.host` 與埠 0、`opt.url` 檢查(須為〔協定://主機〕,協定只收七種,主機只收英數、`-`、`_`、`.` 與 IPv6,以解析後之主機連線,其內之帳密不用)、名稱以路徑綁定而與次序無關、中斷作用於底層之 TCP 連線、回報改三個引數、使用端之回呼拋錯不再使重連停住;使用方須知之破壞性變更見 README〈Upgrade notes: access checks, limits and fixed replies (after 1.1.77)〉,規則見 R26～R35.

## 已知缺口與待辦(範圍外,未修)

2. **通道 id 之隨機性**:使用者端之 `genID` 決定通道之不可猜測性,未強化(範圍外).
3. **連線數無上限**:單則訊息大小、每個連線之訂閱數與驗證前收取量皆有上限(R18、R28),惟單一來源之連線數與單則 JSON 之元素數未設限;前者於 README 部署說明載明由前端設備限制.
4. **函數之錯誤訊息會傳給使用者端**:函數拋出或拒絕之值經 wsemi `cvErr` 遮蔽憑證後傳送(不含 stack、不含函數原始碼),其餘文字由函數自行負責(README 已寫明).`cause` 一律不帶,錯誤物件與一般物件皆同.
5. **`filterFuncs` 以 token 字串為單位**:每個請求都呼叫一次;函數昂貴者宜自行快取.
6. (已於 2026-12-22 處理)README 之瀏覽器範例與 `web.html` 之 `mqtt` 已改為 5.18.0;日後升 `mqtt` 時此兩處須一併改.
7. `test/all.test.mjs` 為佔位案,待決定保留或移除.
8. **遠端函數永不結算者無時限**:`opt.funcs` 之函數由使用者自行負責,該次呼叫在使用者端一直等待至完成、斷線或 `close()`(`authenticate`、`filterFuncs` 有時限,見 R27;`close()` 不受其影響).
9. **使用者端取得函數名稱清單失敗而連線仍在時,建構之 Promise 維持未決**:失敗經 `opt.error` 通知(每條連線一次),重連後成功即落定,連線永久終止即失敗(R36);首次清單到達前即 `close()` 者不通知亦不落定(README 與 `api-clientclose` 已明定,維持).
10. **`clean: false` 之持久工作階段仍可用**:aedes 2.x 只持久化核准之過濾式(還原時被拒者自持久化移除,`api-limits` 釘住),核准過之通道於該工作階段離線期間仍累積離線佇列(記憶體,本套件未設上限).未完成之 QoS 2 訊息於重連後仍計入 aedes 之上限(1000 則),已滿者再送即中斷(R39,已載於 README).是否禁止 `clean: false` 待裁示(範圍外).
11. **連線之遺囑**(2026-12-20 本機實測;已載於 README 通道授權表與 JSDoc,裁示不改行為):clean session(MQTT 預設,本套件之使用者端亦然)之遺囑一律不發布——aedes 斷線時先移除訂閱,本套件撤銷核准後才發布遺囑;`clean: false` 之連線核准未撤銷,發往其已訂閱通道之遺囑仍會送達.後者是否一併不發布待裁示.不可能發布之遺囑(主題不是字面通道或層數過多)於連線時即移除,連線照常(R39).另(2026-12-21 起載於 README 與 JSDoc):不論工作階段型態,遺囑只在連線未經 DISCONNECT 封包而結束時才發布(斷線、保活逾時、協定錯誤),正常 DISCONNECT 不發布(aedes 2.2.1 之 `lib/client.js` 關閉連線處與 `lib/handlers/index.js` 處理 `disconnect` 處).
13. (已於 2026-12-21 處理,見 R21)原列之 4 處固定延時(`api-failsafe` 兩處 300 毫秒、`api-optcheck` 一處 1.5 秒、`api-will-error` 一處 20 毫秒輪詢)皆已改為事件或條件同步;R21 之盤點式(`Grep -i "setTimeout|setInterval|\bsleep\b|\bdelay\b|timers/promises|Atomics\.wait"` 掃 `test/` 之 `*.mjs`)實跑命中 14 處、3 檔,皆為逾時守門、計時器之模擬與其還原、輪詢間隔、註解(刻意不套 0).
14. (已於 2026-12-22 處理,見 R25)Node 26 上之連線讀取停滯.
