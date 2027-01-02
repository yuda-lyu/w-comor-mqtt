import mqtt from 'mqtt'
import attempt from 'lodash-es/attempt.js'
import get from 'lodash-es/get.js'
import has from 'lodash-es/has.js'
import isEqual from 'lodash-es/isEqual.js'
import isObject from 'lodash-es/isObject.js'
import some from 'lodash-es/some.js'
import sortBy from 'lodash-es/sortBy.js'
import toPath from 'lodash-es/toPath.js'
import each from 'lodash-es/each.js'
import keys from 'lodash-es/keys.js'
import genPm from 'wsemi/src/genPm.mjs'
import genErr from 'wsemi/src/genErr.mjs'
import getErrorMessage from 'wsemi/src/getErrorMessage.mjs'
import chkOrmStr from 'wsemi/src/chkOrmStr.mjs'
import genID from 'wsemi/src/genID.mjs'
import evem from 'wsemi/src/evem.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import j2o from 'wsemi/src/j2o.mjs'
import isarr from 'wsemi/src/isarr.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import str2u8arr from 'wsemi/src/str2u8arr.mjs'
import genClose from './util/genClose.mjs'
import packField from './util/packField.mjs'


//isEncodable, 須為可經encodeURIComponent編碼之非空字串(含孤立之代理碼元者無法編碼)
//chkOrmStr之名稱雖帶Orm, 實為通用之字串良構檢核; NUL可編碼, 故不檢
function isEncodable(v) {
    return isestr(v) && chkOrmStr(v, { nul: false }) === null
}


//ERR_URL, 網址無法使用之固定訊息(不含傳入之值與原生錯誤之文字)
let ERR_URL = 'invalid opt.url: can not create a connection'


//RE_URL, 網址須為〔協定://帳密@主機:埠〕加其餘部分, 各組依序為協定、主機、埠、其餘部分; 帳密(主機前至最後一個@)不取用, 其內之/、\、?、#須以百分比編碼, 未編碼者即為主機段之結束(如mqtt://u:p/x@主機不符)
//協定只收所列七種(不分大小寫), 皆連往所寫之主機; 其餘之協定由mqtt自行猜測傳輸方式, 故不收
let RE_URL = /^(mqtts?|tcp|ssl|tls|wss?):\/\/(?:[^/\\?#]*@)?(\[[^/\\?#@]+\]|[^/\\?#@:%]+)(?::(\d*))?(?=[/\\?#]|$)(.*)$/is


//RE_HOST, 解析後之主機須為英數、-、_、.(其他語文之名稱已轉為xn--形式), 或方括號內之IPv6位址
let RE_HOST = /^(?:[a-z0-9._-]+|\[[0-9a-f:]+\])$/


//readUrl, 讀取網址為{ host, url }, 不可用者回傳null
//url以解析後之主機重新組出, 供mqtt連線: mqtt於Node.js與瀏覽器各用一份網址解析, 對特殊字元或過長之主機會截斷或清空而改連他處, 故檢查者與連線者須為同一個主機
//主機以http:解析: 較舊之瀏覽器對非標準協定(如mqtt:)不解析出主機
function readUrl(v) {
    let s = v.trim()

    //check, 去頭尾空白後任何一處含空白、控制字元或看不見之格式字元(如U+200B、U+00AD)者不收: 網址之解析會默默移除其中之定位、換行與主機內之格式字元, 所連者即為另一個名稱, 故須先判定
    if (/[\s\p{Cc}\p{Cf}]/u.test(s)) {
        return null
    }

    let m = RE_URL.exec(s)
    if (m === null) {
        return null
    }
    let [, protocol, name, port = '', rest] = m
    let host = ''
    try {
        host = new URL(`http://${name}`).hostname
    }
    catch (err) {
        return null
    }

    //check, 名稱總長與各段之上限為DNS所定
    if (!RE_HOST.test(host) || host.length > 253 || host.split('.').some((s) => s.length > 63)) {
        return null
    }

    //check, 埠0者mqtt會當成未寫埠而改用預設埠
    if (port !== '' && (Number(port) < 1 || Number(port) > 65535)) {
        return null
    }

    return { host, url: `${protocol}://${host}${port === '' ? '' : `:${Number(port)}`}${rest}` }
}


//bindFuncs, 由函數名單建立操作物件, genFunc(name)須回傳呼叫該名稱之函數; 結果與名單次序無關, 無法綁定之名稱略過, 不拋錯
//同族套件用同一份, 故只用lodash-es與傳入之genFunc
function bindFuncs(funcs, genFunc) {
    let wo = {}

    //items, 名稱依lodash之路徑規則解讀(a.b與a["b"]為同一處), 其後一律以路徑判斷; 不是字串者不取, 空字串與過長而使toPath拋錯者(attempt回傳Error)沒有任何一段, 於下方不會綁定
    let items = funcs
        .filter((name) => typeof name === 'string')
        .map((name) => ({ name, path: attempt(toPath, name) }))

    //sortBy, 段數少者先, 使上層名稱(如user)先於其下層(如user.group)綁定, 兩者皆可呼叫; 其後依名稱長度與名稱, 使同一處有多種寫法時取用固定者
    items = sortBy(items, ['path.length', 'name.length', 'name'])

    items.forEach(function({ name, path }) {

        //check, 整條路徑只有then或toJSON一段者不綁定, then.x與a.then等多段者不受限: 操作物件由Promise交出, 有名為then之函數者會被當成thenable, 使建構永不落定且該函數被自動呼叫; 有名為toJSON之函數者, 對操作物件執行JSON.stringify即送出一次呼叫
        if (isEqual(path, ['then']) || isEqual(path, ['toJSON'])) {
            return
        }

        //check, 任一段為不可用之名稱(同lodash之set)者整個略過; 須於建立任何一層之前判定, 否則留下空的上層
        if (some(path, (key) => ['__proto__', 'constructor', 'prototype'].includes(key))) {
            return
        }

        //o, 沿路徑逐段往下, 只走自有屬性, 故各段恆為本函數所建立之物件或已綁定之函數
        let o = wo
        for (let i = 0; i < path.length; i++) {
            let key = path[i]

            //check, 上一段為函數本身之屬性(如user.name)則無法再往下; 其時各層皆為原有, 尚未建立任何一層
            if (!isObject(o)) {
                return
            }

            //已有自有屬性者保留, 沒有者於此建立: 最後一段為函數, 其餘為普通物件(下一段為數字者亦同, 不建立陣列); 用defineProperty則同名之繼承屬性為唯讀或存取器時仍可建立
            if (!has(o, [key])) {
                let value = i === path.length - 1 ? genFunc(name) : {}
                Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true })
            }

            o = o[key]
        }

    })

    return wo
}


