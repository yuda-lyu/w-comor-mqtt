# 累積經驗

本檔為執行工作時特有之累積經驗,留給後續之嘗試、執行與判斷,由agent自行編列、擴充與維護.過長時抽出舊者為`experience_<年月日>.md`,並於本檔註明何時抽出.

## 2026-11-09 aedes 0.51 → 1.2、mqtt 5.5 → 5.16 遷移要點

1. **aedes 1.x 之破壞性變更與本套件之對應**
   - 預設匯出已移除(呼叫即 throw `warnMigrate`)→ `import { Aedes } from 'aedes'`,`await Aedes.createBroker(opts)`(內部即 `new Aedes(opts)` + `await listen()`).
   - `aedes.handle` 仍可直接交給 `net.createServer`;`aedes-server-factory` 0.2.1(目前最新,未更新)只呼叫 `aedes.handle`,與 1.x 相容,不必替換(ws 通道以 `api-roundtrip` 之 ws 案例實測).
   - `authenticate` 於 `createBroker` 之選項給入,不要等監聽後再賦值.
   - `drainTimeout` 預設由 0 改 60000 ms(慢速使用者端 60 秒未 drain 即被斷線,之後使用者端自動重連).
   - `broker.clients`、`client.subscriptions` 等為 null-prototype(1.1.3 起),若自行存取請用 `Object.hasOwn`;本套件未直接存取.
   - 持久化介面改 async;本套件用預設記憶體持久化,不受影響.
2. **舊碼筆誤**:`aedes.on('clientDisconnected')` 事件名不存在(0.51 與 1.2 皆為 `clientDisconnect`),故舊版 `onClientChange` 從不在斷線時觸發.已改正並有測試.遷移時對照 `node_modules/aedes/aedes.js` 之 `emit('...')` 核對事件名,勿只信舊碼.
3. **修前紅之取法**(GHSA-52qw-whmv-87c5):以 `git archive HEAD src` 解出舊版 src,於暫存夾 `npm install aedes@0.51.0 aedes-server-factory mqtt wsemi lodash-es`,對舊 server 執行與新測試相同之探測(`test/tools/protoAttack.mjs`),攔 `uncaughtException`.結果:12 個 Object.prototype 同名字串作 clientId,CONNECT 即 `TypeError: this.clients[client.id].close is not a function`,12/12 皆產生(新版 12/12 無例外).新測試之攻擊向量取自 aedes 自身之 `test/prototype-keys.js`(連線、同 id 接管、訂閱、取消訂閱、未訂閱即取消訂閱).
4. **mqtt 5.16 之使用者端行為**
   - 本套件使用者端不讀 CONNACK、不用 `serverProperties`/`keepalive`,`mqtt.connect` 之 options 每次為新物件,故 5.16 之「不再改寫呼叫端 options」無影響.
   - CONNACK 被拒(`authenticate` 回 false):使用者端只收到 `error`(`Connection refused: Not authorized`,code 5),其後**沒有** `offline`/`close`,包裝層之 5 秒重連不會啟動,使用者端靜默停擺.
   - 斷線後事件序(實測):`error`(ECONNRESET 等)與 `close` 幾乎同時;約 1 秒後 mqtt.js 自身之重連亦可能出現一次 `error`;5 秒後 `reconn` → 新連線,失敗則同刻 `error` + `close`,再 5 秒…;成功時 `open` 先於映射重綁,故「可再呼叫」須以映射函數參照改變為準.
5. **UMD(`package.json` 之 `main`)**:rollup 將 `aedes` 列 external,UMD 以 `require('aedes')` 載入 ESM-only 之 aedes 1.x,Node 24 實測可用(`require(esm)`).驗證法:以與 `toolg/gDistRollup.mjs` 相同之選項呼叫 `rollupFiles`,`fdTar` 指向暫存夾(`fdTar` 會被清空,絕不可指向 `./dist`),再以 `require` 載入該 UMD 啟動 server 並往返一次.
6. **傳遞依賴**:`npm audit --omit=dev` 曾報 `ws` 7.5.9(經 aedes-server-factory,即 web port 之 WebSocket 伺服器)之 high 公告;`npm update ws` 於 `^7.5.0` 範圍內升至 7.5.13 後為 0.日後升版後仍須重跑此指令.

