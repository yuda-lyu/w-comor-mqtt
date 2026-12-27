import net from 'net'
import http from 'http'
import { fork } from 'child_process'
import { mock } from 'node:test'
import { fileURLToPath } from 'url'
import { Aedes } from 'aedes'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import { startServerFree, toLogRecord, withTimeout } from './helper.mjs'


//載入時取得真實之計時器, 供還原
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout


/** 伺服器端回報之標籤 */
export const TAG = 'w-comor-mqtt WComorMqttServer'


/**
 * 重設opt無效警告之紀錄: 同一標籤與鍵之警告每個行程只輸出一次, 斷言警告者須先重設, 否則結果取決於同行程先前之案例
 */
export function resetWarned() {
    getOptReader.resetWarned()
}


/**
 * 啟動伺服器(同startServerFree)並收集funLog收到之全部引數, 回傳另含logs(各筆見helper之toLogRecord); 啟動前重設opt無效警告之紀錄
 */
export async function startServerLogged(extra = {}) {
    resetWarned()
    let logs = []
    let r = await startServerFree({
        funLog: function(...args) {
            logs.push(toLogRecord(args))
        },
        ...extra,
    })
    return { ...r, logs }
}


/**
 * 讓已排入之事件與微任務執行完畢, n為事件迴圈之輪數(不是等待時間)
 */
export async function flush(n = 2) {
    for (let i = 0; i < n; i++) {
        await new Promise(function(resolve) {
            setImmediate(resolve)
        })
    }
}


/**
 * 收集未處理之rejection(mocha不必然判為失敗, 故自行收集後斷言), 回傳{ list, stop }
 */
export function watchUnhandled() {
    let list = []
    function on(err) {
        list.push(String(err && err.message ? err.message : err))
    }
    process.on('unhandledRejection', on)
    return {
        list,
        stop: function() {
            process.removeListener('unhandledRejection', on)
        },
    }
}


/**
 * 以子行程執行本資料夾之檔name(引數為args), 取得其以process.send回報之第一則結果後結束之; 子行程未回報即結束者拋錯
 */
export async function runChild(name, args) {
    let cp = fork(fileURLToPath(new URL(name, import.meta.url)), args, { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true })
    let text = ''
    cp.stderr.on('data', function(b) {
        text += b.toString('utf8')
    })
    let closed = new Promise(function(resolve) {
        cp.once('close', () => resolve(null))
    })
    try {
        let r = await withTimeout(Promise.race([new Promise((resolve) => cp.once('message', resolve)), closed]), 60000, 'the child must report')
        if (r === null) {
            throw new Error(`the child ended without a result: ${text.slice(0, 500)}`)
        }
        return r
    }
    finally {
        cp.kill()
        await closed
    }
}


/**
 * 起一個只收取而不回應之TCP伺服器(127.0.0.1之空埠), 供確認連線送往何處, 回傳{ port, conns, close }: conns為各連線所收到之內容(依到達順序, latin1字串)
 */
export async function startReceiver() {
    let conns = []
    let socks = []
    let server = net.createServer(function(sock) {
        let i = conns.push('') - 1
        socks.push(sock)
        sock.on('error', function() {})
        sock.on('data', function(b) {
            conns[i] += b.toString('latin1')
        })
    })
    await new Promise(function(resolve, reject) {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })
    return {
        port: server.address().port,
        conns,
        close: async function() {
            socks.forEach((sock) => sock.destroy())
            await new Promise(function(resolve) {
                server.close(resolve)
            })
        },
    }
}


/**
 * 於模擬計時器(只模擬setTimeout)下執行fn, 結束時必還原(node:test之mock多次啟用後不必然指回原函數, 故明確指回)
 */
export async function withMockTimers(fn) {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
        return await fn(function(ms) {
            mock.timers.tick(ms)
        })
    }
    finally {
        mock.timers.reset()
        globalThis.setTimeout = realSetTimeout
        globalThis.clearTimeout = realClearTimeout
    }
}


/**
 * 執行fn期間攔下伺服器建立之兩個server與broker, 供測試觀察伺服器端之狀態, 結束時還原
 * fn收到hooks: servers({ node, web }), broker, brokerOpt(交給Aedes.createBroker之設定), socks(伺服器端收到之底層連線, 依到達順序)
 * wrapOpt可改寫交給Aedes.createBroker之設定(供注入), 回傳新設定
 */
