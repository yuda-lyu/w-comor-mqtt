import { Aedes } from 'aedes'
import AedesServerFactory from 'aedes-server-factory'
import net from 'net'
import filter from 'lodash-es/filter.js'
import keys from 'lodash-es/keys.js'
import get from 'lodash-es/get.js'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import getDiag from 'wsemi/src/getDiag.mjs'
import pm2resolve from 'wsemi/src/pm2resolve.mjs'
import pmTimeout from 'wsemi/src/pmTimeout.mjs'
import cvErr from 'wsemi/src/cvErr.mjs'
import haskey from 'wsemi/src/haskey.mjs'
import j2o from 'wsemi/src/j2o.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import isobj from 'wsemi/src/isobj.mjs'
import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import isarr from 'wsemi/src/isarr.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import genClose from './util/genClose.mjs'
import genStallGuard from './util/genStallGuard.mjs'
import packReply from './util/packReply.mjs'


//keysOpt, 本函數宣告之opt鍵(opt.debug為true時, 其餘之鍵以固定訊息提示)
let keysOpt = ['host', 'port', 'portWeb', 'authenticate', 'filterFuncs', 'getUserIdByToken', 'checkTimeoutMs', 'funcs', 'maxMessageBytes', 'maxNodes', 'maxSubscriptions', 'stallTimeoutMs', 'onClientChange', 'debug', 'funLog', 'logDetail']


//PRE_AUTH_BYTES_MAX, 通過驗證前每條連線可收取之位元組數上限(固定, 不設選項): 五個欄位(client id、遺囑主題、遺囑內容、username、password)皆達65535位元組之CONNECT共327,699位元組, 故不因大小誤拒合法者(分段過多者另見下)
let PRE_AUTH_BYTES_MAX = 524288


//PRE_AUTH_READS_MAX, 通過驗證前每條連線可取得資料之次數上限(固定, 不設選項): 每次取得之資料各占一個Buffer, 只限位元組數不足以限制記憶體; 上列最大之CONNECT以536位元組分段約612次, 平均每段不少於81位元組者皆裝得下; 分段更碎或經WebSocket拆成極小訊息者會因次數而中斷
let PRE_AUTH_READS_MAX = 4096


//MSG_OVER_NODES, wsemi j2o於元素數超過opt.maxNodes時之完整訊息, 據以分辨「超過上限」與「無法解析」
let MSG_OVER_NODES = 'invalid v: must not have more than opt.maxNodes elements'


//stallWarned, 沒有進度之連線被中斷之警告是否已輸出(每個行程一次)
let stallWarned = false


//packFail, 伺服器端固定訊息之失敗回覆: output與reject於此一併設定, 使失敗只有一種表達(使用者端一律reject), 不逐處各寫以免漏帶reject
function packFail(msg) {
    return { output: { err: msg }, reject: true }
}


//holdSocket, 使底層socket停讀, 回傳續讀函數: ws自身亦依其收取狀態對同一socket呼叫pause與resume, 停讀期間只記下其最後之意願而不執行, 續讀時才依該意願決定是否續讀, 兩者互不蓋掉
function holdSocket(socket) {
    let want = !socket.isPaused()
    socket.pause()
    socket.pause = function() {
        want = false
        return socket
    }
    socket.resume = function() {
        want = true
        return socket
    }
    return function() {
        delete socket.pause
        delete socket.resume
        if (want) {
            socket.resume()
        }
    }
}


//cutConn, 中斷一條連線, 對conn與其底層之TCP連線皆中斷: 瀏覽器端之conn為ws之串流, ws收到不合規之框時即將conn標為已中斷, 而底層留待對端關閉(至多30秒), 此後只對conn呼叫destroy沒有作用; Node端兩者為同一物, 重複中斷無害
function cutConn(conn, socket) {
    conn.destroy()
    socket.destroy()
}


//guardPreAuth, 通過驗證前之收取量上限, 只計CONNECT本身: 自連線交來起計, 位元組數或取得資料之次數超過即中斷該連線(不回任何封包), 通過驗證後解除, 其後之大小由opt.maxMessageBytes限制
//conn為交給aedes之連線; socket為其底層之TCP連線: Node端即conn本身, aedes以conn.read()逐段取得資料, 於此計而逾上限之該段不交給aedes; 瀏覽器端為WebSocket所用者, ws先收完整則訊息才交出, 故須於底層計
//hold於CONNECT收齊時呼叫, 使其後之資料不計入: Node端由aedes停讀(client.pause)即可, 瀏覽器端另須使底層停讀; release於通過驗證時呼叫
function guardPreAuth(conn, socket) {
    let base = socket.bytesRead
    let n = 0

    function isOver() {
        n++
        if (socket.bytesRead - base <= PRE_AUTH_BYTES_MAX && n <= PRE_AUTH_READS_MAX) {
            return false
        }
        cutConn(conn, socket)
        return true
    }

    //Node端
    if (socket === conn) {
        let read = conn.read
        conn.read = function(...args) {
            let b = read.apply(conn, args)
            return b !== null && isOver() ? null : b
        }
        return {
            hold: function() {},
            release: function() {
                delete conn.read
            },
        }
    }

    //瀏覽器端
    let resume = null
    socket.on('data', isOver)
    return {
        hold: function() {
            resume = holdSocket(socket)
        },
        release: function() {
            socket.removeListener('data', isOver)
            resume()
        },
    }
}