## 測試設計經驗

1. **使用者端關閉**(2026-11-09 前為無關閉介面,已補 `close()`):未關閉之使用者端其重連計時器殘留至行程結束,會連入同 port 後面案例之 server 而干擾其數量斷言.現測試以 `helper.mjs` 之 `startClient` 記錄、`closeClients()` 於案例結束時統一關閉,各案例仍用互異 port;單檔執行不需 `--exit`(全部檔不加 `--exit` 序列跑,程序正常結束).
2. **事件同步**:server 端以 `onClientChange` 之長度記錄與 `authenticate` 收到之 token 為觀察點;使用者端以 `open/close/error/reconn` 回調為觀察點;`createEventLog().wait(type, n)` 等第 n 個事件,逾時僅為防懸置.原始 mqtt 連線一律 `reconnectPeriod: 0` 並掛 `error` 監聽,否則 socket 被關時之 `error` 無監聽者會成為未捕捉例外,`events.once` 亦會因 `error` 而 reject,故自寫 `waitEvent`.
3. **訂閱同一 topic 會收到自己發佈之請求**:以原始連線驗 RPC 時,回覆與請求同 topic,須以 `output` 欄位區分(使用者端包裝層亦以此區分).
4. **變異驗證**(2026-11-09):在 server 暫時注入 M1 事件名改回筆誤、M2 `aedes.clients = {}`(重現原型鏈漏洞)、M3 關 ws、M4 驗證一律通過、M5 不關 aedes,一次跑 4 檔,22 案轉紅,各錯誤皆被對應案例抓到;M6 在使用者端移除斷線後之 `reconn()`,`api-restart` 2/2 轉紅.還原後全綠.
5. **探測腳本**放 `./tmp/`,用完清掉;測試中之暫存放 `test/_tmp/<案名>/`(本輪測試無暫存檔).

## 2026-12-15 通道授權、失效安全與選項檢查之經驗

1. **aedes 1.2.0 授權鉤子之實測行為**(以原始 MQTT 連線量測,`test/tools/rawMqtt.mjs`):
   - `authorizeSubscribe(client, sub, cb)` 回 `cb(null, null)`:該主題 SUBACK 為 128,連線不中斷,同封包之其他主題不受影響.
   - `authorizePublish(client, packet, cb)` 回 `cb(err)`:aedes 中斷該連線(QoS 0/1、保留訊息、遺囑訊息皆然);遺囑訊息之 `client` 為 `null`.
   - `authorizeForward(client, packet)` 回假值:該封包不送;即時送達與離線佇列清空都經過它.
   - `clean: false` 時 aedes 把整個訂閱封包(**含被拒之主題**)持久化,只要封包內至少一個主題被核准;重連時還原之訂閱於 CONNACK 之前走 `authorizeSubscribe`,離線期間累積之訊息只有 `authorizeForward` 擋得住.
   - 主題 `topic|+`、`topic|#`(萬用字元與其他字元同層)被 aedes 之主題驗證判為無效並中斷連線;`topic|a/#` 才是合法之萬用字元.故 `isChannel` 之萬用字元檢查對前兩者與 aedes 互為備援,對 `topic|a/#` 才是唯一防線.
   - 伺服器自己之回覆以 `aedes.publish(packet)`(無 client)發出,不經 `authorizePublish`.