//callUser, 呼叫使用者之回呼: 拋錯者於下一輪事件迴圈原樣拋出(Node.js預設仍結束行程), 不打斷本套件之重連、取名單與各呼叫之落定
function callUser(fn, ...args) {
    if (!isfun(fn)) {
        return
    }
    try {
        fn(...args)
    }
    catch (err) {
        setTimeout(() => {
            throw err
        }, 0)
    }
}


//keysOpt, 本函數宣告之opt鍵(opt.debug為true時, 其餘之鍵以固定訊息提示)
let keysOpt = ['url', 'token', 'open', 'close', 'error', 'reconn', 'debug', 'funLog']


//MQTT_FIELD_BYTES_MAX, MQTT之CONNECT欄位上限(位元組); username(即token)逾此長者mqtt不寫出CONNECT而發error
let MQTT_FIELD_BYTES_MAX = 65535


/**
 * 建立MQTT使用者(Node.js與Browser)端物件
 *
 * 給定opt於建立時讀取一次且不寫回。opt.token識別使用者、opt.url決定連往何處: 給了而無效(含opt本身給了而非一般物件)時，回傳之Promise以固定訊息之錯誤reject，不建立連線、不讀其餘之鍵、不呼叫任何回呼；opt.debug與opt.funLog為診斷設定，先於三者讀取(debug為true時並先就未宣告之鍵輸出警告)，不在此限。其餘各鍵無效者取預設。呼叫伺服器端函數之Promise於下列情形reject(函數沒有正常完成者一律reject，不以resolve之內容表示失敗)，錯誤物件之code供程式判斷:
 * 'W_COMOR_INVALID_INPUT': 不送出。輸入無法傳輸，訊息為'can not serialize input': 無法序列化(如BigInt、循環參照)，或序列化後消失(函數、Symbol、toJSON回傳undefined者；undefined與未給者以null送出，不在此列)；或送出時拋錯；
 * 'W_COMOR_DISCONNECTED': 使用者端斷線期間之呼叫(不排隊，立即失敗)，或已送出而等待回覆時連線中斷，訊息不含原生錯誤之訊息；連線被拒絕而不再重連(伺服器端不接受該連線，如驗證不通過，或opt.token逾MQTT之上限)且尚未取得函數名稱清單者，建構所回傳之Promise亦以此code失敗(訊息為固定詞彙，不含網址與token；opt.error照常通知)，須另行建立才能再連線；
 * 'W_COMOR_CLOSED': 已close，含於輸入序列化時由其toJSON或存取器呼叫close者；
 * 'W_COMOR_REMOTE_ERROR': 伺服器端回覆失敗，含伺服器端函數reject或拋錯、token驗證不通過('can not authenticate token')、找不到函數或該token不可用('can not find function')、取得該token可用之函數失敗('can not filter functions')、伺服器端無法識別執行者('can not identify user')、訊息之元素數逾伺服器端之上限('too many elements in message')、結果無法傳輸('can not serialize output')、回覆既無output亦無reject('invalid reply')，錯誤訊息為伺服器端回傳之err之文字，無文字時為'unknown error'；伺服器端函數之錯誤名稱與code有給者分別為remoteName與remoteCode。
 * 伺服器端函數自己resolve含err之資料者仍為resolve。
 *
 * 每次連線後以函數名稱getFuncs向伺服器端取得函數名稱清單，回覆之output須為{ sys: 'sys', funcs: 陣列 }(自寫伺服器端者亦須如此)，其他形狀視為取得失敗，陣列內非字串或空字串之元素略過。名稱以路徑解讀(同lodash之toPath)，各層皆為一般物件('a.0'之a亦同，不是陣列)，'a.b'與'a["b"]'等同指一處者只提供其一；上層名稱(如user)與其下層(如user.group)皆可用，綁定結果與清單之次序無關；下列名稱略過而不提供，其餘函數照常可用，皆不通知opt.error: 與函數本身之屬性同名者(如有user時之user.name、user.length)，任一段為constructor、prototype或__proto__者(整個略過，不留下空的上層)，以及路徑只有then或toJSON一段者(操作物件由Promise交出，含名為then之函數者會被當成Promise；含名為toJSON之函數者，以JSON.stringify處理該物件即送出一次呼叫；'then.x'、'a.then'與'a.toJSON'照常)。取得清單失敗(驗證不通過、取得可用函數失敗、回覆非清單)時，opt.error每條連線恰收到一次code為'W_COMOR_REMOTE_ERROR'之錯誤，連線不中斷、不自行重試，回傳之Promise不落定；其後斷線者照常重連並重新取得。失敗之原因只經opt.error通知，沒有可用之opt.error(未給或非函數)者，opt.debug為true時輸出一次固定訊息之警告(每個行程一次，不含原因)，未給opt.error又未開opt.debug者看不出原因；尚未取得過清單時之連線失敗(含連線被拒絕)亦依此警告，已取得後之重連失敗只通知opt.error。離線後每5秒重連一次。先前取得之函數恆經當前之連線送出：於opt.open內(含重連後)即可呼叫，通道訂閱完成前之呼叫先留置，完成後依序送出；重連後取得清單失敗者，先前取得之函數仍可呼叫，能否執行由伺服器端判定。
 *
 * opt.open、opt.close、opt.error、opt.reconn拋錯者，不影響本套件之重連、取得函數名稱清單與各呼叫之落定；該錯誤不被隱藏，於下一輪事件迴圈原樣拋出，Node.js預設會使行程結束，不欲如此者須於回呼內自行攔下。
 *
 * @param {Object} opt 輸入設定參數物件
 * @param {String} [opt.url='mqtt://localhost:8080'] 輸入MQTT伺服器網址，未給(undefined、null)取預設'mqtt://localhost:8080'，若由瀏覽器Browser連線，則需連MQTT WebSocket伺服器；給了須為非空字串，否則(含讀取拋錯)回傳之Promise以Error('invalid opt.url: must be a non-empty string')reject，不改連預設網址；須為〔協定://主機〕之形式，協定可用'mqtt:'、'mqtts:'、'tcp:'、'ssl:'、'tls:'、'ws:'、'wss:'(不分大小寫)，主機只可含英數、'-'、'_'、'.'(其他語文之名稱先轉為'xn--'形式再判定；含其餘字元者底層套件會把主機截斷)或為方括號內之IPv6位址，不逾253字元且各段不逾63字元，埠須為1至65535或不寫；使用者名稱與密碼不使用，其內之/、\、?、#須以百分比編碼，未編碼者即為主機段之結束，網址因而無效或指向另一個主機；去頭尾空白後任何一處不可含空白、控制字元或格式字元(如零寬空格)，須以百分比編碼；不符者(如'not a url'、漏寫協定之'localhost:8080'、其他協定之'http://主機'、斜線數不對之'ws:/主機'與'ws:///主機'、不含主機之'mqtt://'、範本字串忘了代入之'mqtt://${host}:8080')、無法解析者、首次建立連線即拋錯者，以Error('invalid opt.url: can not create a connection')reject並停止，不重試、不呼叫reconn與error(訊息皆不含傳入之值)；主機為IPv6者須帶方括號，如'ws://[::1]:8090'；網址內之使用者名稱與密碼一律不用，識別使用者只用opt.token
 * @param {String} [opt.token='*'] 輸入使用者認證用token，連線與每則請求皆只送出此值，不受opt.url內之使用者名稱與密碼影響，未給(undefined、null)取預設'*'；給了須為非空且可經encodeURIComponent編碼之字串(含孤立代理碼元者不可)，否則(含讀取拋錯)回傳之Promise以Error('invalid opt.token: must be a non-empty well-formed string')reject(訊息不含傳入之值)，opt給了而非一般物件則以Error('invalid opt: must be a readable object')reject。UTF-8編碼逾65535位元組者超過MQTT之欄位上限而無法連線: opt.error回報一次、不重連、回傳之Promise以code為'W_COMOR_DISCONNECTED'之Error reject。預設'*'
 * @param {Function} [opt.open] 輸入監聽open函數；拋錯之處置見上，opt.close、opt.error、opt.reconn亦同
 * @param {Function} [opt.close] 輸入監聽close函數；同一次斷線若另觸發opt.error，兩回呼之先後不保證
 * @param {Function} [opt.error] 輸入監聽error函數，同一次斷線若另觸發opt.close，兩回呼之先後不保證；傳入err: 連線層之錯誤為下層之原值(如連線時驗證不通過為mqtt之錯誤，code為數字5，其後不再重連，尚未取得函數名稱清單者回傳之Promise另以'W_COMOR_DISCONNECTED'失敗；訂閱失敗為字串)；未獲接受即中斷之連線(WebSocket握手被反向代理拒絕、對端接受連線後隨即關閉、伺服器端未回應即中斷等)下層不交出錯誤，於每一段連不上之期間以code為'W_COMOR_DISCONNECTED'、訊息為'connection is closed before it is accepted, will reconnect'之Error通知一次，其後照常重連；取得函數名稱清單失敗為code為'W_COMOR_REMOTE_ERROR'之Error(見上)
 * @param {Function} [opt.reconn] 輸入監聽reconn函數
 * @param {Boolean} [opt.debug=false] 輸入是否輸出警告: opt出現非預期輸入(含未宣告之鍵；debug、funLog兩鍵本身無效者除外，取預設而不警告)，與沒有可用之opt.error而取得函數名稱清單失敗(含尚未取得時之連線失敗)，每個行程對同一選項各一次，須恰為true才生效，預設false
 * @param {Function} [opt.funLog] 輸入opt.debug所述警告之輸出函數，格式為(msg, { fn, reason, key })=>{}，opt.debug為true時才輸出，未給則用console.warn
 * @returns {Promise} 回傳Promise，resolve為映射伺服器端可用函數之物件，各函數輸入皆為單一物件，各函數回傳皆為Promise，用resolve與reject處理回傳結果；opt、opt.token或opt.url無效時(見各鍵)，與連線被拒絕而不再重連且尚未取得函數名稱清單時reject，請一併處理.catch；取得函數名稱清單失敗而連線仍在者不落定，由opt.error通知。呼叫之reject之err為Error物件，err.code可辨識原因，見上。此Promise另帶close函數(async)，呼叫後停止重連、使等待回覆之呼叫以'W_COMOR_CLOSED'失敗、結束全部連線，重複呼叫(含關閉途中呼叫者)回傳同一個Promise，close後不再觸發open/close/error/reconn回調；請先保留此Promise之參考再接.then
 * @example
 *
 * import WComorMqttClient from 'w-comor-mqtt/dist/w-comor-mqtt-client.umd.js'
 *
 * //opt
 * let opt = {
 *     url: 'mqtt://localhost:8080',
 *     token: 'token-of-user',
 *     open: function() {
 *         console.log('client: open')
 *     },
 *     close: function() {
 *         console.log('client: close')
 *     },
 *     error: function(err) {
 *         console.log('client: error:', err)
 *     },
 *     reconn: function() {
 *         console.log('client: reconn')
 *     },
 * }
 *
 * //WComorMqttClient, 保留Promise之參考則可呼叫client.close()關閉使用者端
 * let client = new WComorMqttClient(opt)
 * client
 *     .then(function(wo) {
 *         console.log('client: funcs: ', wo)
 *
 *         function core(ps) {
 *             wo.group.plus(ps)
 *                 .then(function(r) {
 *                     console.log('client: plus(' + JSON.stringify(ps) + ')=' + r)
 *                 })
 *                 .catch(function(err) {
 *                     console.log('client: plus: catch: ', err)
 *                 })
 *             wo.group.div(ps)
 *                 .then(function(r) {
 *                     console.log('client: div(' + JSON.stringify(ps) + ')=' + r)
 *                 })
 *                 .catch(function(err) {
 *                     console.log('client: div: catch: ', err)
 *                 })
 *             wo.add(ps)
 *                 .then(function(r) {
 *                     console.log(`client: add(${JSON.stringify(ps)})=${r}`)
 *                 })
 *                 .catch(function(err) {
 *                     console.log('client: add: catch: ', err)
 *                 })
 *             wo.minu(ps)
 *                 .then(function(r) {
 *                     console.log(`client: minu(${JSON.stringify(ps)})=${r}`)
 *                 })
 *                 .catch(function(err) {
 *                     console.log('client: minu: catch: ', err)
 *                 })
 *         }
 *
 *         let i = 100
 *         setInterval(function() {
 *             i += 1
 *             core({
 *                 p1: i,
 *                 p2: 10,
 *             })
 *         }, 1000)
 *
 *     })
 *     .catch(function(err) {
 *         console.log('client: catch', err)
 *     })
 *
 */
