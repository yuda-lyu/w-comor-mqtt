import { Aedes } from 'aedes'
import AedesServerFactory from 'aedes-server-factory'
import net from 'net'
import keys from 'lodash-es/keys.js'
import get from 'lodash-es/get.js'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import getDiagBriefErr from 'wsemi/src/getDiagBriefErr.mjs'
import maskDiagErr from 'wsemi/src/maskDiagErr.mjs'
import haskey from 'wsemi/src/haskey.mjs'
import j2o from 'wsemi/src/j2o.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import isobj from 'wsemi/src/isobj.mjs'
import isarr from 'wsemi/src/isarr.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import isstr from 'wsemi/src/isstr.mjs'
import isnbr from 'wsemi/src/isnbr.mjs'
import isErr from 'wsemi/src/isErr.mjs'


/**
 * 建立MQTT伺服器
 *
 * 給定opt於建立時讀取一次(非一般物件拋錯)，各鍵之處置: port、portWeb、authenticate、filterFuncs給了而無效者拒絕(不取預設，避免靜默放行或改綁他埠)，其餘各鍵無效者取預設。建構時之拒絕(opt無效)以回傳之Promise reject回應，不同步拋錯
 *
 * 通道授權: 每個使用者端連線只准訂閱字面通道(以'topic|'開頭且其後非空、不含'+'與'#'之主題)，其餘主題(如'#'、'+'、'$SYS/#'、'$share/g/#'、無此字首者)之訂閱被拒(該主題之SUBACK為失敗碼128，連線不中斷；'topic|+'、'topic|#'等不合MQTT主題過濾式文法者由aedes於文法檢查時整包拒絕並中斷連線)。核准之通道只記於該連線自己之核准集合，隨連線結束而清除，不以client id為鍵，故同id之後續連線不承接，而clean為false時由持久化還原之訂閱亦不核准(使用者端須於連線後重新訂閱)；只准發布(含遺囑訊息)到該連線核准集合內之通道，其餘發布與保留訊息(retain)被拒(aedes中斷該連線)，取消訂閱即撤銷該通道之核准；遺囑: clean session(MQTT預設, 本套件之使用者端亦然)之連線其遺囑一律不發布(斷線時aedes先移除該連線之訂閱而撤銷通道核准, 之後才發布遺囑, 故遺囑被拒, 發往自己通道者亦然)，clean為false之連線則斷線時核准未撤銷, 發往其已訂閱通道之遺囑仍會發布, 但不論何種session, 遺囑只在連線未送DISCONNECT封包而結束(連線中斷、keep-alive逾時、協定錯誤)時才發布, 以正常DISCONNECT斷線者(aedes收到DISCONNECT即捨棄該連線之遺囑)一律不發布, 勿依賴遺囑訊息；訊息送達時再檢查一次，不在該連線核准集合內之通道不送(涵蓋混合訂閱封包中被拒之主題與持久化佇列之殘留訊息)。故使用者端只收得到自己訂閱之通道，通道名稱為使用者端連線時隨機產生者，知道他人通道之字面名稱者仍可訂閱該通道
 *
 * 訂閱數上限: 每個使用者端連線同時訂閱之相異過濾式至多opt.maxSubscriptions個(預設10)，超出者不核准，該主題之SUBACK為失敗碼128且連線不中斷；已訂閱之主題重新訂閱不另占名額，取消訂閱即釋出名額，被授權拒絕者未成為訂閱故不累積占用(同一封包內超出上限之判定早於授權，依封包順序計，故同一個SUBSCRIBE封包內被授權拒絕之主題仍先占用該封包之名額，可使其後之過濾式因超出上限而得128，但該主題未成為訂閱，其後之封包不再占用)。本套件之使用者端每個連線只訂閱一個通道。上限以連線計，不限制單一來源之連線數
 *
 * MQTT協定版本: 只接受MQTT 3.1與3.1.1(本套件之使用者端為3.1.1)，其餘版本(含MQTT 5.0)之CONNECT直接中斷連線而不回CONNACK，不呼叫authenticate
 *
 * 使用者端傳來之訊息須為JSON物件，非物件者(如null、數字、字串、陣列)與無法解析者不處理；函數名稱須為非空字串且同時為opt.funcs之函數與該token可用者；函數reject或拋錯時，以{ err }(Error者另含name與code，訊息經wsemi maskDiagErr遮蔽憑證)與reject旗標回覆，使用者端之該次呼叫以該錯誤reject，被拒絕之值無法轉為訊息時err為'unknown error'；回覆之reject旗標只由本服務設定，不沿用請求所帶者；回覆內容無法序列化(如BigInt、循環參照)時改以{ err }與reject旗標回覆
 *
 * 伺服器端回覆之驗證失敗、找不到函數與輸出無法序列化之錯誤訊息為固定詞彙('can not authenticate token'、'can not find function'、'can not serialize output')，不含使用者端傳入之token與函數名稱，亦不含原生錯誤訊息
 *
 * 執行期失敗之回報：opt.onClientChange拋錯或回傳之Promise被拒絕、請求之處理與回覆之發佈失敗、兩個port於啟動後之error事件、broker之error事件、訂閱時讀取保留訊息失敗(該次訂閱之保留訊息中止送達，訂閱照常)、刪除舊遺囑失敗(連線與斷線照常進行)，皆不使行程結束(亦不影響連線與請求)，改交opt.funLog(msg, { fn, reason })回報，未給函數則用console.warn；reason為'onClientChange'、'execFunction'、'publish'、'authenticate'、'server'或'broker'；msg為固定詞彙加錯誤之安全摘要，如'[w-comor-mqtt WComorMqttServer] publish failed (Error EPIPE)'，只含錯誤類別與代碼，不含錯誤訊息、stack與請求內容。啟動失敗(埠被占用等)維持以回傳之Promise reject
 *
 * @param {Object} [opt={}] 輸入設定參數物件，未給(undefined與null)視為{}而各鍵取預設，給了而非一般物件(陣列、數字、字串、函數、類別實例等)或無法讀取者拒絕invalid opt: must be a readable object
 * @param {Integer} [opt.port=8080] 輸入MQTT提供給nodejs服務的port，須為1~65535之整數(字串型整數亦可)，預設8080，給了而無效者(如0、70000、Infinity、'0x10'、1.5)拒絕而不取預設
 * @param {Integer} [opt.portWeb=opt.port+10] 輸入MQTT提供給web服務的port，須為1~65535之整數，預設為opt.port+10，也就是8090，給了而無效者或預設值逾65535者拒絕
 * @param {Function} [opt.authenticate] 輸入使用者身份認證函數，供伺服器端驗證之用，函數會傳入使用者端連線之token參數，回傳為Promise，resolve(true)為驗證通過，resolve(false)為驗證不通過，reject或拋錯視為驗證不通過，回傳非Promise者以其值之真假判定；連線時(CONNACK拒絕)與每則請求皆以同一判定。未給(undefined與null)則不驗證(全部通過)，給了而非函數者拒絕invalid opt.authenticate: must be a function(訊息固定、不含傳入之值，不改為不驗證)
 * @param {Function} [opt.filterFuncs] 輸入依token過濾可用函數名稱之函數，傳入(token, funcs)，funcs為全部函數名稱之複本，回傳為Promise，resolve為該token可用之函數名稱陣列；每次呼叫皆依該呼叫之token計算，過濾結果只對該token有效，且呼叫函數時亦以該結果驗證；reject、拋錯或回傳非陣列時，該次呼叫以錯誤回覆；未給(undefined與null)則全部函數皆可用，給了而非函數者拒絕invalid opt.filterFuncs: must be a function(訊息固定、不含傳入之值，不改為全部可用)
 * @param {Object} [opt.funcs={}] 輸入伺服器端供使用者端呼叫之函數物件，各key為函數名稱，對應value為函數本體(非函數者略過)。各函數之輸入需為單一物件，而各函數回傳皆為Promise，可通過resolve與reject回傳結果，預設{}
 * @param {Integer} [opt.maxSubscriptions=10] 輸入每個使用者端連線可同時訂閱之過濾式數上限，須為正整數(字串型整數亦可)，預設10，未給或給了而無效(含0、負數、非整數)者取預設10而不取不限；同一個SUBSCRIBE封包內被授權拒絕之主題仍先占用該封包之名額(見上)
 * @param {Function} [opt.onClientChange] 輸入使用者端連線數變更時之回呼函數，傳入(clients, opt)，clients為連線物件之複本，其拋錯或回傳被拒絕之Promise時不影響連線與請求，改交funLog回報(reason為'onClientChange')
 * @param {Boolean} [opt.debug=false] 輸入是否於opt出現非預期輸入時輸出警告，須恰為true才生效，預設false
 * @param {Function} [opt.funLog] 輸入警告與執行期失敗之輸出函數，格式為(msg, { fn, reason, key })=>{}(執行期失敗之回報無key，見上)，其拋錯與回傳之rejection皆忽略，未給則用console.warn。opt無效之警告須opt.debug為true才輸出，執行期失敗之回報不受opt.debug影響
 * @returns {Promise} 回傳Promise，於兩個port皆開始監聽後resolve為伺服器控制物件{ port, portWeb, close }，其中close為async函數，會關閉全部使用者端連線與兩個port，重複呼叫僅關閉一次；opt無效、或若port被占用等原因無法監聽則reject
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
 *     authenticate: function(token) {
 *         //使用token驗證使用者身份
 *         return new Promise(function(resolve, reject) {
 *             setTimeout(function() {
 *                 resolve(true)
 *             }, 1000)
 *         })
 *     },
 *     filterFuncs: function(token, funcs) {
 *         //使用token驗證使用者身份與過濾可用funcs
 *         return new Promise(function(resolve, reject) {
 *             funcs = funcs.filter(function(v) {
 *                 return v.indexOf('Hide') < 0
 *             })
 *             resolve(funcs)
 *         })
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
 *         'addHide': function({ p1, p2 }) {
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
 *
 */