2. **分辨「使用者端真正送出之訂閱」與「還原之訂閱」用 `client.connackSent`,不用 `client.connected`**:aedes 連線序列為 authenticate → … → 還原訂閱 → 登錄 → 送 CONNACK → 清空離線佇列;`connackSent` 於 CONNACK 寫出後即為 true,`connected` 要待離線佇列清空才為 true.使用者端於 CONNACK 後立即送出之訂閱封包會被即時處理(不排隊),若以 `connected` 判定,佇列較長時會被誤拒(SUBACK 128).此錯誤於首版以 `connected` 實作,由「離線佇列清空期間之真訂閱」一案(`api-authorize`,3000 則積壓)發現,另有變異 `R1-connackSent-to-connected` 鎖住.
3. **核准集合以連線物件為鍵**(`WeakMap`),不以 `client.id` 為鍵:同 id 之後續連線(接管)為另一物件,不承接前一連線之核准;以 id 為鍵之變異由「同 id 接管」案抓到.
4. **`startsWith` 與 `indexOf` 判定請求通道**:`publish` 事件以字首判定,但 `authorizePublish` 已擋下所有非核准通道之發布,兩者互為備援,單獨把 `startsWith` 改 `indexOf` 為等價變異;須與 `authorizePublish` 成對移除才可觀察(`R1-publish-event-indexOf-with-publish-guard-removed`).
5. **wsemi 替換之等價性**:`u8arr2str` 為嚴格 UTF-8,遇無效位元組回空字串,與 `Buffer.toString('utf8')`(以替代字元解碼)**不等價**,換用會使含無效位元組之請求被忽略,故不換(`api-optcheck`「無效 UTF-8 之請求仍被處理」釘住);`haskey` 以 `in` 判定,對 `JSON.parse` 之結果與 `Object.hasOwn` 等價,僅在原型被污染時偏向多判(關閉方向),已換.
6. **測試技術**:
   - 驗「沒有送達」須先以自己核准通道之回音當屏障(發布一則並等其回音),才斷言無他人訊息,避免用延時.
   - 驗「不使行程結束」須用子行程(`test/tools/failChild.mjs`),斷言離開碼並收集 `unhandledRejection`;子行程內以攔截 `net.createServer`/`http.createServer` 取得 server 物件以注入 `'error'` 事件(取得後須清空 `getFreePorts` 之探測用 server).
   - Windows 上對 `127.0.0.1:<port>` 之監聽不會使無 host 之同埠監聽報 `EADDRINUSE`(反之亦然),故「埠被占用」之夾具須不帶 host 監聽,否則啟動不失敗且殘留之 server 使 mocha 不退出.
   - mqtt.js 之預設匯出 `connect` 為不可設定之存取器,無法替換;改替換 `MqttClient.prototype.publish` 以模擬發布失敗.
7. **mutcheck 於共用機器**:同時有他套件之測試在跑時,全套耗時倍增,預設逾時(max(30 秒, 基準×3))使「紅案過多而拖長」之變異歸 timeout(不算殺).改以 `--bail --timeout-min 150 --timeout-probe 0` 重跑.中途強制結束 mutcheck 後必以 `--restore <out>` 還原並確認 src 與 `orig/` 一致.
8. **外審(獨立審查者)指出而自查漏掉之四處**,皆為此前就有之缺陷,補測並修正:
   - 函數回傳函數、Symbol、或 `toJSON` 回傳 `undefined` 之物件:`JSON.stringify` 靜默省略 `output` 鍵,回覆缺 `output` 即被 `publish` 事件當作請求再處理(`input` 已刪)而反覆執行,原呼叫永不結束.舊碼只把 `undefined` 轉 `null`,漏了其他「序列化後消失」之值.修法:`isOmitted` 判定後改以 `can not serialize output` 與 reject 旗標回覆.測法:以三種回傳值各呼叫一次,斷言回覆含 `output`、函數只執行一次.
   - 取消訂閱後核准集合未撤銷:授權以「有效訂閱」為依據,故須在 `unsubscribe` 事件撤銷;測試須發 UNSUBSCRIBE 並等 UNSUBACK(`rawMqtt.mjs` 補 `encUnsubscribe`/`unsubscribeRaw`).
   - `opt.funcs` 成員之存取器或代理物件拋錯:列舉在建構之 try 之外而同步拋出,違反「建構以 Promise reject 回應」,移入 try 並以固定訊息 reject.
   - 使用者端以回覆之形狀(`output.sys === 'sys'` 且有 `funcs` 陣列)辨識函數清單,一般呼叫之回傳值若形狀相同即改動函數物件;改為只在本連線 `getFuncs` 呼叫之 `.then` 內綁定(以 `_id` 配對).連帶須改寫「回傳非陣列清單不採用」一案:假伺服器對每個 `getFuncs` 只回覆一次,以「映射 Promise 維持未決」(等候一段時間確認)取代原先「同一 `_id` 連發三份清單」之寫法(第二份起因 `_id` 之監聽已移除而被丟棄).