/**
 * 建立MQTT伺服器
 *
 * 給定opt於建立時讀取一次，各鍵之處置: port、portWeb、host、authenticate、filterFuncs、getUserIdByToken給了而無效者拒絕(不取預設，避免靜默放行、改綁他埠或他址)，其餘各鍵無效者取預設。建構時之拒絕(opt無效)與監聽失敗皆以回傳之Promise reject回應，不同步拋錯；未接住者會成為未處理之rejection而使行程結束，故須await或.catch
 *
 * 身份驗證: opt.authenticate之結果(直接回傳或Promise之resolve值)恰為true才通過，其餘一律不通過(含1、'true'、{ err }、使用者物件等)，且須於opt.checkTimeoutMs內完成；連線時與每則請求以同一判定。連線時不通過者回CONNACK 5(使用者端收到後不再重連)，逾時者不回CONNACK而直接中斷連線(使用者端於5秒後重連)；請求不通過(含逾時)者回覆'can not authenticate token'，連線不中斷。要表達不通過請回傳false；拋錯、reject、逾時與非布林之結果代表檢查本身失敗，每次各回報一筆(見下)。同步函數執行中無法中斷，時限對其無效；逾時之非同步函數仍會跑完，其結果捨棄。未給opt.authenticate者任何連得上者皆可使用，於開始監聽前固定提示一次，不受opt.debug影響
 *
 * 通道授權: 每個使用者端連線只准訂閱字面通道(以'topic|'開頭且其後非空、不含'+'與'#'之主題)，其餘主題(如'#'、'+'、'$SYS/#'、'$share/g/#'、無此字首者)之訂閱被拒(該主題之SUBACK為失敗碼128，連線不中斷；'topic|+'、'topic|#'等不合MQTT主題過濾式文法者由aedes於文法檢查時整包拒絕並中斷連線)。核准之通道只記於該連線自己之核准集合，隨連線結束而清除，不以client id為鍵，故同id之後續連線不承接，而clean為false時由持久化還原之訂閱亦不核准(使用者端須於連線後重新訂閱)；只准發布(含遺囑訊息)到該連線核准集合內之通道，其餘發布與保留訊息(retain)被拒(aedes中斷該連線)，取消訂閱即撤銷該通道之核准；遺囑: clean session(MQTT預設, 本套件之使用者端亦然)之連線其遺囑一律不發布(斷線時aedes先移除該連線之訂閱而撤銷通道核准, 之後才發布遺囑, 故遺囑被拒, 發往自己通道者亦然)，clean為false之連線則斷線時核准未撤銷, 發往其已訂閱通道之遺囑仍會發布, 但不論何種session, 遺囑只在連線未送DISCONNECT封包而結束(連線中斷、keep-alive逾時、協定錯誤)時才發布, 以正常DISCONNECT斷線者(aedes收到DISCONNECT即捨棄該連線之遺囑)一律不發布, 勿依賴遺囑訊息；訊息送達時再檢查一次，不在該連線核准集合內之通道不送(涵蓋混合訂閱封包中被拒之主題與持久化佇列之殘留訊息)。故使用者端只收得到自己訂閱之通道，通道名稱為使用者端連線時隨機產生者，知道他人通道之字面名稱者仍可訂閱該通道
 *
 * 訂閱數上限: 每個使用者端連線同時訂閱之相異過濾式至多opt.maxSubscriptions個(預設10)，超出者不核准，該主題之SUBACK為失敗碼128且連線不中斷；已訂閱之主題重新訂閱不另占名額，取消訂閱即釋出名額，被授權拒絕者未成為訂閱故不累積占用(同一封包內超出上限之判定早於授權，依封包順序計，故同一個SUBSCRIBE封包內被授權拒絕之主題仍先占用該封包之名額，可使其後之過濾式因超出上限而得128，但該主題未成為訂閱，其後之封包不再占用)。本套件之使用者端每個連線只訂閱一個通道。上限以連線計，不限制單一來源之連線數(由部署端之反向代理或防火牆限制)
 *
 * 大小上限: 使用者端送來之單一MQTT封包(固定標頭加其後全部)至多opt.maxMessageBytes位元組，恰等於者照收，超過者中斷該連線且函數不執行(使用者端之該次呼叫以W_COMOR_DISCONNECTED失敗，5秒後重連)；對每一種封包生效，含帶token之連線封包，故須大於token與使用者端識別碼所占之大小，否則全部使用者端皆連不上；伺服器之回覆不受此限。portWeb另受ws套件單則訊息100 MiB之限制，設更大之值於該port無效，設較小之值者仍先收完一則WebSocket訊息再判定。通過驗證前，每條連線至多收取524288位元組且至多分4096次取得，超過即中斷；MQTT允許之最大連線封包(327699位元組)裝得下，但分段過多或經WebSocket拆成極小訊息而逾次數者除外。JSON之元素數(訊息文字中字串以外之「{」「[」「,」之個數，於解析前判定)至多opt.maxNodes個，恰等於者照收，超過者不解析、函數不執行，以固定訊息'too many elements in message'回覆該次呼叫，連線不中斷；訊息內於input之前取不到_id者(非本套件之使用者端)無從得知是哪一次呼叫，不回覆。深度不另設限，只由上列位元組數間接限制
 *
 * 送出之時限: 待送給使用者端之資料連續opt.stallTimeoutMs毫秒(預設20000)沒有任何進度之連線會被中斷，有進度者不論送多久皆不中斷。被中斷之使用者端於5秒後重連，其等待中之呼叫以W_COMOR_DISCONNECTED失敗
 *
 * MQTT協定版本: 只接受MQTT 3.1與3.1.1(本套件之使用者端為3.1.1)，其餘版本(含MQTT 5.0)之CONNECT回CONNACK 1(不支援之協定版本，格式為3.1.1)後中斷連線，不呼叫authenticate
 *
 * 收到CONNACK之前: 使用者端不等CONNACK即送出之封包先留置，驗證通過後依序處理，不通過者一則皆不處理；至多42則(aedes之queueLimit)，超過者中斷連線而不回CONNACK
 *
 * 使用者端傳來之訊息須為JSON物件，非物件者(如null、數字、字串、陣列)與無法解析者不處理亦不回覆，其餘每則請求皆有回覆。回覆只含_id、output與reject，不含請求之token、func、input與其他鍵；函數正常完成者無reject，其餘情形reject一律為true，使用者端之該次呼叫以W_COMOR_REMOTE_ERROR失敗。每則請求依序: 驗證token、取得該token可用之函數名稱、判定函數名稱(須為非空字串且同時為opt.funcs之函數與該token可用者)、取得執行者(給了opt.getUserIdByToken者)、執行。函數reject或拋錯之值以wsemi cvErr轉為{ err, name, code }: err恆為非空字串, name與code只在該值為錯誤時才可能有(code只收有限數字與非空字串), 憑證樣式與名稱為password等之鍵值先遮蔽, 函數與類別回'[Function]'(不傳原始碼), 不含stack與cause, 非錯誤之值取其文字(字串原樣, 有非空字串message之物件取該message, 其餘物件為JSON), 得不到任何文字時err為'unknown error'；函數自己resolve含err之資料者仍為正常完成
 *
 * 伺服器端自身之失敗以固定訊息回覆且皆帶reject旗標：'can not authenticate token'(驗證不通過)、'can not filter functions'(opt.filterFuncs拋錯、reject、逾時或結果非陣列)、'can not find function'(函數不存在或該token不可用)、'can not identify user'(opt.getUserIdByToken拋錯、reject、逾時或結果非非空字串)、'too many elements in message'(訊息之元素數逾opt.maxNodes)、'can not serialize output'(函數之結果無法傳輸: 函數、Symbol、toJSON回傳undefined者，以及含BigInt、循環參照、toJSON拋錯者；結果只序列化一次，送出者即所判定者)，不含使用者端傳入之token與函數名稱，亦不含原生錯誤訊息
 *
 * 瀏覽器端port收到一般HTTP請求(未要求升級為WebSocket)時，不論路徑與方法皆回426 Upgrade Required並關閉該連線；方法為CONNECT者除外，由Node.js直接關閉連線而不回應
 *
 * 執行期失敗之回報：opt.authenticate與opt.filterFuncs之檢查本身失敗(見上)、opt.getUserIdByToken未得到執行者、訊息之元素數逾opt.maxNodes、opt.onClientChange拋錯或回傳之Promise被拒絕、請求之處理與回覆之發佈失敗、兩個port於啟動後之error事件、broker之error事件、訂閱時讀取保留訊息失敗(該次訂閱之保留訊息中止送達，訂閱照常)、刪除舊遺囑失敗(連線與斷線照常進行)，皆不使行程結束(亦不影響其他連線與請求)，改交opt.funLog(msg, { fn, reason, errType, errCode }, err)回報，未給函數則用console.warn(msg, { fn, reason, errType, errCode })；msg為固定詞彙，如'[w-comor-mqtt WComorMqttServer] publish failed'；reason為'authenticate'、'filterFuncs'、'getUserIdByToken'、'onClientChange'、'execFunction'、'publish'、'server'或'broker'；errType為錯誤類別，errCode只在代碼為wsemi允許者(系統錯誤代碼與逾時之'TIMEOUT'等)時才有此鍵；err為遮蔽憑證後之錯誤。前二個引數不含錯誤訊息、stack與請求內容，err則含錯誤訊息。檢查失敗之msg依情形為'authenticate failed'、'authenticate (timeout) failed'、'authenticate (result is not a boolean) failed'，filterFuncs與getUserIdByToken者同式(非陣列為'filterFuncs (result is not an array) failed'，非非空字串為'getUserIdByToken (result is not a non-empty string) failed')；元素數逾上限者為'execFunction (too many elements in message) failed'。啟動失敗(埠被占用等)維持以回傳之Promise reject，不另回報
 *
 * @param {Object} [opt={}] 輸入設定參數物件，未給(undefined與null)視為{}而各鍵取預設，給了而非一般物件(陣列、數字、字串、函數、類別實例等)或無法讀取者拒絕invalid opt: must be a readable object
 * @param {Integer} [opt.port=8080] 輸入MQTT提供給nodejs服務的port，須為0~65535之整數(字串型整數亦可)，預設8080，0為由系統配發(實際埠見回傳之port)，給了而無效者(如-1、70000、Infinity、'0x10'、1.5)拒絕而不取預設
 * @param {Integer} [opt.portWeb=opt.port+10] 輸入MQTT提供給web服務的port，須為0~65535之整數，預設為opt.port+10，也就是8090，opt.port為0時預設亦為0，0為由系統配發(實際埠見回傳之portWeb)，給了而無效者或預設值逾65535者拒絕
 * @param {String} [opt.host] 輸入兩個port之監聽位址(主機名稱或IP)，須為非空字串，未給(undefined與null)則監聽全部網路介面，只供本機使用者應給'127.0.0.1'，給了而無效者拒絕invalid opt.host: must be a non-empty string，不改為監聽全部介面
 * @param {Function} [opt.authenticate] 輸入使用者身份認證函數，供伺服器端驗證之用，函數會傳入使用者端連線之token參數，回傳布林值或Promise，結果恰為true才通過，其餘一律不通過，判定與時限見上；連線時與每則請求皆以同一判定。未給(undefined與null)則不驗證(全部通過)並於啟動時提示一次，給了而非函數者拒絕invalid opt.authenticate: must be a function(訊息固定、不含傳入之值，不改為不驗證)
 * @param {Function} [opt.filterFuncs] 輸入依token過濾可用函數名稱之函數，傳入(token, funcs)，funcs為全部函數名稱之複本，回傳陣列或Promise，結果為該token可用之函數名稱陣列，宜逐一列出允許者，使日後新增之函數維持不開放；每次呼叫皆依該呼叫之token計算，過濾結果只對該token有效，且呼叫函數時亦以該結果驗證；reject、拋錯、逾opt.checkTimeoutMs或結果非陣列時，該次呼叫以固定訊息'can not filter functions'失敗，函數不執行；未給(undefined與null)則全部函數皆可用，給了而非函數者拒絕invalid opt.filterFuncs: must be a function(訊息固定、不含傳入之值，不改為全部可用)
 * @param {Integer} [opt.checkTimeoutMs=10000] 輸入opt.authenticate、opt.filterFuncs與opt.getUserIdByToken每次執行之時限(毫秒，各別計時)，須為1~2147483647之整數(字串型整數亦可)，未給或給了而無效者取預設10000，逾時視為不通過
 * @param {Function} [opt.getUserIdByToken] 輸入由token反查執行者之函數，傳入(token)，回傳非空字串之userId或Promise；給了則opt.funcs之函數以(input, { userId })執行，第2引數每次為新物件，不含token，亦不受input內自報之身分影響。於每次呼叫通過opt.authenticate與opt.filterFuncs之後、執行函數之前執行，結果不保留；取得函數名稱清單時不執行。結果非非空字串、拋錯、reject或逾opt.checkTimeoutMs者，函數不執行，該次呼叫以固定訊息'can not identify user'失敗。本項只回答「是誰」，能動哪些資料仍由各函數自行判定。未給(undefined與null)則函數只收到input，給了而非函數者拒絕invalid opt.getUserIdByToken: must be a function
 * @param {Object} [opt.funcs={}] 輸入伺服器端供使用者端呼叫之函數物件，各key為函數名稱，對應value為函數本體(非函數者略過)，須為一般物件(含Object.create(null)與import * as之模組命名空間)，類別實例、陣列等非一般物件視為未給，無法讀取者(讀取opt.funcs或其成員即拋錯、已撤銷之Proxy)拒絕invalid opt.funcs: must be a readable object。各函數之輸入需為單一物件，而各函數回傳皆為Promise，可通過resolve與reject回傳結果，執行不設時限。給了opt.getUserIdByToken者，函數另以第2引數{ userId }得知呼叫者，未給者只收到input；input內自報之身分不可當成授權依據；opt.filterFuncs限制的是能呼叫哪些函數，不是能動哪些資料。名稱getFuncs為保留名稱(使用者端以此取得函數名稱清單)，不列入名單，有此函數者於啟動時提示一次，不受opt.debug影響，其餘函數照常。名單與各函數於建立時取一次，其後增加、刪除或改寫opt.funcs之成員者不影響本服務，函數內之this為所給之opt.funcs。頂層名稱不可用then與toJSON(使用者端略過該名稱而無法呼叫：操作物件由Promise交出，含名為then之函數者會被當成Promise；含名為toJSON之函數者，以JSON.stringify處理該物件即送出一次呼叫)，'then.x'、'a.then'與'a.toJSON'可用；名稱任一段為constructor、prototype或__proto__者，使用者端亦略過。預設{}
 * @param {Integer} [opt.maxMessageBytes=104857600] 輸入使用者端送來之單一MQTT封包之位元組數上限，須為1~2147483647之整數(字串型整數亦可)，未給或給了而無效者取預設104857600(100 MiB)而不取不限，亦適用於帶token之連線封包，見上
 * @param {Integer} [opt.maxNodes=5000000] 輸入使用者端送來之單一訊息之JSON元素數上限(訊息文字中字串以外之「{」「[」「,」之個數)，須為正整數(字串型整數亦可)，未給或給了而無效者取預設5000000而不取不限，超過者該次呼叫以固定訊息'too many elements in message'失敗，見上
 * @param {Integer} [opt.maxSubscriptions=10] 輸入每個使用者端連線可同時訂閱之過濾式數上限，須為正整數(字串型整數亦可)，預設10，未給或給了而無效(含0、負數、非整數)者取預設10而不取不限；同一個SUBSCRIBE封包內被授權拒絕之主題仍先占用該封包之名額(見上)
 * @param {Integer} [opt.stallTimeoutMs=20000] 輸入待送給使用者端之資料沒有任何進度之時限(毫秒)，須為1~2147483647之整數(字串型整數亦可)，未給或給了而無效者取預設20000而不取不限；連續達此時限沒有進度之連線會被中斷，有進度者不中斷，連線速度低於約每秒32KB者宜加大，見上
 * @param {Function} [opt.onClientChange] 輸入使用者端連線數變更時之回呼函數，傳入(clients, opt)，clients為連線物件之複本，opt為呼叫端所給之原物件(port給0者其值仍為0，實際埠取自回傳物件)，其拋錯或回傳被拒絕之Promise時不影響連線與請求，改交funLog回報(reason為'onClientChange')
 * @param {Boolean} [opt.debug=false] 輸入是否於opt出現非預期輸入(含未宣告之鍵)時，以及連線因opt.stallTimeoutMs被中斷時(每個行程一次)輸出警告，debug、funLog、logDetail三鍵本身無效者除外(取預設而不警告)，每個行程對同一選項各一次，須恰為true才生效，預設false
 * @param {Function} [opt.funLog] 輸入警告、提示與執行期失敗之輸出函數，其拋錯與回傳之rejection皆忽略，未給或非函數則用console.warn。引數有兩種形狀: 執行期失敗為(msg, { fn, reason, errType, errCode }, err)，啟動時之提示為(msg, { fn, reason })且reason為'noAuthenticate'(未設驗證)或'reservedName'(opt.funcs含保留名稱getFuncs)；opt無效之警告為(msg, { fn, reason, key })，連線因opt.stallTimeoutMs被中斷之警告為(msg, { fn, reason })且reason為'stallTimeoutMs'，兩者須opt.debug為true才輸出。前兩者不受opt.debug影響
 * @param {Boolean} [opt.logDetail=false] 輸入未給opt.funLog時是否改以錯誤本身(遮蔽憑證後，含錯誤訊息)作為console.warn之第2引數，供除錯用，須恰為true才生效，預設false
 * @returns {Promise} 回傳Promise，於兩個port皆開始監聽後resolve為伺服器控制物件{ port, portWeb, close }，port與portWeb為實際監聽之埠，close為async函數，會立即中斷全部連線(含尚未完成連線交握者)並關閉兩個port，重複呼叫(含於onClientChange內呼叫者)回傳同一個Promise，關閉動作恰一次，執行中之函數會跑完但不回覆；opt無效、或若port被占用等原因無法監聽則reject，須await或.catch
 * @example
 *
 * import WComorMqttServer from 'w-comor-mqtt/dist/w-comor-mqtt-server.umd.js'
 *
 * function random(min, max) {
 *     return Math.floor(Math.random() * max) + min
 * }
 *
 * let opt = {
 *     port: 8080, //for mqtt nodejs server
 *     portWeb: 8090, //for mqtt web server
 *     authenticate: async (token) => {
 *         //只有true才通過, 其餘一律拒絕
 *         return ['token-of-user', 'token-of-admin'].includes(token)
 *     },
 *     filterFuncs: async (token, funcs) => {
 *         //逐一列出各使用者可呼叫之函數, 未列者(含日後新增之函數)維持不開放
 *         let allow = ['group.plus', 'group.div', 'add', 'minu']
 *         if (token === 'token-of-admin') {
 *             allow = [...allow, 'reset']
 *         }
 *         return funcs.filter((v) => allow.includes(v))
 *     },
 *     onClientChange: function(clients, opt) {
 *         console.log(`Server[port:${opt.port}][port for web:${opt.portWeb}] now clients: ${clients.length}`)
 *     },
 *     funcs: {
 *         'group.plus': function({ p1, p2 }) {
 *             return new Promise(function(resolve, reject) {
 *                 setTimeout(function() {
 *                     resolve(p1 * p2)
 *                 }, random(100, 3000))
 *             })
 *         },
 *         'group.div': function({ p1, p2 }) {
 *             return new Promise(function(resolve, reject) {
 *                 setTimeout(function() {
 *                     resolve(p1 / p2)
 *                 }, random(100, 3000))
 *             })
 *         },
 *         'add': function({ p1, p2 }) {
 *             return new Promise(function(resolve, reject) {
 *                 setTimeout(function() {
 *                     resolve(p1 + p2)
 *                 }, random(100, 3000))
 *             })
 *         },
 *         'reset': function({ p1, p2 }) {
 *             return new Promise(function(resolve, reject) {
 *                 setTimeout(function() {
 *                     resolve(p1 + p2)
 *                 }, random(100, 3000))
 *             })
 *         },
 *         'minu': function({ p1, p2 }) {
 *             return new Promise(function(resolve, reject) {
 *                 setTimeout(function() {
 *                     resolve(p1 - p2)
 *                 }, random(100, 3000))
 *             })
 *         },
 *     },
 * }
 *
 * new WComorMqttServer(opt)
 *     .then(function(srv) {
 *         //srv.close()可關閉伺服器
 *     })
 *     .catch(function(err) {
 *         console.log(err)
 *     })
 *
 */