function WComorMqttClient(opt) {
    let pm = genPm()
    let id = '' //全域儲存當前client id
    let wo = {} //回傳操作物件
    let gotFuncs = false //是否已取得過函數名單
    let first = true //是否尚未建立過連線物件
    let closed = false //是否已呼叫close
    let timers = new Set() //斷線重連之計時器
    let clients = new Set() //尚未結束之mqtt連線
    let unaccepted = false //本段連不上之期間是否已通知過「未獲接受即中斷」, 連上後重新起算
    let pendings = new Map() //已發出而等待回覆之呼叫, key為呼叫_id, value為{ idc, reject }
    let execNow = null //當前連線之execFunction, 建立連線物件後才有


    //notify, 通知使用者之回呼, 已關閉者不通知; 每一處通知皆經此, 不逐處各判以免漏判
    function notify(fn, ...args) {
        if (!closed) {
            callUser(fn, ...args)
        }
    }


    //close, 關閉使用者端, 掛於建構所回傳之Promise, 重複呼叫與重入皆回傳同一個Promise; 須先於任何提早返回
    //停止重連計時器, 使等待回覆之呼叫失敗, 結束全部連線, 之後不再連線與重連
    pm.close = genClose(async function() {

        //closed
        closed = true

        //停止重連計時器
        timers.forEach(function(timer) {
            clearTimeout(timer)
        })
        timers.clear()

        //使等待回覆之呼叫失敗
        failPendings(null, 'W_COMOR_CLOSED', 'client is closed before getting the reply')

        //結束全部連線(強制, 同時停止mqtt自身之重連), 待其結束
        await Promise.all(Array.from(clients).map(function(client) {
            return new Promise(function(resolve) {
                client.end(true, {}, function() {
                    resolve()
                })
            })
        }))

    })


    //ev
    let ev = evem()


    //rd, opt於建立時讀取一次, 不寫回呼叫端之opt
    let rd = getOptReader('w-comor-mqtt WComorMqttClient', opt, { known: keysOpt })


    //token與url, 識別使用者與決定連往何處(token隨之送往該處)之鍵以rd.strict先讀: 未給(undefined、null)取預設, 給了而無效(含opt本身非一般物件)則以rd.strict所拋之錯誤(訊息為固定詞彙不含傳入之值)reject建構所回傳之Promise, 並於此結束(不讀其餘之鍵、不建立連線、不起重連計時器)
    let token = '*'
    let url = ''
    let host = ''
    try {
        token = rd.strict('token', '*', isEncodable, 'a non-empty well-formed string')
        let r = readUrl(rd.strict('url', 'mqtt://localhost:8080', isestr, 'a non-empty string'))
        if (r === null) {
            throw new Error(ERR_URL)
        }
        url = r.url
        host = r.host
    }
    catch (err) {
        pm.reject(err)
        return pm
    }


    //tokenOverlong, 逾MQTT欄位上限之token永遠無法連線, 故該連線不由mqtt自行重連(否則每秒固定重試且無止境), 由opt.error回報一次, 其連線隨即永久終止(見close事件)
    let tokenOverlong = str2u8arr(token).length > MQTT_FIELD_BYTES_MAX


    //transformWsUrl, 主機為IPv6者由此組出WebSocket之網址: mqtt取自網址之主機不帶方括號, 用以組網址即無法解析
    //是否經WebSocket不由協定判斷(mqtt之瀏覽器建置檔將mqtt:等亦改走WebSocket), 故凡IPv6者皆給, 不經WebSocket者mqtt不呼叫
    let transformWsUrl = (u, o) => `${o.protocol}://${host}:${o.port}${o.path}`


    //其餘之鍵無效者取預設
    let fOpen = rd('open', null, isfun, 'a function', 'none')
    let fClose = rd('close', null, isfun, 'a function', 'none')
    let fError = rd('error', null, isfun, 'a function', 'none')
    let fReconn = rd('reconn', null, isfun, 'a function', 'none')


    //genRemoteErr, 伺服器端回覆失敗之錯誤, 訊息取自output.err之文字: 對端之err可為任何JSON值, getErrorMessage永不拋錯, 無文字者用固定訊息(genErr不收空字串)
    function genRemoteErr(output, extra) {
        return genErr('W_COMOR_REMOTE_ERROR', getErrorMessage(get(output, 'err')) || 'unknown error', extra)
    }


    //notifyNoFuncs, 取得函數名單失敗之唯一出口: 通知opt.error, 沒有可用者則於opt.debug為true時警告, 每個行程一次(由rd.warn去除重複), 訊息為固定詞彙; 已關閉者皆不做
    function notifyNoFuncs(err) {
        if (closed) {
            return
        }
        if (fError === null) {
            rd.warn('error', 'a function to receive why the function list can not be obtained', 'none')
        }
        notify(fError, err)
    }


    //notifyError, 連線失敗之通知: 名單尚未取得者亦為取得名單失敗, 經notifyNoFuncs; 已取得者只通知opt.error
    function notifyError(err) {
        if (gotFuncs) {
            notify(fError, err)
        }
        else {
            notifyNoFuncs(err)
        }
    }


    //genFunc, 建立呼叫伺服器端函數func之函數, 恆經當前之連線送出: 重連後先前取得之函數立即可用, 不待重新取得名單, 含於opt.open內呼叫者
    function genFunc(func) {
        return function(input) {
            return execNow(func, input)
        }
    }


    //failPendings, 使等待回覆之呼叫失敗, 給定idc時只處理該連線之呼叫, 未給則全部
    function failPendings(idc, code, message) {
        pendings.forEach(function(p, _id) {
            if (idc === null || p.idc === idc) {
                pendings.delete(_id)
                ev.removeAllListeners(_id)
                p.reject(genErr(code, message))
            }
        })
    }


    function NewConn() {
        let pmc = genPm()


        //idc and save id
        let idc = genID() //產生當前client id
        id = idc //複寫至全域client id


        //offlined, 此連線是否已離線; mqtt於會重連之中斷才發出offline, 且先於本套件所收之close
        let offlined = false


        //answered, 此連線是否已連上或已收到mqtt之錯誤: 皆無而離線者為未獲接受即中斷(WebSocket握手被拒、對端接受TCP連線後即關閉等), mqtt只發出close而沒有error
        let answered = false


        //topicUQid, 代表使用者唯一身份
        let topicUQid = 'topic|' + genID()


        //canSend, 通道是否已訂閱, 訂閱落定前為null; 伺服器端只收已訂閱之通道, 先送者會被中斷連線, 故其間發出之呼叫(如於opt.open內者)存於waits, 落定後依序處理
        let canSend = null
        let waits = []


        //create
        let client = null
        try {
            client = mqtt.connect(url, {
                username: token, //用username傳使用者token供伺服器驗證
                //password: topicUQid, //用password傳輸topicUQid
                // keepalive: 1,
                // clean: false,
                // reconnectPeriod: 1000
                ...(tokenOverlong ? { reconnectPeriod: 0 } : {}), //逾長之token不重連, 其餘沿用mqtt之預設
                ...(host.startsWith('[') ? { transformWsUrl } : {}), //主機為IPv6者才給, 見上
            })
        }
        catch (err) {

            //check, 首次建立連線即拋錯者為網址無法使用(可解析且含主機而下層不接受者), 重試亦同, 故reject建構所回傳之Promise並停止
            if (first) {
                closed = true
                pm.reject(new Error(ERR_URL))
            }

            //reconn, 停止者不起計時器
            reconn()

            //reject
            pmc.reject()

            return pmc
        }
        first = false


        //execNow, 自此各函數之呼叫皆經此連線
        execNow = execFunction


        //clients, 記錄尚未結束之連線供close使用, 連線結束後移除
        clients.add(client)
        client.once('end', function() {
            clients.delete(client)
        })


        //subscribe
        function subscribe(topicUQid) {
            let pmm = genPm()

            if (client.connected) {
                client.subscribe(topicUQid, { qos: 2 }, function (err) {
                    if (err) {
                        pmm.reject('subscribe error: no send')
                    }
                    else {
                        pmm.resolve()
                    }
                })
            }
            else {
                pmm.reject('subscribe error: no connect')
            }

            return pmm
        }


        //settleChannel, 通道之訂閱已落定, 處理其間發出之呼叫
        function settleChannel(ok) {
            canSend = ok
            waits.forEach(function(send) {
                send()
            })
            waits = []
        }


        //connect
        client.on('connect', function () {
            // console.log('connect')

            answered = true
            unaccepted = false

            //check, 已呼叫close則結束此連線
            if (closed) {
                client.end(true)
                return
            }

            //check
            if (id === idc) {

                notify(fOpen)

                //subscribe, 於fOpen內已呼叫close者訂閱即失敗, 由下方之catch略過
                subscribe(topicUQid)
                    .then(function() {
                        // console.log('subscribe then', topicUQid)
                        settleChannel(true)
                        return execFunction('getFuncs', null)
                    }, function(err) {
                        settleChannel(false)
                        throw err
                    })
                    .then(function(output) {
                        //只採用本次getFuncs呼叫之回覆(以_id配對), 一般呼叫之回傳值即使形狀相同亦不被當作函數清單
                        takeFuncs(output)
                    })
                    .catch(function(err) {
                        // console.log('subscribe catch', err)

                        //斷線與關閉已由close, reconn事件通知, 不重複回報
                        if (get(err, 'code') === 'W_COMOR_DISCONNECTED' || get(err, 'code') === 'W_COMOR_CLOSED') {
                            return
                        }

                        notifyNoFuncs(err)
                    })

            }
            else {
                //console.log('old client')

                //強制停止
                client.end()

            }

        })


        //publish, 發佈失敗(含連線中斷)時以cb回報錯誤
        function publish(topicUQid, payload, cb) {
            // console.log('publish', topicUQid)
            let optt = {
                qos: 2, // 0, 1, or 2
                retain: false //false不保留，true則將此訊息保留，除了發送給當前訂閱者之外，當有新訂閱者時，則將最後為1的訊息發給該新訂閱者
            }
            // console.log('client.connected', client.connected)
            // console.log('client.publish', topicUQid, payload)
            client.publish(topicUQid, payload, optt, cb)
        }


        //execFunction
        function execFunction(func, input = null) {
            let pmm = genPm()

            //check, 已close
            if (closed) {
                pmm.reject(genErr('W_COMOR_CLOSED', `client is closed, can not call: ${func}`))
                return pmm
            }

            //check, 斷線期間之呼叫不排隊等待, 立即失敗
            if (!client.connected) {
                pmm.reject(genErr('W_COMOR_DISCONNECTED', `client is disconnected, can not call: ${func}`))
                return pmm
            }

            //_id
            let _id = genID()

            //payload, input無法傳輸者為null, 於下方判定
            let payload = packField({ token, _id, func }, 'input', input)

            //check, 輸入之toJSON或存取器可於序列化時呼叫close, 故序列化後再判一次, 且先於序列化失敗之判定
            if (closed) {
                pmm.reject(genErr('W_COMOR_CLOSED', `client is closed, can not call: ${func}`))
                return pmm
            }

            //check, 輸入無法傳輸: 無法序列化(如BigInt、循環參照)或序列化後消失(函數、Symbol、toJSON回傳undefined者), 不送出並以INVALID_INPUT拒絕, 訊息為固定詞彙
            if (payload === null) {
                pmm.reject(genErr('W_COMOR_INVALID_INPUT', 'can not serialize input'))
                return pmm
            }

            //fail, 結束此次呼叫並以err reject
            function fail(err) {
                pendings.delete(_id)
                ev.removeAllListeners(_id)
                pmm.reject(err)
            }

            //pendings, 連線中斷或close時使其失敗
            pendings.set(_id, { idc, reject: pmm.reject })

            //等待結果回傳
            ev.on(_id, function (r) {

                //delete
                pendings.delete(_id)

                //removeAllListeners
                ev.removeAllListeners(_id)

                //reject, 伺服器端回覆失敗(函數拒絕或拋錯、驗證不通過、找不到函數等)時以該錯誤reject
                if (r.reject) {
                    let extra = {}
                    if (get(r, 'output.name') !== undefined) {
                        extra.remoteName = r.output.name
                    }
                    if (get(r, 'output.code') !== undefined) {
                        extra.remoteCode = r.output.code
                    }
                    pmm.reject(genRemoteErr(r.output, extra))
                    return
                }

                //resolve
                pmm.resolve(r.output)

            })

            //send
            function send() {

                //check, 留置期間已失敗者(斷線, 或已呼叫close)不送出
                if (!pendings.has(_id)) {
                    return
                }

                //check, 通道沒有訂閱成功者, 伺服器端不收此連線之請求
                if (canSend === false) {
                    fail(genErr('W_COMOR_DISCONNECTED', `can not send: ${func}`))
                    return
                }

                //publish
                try {
                    publish(topicUQid, payload, function(err) {
                        if (err && pendings.has(_id)) {
                            fail(genErr('W_COMOR_DISCONNECTED', `can not send: ${func}`))
                        }
                    })
                }
                catch (err) {
                    //送出時拋錯
                    fail(genErr('W_COMOR_INVALID_INPUT', `can not send: ${func}`))
                }

            }

            //check, 訂閱落定前暫存
            if (canSend === null) {
                waits.push(send)
            }
            else {
                send()
            }

            return pmm
        }


        //takeFuncs, 以伺服器回傳之函數清單建立操作物件並resolve; 清單須為陣列
        function takeFuncs(output) {

            //check, 已呼叫close則不再綁定
            if (closed) {
                return
            }

            //check, 函數名稱清單須為陣列, 否則拋出由呼叫處之catch交opt.error一次(於此直接回報者會成為兩次)
            if (!(get(output, 'sys') === 'sys' && isarr(get(output, 'funcs')))) {
                throw genRemoteErr(output)
            }

            //resolve
            pmc.resolve(bindFuncs(output['funcs'], genFunc))

        }


        //message
        client.on('message', function (topicUQid, message) {
            // console.log('client message', topicUQid, message)

            //check, 已呼叫close則不再處理
            if (closed) {
                return
            }

            //check
            if (id === idc) {

                //cm
                let cm = message.toString('utf8')
                // console.log('cm', cm)

                //data
                let data = j2o(cm)
                // console.log('data', data)

                //check, 只處理等待回覆中之呼叫
                let _id = get(data, '_id')
                if (!pendings.has(_id)) {
                    return
                }

                //output, 可能為0, false, ''或null, 須以是否為undefined判斷
                let output = get(data, 'output')

                //reject, 伺服器端回覆失敗
                let reject = get(data, 'reject') === true

                //check, 兩者皆無者不是有效之回覆
                if (!reject && output === undefined) {

                    //本端發布於同一通道之請求亦會收到, 以帶有func分辨, 不處理
                    if (get(data, 'func') !== undefined) {
                        return
                    }

                    //其餘者使該次呼叫失敗而不永遠等待
                    output = { err: 'invalid reply' }
                    reject = true
                }

                //emit
                ev.emit(_id, { output, reject })

            }
            else {
                //console.log('old client')

                //強制停止
                client.end()

            }

        })


        //reconnect
        client.on('reconnect', function () {
            //console.log('reconnect')
        })


        //close, 連線中斷後已送出之呼叫不會再有回覆, 使其失敗
        client.on('close', function() {
            failPendings(idc, 'W_COMOR_DISCONNECTED', 'connection is closed before getting the reply')

            //連線已永久終止: 未曾離線即結束者為連線時被拒絕(CONNACK回非0, 或token逾長), mqtt不再重連而本套件之重連只由offline起; 使尚未取得函數名單之建構Promise失敗(已落定者無作用), 已呼叫close者(含於opt.error內)維持不落定
            if (!offlined && !closed) {
                pm.reject(genErr('W_COMOR_DISCONNECTED', 'connection is refused and will not reconnect'))
            }

        })


        //offline
        client.on('offline', function() {
            //console.log('offline')

            //offlined
            offlined = true

            //延後一個微任務: mqtt於發出offline之後才設自己之重連計時器, 於事件內即end者清不到它, 約1秒後會另行連線一次; 須先於failPendings排入, 使opt.close先於等待回覆之呼叫失敗
            Promise.resolve().then(onOffline)

            //使已送出之呼叫失敗, 須於事件內執行: mqtt於其close處理內發出offline, 延後者會先由下一個close處理以另一訊息落定
            failPendings(idc, 'W_COMOR_DISCONNECTED', 'connection is offline before getting the reply')

        })


        //onOffline, 離線後只由本套件重連
        function onOffline() {

            //強制停止, 同時清除mqtt自身之重連計時器
            client.end()

            //未獲接受即中斷者沒有其他通知, 於每一段連不上之期間通知一次; 已有error通知者不重複
            if (!answered && !unaccepted) {
                unaccepted = true
                notifyError(genErr('W_COMOR_DISCONNECTED', 'connection is closed before it is accepted, will reconnect'))
            }

            notify(fClose)

            //reconn, 已呼叫close者(含於fClose內)不起計時器
            reconn()

        }


        //error
        client.on('error', function (err) {
            //console.log('error')
            answered = true
            notifyError(err)
        })


        return pmc
    }


    //dealFuncs
    function dealFuncs(woc) {

        //check first
        if (!gotFuncs) {

            //gotFuncs
            gotFuncs = true

            //save
            wo = woc

            //resolve
            pm.resolve(wo)

        }
        else {
            //other

            //func_old, func_new
            let func_old = keys(wo)
            let func_new = keys(woc)

            //rebind wo funcs
            each(func_new, function(k) {
                wo[k] = woc[k]
            })

            //delete wo funcs
            each(func_old, function(k) {
                if (!has(woc, [k])) {
                    delete wo[k]
                }
            })

        }

    }


    //core
    function core() {

        //check, 已呼叫close則不再連線
        if (closed) {
            return
        }

        //NewConn
        new NewConn()
            .then(function(woc) {
                if (!closed) {
                    dealFuncs(woc)
                }
            })
            .catch(function() { })

    }


    function reconn() {

        //check, 已呼叫close則不再重連
        if (closed) {
            return
        }

        let timer = setTimeout(function() {
            timers.delete(timer)

            notify(fReconn)

            //core, 於fReconn內已呼叫close者不連線
            core()
        }, 5000)
        timers.add(timer)

    }


    core()


    return pm
}


export default WComorMqttClient