function WComorMqttServer(opt) {


    //tag, 警告與回報訊息之前綴
    let tag = 'w-comor-mqtt WComorMqttServer'


    //opt於建立時讀取一次, 無效者以回傳之Promise reject回應(不同步拋錯, 使呼叫端以.catch或await處理)
    let rd = null
    let port = 0
    let portWeb = 0
    let fnAuth = null
    let fnFilter = null
    let fnClientChange = null
    let fnLog = null
    let maxSubscriptions = 10
    let optFuncs = null
    let funcs = [] //全部可用函數名稱(只含自有且為函數之鍵), 僅於下方try內賦值一次, 之後不再改動(各token可用之函數另由getAllowedFuncs依token取得)
    try {

        //rd, opt本身未給(undefined, null)視為未給而各鍵取預設; 給了而非一般物件或不可讀者, 由下方port之嚴格讀取拒絕invalid opt: must be a readable object(dspec V4)
        rd = getOptReader(tag, opt)

        //port與portWeb, 給了而無效者拋錯, 不取預設(避免改綁他埠或綁到隨機埠)
        port = rd.strictInt('port', 8080, { use: 'port' }, 'an integer from 1 to 65535')
        portWeb = rd.strictInt('portWeb', null, { use: 'port' }, 'an integer from 1 to 65535')
        if (portWeb === null) {
            portWeb = port + 10
            if (portWeb > 65535) {
                throw new Error('invalid opt.portWeb: must be an integer from 1 to 65535, the default opt.port + 10 is out of range')
            }
        }

        //authenticate與filterFuncs, 與存取控制相關, 給了而無效者拋錯, 不靜默放行
        fnAuth = rd.strict('authenticate', null, isfun, 'a function')
        fnFilter = rd.strict('filterFuncs', null, isfun, 'a function')

        //onClientChange
        fnClientChange = rd('onClientChange', null, isfun, 'a function', 'none')

        //fnLog, 回報執行期失敗之出口: opt.funLog為函數則交之, 否則console.warn(與opt.debug之警告同一出口, 但不以debug為條件)
        fnLog = rd.read('funLog')

        //maxSubscriptions, 每個連線可同時訂閱之過濾式數上限, 未給或給了而無效(含0)者取預設值而非不限(aedes之0為不限)
        maxSubscriptions = rd.int('maxSubscriptions', maxSubscriptions, { min: 1 }, 'a positive integer')

        //funcs
        optFuncs = rd('funcs', null, isobj, 'an object', 'none')

        //funcs, 列舉與讀取成員於此處(存取器或代理物件可能拋錯, 與opt無效同樣以Promise reject回應, 不同步拋錯)
        if (optFuncs !== null) {
            try {
                funcs = keys(optFuncs).filter(function(k) {
                    return isfun(optFuncs[k])
                })
            }
            catch (err) {
                throw new Error('invalid opt.funcs: must be a readable object')
            }
        }

    }
    catch (err) {
        return Promise.reject(err)
    }


    //getAllowedFuncs, 依token取得該token可用之函數名稱, 過濾結果只對該token有效, 傳入filterFuncs者為複本故其就地修改不影響共用之funcs
    async function getAllowedFuncs(token) {
        if (isfun(fnFilter)) {
            let r = await fnFilter(token, funcs.slice())
            if (!isarr(r)) {
                throw new Error('invalid filterFuncs result: must be an array')
            }
            return r.filter(function(v) {
                return funcs.includes(v)
            })
        }
        return funcs
    }


    //packErr, 把函數拒絕之錯誤轉為可傳輸之物件, 不含stack; 先經maskDiagErr遮蔽憑證(只遮憑證樣式, 不遮一般文字); 被拒絕之值可能無法讀取或轉字串(如toString拋錯、message存取器拋錯、已撤銷之Proxy), 此時回固定訊息, 不使回覆中斷而讓使用者端永懸
    function packErr(err) {
        try {
            err = maskDiagErr(err)
            let r = {}
            if (isErr(err)) {
                r.err = String(err.message) || String(err.name)
                r.name = String(err.name)
                if (isstr(err.code) || isnbr(err.code)) {
                    r.code = err.code
                }
            }
            else if (isstr(err)) {
                r.err = err
            }
            else {
                try {
                    let s = JSON.stringify(err)
                    r.err = isstr(s) ? s : String(err)
                }
                catch (e) {
                    r.err = String(err)
                }
            }
            return r
        }
        catch (e) {
            return { err: 'unknown error' }
        }
    }


    //report, 回報執行期失敗: 訊息只含固定詞彙與錯誤之安全摘要(類別與代碼, 不含錯誤訊息與stack), 交給opt.funLog(函數), 否則console.warn; 本函數永不拋錯, funLog之拋錯與回傳之rejection皆忽略
    function report(reason, what, err) {
        try {
            let msg = `[${tag}] ${what} failed ${getDiagBriefErr(err, { format: 'text' })}`
            if (isfun(fnLog)) {
                Promise.resolve(fnLog(msg, { fn: tag, reason })).catch(function() {})
            }
            else {
                console.warn(msg)
            }
        }
        catch (e) {
            //回報本身不得拋錯
        }
    }


    //authenticate, reject或拋錯視為驗證失敗, 不使請求永懸, 亦不使行程結束; 回傳非Promise者以其值之真假判定
    async function authenticate(token) {
        if (!isfun(fnAuth)) {
            return true
        }
        try {
            return await fnAuth(token)
        }
        catch (err) {
            return false
        }
    }


    //aedes, aedes 1.x起須經Aedes.createBroker非同步建立, 於core內賦值
    let aedes = null


    //clients
    let clients = []


    //changeClients, 通知opt.onClientChange: 其為使用端函數, 拋錯或回傳之rejection不得影響連線與請求(也不得成為未處理rejection而使行程結束), 失敗交report回報; 傳入之clients為複本
    function changeClients() {
        if (isfun(fnClientChange)) {
            try {
                Promise.resolve(fnClientChange(clients.slice(), opt)).catch(function(err) {
                    report('onClientChange', 'onClientChange', err)
                })
            }
            catch (err) {
                report('onClientChange', 'onClientChange', err)
            }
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


    //preConnect, 只接受MQTT 3.1與3.1.1(protocolVersion 3與4), 其餘版本於驗證前直接中斷連線(不回CONNACK): aedes 2.x另接受MQTT 5.0, 其發布被拒時回0x87而不中斷連線, 且有工作階段到期與遺囑延遲等機制, 本服務之通道授權未以MQTT 5.0定義, 故不開放(預設拒絕)
    function preConnect(client, packet, callback) {
        let v = get(packet, 'protocolVersion')
        if (v === 3 || v === 4) {
            callback(null, true)
        }
        else {
            callback(new Error('unsupported protocol version'), false)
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
        //本服務用aedes預設之記憶體持久化且拒收保留訊息, 現行運作下沒有保留訊息可讀, 本處為預防(更換持久化時仍成立). createRetainedStream一併處理(aedes 2.1.0只用Combi)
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

            //刪除client
            clients = clients.filter(function(c) {
                return c !== client
            })
            changeClients()

        })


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

            //data
            let data = j2o(pl)

            //check, 請求須為物件, 非物件者不處理(回覆後再被當作請求處理會形成無窮迴圈)
            if (!isobj(data)) {
                return
            }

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


    //publish
    function publish(topicUQid, data) {
        // console.log('publish', topicUQid, data)

        //check, broker已關閉(例如函數執行期間伺服器被close)則無對象可回覆
        if (aedes.closed) {
            return
        }

        //payload, 輸出無法序列化(如BigInt、循環參照)時改回傳拒絕, 避免使用者端永遠等不到回覆
        let payload = ''
        try {
            payload = JSON.stringify(data)
        }
        catch (err) {
            payload = JSON.stringify({
                _id: data['_id'],
                output: { err: 'can not serialize output' },
                reject: true,
            })
        }

        let packet = {
            topic: topicUQid,
            payload,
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


    //isOmitted, 輸出經JSON序列化後會被省略(函數, Symbol, toJSON回傳undefined者): 回覆將缺output鍵而被當作請求再處理, 且使用者端無從結束該次呼叫, 故須改以序列化失敗回覆; 無法判定(序列化拋錯)者回false, 交publish之序列化失敗處理
    function isOmitted(v) {
        try {
            let t = typeof v
            if (t === 'function' || t === 'symbol') {
                return true
            }
            if (v !== null && t === 'object' && isfun(v.toJSON)) {
                return JSON.stringify(v) === undefined
            }
        }
        catch (err) {
            //交publish處理
        }
        return false
    }


    //execFunction
    async function execFunction(topicUQid, data) {
        // console.log('execFunction', topicUQid, data)

        //token
        let token = get(data, 'token', '')

        //func
        let func = get(data, 'func', '')

        //input
        let input = get(data, 'input')

        //delete reject, 回覆之reject旗標只由本服務設定, 不沿用請求所帶者
        delete data['reject']

        //vd
        let vd = await authenticate(token)
        // console.log('authenticate', vd, token)

        //check
        if (vd) {

            //try, 取得可用函數與執行函數時之拒絕或拋錯, 以reject旗標回覆, 使用者端之呼叫以該錯誤reject, 不使其永遠等不到回覆
            try {

                //allowed, 該token可用之函數, 不影響其他token
                let allowed = await getAllowedFuncs(token)
                // console.log('getAllowedFuncs', token, allowed)

                //getFuncs
                if (func === 'getFuncs') {

                    //add output
                    data['output'] = { sys: 'sys', funcs: allowed }

                }
                //call, 函數名稱須為非空字串, 且同時為opt.funcs之函數名稱與該token可用者
                else if (isestr(func) && funcs.includes(func) && allowed.includes(func) && isfun(optFuncs[func])) {

                    //call func in opt.funcs
                    let output = await optFuncs[func](input)

                    //add output, undefined無法經JSON傳輸, 轉為null使回覆必含output鍵; 函數與Symbol等同樣會被省略, 改以序列化失敗回覆
                    if (isOmitted(output)) {
                        data['output'] = { err: 'can not serialize output' }
                        data['reject'] = true
                    }
                    else {
                        data['output'] = (output === undefined) ? null : output
                    }

                }
                else {
                    //publish no func

                    //add output
                    data['output'] = { err: 'can not find function' }

                }

            }
            catch (err) {

                //add output
                data['output'] = packErr(err)
                data['reject'] = true

            }

        }
        else {
            //publish no authenticate

            //add output
            data['output'] = { err: 'can not authenticate token' }

        }

        //delete input, 因input可能很大故回傳數據不包含原input
        delete data['input']

        //publish data
        publish(topicUQid, data)

    }


    //listen, 開始監聽, 成功時resolve, 失敗(如port被占用)時reject
    function listen(server, p) {
        return new Promise(function(resolve, reject) {
            function onError(err) {
                server.removeListener('listening', onListening)
                reject(err)
            }
            function onListening() {
                server.removeListener('error', onError)
                resolve()
            }
            server.once('error', onError)
            server.once('listening', onListening)
            server.listen(p)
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

        //aedes, authenticate與三道授權於建立時給予, 不留待後續賦值之空窗
        aedes = await Aedes.createBroker({
            authenticate: function (client, username, password, callback) {
                //console.log('authenticate', username, password.toString('utf8'))

                //token, from username
                let token = username

                //vd, authenticate永不reject, callback拋錯時亦不成為未處理之rejection
                authenticate(token)
                    .then(function(vd) {
                        callback(null, vd)
                    })
                    .catch(function(err) {
                        report('authenticate', 'authenticate', err)
                    })

            },
            preConnect,
            maxSubscriptions,
            authorizeSubscribe,
            authorizePublish,
            authorizeForward,
        })

        //bindBroker
        bindBroker()

        //serverNode
        let serverNode = net.createServer(aedes.handle)

        //serverBrowser
        let serverBrowser = AedesServerFactory.createServer(aedes, {
            ws: true, //經由websocket提供給瀏覽器端通訊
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

        //close
        let pmClose = null
        function close() {
            if (pmClose === null) {
                pmClose = (async function() {

                    //先停止接受新連線
                    let pmNode = closeServer(serverNode)
                    let pmBrowser = closeServer(serverBrowser)

                    //關閉aedes並中斷全部使用者端連線
                    await new Promise(function(resolve) {
                        aedes.close(function() {
                            resolve()
                        })
                    })

                    //待兩個server之連線皆結束
                    if (isfun(serverBrowser.closeAllConnections)) {
                        serverBrowser.closeAllConnections()
                    }
                    await Promise.all([pmNode, pmBrowser])

                })()
            }
            return pmClose
        }

        //listen
        try {
            await listen(serverNode, port)
            console.log(`Server running for node at: mqtt://localhost:${port}`)
            await listen(serverBrowser, portWeb)
            console.log(`Server running for browser at: mqtt://localhost:${portWeb}`)
        }
        catch (err) {
            await close()
            throw err
        }

        started = true

        return { port, portWeb, close }
    }


    return core()
}


export default WComorMqttServer