function WComorMqttServer(opt) {


    //tag, 警告與回報訊息之前綴
    let tag = 'w-comor-mqtt WComorMqttServer'


    //opt於建立時讀取一次, 無效者以回傳之Promise reject回應(不同步拋錯, 使呼叫端以.catch或await處理)
    let port = 0
    let portWeb = 0
    let host = null
    let fnAuth = null
    let fnFilter = null
    let fnUserId = null
    let checkTimeoutMs = 10000
    let fnClientChange = null
    let diag = null
    let debug = false
    let maxMessageBytes = 104857600
    let maxNodes = 5000000
    let maxSubscriptions = 10
    let stallTimeoutMs = 20000
    let optFuncs = null //opt.funcs, 為各函數內之this
    let fns = new Map() //開放之函數(名稱對應函數本體), 只含自有且值為函數者; 名單與函數本體皆於建立時一次取妥, 其後增刪改opt.funcs不影響已建立之服務
    try {

        //rd, opt本身未給(undefined, null)視為未給而各鍵取預設; 給了而非一般物件或不可讀者, 由下方port之嚴格讀取拒絕invalid opt: must be a readable object(dspec V4)
        let rd = getOptReader(tag, opt, { known: keysOpt })

        //diag, 提示與執行期失敗之出口(與opt.debug之警告同一出口, 但不以debug為條件); 只交已讀出之兩鍵, 不把opt直接交給getDiag(其會讀到繼承鍵)
        diag = getDiag({ funLog: rd.read('funLog'), logDetail: rd.read('logDetail') }, { safeKeys: ['fn', 'reason'] })
        debug = rd.debug

        //port與portWeb, 給了而無效者拋錯, 不取預設(避免改綁他埠); 0為由系統配發
        port = rd.strictInt('port', 8080, { use: 'listenPort' }, 'an integer from 0 to 65535')
        portWeb = rd.strictInt('portWeb', null, { use: 'listenPort' }, 'an integer from 0 to 65535')
        if (portWeb === null) {
            portWeb = port === 0 ? 0 : port + 10
            if (portWeb > 65535) {
                throw new Error('invalid opt.portWeb: must be an integer from 0 to 65535, the default opt.port + 10 is out of range')
            }
        }

        //host, 與存取範圍有關, 給了而無效者拋錯, 不改為監聽全部介面
        host = rd.strict('host', null, isestr, 'a non-empty string')

        //authenticate、filterFuncs與getUserIdByToken, 與存取控制相關, 給了而無效者拋錯, 不靜默放行
        fnAuth = rd.strictFun('authenticate', null)
        fnFilter = rd.strictFun('filterFuncs', null)
        fnUserId = rd.strictFun('getUserIdByToken', null)

        //checkTimeoutMs, 上列三者每次執行之時限
        checkTimeoutMs = rd.int('checkTimeoutMs', checkTimeoutMs, { use: 'timer', min: 1 }, 'an integer from 1 to 2147483647')

        //onClientChange
        fnClientChange = rd('onClientChange', null, isfun, 'a function', 'none')

        //maxMessageBytes, 單一封包之位元組數上限, 未給或給了而無效(含0)者取預設值而非不限(aedes之0為不限)
        maxMessageBytes = rd.int('maxMessageBytes', maxMessageBytes, { min: 1, max: 2147483647 }, 'an integer from 1 to 2147483647')

        //maxNodes, 單則請求之元素數上限, 未給或給了而無效者取預設值而非不限
        maxNodes = rd.int('maxNodes', maxNodes, { min: 1 }, 'a positive integer')

        //maxSubscriptions, 每個連線可同時訂閱之過濾式數上限, 未給或給了而無效(含0)者取預設值而非不限(aedes之0為不限)
        maxSubscriptions = rd.int('maxSubscriptions', maxSubscriptions, { min: 1 }, 'a positive integer')

        //stallTimeoutMs, 待送之資料沒有進度之時限, 未給或給了而無效者取預設值而非不限
        stallTimeoutMs = rd.int('stallTimeoutMs', stallTimeoutMs, { use: 'timer', min: 1 }, 'an integer from 1 to 2147483647')

        //optFuncs, 給了而讀不到者(讀取即拋錯, 或取其原型即拋錯如已撤銷之Proxy)拒絕, 其餘非一般物件者視為未給
        rd.strict('funcs', null, (v) => Object.getPrototypeOf(v) !== undefined, 'a readable object')
        optFuncs = rd('funcs', null, isPlainObj, 'a plain object', 'none')

        //fns, 列舉與讀取成員於此處(存取器或代理物件可能拋錯, 與opt無效同樣以Promise reject回應, 不同步拋錯)
        try {
            fns = new Map(keys(optFuncs).map((k) => [k, optFuncs[k]]).filter((v) => isfun(v[1])))
        }
        catch (err) {
            throw new Error('invalid opt.funcs: must be a readable object')
        }

    }
    catch (err) {
        return Promise.reject(err)
    }


    //未設驗證之提示, 全部選項檢查通過後、開始監聽前固定一次, 不受opt.debug控制(使拼錯鍵名而未設驗證者看得出)
    if (fnAuth === null) {
        diag(`[${tag}] no verification is set, anyone who can connect can use this service; set opt.authenticate to require it`, { fn: tag, reason: 'noAuthenticate' }, undefined, 'warn')
    }


    //hasReserved, getFuncs為使用者端取得函數名稱清單所用之保留名稱, 同名之函數無法被呼叫, 故不列入名單並提示一次, 時機同上, 不受opt.debug控制
    let hasReserved = fns.delete('getFuncs')
    if (hasReserved) {
        diag(`[${tag}] opt.funcs.getFuncs is ignored, getFuncs is a reserved name`, { fn: tag, reason: 'reservedName' }, undefined, 'warn')
    }


    //funcs, 全部可用函數名稱, 依opt.funcs之次序, 其後不再改動(各token可用之函數另由getAllowedFuncs依token取得)
    let funcs = Array.from(fns.keys())


    //report, 回報執行期失敗: 第1、2引數只含固定詞彙與錯誤之安全摘要(類別與代碼, 不含錯誤訊息與stack), 第3引數為遮蔽憑證後之錯誤; 永不拋錯, funLog之拋錯與回傳之rejection皆由getDiag忽略
    function report(reason, what, err) {
        diag(`[${tag}] ${what} failed`, { fn: tag, reason, ...diag.brief(err) }, () => err, 'warn')
    }


    //callCheck, 呼叫使用方之檢查函數: 同步拋錯、reject、逾時皆轉為{ state, msg }, 只會resolve
    function callCheck(fn, ...args) {
        return pm2resolve((...a) => pmTimeout(Promise.resolve(fn(...a)), checkTimeoutMs))(...args)
    }


    //isTimeout, 只用於選擇診斷標籤與連線時之拒絕方式: 拒絕值可為任何值, 讀取拋錯者視為否, 不使該次請求失去回覆
    function isTimeout(err) {
        try {
            return get(err, 'code') === 'TIMEOUT'
        }
        catch (e) {
            return false
        }
    }


    //verify, 驗證token, 只會resolve: 恰為true才為'pass', 逾時為'timeout', 其餘為'refuse'; 結果為true與false者不留紀錄, 其餘每次一筆
    async function verify(token) {
        if (fnAuth === null) {
            return 'pass'
        }
        let r = await callCheck(fnAuth, token)
        if (r.state !== 'success') {
            let timeout = isTimeout(r.msg)
            report('authenticate', timeout ? 'authenticate (timeout)' : 'authenticate', r.msg)
            return timeout ? 'timeout' : 'refuse'
        }
        if (r.msg === true) {
            return 'pass'
        }
        if (r.msg !== false) {
            report('authenticate', 'authenticate (result is not a boolean)', new Error('invalid authenticate result: must be true or false'))
        }
        return 'refuse'
    }


    //getAllowedFuncs, 依token取得該token可用之函數名稱, 只會resolve, 取不到者(拋錯、reject、逾時、非陣列)回null而原因只交report; 過濾結果只對該token有效, 傳入filterFuncs者為複本故其就地修改不影響共用之funcs
    async function getAllowedFuncs(token) {
        if (fnFilter === null) {
            return funcs
        }
        let r = await callCheck(fnFilter, token, funcs.slice())
        if (r.state !== 'success') {
            report('filterFuncs', isTimeout(r.msg) ? 'filterFuncs (timeout)' : 'filterFuncs', r.msg)
            return null
        }
        if (!isarr(r.msg)) {
            report('filterFuncs', 'filterFuncs (result is not an array)', new Error('invalid filterFuncs result: must be an array'))
            return null
        }
        try {

            //與開放之函數取交集, 次序與重複照其結果; 用lodash之filter, 不呼叫該陣列自身之方法(可能被改寫或移除)
            return filter(r.msg, (v) => fns.has(v))

        }
        catch (err) {
            //讀取其元素即拋錯
            report('filterFuncs', 'filterFuncs', err)
            return null
        }
    }


    //getUserId, 依token取得執行者, 只會resolve, 取不到者(拋錯、reject、逾時、非非空字串)回null而原因只交report; 每次呼叫皆執行, 不快取
    async function getUserId(token) {
        let r = await callCheck(fnUserId, token)
        if (r.state !== 'success') {
            report('getUserIdByToken', isTimeout(r.msg) ? 'getUserIdByToken (timeout)' : 'getUserIdByToken', r.msg)
            return null
        }
        if (!isestr(r.msg)) {
            report('getUserIdByToken', 'getUserIdByToken (result is not a non-empty string)', new Error('invalid getUserIdByToken result: must be a non-empty string'))
            return null
        }
        return r.msg
    }


    //aedes, aedes 1.x起須經Aedes.createBroker非同步建立, 於core內賦值
    let aedes = null


    //clients
    let clients = []


    //conns, 尚未結束之連線(含未完成MQTT連線交握者), 鍵為交給aedes之連線, 值為其底層之TCP連線, 供中斷用
    let conns = new Map()


    //cutClient, aedes自行結束一條連線時(未於時限內送來CONNECT、keep-alive逾時、同id接手等)一併中斷其底層: aedes只對conn呼叫destroy, 於conn已先由ws標為已中斷者沒有作用(見cutConn); 事件之client不保證有值, 於事件監聽內拋錯會使行程結束, 故以get取值
    function cutClient(client) {
        let conn = get(client, 'conn')
        let socket = conns.get(conn)
        if (socket !== undefined) {
            cutConn(conn, socket)
        }
    }


    //changeClients, 通知opt.onClientChange: 其為使用端函數, 拋錯或回傳之rejection不得影響連線與請求(也不得成為未處理rejection而使行程結束), 失敗交report回報; 傳入之clients為複本
    function changeClients() {
        if (fnClientChange !== null) {
            pm2resolve(fnClientChange)(clients.slice(), opt)
                .then(function(r) {
                    if (r.state !== 'success') {
                        report('onClientChange', 'onClientChange', r.msg)
                    }
                })
        }
    }


    //chPrefix, 使用者端請求與回覆用之通道字首, 通道名稱為chPrefix加使用者端連線時隨機產生之字串
    let chPrefix = 'topic|'


    //isChannel, 是否為字面通道: 以chPrefix開頭, 其後非空, 且不含萬用字元'+'與'#'
    function isChannel(topic) {
        return isestr(topic) && topic.startsWith(chPrefix) && topic.length > chPrefix.length && topic.indexOf('+') < 0 && topic.indexOf('#') < 0
    }


    //channels, 各連線自己核准之通道集合, 以aedes連線物件為鍵(不以client.id為鍵, 同id之後續連線為另一物件而不承接), 連線物件被回收時一併清除
    let channels = new WeakMap()


    //approveChannel, 核准該連線訂閱之通道
    function approveChannel(client, topic) {
        let s = channels.get(client)
        if (s === undefined) {
            s = new Set()
            channels.set(client, s)
        }
        s.add(topic)
    }


    //revokeChannel, 該連線取消訂閱後撤銷其通道之核准(核准以有效訂閱為依據, 取消訂閱後不得再發布到該通道)
    function revokeChannel(client, topic) {
        try {
            let s = channels.get(client)
            if (s !== undefined) {
                s.delete(topic)
            }
        }
        catch (err) {
            //視為無須撤銷
        }
    }


    //isApproved, 該通道是否在該連線自己之核准集合內; 任何讀取失敗皆視為不在
    function isApproved(client, topic) {
        try {
            let s = channels.get(client)
            return s !== undefined && s.has(topic)
        }
        catch (err) {
            return false
        }
    }


    //authorizeSubscribe, 只准訂閱字面通道且僅限使用者端實際送出之訂閱封包; 被拒者以(null, null)回覆, 該主題之SUBACK為失敗碼128且連線不中斷
    //每條路徑(核准, 被拒, 出錯)皆呼叫callback: aedes依序處理同一連線之SUBSCRIBE與UNSUBSCRIBE, 不回呼即擋住該連線之後續封包
    //超出opt.maxSubscriptions之過濾式由aedes直接回失敗碼, 不經本函數(故亦不核准)
    //clean為false時由持久化還原之訂閱於CONNACK送出前執行(client.connackSent不為true), 不核准(不承接前一連線之訂閱, 同id接手者亦然);
    //使用者端實際送出之訂閱封包只在CONNACK送出後才被處理(aedes於connackSent為true前將封包排隊), 故以connackSent為判準, 不以connected(connected於CONNACK送出後, 待離線佇列清空才為true, 其間送達之訂閱封包若以之判定會被誤拒)
    function authorizeSubscribe(client, sub, callback) {
        let ok = false
        try {
            let topic = get(sub, 'topic')
            if (client.connackSent === true && isChannel(topic)) {
                approveChannel(client, topic)
                ok = true
            }
        }
        catch (err) {
            ok = false
        }
        callback(null, ok ? sub : null)
    }


    //authorizePublish, 只准發布(含遺囑訊息)到該連線核准集合內之通道, 其餘以錯誤回覆(aedes中斷該連線); client為null者(非連線所發之遺囑訊息)一律拒絕
    //保留訊息(retain)一律拒絕: 本套件之請求與回覆皆不保留, 保留訊息會於發布者離線後仍留在broker並送達其後訂閱該通道者
    function authorizePublish(client, packet, callback) {
        let ok = false
        try {
            ok = isChannel(get(packet, 'topic')) && isApproved(client, packet.topic) && packet.retain !== true
        }
        catch (err) {
            ok = false
        }
        if (ok) {
            callback(null)
        }
        else {
            callback(new Error('not authorized'))
        }
    }


    //authorizeForward, 送達前再檢查: 不在該連線核准集合內之通道一律不送(回傳undefined), 涵蓋混合訂閱封包中被拒之主題與clean為false之殘留訂閱與佇列
    function authorizeForward(client, packet) {
        try {
            if (isApproved(client, get(packet, 'topic'))) {
                return packet
            }
        }
        catch (err) {
            //視為不送
        }
        return undefined
    }


    //bindBroker, 綁定aedes事件
    function bindBroker() {

        //保留訊息之串流掛錯誤監聽: aedes以stream.pipe()取用(lib/handlers/subscribe.js)而不監聽來源之error, 讀取失敗即成uncaughtException使行程結束; 有監聽後該次訂閱之保留訊息中止送達, 訂閱本身照常, 錯誤交report回報
        //本服務用aedes預設之記憶體持久化且拒收保留訊息, 現行運作下沒有保留訊息可讀, 本處為預防(更換持久化時仍成立). createRetainedStream一併處理(aedes 2.2.1只用Combi)
        for (let name of ['createRetainedStream', 'createRetainedStreamCombi']) {
            let create = aedes.persistence[name].bind(aedes.persistence)
            aedes.persistence[name] = function(...args) {
                let stream = create(...args)
                stream.on('error', function(err) {
                    report('broker', 'retained stream', err)
                })
                return stream
            }
        }

        //delWill之拒絕接手: aedes於每個CONNECT以delWill(client).finally(...)刪舊遺囑(lib/handlers/connect.js storeWill)而無catch, 拒絕即成unhandledRejection使行程結束. 於此接住,
        //交report回報並回傳undefined(與「無舊遺囑」同; aedes各呼叫處皆不取用回傳值), 連線照常進行. 本服務之記憶體持久化現行不會拒絕, 本處為預防(更換持久化時仍成立)
        let delWill = aedes.persistence.delWill.bind(aedes.persistence)
        aedes.persistence.delWill = async function(...args) {
            try {
                return await delWill(...args)
            }
            catch (err) {
                report('broker', 'will deletion', err)
            }
        }

        //error, broker之error事件無監聽者時EventEmitter會拋出而使行程結束, 改交report回報
        aedes.on('error', function(err) {
            report('broker', 'broker error', err)
        })


        //client
        aedes.on('client', function(client) {
            // console.log('aedes client')

            //push
            clients.push(client)
            changeClients()

        })


        //clientDisconnect, aedes 0.x與1.x事件名皆為clientDisconnect
        aedes.on('clientDisconnect', function(client) {
            // console.log('aedes clientDisconnect')

            //cutClient
            cutClient(client)

            //刪除client
            clients = clients.filter(function(c) {
                return c !== client
            })
            changeClients()

        })


        //connectionError, 尚未登錄之連線由aedes結束者(未於時限內送來CONNECT等), 不發出clientDisconnect
        aedes.on('connectionError', cutClient)


        //subscribe
        aedes.on('subscribe', function (subscriptions, client) {
            // console.log('aedes subscribe', subscriptions)
        })


        //unsubscribe
        aedes.on('unsubscribe', function (subscriptions, client) {
            // console.log('aedes unsubscribe', subscriptions)

            //撤銷核准, subscriptions為取消訂閱之主題陣列
            if (isarr(subscriptions)) {
                for (let i = 0; i < subscriptions.length; i++) {
                    revokeChannel(client, subscriptions[i])
                }
            }

        })


        //publish, 處理全部message
        aedes.on('publish', function(packet, client) {
            // console.log('aedes publish')

            //topic
            let topic = packet.topic

            //check, 只處理使用者端請求用之通道(以chPrefix開頭)
            if (!isestr(topic) || !topic.startsWith(chPrefix)) {
                return
            }

            //pl
            let pl = packet.payload.toString('utf8')
            //console.log('get client publish', pl)

            //r, 無法解析者(state非success)與空物件須分辨; 元素數超過上限者於解析之前即失敗
            let r = j2o(pl, { returnWithStateAndMsg: true, maxNodes })

            //check, 請求須為可解析之物件, 其餘不處理亦不回覆(回覆後再被當作請求處理會形成無窮迴圈); 元素數超過上限者另行處置, client為null者係伺服器自己發佈之回覆, 不限其元素數
            if (r.state !== 'success' || !isobj(r.msg)) {
                if (r.state !== 'success' && r.msg === MSG_OVER_NODES && client) {
                    refuseOverNodes(topic, pl)
                }
                return
            }

            //data
            let data = r.msg

            //check, 伺服器自己發佈之回覆(頂層含output鍵)不再處理, 以解析後之頂層鍵判斷, 故請求之輸入內容含"output"字樣不受影響
            if (haskey(data, 'output')) {
                return
            }

            //topicUQid
            let topicUQid = topic

            //execFunction
            execFunction(topicUQid, data)
                .catch((err) => {
                    report('execFunction', 'execFunction', err)
                })

        })

    }


    //refuseOverNodes, 元素數超過上限之請求: 不解析、不執行函數, 以固定訊息回覆該次呼叫, 連線不中斷
    //input以外之部分於其前(見使用者端之packField), 只解析該部分以取得_id, 其本身即3個元素({ token, _id, func }), 故上限至少取3; 取不到者無從得知是哪一次呼叫, 同無法解析者不回覆
    function refuseOverNodes(topicUQid, pl) {
        let msg = 'too many elements in message'
        report('execFunction', `execFunction (${msg})`, new Error(msg))
        let _id = get(j2o(`${pl.slice(0, pl.indexOf(',"input":'))}}`, { maxNodes: Math.max(maxNodes, 3) }), '_id')
        if (isestr(_id)) {
            publish(topicUQid, { _id, ...packFail(msg) })
        }
    }


    //publish
    function publish(topicUQid, data) {
        // console.log('publish', topicUQid, data)

        //check, broker已關閉(例如函數執行期間伺服器被close)則無對象可回覆
        if (aedes.closed) {
            return
        }

        let packet = {
            topic: topicUQid,
            payload: packReply(data._id, data),
            qos: 2, // 0, 1, or 2
            retain: false //false不保留，true則將此訊息保留，除了發送給當前訂閱者之外，當有新訂閱者時，則將最後為1的訊息發給該新訂閱者
        }
        try {
            aedes.publish(packet, function(err) {
                // console.log('aedes.publish err', topicUQid, err)
                if (err) {
                    report('publish', 'publish', err)
                }
            })
        }
        catch (err) {
            report('publish', 'publish', err)
        }
    }


    //getReply, 處理一則請求, 回傳回覆之output與reject(只在函數沒有正常完成時為true): 驗證, 取得該token可用之函數, 判定函數名稱, 取得執行者, 執行
    async function getReply(data) {

        //token
        let token = get(data, 'token', '')

        //func
        let func = get(data, 'func', '')

        //input
        let input = get(data, 'input')

        //check, 驗證不通過(含逾時)
        if (await verify(token) !== 'pass') {
            return packFail('can not authenticate token')
        }

        //allowed, 該token可用之函數, 不影響其他token; 取不到者函數一律不執行
        let allowed = await getAllowedFuncs(token)
        // console.log('getAllowedFuncs', token, allowed)
        if (allowed === null) {
            return packFail('can not filter functions')
        }

        //getFuncs
        if (func === 'getFuncs') {
            return { output: { sys: 'sys', funcs: allowed } }
        }

        //try, 執行函數時之拒絕或拋錯, 以reject旗標回覆, 使用者端之呼叫以該錯誤reject, 不使其永遠等不到回覆
        try {

            //check, 函數名稱須為非空字串, 且同時為opt.funcs之函數名稱與該token可用者
            if (!(isestr(func) && fns.has(func) && allowed.includes(func))) {
                return packFail('can not find function')
            }

            //args, 給了opt.getUserIdByToken者另以第2引數傳入執行者, 未給者只傳入input
            let args = [input]
            if (fnUserId !== null) {
                let userId = await getUserId(token)
                if (userId === null) {
                    return packFail('can not identify user')
                }
                args.push({ userId })
            }

            //call func in opt.funcs
            let output = await Reflect.apply(fns.get(func), optFuncs, args)

            //undefined無法經JSON傳輸, 轉為null使回覆必含output鍵; 其餘無法傳輸者由packReply改以序列化失敗回覆
            return { output: (output === undefined) ? null : output }

        }
        catch (err) {

            //函數拒絕或拋錯之值經wsemi cvErr轉為可傳輸之{ err, name, code }: 先遮蔽憑證、不含stack與函數原始碼、永不拋錯、err恆為非空字串
            return { output: cvErr(err), reject: true }

        }

    }


    //execFunction, 回覆另組新物件, 只含_id、output與reject, 不以請求為底(請求之token、func、input與其他鍵不回傳, 其reject亦不沿用)
    async function execFunction(topicUQid, data) {
        // console.log('execFunction', topicUQid, data)
        let rep = await getReply(data)
        publish(topicUQid, { _id: get(data, '_id'), ...rep })
    }


    //listen, 開始監聽, 成功時resolve為實際監聽之埠(p為0者由系統配發), 失敗(如port被占用)時reject; 未給opt.host者不傳host, 監聽全部網路介面
    function listen(server, p) {
        return new Promise(function(resolve, reject) {
            function onError(err) {
                server.removeListener('listening', onListening)
                reject(err)
            }
            function onListening() {
                server.removeListener('error', onError)
                resolve(server.address().port)
            }
            server.once('error', onError)
            server.once('listening', onListening)
            if (host === null) {
                server.listen(p)
            }
            else {
                server.listen(p, host)
            }
        })
    }


    //closeServer, 停止接受新連線, 並待現有連線結束後resolve
    function closeServer(server) {
        return new Promise(function(resolve) {
            if (!server.listening) {
                resolve()
                return
            }
            server.close(function() {
                resolve()
            })
        })
    }


    //core
    async function core() {

        //guards, 各連線通過驗證前之收取量上限, 以交給aedes之連線為鍵
        let guards = new WeakMap()

        //stall, 各連線之送出進度檢查
        let stall = genStallGuard(stallTimeoutMs)

        //preConnect, CONNECT已收齊, 其後由aedes依序檢查協定版本與遺囑主題, 皆通過者才呼叫authenticate
        function preConnect(client, packet, callback) {

            //驗證完成前不再讀取(通過後由aedes續讀): MQTT允許使用者端不等CONNACK即接著送訊息, 其後之資料不得計入通過驗證前之上限; aedes自身於開始驗證時才停讀, 收齊CONNECT至該時之間仍會讀入
            client.pause()
            guards.get(client.conn).hold()

            //只接受MQTT 3.1與3.1.1(protocolVersion 3與4): aedes 2.x另接受MQTT 5.0, 其發布被拒時回0x87而不中斷連線, 且有工作階段到期與遺囑延遲等機制, 本服務之通道授權未以MQTT 5.0定義, 故不開放(預設拒絕)
            //其餘版本改為aedes不支援之6, 由aedes回CONNACK 1(不支援之協定版本)後中斷連線; 於此直接以錯誤回呼者不回CONNACK, 使用者端看不出原因
            if (packet.protocolVersion !== 3 && packet.protocolVersion !== 4) {
                packet.protocolVersion = 6
            }

            //不可能發布之遺囑(主題非字面通道或層數超過aedes之上限, 見authorizePublish)先移除, 連線照常驗證: 主題含'+'、'#'、為空或層數過多者, aedes於驗證前即中斷連線而不回CONNACK
            let topic = get(packet, 'will.topic', '')
            if (!isChannel(topic) || topic.split('/').length > client.broker.maxTopicLevels) {
                packet.will = undefined
            }

            callback(null, true)
        }

        //aedes, authenticate與三道授權於建立時給予, 不留待後續賦值之空窗
        aedes = await Aedes.createBroker({
            authenticate: function (client, username, password, callback) {
                //console.log('authenticate', username, password.toString('utf8'))

                //token, from username
                let token = username

                //verify永不reject, callback拋錯時亦不成為未處理之rejection
                verify(token)
                    .then(function(r) {

                        //逾時者不回CONNACK而直接中斷: 使用者端收到CONNACK 5後不再重連, 而逾時可能只是檢查暫時停頓, 中斷同樣是拒絕但使用者端會重連
                        //連線已被標為中斷者亦不再回覆: CONNECT與不合規之WebSocket框同時到達時, 驗證期間conn即由ws標為已中斷, 交aedes回覆或結束皆中斷不到其底層, 故由cutClient中斷
                        if (r === 'timeout' || client.conn.destroyed) {
                            cutClient(client)
                            return
                        }

                        if (r === 'pass') {
                            guards.get(client.conn).release()
                        }
                        callback(null, r === 'pass')
                    })
                    .catch(function(err) {
                        report('authenticate', 'authenticate', err)
                    })

            },
            preConnect,
            maximumPacketSize: maxMessageBytes,
            maxSubscriptions,
            drainTimeout: 0, //aedes自第一次未排空起計至全部排空, 送得慢而有進度者亦會逾時, 故關閉而改由stall判定
            authorizeSubscribe,
            authorizePublish,
            authorizeForward,
        })

        //bindBroker
        bindBroker()

        //closed, 是否已開始關閉
        let closed = false

        //handle, 兩個port之連線皆經此才交給aedes; conn為交給aedes之連線, socket為其底層之TCP連線
        function handle(conn, socket, req) {

            //check, 已開始關閉後才到之連線直接中斷, 不交給aedes; 掛錯誤監聽: 中斷後仍可能因緩衝內之不合規資料而發出error, 無監聽者即使行程結束
            if (closed) {
                conn.on('error', function() {})
                cutConn(conn, socket)
                return
            }

            //conns
            conns.set(conn, socket)
            conn.once('close', function() {
                conns.delete(conn)
            })

            guards.set(conn, guardPreAuth(conn, socket))

            //stall, 待送之資料逾時限沒有進度者中斷; 警告為固定詞彙, 不含使用者端之識別與訊息內容
            stall.watch(socket, function() {
                if (debug && !stallWarned) {
                    stallWarned = true
                    diag(`[${tag}] a connection is closed, no data could be sent to it within opt.stallTimeoutMs`, { fn: tag, reason: 'stallTimeoutMs' }, undefined, 'warn')
                }
                cutConn(conn, socket)
            })

            aedes.handle(conn, req)
        }

        //serverNode
        let serverNode = net.createServer(function(conn) {
            handle(conn, conn)
        })

        //serverBrowser
        let serverBrowser = AedesServerFactory.createServer({
            handle: function(conn, req) {
                handle(conn, conn._socket, req)
            },
        }, {
            ws: true, //經由websocket提供給瀏覽器端通訊
        })

        //request, 一般HTTP請求(未要求升級)回426並關閉該連線, 不收其本體: 無監聽者時請求一直懸著; 升級請求走upgrade事件, 不受影響
        serverBrowser.on('request', function(req, res) {
            let body = 'Upgrade Required'
            res.writeHead(426, { 'Content-Length': body.length, 'Content-Type': 'text/plain', 'Connection': 'close' })
            res.end(body)
        })

        //started, 兩個port皆開始監聽後才回報server之error事件(啟動失敗由listen之reject回應)
        let started = false

        //error, 啟動後server之error事件無監聽者時EventEmitter會拋出而使行程結束, 改交report回報
        function onServerError(err) {
            if (started) {
                report('server', 'server error', err)
            }
        }
        serverNode.on('error', onServerError)
        serverBrowser.on('error', onServerError)

        //close, 關閉服務, 重複呼叫與於onClientChange內重入者皆回傳同一個Promise
        let close = genClose(async function() {
            closed = true

            //先停止接受新連線
            let pmNode = closeServer(serverNode)
            let pmBrowser = closeServer(serverBrowser)

            //關閉aedes並中斷已完成連線交握之使用者端
            await new Promise(function(resolve) {
                aedes.close(function() {
                    resolve()
                })
            })

            //中斷其餘連線: aedes只關閉已完成連線交握者, 不中斷則須等其逾時
            conns.forEach(function(socket, conn) {
                cutConn(conn, socket)
            })

            //待兩個server之連線皆結束
            if (isfun(serverBrowser.closeAllConnections)) {
                serverBrowser.closeAllConnections()
            }
            await Promise.all([pmNode, pmBrowser])

            stall.stop()

        })

        //show, 啟動輸出之主機, 未給opt.host者為localhost, IPv6位址加方括號
        let show = host === null ? 'localhost' : host
        if (net.isIPv6(show)) {
            show = `[${show}]`
        }

        //listen, 其後port與portWeb為實際監聽之埠
        let portNode = 0
        let portBrowser = 0
        try {
            portNode = await listen(serverNode, port)
            console.log(`Server running for node at: mqtt://${show}:${portNode}`)
            portBrowser = await listen(serverBrowser, portWeb)
            console.log(`Server running for browser at: mqtt://${show}:${portBrowser}`)
        }
        catch (err) {
            await close()
            throw err
        }

        started = true

        return { port: portNode, portWeb: portBrowser, close }
    }


    return core()
}


export default WComorMqttServer