export async function withHooks(fn, { wrapOpt } = {}) {
    let hooks = { servers: {}, broker: null, brokerOpt: null, socks: [] }
    let origNet = net.createServer
    let origHttp = http.createServer
    let origBroker = Aedes.createBroker
    function track(s) {
        s.on('connection', function(sock) {
            hooks.socks.push(sock)
        })
        return s
    }
    net.createServer = function(...args) {
        let s = origNet.apply(this, args)

        //只取被測物者(有連線處理函數), 不取測試取空埠所用者
        if (typeof args[0] === 'function') {
            hooks.servers.node = track(s)
        }
        return s
    }
    http.createServer = function(...args) {
        let s = origHttp.apply(this, args)
        hooks.servers.web = track(s)
        return s
    }
    Aedes.createBroker = async function(opt, ...args) {
        hooks.brokerOpt = opt
        hooks.broker = await origBroker.call(this, wrapOpt ? wrapOpt(opt) : opt, ...args)
        return hooks.broker
    }
    try {
        return await fn(hooks)
    }
    finally {
        net.createServer = origNet
        http.createServer = origHttp
        Aedes.createBroker = origBroker
    }
}


/**
 * 執行fn期間收集console之warn與log之引數(仍不輸出), 結束時還原, 回傳fn之結果; fn收到{ warns, lines }
 */
export async function withConsole(fn) {
    let got = { warns: [], lines: [] }
    let origWarn = console.warn
    let origLog = console.log
    console.warn = function(...args) {
        got.warns.push(args)
    }
    console.log = function(...args) {
        got.lines.push(args)
    }
    try {
        return await fn(got)
    }
    finally {
        console.warn = origWarn
        console.log = origLog
    }
}


/**
 * 起一個假伺服器(非本套件之伺服器, 只收MQTT), 使用者端送來之每則請求交handler(d, send, topic)處理: d為解析後之請求, send(內容)發布至同一通道(物件轉JSON, 字串原樣)
 * 回傳{ url, port, marker, drop, close }: drop()由伺服器端結束目前全部連線; marker(topic)另發布一則不含_id與output之標記訊息(使用者端略過它), 於使用者端確認收到時resolve;
 * 同一連線依序處理, 故標記被確認時其前之回覆必已處理完, 供「沒有發生」類斷言作為同步點
 */
export async function startFakeBroker(handler) {
    let aedes = await Aedes.createBroker()
    let server = net.createServer(aedes.handle)
    await new Promise(function(resolve, reject) {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })
    let port = server.address().port
    let waiters = []

    //aedes之'ack'事件不帶被確認之封包, 故於持久化之outgoingClearMessageId判定; 使用者端訂閱為QoS 2, 其餘訊息之確認為pubcomp, 只有標記(QoS 1)為puback
    let clear = aedes.persistence.outgoingClearMessageId
    aedes.persistence.outgoingClearMessageId = function(client, packet) {
        if (packet.cmd === 'puback' && waiters.length > 0) {
            waiters.shift()()
        }
        return clear.apply(this, arguments)
    }

    function publish(topic, payload, qos = 0) {
        return new Promise(function(resolve) {
            aedes.publish({ topic, payload, qos, retain: false }, resolve)
        })
    }

    aedes.on('publish', function(packet, client) {
        if (!client || !packet.topic.startsWith('topic|')) {
            return
        }
        let d = JSON.parse(packet.payload.toString('utf8'))
        handler(d, function(v) {
            return publish(packet.topic, typeof v === 'string' ? v : JSON.stringify(v))
        }, packet.topic)
    })

    return {
        url: `mqtt://127.0.0.1:${port}`,
        port,
        marker: function(topic) {
            return new Promise(function(resolve) {
                waiters.push(resolve)
                publish(topic, 'marker', 1)
            })
        },
        drop: function() {
            for (let client of Object.values(aedes.clients)) {
                client.conn.end()
            }
        },
        close: async function() {
            await new Promise(function(resolve) {
                aedes.close(resolve)
            })
            await new Promise(function(resolve) {
                server.close(resolve)
            })
        },
    }
}