9. **變異之等價判定須證明不可觀察,不以「沒被殺」為據**:①對 `getOptReader` 讀取器呼叫兩次之變異不可觀察(讀取器每鍵快取,`node_modules/wsemi/src/getOptReader.mjs` 之 `cache`),須改直接讀 `opt.<鍵>` 之變異才驗得到「只讀一次」;②`.catch` 為最後防線(`execFunction` 內除 try 外之敘述不會拋錯)者,成對驗其承重:於 `execFunction` 末尾(回覆已送出之後)注入 `throw`,保留 `.catch` 者存活(失敗被回報、行程與測試不受影響),移除 `.catch` 者被殺(未處理之 rejection),兩者合起來才證明 `.catch` 有用而其本身不可由遠端輸入觸發;③`startsWith` 改 `indexOf` 與 `authorizePublish` 互為備援,見 4.
10. **已知範圍外**:回覆物件仍含 `token` 與 `func`(線上格式,不改);通道名稱之保密性取決於使用者端隨機 id(`genID`);連線數與訂閱數無上限;函數永不 settle 或回覆發布失敗時使用者端之呼叫無期限;`authenticate` 永不 settle 之連線使 `close()` 懸置(aedes 於驗證完成前不登記該連線);`clean: false` 之混合訂閱封包中被拒之主題仍被 aedes 持久化(離線期間是否累積佇列未實測;送達被 `authorizeForward` 擋下);建構之 Promise 於首次函數清單抵達前 `close()` 者維持未決(R13 第 6 點之既有決定).
11. **保留訊息(retain)一律拒絕**:外審指出核准通道上之 `retain: true` 發布會留在 broker,其後訂閱同一通道者(核准集合隨連線重建)會收到已結束連線之內容.本套件之請求與回覆皆不保留,故 `authorizePublish` 加 `packet.retain !== true`;測法須含「發布到自己核准之通道」(發布到未核准通道之保留訊息本來就被擋),並以第二條連線訂閱同一通道後用 barrier 確認沒有殘留.
12. **外審之取捨與探測**:(1)mqtt.js 於 SUBACK 為 128 時令 `subscribe` 回呼收到錯誤(實測 `Subscribe error: Unspecified error`),使用者端已據以 reject,審查者稱「忽略 granted 而照常繼續」不成立;(2)`authenticate` 永不 settle 之 TCP 連線使 `close()` 不結算,改前版同樣(8 秒內未結算),屬既有行為,列範圍外;(3)審查者指出之測試品質問題(萬用字元案之目標主題根本不匹配、被前一道授權遮蔽而對目標檢查無鑑別力、跨連線無屏障)皆屬實:斷言「沒收到」前須有屏障(在自己核准之通道發布並等回送),且受害者之通道須是該萬用字元會匹配者,並以對照連線證明該訊息確實送出過.
13. **機器變異(110 個)之補案與失敗路徑之衛生**:首輪存活者中屬缺口者為「預設值(埠 8080/8090)」「預設 portWeb 之 65535 界線」「`packErr` 外層備援(`message` 或 `name` 之 `toString` 拋錯者才走得到,`maskDiagErr` 對存取器拋錯者已先轉成 `[Getter/Setter]`,到不了備援)」「`report` 訊息之錯誤類別(`getDiagBriefErr` 未給 `format` 回物件,模板字串會變 `[object Object]`)」「缺 `func` 之預設值(須有一個名為 `x` 之函數才分得出)」;其餘為等價(迴圈邊界取到 `undefined` 而被非字串檢查略過、`indexOf` 不可能為 0、不可達之 `catch`).預設埠案不論成功或被占用皆可判:成功比對回傳之 `port`/`portWeb`,失敗比對錯誤之 `port`.另:斷言於 `s.end()` 之前拋出時原始連線殘留,伺服器 `close()` 等不到連線結束而使 `after` 與整個行程懸置(失敗被放大為逾時);`test/tools/rawMqtt.mjs` 以根層級掛鉤於失敗案例結束時中斷該案內開啟之連線,全部結束時再中斷剩餘者(通過之案不受影響).變異 `R8-payload-decoded-by-u8arr2str`(請求以嚴格 UTF-8 解碼)於整檔執行時使 `api-optcheck` 之測試行程不結束(mutcheck 記為 timeout),單獨跑「無效 UTF-8」案則斷言失敗(`timeout waiting packet`),另以鏡像檔與腳本重現同一路徑皆正常,停滯處未釐清(僅發生於該變異)。

