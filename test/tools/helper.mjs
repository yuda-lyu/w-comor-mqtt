import assert from 'assert'
import net from 'net'
import WComorMqttServer from '../../src/WComorMqttServer.mjs'
import WComorMqttClient from '../../src/WComorMqttClient.mjs'


//載入時取得真實之計時器, 供防懸置上限與輪詢使用; 測試以node:test之mock.timers模擬被測物之計時器時, 這些仍為真實計時器
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout


/**
 * 事件記錄器, 供測試以事件同步(等第N個事件), 不以固定延時同步
 * wait(type, n)於記錄中該type事件數>=n時resolve, 逾時(防懸置上限, 非同步手段)則reject
 */
export function createEventLog() {
    let list = []
    let waiters = []

    function count(type) {
        return list.filter(function(v) {
            return v.type === type
        }).length
    }

    function flush() {
        waiters = waiters.filter(function(w) {
            if (count(w.type) >= w.n) {
                realClearTimeout(w.timer)
                w.resolve()
                return false
            }
            return true
        })
    }

    function push(type, data) {
        list.push({ type, data })
        flush()
    }

    function wait(type, n = 1, ms = 30000) {
        return new Promise(function(resolve, reject) {
            let w = { type, n, resolve }
            w.timer = realSetTimeout(function() {
                waiters = waiters.filter(function(v) {
                    return v !== w
                })
                reject(new Error(`timeout waiting event[${type}] x${n}, got ${count(type)}`))
            }, ms)
            waiters.push(w)
            flush()
        })
    }

    function datas(type) {
        return list.filter(function(v) {
            return v.type === type
        }).map(function(v) {
            return v.data
        })
    }

    return { push, wait, count, datas, list }
}


/**
 * 將funLog收到之引數轉為可經JSON傳輸之紀錄, 供夾具回報: n為引數個數, msg與info為第1、2引數, reason為info.reason, err為第3引數(錯誤轉為{ name, message, code }, 未給者無此鍵)
 */
export function toLogRecord(args) {
    let [msg, info, err] = args
    let r = { n: args.length, msg, info, reason: info ? info.reason : undefined }
    if (args.length > 2) {
        r.err = err instanceof Error ? { name: err.name, message: err.message, code: err.code } : { value: String(err) }
    }
    return r
}


/**
 * 等待條件成立, 條件為被測物可觀察之狀態(例如函數映射已重新綁定), 輪詢間隔僅影響偵測延遲, 不是斷言之一部分
 * fn可為async函數(以結算之值判定, 拒絕即向外拋出); ms不中斷尚未結算之判定
 */
export async function waitUntil(fn, label, ms = 30000) {
    let t = Date.now()
    while (!(await fn())) {
        if (Date.now() - t > ms) {
            throw new Error(`timeout waiting until: ${label}`)
        }
        await new Promise(function(resolve) {
            realSetTimeout(resolve, 20)
        })
    }
}


/**
 * 防懸置上限, 逾時視為失敗
 */
export function withTimeout(pm, ms, label) {
    let timer = null
    let pmt = new Promise(function(resolve, reject) {
        timer = realSetTimeout(function() {
            reject(new Error(`timeout: ${label}`))
        }, ms)
    })
    return Promise.race([pm, pmt]).finally(function() {
        realClearTimeout(timer)
    })
}


/**
 * 測試用之伺服器端函數
 */
export function makeFuncs() {
    return {
        'add': function({ p1, p2 }) {
            return Promise.resolve(p1 + p2)
        },
        'group.mul': function({ p1, p2 }) {
            return Promise.resolve(p1 * p2)
        },
        'echo': function(input) {
            return Promise.resolve(input)
        },
        'addHide': function({ p1, p2 }) {
            return Promise.resolve(p1 + p2)
        },
    }
}


/**
 * 啟動伺服器, 回傳{ srv, log, live }, log記錄onClientChange之使用者端數量(type='clients')與authenticate收到之token(type='token'), live()為伺服器端目前登錄之連線物件
 * port與extra.portWeb皆須給(取自getFreePorts, 不寫死); 供關閉後以同一組port再啟動之案使用, 只啟動一次者用startServerFree
 */
