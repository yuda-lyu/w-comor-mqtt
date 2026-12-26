import readline from 'readline'
import net from 'net'
import http from 'http'
import WComorMqttServer from '../../src/WComorMqttServer.mjs'
import { toLogRecord } from './helper.mjs'


/**
 * 失敗安全測試用之子行程(由test/api-failsafe.test.mjs以子行程啟動): 起一個WComorMqttServer, 注入會拋錯, 拒絕之使用端函數, 以stdin指令觸發錯誤事件並回報統計
 * 本行程刻意不掛uncaughtException處理器: 任何使行程結束之失敗皆表現為行程結束(離開碼不為0), 由父行程斷言
 * 只掛unhandledRejection收集器(計數), 使未處理之拒絕可被斷言為0而不是直接終止行程
 *
 * 用法: node failChild.mjs '<JSON情境>'
 * 情境: { port, portWeb, auth: 'multi'|'ok', occ: 'none'|'throw'|'reject'|'mutate', log: 'collect'|'throw'|'reject' }, port與portWeb由父行程以getFreePorts取得
 * 協定: 每行輸出前綴'@@ '者為JSON協定訊息(ready, reply), 其餘為被測物自身之輸出(父行程另存供斷言)
 * stdin指令(每行一個JSON): { id, cmd: 'stats'|'emit'|'stop', arg }
 */

let scn = JSON.parse(process.argv[2] || '{}')
let unhandled = []
let logs = []
let counts = []
let broker = null
let servers = []


//收集未處理之拒絕, 不使行程結束
process.on('unhandledRejection', function(err) {
    unhandled.push(String(err && err.message))
})


//攔取被測物建立之兩個server(node與web), 供注入啟動後之error事件
let origNetCreate = net.createServer
net.createServer = function(...args) {
    let s = origNetCreate.apply(this, args)
    servers.push({ kind: 'node', s })
    return s
}
let origHttpCreate = http.createServer
http.createServer = function(...args) {
    let s = origHttpCreate.apply(this, args)
    servers.push({ kind: 'web', s })
    return s
}


function send(o) {
    process.stdout.write('@@ ' + JSON.stringify(o) + '\n')
}


function tick() {
    return new Promise(function(resolve) {
        setImmediate(function() {
            setImmediate(resolve)
        })
    })
}


//authenticate, auth為multi時依token回應各種形狀(含拋錯, 拒絕, 非Promise), 皆夾帶可辨識之內部文字供父行程確認其不外洩
function authenticate(token) {
    if (token === 'throw') {
        throw new Error('AUTH-SECRET-TEXT throw')
    }
    if (token === 'reject') {
        return Promise.reject(new Error('AUTH-SECRET-TEXT reject'))
    }
    if (token === 'sync-true') {
        return true
    }
    if (token === 'sync-false') {
        return false
    }
    if (token === 'nullret') {
        return undefined
    }
    if (token === 'errobj') {
        return Promise.resolve({ err: 'AUTH-SECRET-TEXT errobj' })
    }
    if (token === 'one') {
        return 1
    }
    if (token === 'yes') {
        return Promise.resolve('yes')
    }
    if (token === 'obj') {
        return {}
    }
    if (token === 'deny') {
        return Promise.resolve(false)
    }
    return Promise.resolve(true)
}


function onClientChange(clients) {
    counts.push(clients.length)
    if (clients.length > 0 && clients[0].broker) {
        broker = clients[0].broker
    }
    if (scn.occ === 'throw') {
        throw new Error('OCC-SECRET-TEXT throw')
    }
    if (scn.occ === 'reject') {
        return Promise.reject(new Error('OCC-SECRET-TEXT reject'))
    }
    if (scn.occ === 'mutate') {
        //改動傳入之陣列, 被測物傳入者須為複本, 否則其內部之連線清單被清空
        clients.length = 0
    }
}


function funLog(...args) {
    logs.push(toLogRecord(args))
    if (scn.log === 'throw') {
        throw new Error('LOG-SECRET-TEXT throw')
    }
    if (scn.log === 'reject') {
        return Promise.reject(new Error('LOG-SECRET-TEXT reject'))
    }
}


let funcs = {
    'add': function({ p1, p2 }) {
        return Promise.resolve(p1 + p2)
    },
    'boom': function() {
        return Promise.reject(new Error('FUNC-SECRET-TEXT password=hunter2pw'))
    },
    'throwSync': function() {
        throw new TypeError('FUNC-SECRET-TEXT sync')
    },
}


function snapshot() {
    return { unhandled: unhandled.slice(), logs: logs.slice(), counts: counts.slice(), pid: process.pid }
}


let { port, portWeb } = scn
let opt = { port, portWeb, funcs, onClientChange, funLog }
if (scn.auth === 'multi') {
    opt.authenticate = authenticate
}
let srv = await new WComorMqttServer(opt)
send({ t: 'ready', port, portWeb })


let rl = readline.createInterface({ input: process.stdin })
rl.on('line', function(line) {
    let c = JSON.parse(line)
    if (c.cmd === 'stats') {
        tick().then(function() {
            send({ t: 'reply', id: c.id, data: snapshot() })
        })
        return
    }
    if (c.cmd === 'emit') {
        //於setImmediate內注入, 注入之事件若使行程拋出未捕捉例外, 行程即結束(由父行程斷言)
        setImmediate(function() {
            let err = new Error('EMIT-SECRET-TEXT password=hunter2pw')
            if (c.arg === 'server-node' || c.arg === 'server-web') {
                let kind = c.arg === 'server-node' ? 'node' : 'web'
                servers.find(function(v) {
                    return v.kind === kind
                }).s.emit('error', err)
            }
            else if (c.arg === 'broker-error') {
                broker.emit('error', err)
            }
            else if (c.arg === 'broker-clientError') {
                broker.emit('clientError', null, err)
            }
            else if (c.arg === 'broker-connectionError') {
                broker.emit('connectionError', null, err)
            }
            tick().then(function() {
                send({ t: 'reply', id: c.id, data: snapshot() })
            })
        })
        return
    }
    if (c.cmd === 'stop') {
        srv.close().then(function() {
            return tick()
        }).then(function() {
            send({ t: 'reply', id: c.id, data: snapshot() })
            process.exit(0)
        })
    }
})