## 2026-11-09 使用者端關閉、函數 reject、filterFuncs 之經驗

1. **filterFuncs 污染之修前紅**(修補前實跑):低權限先連、高權限後連 → 高權限只見 `['add']`(應為 `add/addHide/echo/group`);高權限先連、低權限後連 → 高權限呼叫 `group.mul` 得 `{ err: 'can not find: group.mul' }`;未先 getFuncs 即直接呼叫被過濾之函數 → 照樣執行(回 3).根因:`execFunction` 的 `funcs = await opt.filterFuncs(token, funcs)` 把結果指派回共用變數,且呼叫白名單 `arrHas(funcs, func)` 用同一份.修法:共用 `funcs` 啟動後不再賦值;`getAllowedFuncs(token)` 每次傳複本給 `filterFuncs`;呼叫須同時在 `funcs` 與該 token 之可用清單內.測試的 `filterFuncs` 刻意以「就地修改傳入陣列」寫法(`funcs.length = 0`),才抓得到「傳入共用本體」這類變形(變異 SM9).
2. **回覆辨識**:舊碼以 `pl.indexOf('"output"') >= 0` 辨識伺服器自己之回覆並略過.後果:(1)請求之輸入含 `"output"` 字樣(如 `{ output: 1 }` 或字串值 `'output'`)被當成回覆丟棄,使用者端永遠等待;(2)函數回傳 `0/false/''/null` 時,使用者端以 `get(data,'output')` 判斷為假而不處理;(3)函數回傳 `undefined` 時,JSON 序列化後回覆缺 `output` 鍵,被伺服器當成新請求再執行,**無窮迴圈**(實測 1.5 秒內伺服器端函數被執行 14984 次);(4)請求為非物件(如 `[]`)時,處理後之回覆是同形之非物件,亦無窮迴圈.現行:解析後以頂層是否有 `output` 鍵辨識(`Object.hasOwn`),非物件請求直接略過,`undefined` 轉 `null`,使用者端以 `!== undefined` 判斷.
3. **reject 之傳遞設計**:回覆 `{ _id, output: { err, name?, code? }, reject: true }`,`reject` 旗標與 `output` 並列(不放進 `output` 內),所以函數自己 resolve 含 `err` 鍵之資料仍為 resolve(與「函數 reject」可區分);使用者端 `Error.code` 為 `W_COMOR_REMOTE_ERROR`,不含 stack.`filterFuncs` 自己 reject 時同樣回 reject,使用者端 `opt.error` 收到該錯誤(之前為靜默等待).未知函數與不允許之函數仍 resolve `{ err: 'can not find: ...' }`(未改,避免擴大行為變更).
4. **斷線呼叫**:`client.connected` 為 false 時立即 reject(`W_COMOR_DISCONNECTED`);已送出者以 `pendings`(Map:`_id → { idc, reject }`)記錄,連線 `close`/`offline` 時依連線代號 `idc` 失敗,`close()` 時全部失敗.`publish` 之 callback 回報錯誤時也 reject.舊連線與新連線之呼叫以 `idc` 區分,重連後不會誤殺新連線之呼叫.
5. **mqtt `end` 語意**:`client.end(true, {}, cb)` 強制結束(不等待 outgoing 清空),並因 `disconnecting` 為真而停止 mqtt.js 自身之重連;`'end'` 事件在連線完全結束後發出,用於自 `clients` 集合移除.使用者端 `close()` 對「尚在連線中」之 mqtt 連線,於 `connect` 事件發現 `closed` 即 `client.end(true)`.
6. **`node:test` 之 `mock` 陷阱**(Node 24 實測):(1)`mock.method(globalThis, 'setTimeout')` 加 `mock.timers.enable` 後,`mock.restoreAll()` 再 `mock.timers.reset()`,第二輪起 `globalThis.setTimeout` 不會回到原函數,同行程後續測試之計時器全受影響.解法:`finally` 內還原後,明確把 `globalThis.setTimeout/clearTimeout` 指回載入時之原函數.另曾見一檔測試結束後行程延遲約 90 秒才退出,改為在 mock 視窗內建立 server 與 client 並明確還原後消失(確切成因未逐一拆解).(2)要驗證被測物之計時器被取消,被測物(含 server 與 client)須在 mock 視窗內建立,否則計時器是真實的,`tick` 不會觸發也沒有真正被取消.(3)測試輔助之防懸置計時器須用載入時取得之真實 `setTimeout`,否則被 mock 凍結而永不逾時.(4)`mock.timers` 僅在本機 Node 24 實測;`engines` 下限 Node 20 是否可用(文件記載約 20.4 起)為推測,需實測確認.
7. **變異驗證腳本**(`tmp/am01b/mutate.mjs`,已清除,證據留存於主控任務資料夾):對 src 逐一做單點字串替換,模式比對須先轉換為檔案之換行(client 為 CRLF、server 為 LF),替換後各跑對應測試檔,`finally` 還原並以內容比對確認.一次注入多個變異再跑,無法歸因到單一變異,宜逐一.

