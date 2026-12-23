import mqtt from 'mqtt'
import get from 'lodash-es/get.js'
import set from 'lodash-es/set.js'
import each from 'lodash-es/each.js'
import keys from 'lodash-es/keys.js'
import genPm from 'wsemi/src/genPm.mjs'
import genID from 'wsemi/src/genID.mjs'
import evem from 'wsemi/src/evem.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import j2o from 'wsemi/src/j2o.mjs'
import o2j from 'wsemi/src/o2j.mjs'
import isarr from 'wsemi/src/isarr.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import arrHas from 'wsemi/src/arrHas.mjs'
import str2u8arr from 'wsemi/src/str2u8arr.mjs'


//isEncodable, 須為可經encodeURIComponent編碼之非空字串(含孤立之代理碼元者無法編碼, 會拋URIError)
function isEncodable(v) {
    if (!isestr(v)) {
        return false
    }
    try {
        encodeURIComponent(v)
        return true
    }
    catch (err) {
        return false
    }
}


//MQTT_FIELD_BYTES_MAX, MQTT之CONNECT欄位上限(位元組); username(即token)逾此長者mqtt不寫出CONNECT而發error
let MQTT_FIELD_BYTES_MAX = 65535


/**
 * 建立MQTT使用者(Node.js與Browser)端物件
 *
 * 給定opt於建立時讀取一次且不寫回。opt.token識別使用者: 給了而無效(含opt本身給了而非一般物件)時，回傳之Promise以固定訊息之錯誤reject，不建立連線、不讀其餘之鍵；其餘各鍵無效者取預設。呼叫伺服器端函數之Promise於下列情形reject，錯誤物件之code供程式判斷:
 * 'W_COMOR_INVALID_INPUT': 輸入無法序列化(如BigInt、循環參照)，或送出時拋錯，不送出，訊息為固定詞彙；
 * 'W_COMOR_DISCONNECTED': 使用者端斷線期間之呼叫(不排隊，立即失敗)，或已送出而等待回覆時連線中斷，訊息不含原生錯誤之訊息；
 * 'W_COMOR_CLOSED': 已close；
 * 'W_COMOR_REMOTE_ERROR': 伺服器端函數reject或拋錯，錯誤訊息為伺服器端回傳之err，伺服器端之錯誤名稱與code分別為remoteName與remoteCode。
 * 伺服器端回傳之函數名稱清單須為陣列，非陣列者不採用，陣列內非字串或空字串之元素略過。
 *
 * @param {Object} opt 輸入設定參數物件
 * @param {String} [opt.url='mqtt://localhost:8080'] 輸入MQTT伺服器網址，須為非空字串，預設為'mqtt://localhost:8080'，若由瀏覽器Browser連線，則需連MQTT WebSocket伺服器
 * @param {String} [opt.token='*'] 輸入使用者認證用token，未給(undefined、null)取預設'*'；給了須為非空且可經encodeURIComponent編碼之字串(含孤立代理碼元者不可)，否則(含讀取拋錯)回傳之Promise以Error('invalid opt.token: must be a non-empty well-formed string')reject(訊息不含傳入之值)，opt給了而非一般物件則以Error('invalid opt: must be a readable object')reject。UTF-8編碼逾65535位元組者超過MQTT之欄位上限而無法連線: opt.error回報一次、不重連、回傳之Promise不落定。預設'*'
 * @param {Function} opt.open 輸入監聽open函數
 * @param {Function} opt.close 輸入監聽close函數
 * @param {Function} opt.error 輸入監聽error函數
 * @param {Function} opt.reconn 輸入監聽reconn函數
 * @param {Boolean} [opt.debug=false] 輸入是否於opt出現非預期輸入時輸出警告，須恰為true才生效，預設false
 * @param {Function} [opt.funLog] 輸入警告輸出函數，格式為(msg, { fn, reason, key })=>{}，未給則用console.warn
 * @returns {Promise} 回傳Promise，resolve為映射伺服器端可用函數之物件，各函數輸入皆為單一物件，各函數回傳皆為Promise，用resolve與reject處理回傳結果；opt.token或opt無效時reject(見opt.token)，請一併處理.catch。呼叫之reject之err為Error物件，err.code可辨識原因，見上。此Promise另帶close函數(async)，呼叫後停止重連、使等待回覆之呼叫以'W_COMOR_CLOSED'失敗、結束全部連線，重複呼叫僅關閉一次，close後不再觸發open/close/error/reconn回調；請先保留此Promise之參考再接.then
 * @example
 *
 * import WComorMqttClient from 'w-comor-mqtt/dist/w-comor-mqtt-client.umd.js'
 *
 * //opt
 * let opt = {
 *     url: 'mqtt://localhost:8080',
 *     token: '*',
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
    let isuc = 0 //已連線成功次數
    let closed = false //是否已呼叫close
    let pmClose = null //close之Promise, 重複呼叫close回傳同一個
    let timers = new Set() //斷線重連之計時器
    let clients = new Set() //尚未結束之mqtt連線
    let pendings = new Map() //已送出而等待回覆之呼叫, key為呼叫_id, value為{ idc, reject }


    //close, 掛於建構所回傳之Promise, 須先於任何提早返回(close之宣告見下, 函數宣告已提升)
    pm.close = close


    //ev
    let ev = evem()


    //rd, opt於建立時讀取一次, 不寫回呼叫端之opt
    let rd = getOptReader('w-comor-mqtt WComorMqttClient', opt)


    //token, 安全相關(識別使用者)之鍵以rd.strict先讀: 未給(undefined、null)取預設'*', 給了而無效(含opt本身非一般物件)則以rd.strict所拋之錯誤(訊息為固定詞彙不含傳入之值)reject建構所回傳之Promise, 並於此結束(不讀其餘之鍵、不建立連線、不起重連計時器)
    let token = '*'
    try {
        token = rd.strict('token', '*', isEncodable, 'a non-empty well-formed string')
    }
    catch (err) {
        pm.reject(err)
        return pm
    }


    //tokenOverlong, 逾MQTT欄位上限之token永遠無法連線, 故該連線不由mqtt自行重連(否則每秒固定重試且無止境), 由opt.error回報一次
    let tokenOverlong = str2u8arr(token).length > MQTT_FIELD_BYTES_MAX


    //其餘之鍵無效者取預設
    let url = rd('url', 'mqtt://localhost:8080', isestr, 'a non-empty string', 'mqtt://localhost:8080')
    let fOpen = rd('open', null, isfun, 'a function', 'none')
    let fClose = rd('close', null, isfun, 'a function', 'none')
    let fError = rd('error', null, isfun, 'a function', 'none')
    let fReconn = rd('reconn', null, isfun, 'a function', 'none')


    //genErr, 產生可辨識之錯誤, code供程式判斷
    function genErr(code, message) {
        let err = new Error(message)
        err.code = code
        return err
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
        let woc = {}


        //idc and save id
        let idc = genID() //產生當前client id
        id = idc //複寫至全域client id


        //topicUQid, 代表使用者唯一身份
        let topicUQid = 'topic|' + genID()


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
            })
        }
        catch (err) {

            //reconn
            reconn()

            //reject
            pmc.reject()

            return pmc
        }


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


        //connect
        client.on('connect', function () {
            // console.log('connect')

            //check, 已呼叫close則結束此連線
            if (closed) {
                client.end(true)
                return
            }

            //check
            if (id === idc) {

                if (isfun(fOpen)) {
                    fOpen()
                }

                //subscribe
                subscribe(topicUQid)
                    .then(function() {
                        // console.log('subscribe then', topicUQid)
                        return execFunction('getFuncs', null)
                    })
                    .then(function(output) {
                        //只採用本次getFuncs呼叫之回覆(以_id配對), 一般呼叫之回傳值即使形狀相同亦不被當作函數清單
                        bindFuncs(output)
                    })
                    .catch(function(err) {
                        // console.log('subscribe catch', err)

                        //斷線與關閉已由close, reconn事件通知, 不重複回報
                        if (get(err, 'code') === 'W_COMOR_DISCONNECTED' || get(err, 'code') === 'W_COMOR_CLOSED') {
                            return
                        }

                        if (isfun(fError)) {
                            fError(err)
                        }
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

            //msg
            let msg = {
                token,
                _id,
                func,
                input,
            }

            //payload, 輸入無法序列化(如BigInt、循環參照)時不送出並以INVALID_INPUT拒絕, 訊息為固定詞彙
            let payload = o2j(msg)
            if (payload === '') {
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

                //reject, 伺服器端函數拒絕或拋錯時以該錯誤reject
                if (r.reject) {
                    let err = genErr('W_COMOR_REMOTE_ERROR', String(get(r, 'output.err', '')))
                    if (get(r, 'output.name') !== undefined) {
                        err.remoteName = r.output.name
                    }
                    if (get(r, 'output.code') !== undefined) {
                        err.remoteCode = r.output.code
                    }
                    pmm.reject(err)
                    return
                }

                //resolve
                pmm.resolve(r.output)

            })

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

            return pmm
        }


        //bindFuncs, 以伺服器回傳之函數清單綁定函數於woc並resolve; 清單須為陣列, 元素須為非空字串(其餘略過)
        function bindFuncs(output) {

            //check, 已呼叫close則不再綁定
            if (closed) {
                return
            }

            //check, 函數名稱清單須為陣列
            if (!(get(output, 'sys') === 'sys' && isarr(get(output, 'funcs')))) {
                return
            }

            //funcs
            let funcs = output['funcs']

            //bind funcs
            for (let i = 0; i < funcs.length; i++) {

                //func
                let func = funcs[i]

                //check, 函數名稱須為非空字串
                if (!isestr(func)) {
                    continue
                }

                //add func
                let f = function(input) {
                    return execFunction(func, input)
                }
                set(woc, func, f)

            }

            //resolve
            pmc.resolve(woc)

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

                //get result, output可能為0, false, ''或null, 須以是否為undefined判斷
                if (get(data, '_id') && get(data, 'output') !== undefined) {

                    //_id
                    let _id = get(data, '_id')

                    //output
                    let output = get(data, 'output')

                    //reject, 伺服器端函數拒絕或拋錯
                    let reject = get(data, 'reject') === true

                    //emit
                    ev.emit(_id, { output, reject })

                }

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
        })


        //offline
        client.on('offline', function() {
            //console.log('offline')

            //強制停止
            client.end()

            //使已送出之呼叫失敗
            failPendings(idc, 'W_COMOR_DISCONNECTED', 'connection is offline before getting the reply')

            //check, 已呼叫close則不再通知與重連
            if (closed) {
                return
            }

            if (isfun(fClose)) {
                fClose()
            }

            //reconn
            reconn()

        })


        //error
        client.on('error', function (err) {
            //console.log('error')

            //check, 已呼叫close後不再回報
            if (closed) {
                return
            }

            if (isfun(fError)) {
                fError(err)
            }

        })


        return pmc
    }


    //dealFuncs
    function dealFuncs(woc) {

        //check first
        if (isuc === 0) {

            //isuc
            isuc++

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
                if (!arrHas(func_new, k)) {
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

            //check
            if (closed) {
                return
            }

            if (isfun(fReconn)) {
                fReconn()
            }
            core()
        }, 5000)
        timers.add(timer)

    }


    //close, 關閉使用者端: 停止重連計時器, 使等待回覆之呼叫失敗, 結束全部連線, 之後不再連線與重連
    function close() {
        if (pmClose === null) {
            pmClose = (async function() {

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

            })()
        }
        return pmClose
    }


    core()


    return pm
}


export default WComorMqttClient