export async function startServer(port, extra = {}) {
    let log = createEventLog()
    let current = []

    //extra.verify(token)回傳true/false決定是否通過驗證, 預設全過
    let { verify, ...rest } = extra

    //未給portWeb時被測物取預設port+10, 該port未經確認可用, 故視為測試寫法錯誤
    assert.ok(Number.isInteger(port) && Number.isInteger(rest.portWeb), 'startServer requires port and portWeb')

    let srv = await new WComorMqttServer({
        port,
        funcs: makeFuncs(),
        authenticate: function(token) {
            log.push('token', token)
            return Promise.resolve(verify ? verify(token) : true)
        },
        onClientChange: function(clients) {
            current = clients
            log.push('clients', clients.length)
        },
        ...rest,
    })
    return {
        srv,
        log,
        live: function() {
            return current
        },
    }
}


/**
 * 取得n個可用之port: 逐一以listen(0)由作業系統配發, 取得後關閉再回傳(夾具用, 不寫死, 見skill: 測試內部之夾具伺服器首選listen(0))
 * 各port於取得時同時被占用(取完才一併關閉), 故回傳之n個port互不相同
 * Windows上作業系統不配發他行程占用中之port(不論占用者綁於127.0.0.1, ::1或萬用位址); 寫死之port則可能被只綁127.0.0.1之他行程占用而被測物仍啟動成功
 */
export async function getFreePorts(n = 2) {
    let servers = []
    let ports = []
    for (let i = 0; i < n; i++) {
        let s = net.createServer()
        await new Promise(function(resolve, reject) {
            s.once('error', reject)
            s.listen(0, '127.0.0.1', resolve)
        })
        servers.push(s)
        ports.push(s.address().port)
    }
    await Promise.all(servers.map(function(s) {
        return new Promise(function(resolve) {
            s.close(resolve)
        })
    }))
    return ports
}


/**
 * 斷言建構伺服器之Promise被reject且訊息為message: fn為建立伺服器之函數(回傳Promise)
 * 建構不得同步拋錯(須以回傳之Promise reject回應); 若伺服器竟然啟動成功則先關閉再判失敗(避免失敗時殘留之伺服器使行程不結束)
 */
export async function expectRejects(fn, message) {
    let pm = null
    try {
        pm = fn()
    }
    catch (err) {
        assert.fail(`constructor must not throw synchronously: ${err && err.message}`)
    }
    let r = await pm.then(function(srv) {
        return { srv }
    }, function(err) {
        return { err }
    })
    if (r.srv) {
        await r.srv.close()
        assert.fail('expected rejection but the server started')
    }
    if (message !== undefined) {
        assert.strictEqual(r.err.message, message)
    }
    return r.err
}


/**
 * 以listen(0)取得之port啟動伺服器(port與portWeb皆不寫死), 回傳{ srv, log, port, portWeb }
 */
export async function startServerFree(extra = {}) {
    let [port, portWeb] = await getFreePorts(2)
    let r = await startServer(port, { portWeb, ...extra })
    return { ...r, port, portWeb }
}


//已啟動之使用者端, 供closeClients統一關閉
let startedClients = []


/**
 * 啟動使用者端, 回傳{ pm, log, opt }, pm為WComorMqttClient回傳之Promise(帶close函數), log記錄open/close/error/reconn事件
 * 啟動之使用者端會被記錄, 測試檔須於after呼叫closeClients關閉, 否則其斷線重連計時器會殘留至行程結束
 */
export function startClient(url, token) {
    let log = createEventLog()
    let opt = {
        url,
        token,
        open: function() {
            log.push('open')
        },
        close: function() {
            log.push('close')
        },
        error: function(err) {
            log.push('error', err)
        },
        reconn: function() {
            log.push('reconn')
        },
    }
    let pm = new WComorMqttClient(opt)
    startedClients.push(pm)
    return { pm, log, opt }
}


/**
 * 關閉全部由startClient啟動之使用者端
 */
export async function closeClients() {
    let pms = startedClients
    startedClients = []
    await Promise.all(pms.map(function(pm) {
        return pm.close()
    }))
}