## 2026-12-17 aedes 1.2 → 2.1 升版要點

1. **測試全綠不代表行為沒變**:改版後原有 144 案全綠,但 2.x 另接受 MQTT 5.0(1.2.0 以 CONNACK 1 拒絕),且 v5 之發布被拒回 0x87、連線不中斷,v3/v4 仍中斷;原測試只用 v4,抓不到.升 broker 大版要另查「新接受了哪些協定版本與封包」.
2. **上限判定早於授權**:`maxSubscriptions` 之超額過濾式由 aedes 直接回失敗碼,不經 `authorizeSubscribe`;同一封包內被授權拒絕者仍占該封包之名額計算(分屬不同封包則不累積).
3. **`authorizeSubscribe` 不回呼即停讀**:aedes 依序處理同一連線之 SUBSCRIBE/UNSUBSCRIBE,任一路徑不回呼,該連線之後續封包全部停住;同步拋錯則中斷連線.本套件以單一 `try/catch` 後唯一一個 `callback` 保證.
4. **持久化行為改變**:2.x 只持久化核准之過濾式,還原時被拒者自持久化移除(1.2.0 會寫入整個封包);`clean: false` 之相關說明須依版本重核.
5. **`preConnect` 拒絕不回 CONNACK**:回錯即中斷連線,錯誤只經 `connectionError`(非 `'error'`,不監聽不會使行程結束).
6. **`ws` 公告**:升版時一併跑 `npm audit --omit=dev`;伺服端之 WebSocket 埠經 `aedes-server-factory` 用 `ws` 7.x,其修正版在其 `^7.5.0` 範圍內,更新 lockfile 即可,不需換套件.

## 2026-12-20 持久化方法之拒絕(R23、R24)

1. **aedes 2.1.0 未接 reject 之持久化呼叫只有 `connect.js` `storeWill` 之 `delWill`**(逐一 Grep `persistence\.`);包裝時先查各呼叫處是否取用回傳值(`delWill` 皆不取用,回 `undefined`).
2. **斷線時 aedes 先取消全部訂閱再發布遺囑**:本套件於 `unsubscribe` 撤銷核准,故 clean session 連線之遺囑發布一律被拒(自己通道亦然);`clean: false` 之連線 aedes 不發 `unsubscribe` 事件(`lib/handlers/unsubscribe.js` `completeUnsubscribe`),核准留著,遺囑照發——寫「遺囑行為」之敘述或測試時兩種工作階段分開驗,只驗預設值會得到不成立之「一律」.
3. **`waitUntil` 原只收同步判定式**(`while (!fn())`):傳 `async` 函式恆為真而立即通過(同日已改為 `await fn()`,async 判定式可直接傳入,見下節).
4. **子行程之等待上限(`log.wait` 預設 30 秒)與變異工具之每次逾時相同時,被殺之變異記為逾時**:重跑加 `--timeout-min 90`.

## 2026-12-20 測試埠改為空埠、`waitUntil` 等待結算值

1. **寫死之埠失敗時長得像程式缺陷**:他行程只綁 `127.0.0.1` 佔住 web port 時,Windows 允許被測 server 再綁不帶主機位址之同埠(啟動成功),`close()` 後連線卻仍連得上占用者——`api-lifecycle`「close 釋放 port」案以斷言失敗呈現,而非 `EADDRINUSE`.重現法:另一行程 `listen(埠, '127.0.0.1')` 後跑該檔(舊版 3 過 1 敗,取空埠版 4 過).
2. **占用與可綁之關係**(本機探針,Node.js v24.22.1):占用者綁 `127.0.0.1` 時,萬用位址與 `::1` 仍可綁、`127.0.0.1` 得 `EADDRINUSE`;占用者綁萬用位址時,`127.0.0.1` 與 `::1` 仍可綁、萬用位址得 `EADDRINUSE`.故「能綁成功」不代表該埠只有自己在聽,亦不能以「`127.0.0.1` 可再綁」證明某埠已釋放(改以不帶主機位址綁定或連線得 `ECONNREFUSED` 判定).
3. **`listen(0)` 不配發占用中之埠**(上列三種占用者各取 20000 次,0 次取到),取空埠不需另做連線檢查.
4. **改共用等待輔助後,先寫「原本會誤過」之案並看它紅**:`unit-helper` 以 async 恆假、第 3 次才真、拒絕三案對舊版跑得 3 敗(1 過為同步案),改後 4 過.

## 2026-12-21 R21 之 4 處固定延時改為事件或條件同步

1. **不合規位元組之案**(`api-failsafe`):原為「`Promise.race([closedPm, 300 毫秒])`」,改為本端 `sock.end()`(`rawMqtt.mjs` 之 `halfClose()`,送出已寫入之位元組後送 FIN)再等 `closedPm`:`net` 伺服端預設 `allowHalfOpen: false`,讀完全部位元組並收到 FIN 後自行結束連線,連線結束即「伺服器已處理完所送之位元組」(伺服器先前已因不合規而中斷者亦同).`openRaw` 之 `end()` 是 `destroy()`,不等已寫入者送達,不可代用.不結束已半關閉之連線只剩防懸置上限(15 秒,逾時視為失敗).
2. **「確認某事仍未發生」(`api-optcheck` 函數清單不採用)**:改等必然晚於回覆之標記訊息,再斷言映射仍未決.三處實測:(1)aedes 2.1.0 之 `'ack'` 事件於 PUBACK 與 PUBCOMP 皆帶 `packet === undefined`,於處理函數內讀 `packet.payload` 會拋錯(且錯誤被吞於 aedes 之 promise 鏈,測試只見逾時);判定改於持久化之 `outgoingClearMessageId(client, packet)` 讀入站封包之 `cmd`;(2)使用者端訂閱為 QoS 2,其自己發布之請求以 QoS 2 回送給它,其確認為 `pubcomp`,只有 QoS 1 之標記得到 `puback`;(3)標記須於回覆之發布回呼內才發布,同一連線之先後即由此保證.使用者端之 `'message'` 處理為同步、其後之綁定為微任務鏈(`genPm`),PUBACK 要經 socket 才到 broker,故到達時綁定必已完成.限制:若被測物改為以巨任務(計時器)延後採用,此標記擋不住,該改法須另以假時鐘測.
3. **測試失敗後行程不結束**:首版標記判定寫錯致逾時,該案未於 `finally` 關閉使用者端,其重連計時器使 mocha 掛住(`quiet-run` 於逾時才終止);案內建立之使用者端一律於 `finally` 關閉.
4. **遺囑紀錄之等待**(`api-will-error` T-WILL-04):自寫之 20 毫秒輪詢迴圈改為共用 `waitUntil`(判定為持久化之可觀察狀態 `getWill === undefined`).
5. **鑑別力**(各處改後之等待;`quiet-run` 之 log 於結案時清除,證據留於報告):①`settle` 不送 FIN → 該案 15 秒防懸置逾時轉紅;伺服端對每條連線延後 1 秒處理(`failChild` 暫改)→ 仍綠(20 秒);②不發布標記 → 15 秒逾時轉紅;標記延後 1 秒發布 → 仍綠(2 秒);`bindFuncs` 去掉 `isarr`(採用非陣列清單)→ 新寫法 119 毫秒內紅(`xyz` 被採用),舊寫法(1.5 秒窗口)同樣紅;③`delWill` 改為不刪 → `waitUntil` 15 秒逾時轉紅;`delWill` 延後 1 秒 → 仍綠(5 秒).變異皆於暫改後以備份還原並逐檔比對.
6. **盤點式要加 `-i` 並涵蓋 `setInterval|delay|timers/promises|Atomics.wait`**:不分大小寫才會找到 `helper.mjs` 之 `realSetTimeout`(原式 `setTimeout` 區分大小寫而漏列).

## 2026-12-22 回覆改用 cvErr、opt.token 嚴格讀取、mqtt 5.18.0(cm1209)

1. **升 Node 大版後 WebSocket 案全紅,成因不在本套件**:Node 26.15.1 之 `Readable.read(null)` 只回第一個 chunk,aedes 2.1.0 每次 `'readable'` 只讀一次而停滯.原始 ws 之測試(整封包一則訊息)照過、mqtt.js 經 ws 之案全部 `connack timeout`,容易誤判為客戶端問題.分辨法:①未改之 HEAD 對照;②探針依序排除(TCP 對 WS、伺服端有無收到位元組);③探針內只改 `conn.read` 讀到空即連通;④以 in-process `inspector.Session` 取 Node 內建函數原始碼(不開埠).處置見規則帳本 R25;影響範圍以實測界定(瀏覽器端 5 次連線、TCP 切段皆正常),不由讀碼推論.
2. **讓既有環境性失敗不擋住驗證**:以 `NODE_OPTIONS=--import=<預載>` 只在測試行程還原讀量(不動 `node_modules` 與 `src`),全套與 mutcheck 之基準即全綠;回報須同時附原樣之紅與預載後之綠,不得只報後者.
3. **mqtt 5.18.0 之超長欄位**:CONNECT 不寫出、下一 tick 發 `error`,但 `reconnectPeriod` 預設 1 秒照常重連,永遠失敗且無止境;須自行以 `reconnectPeriod: 0` 建立該連線.
4. **測試手法**:`mqtt.connect` 之匯出為不可改設之 getter,要觀察連線選項改包 `MqttClient.prototype.connect`;逐值表驅動之「原始回覆不含敏感字串」只檢查本次呼叫之後的封包,否則前案洩漏使後案一併轉紅;修前紅之 HEAD 複本以 `git archive` 解到 `tmp` 後把新測試抄進複本之 `test/`.
