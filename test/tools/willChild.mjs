import { Aedes } from 'aedes'
import WComorMqttServer from '../../src/WComorMqttServer.mjs'
import { makeFuncs, createEventLog, toLogRecord } from './helper.mjs'
import { openRaw, encConnect, openChannel, callRaw } from './rawMqtt.mjs'


//willChild, 供api-will-error.test.mjs以子行程執行: 本行程不掛uncaughtException與unhandledRejection之處理器, 故任何逃逸之錯誤皆表現為行程結束(離開碼不為0, 無RESULT行);
//情境結束後印一行RESULT <json>
//用法: node willChild.mjs <scene> <port> <portWeb> (port與portWeb由父行程以getFreePorts取得)
//  reject: 模擬具儲存層之持久化: 刪除舊遺囑一律失敗, 連線訂閱自己之通道並呼叫函數
//  after-close: 模擬具儲存層之持久化: 連線時之刪除舊遺囑先扣住, 服務close()之後才失敗

let scene = process.argv[2]
let log = createEventLog()
let obs = { scene, logs: [], output: null }

//取得服務內部建立之broker
let broker = null
let origCreate = Aedes.createBroker
Aedes.createBroker = async function(...args) {
    broker = await origCreate.apply(this, args)
    return broker
}

function funLog(...args) {
    obs.logs.push(toLogRecord(args))
    log.push('log')
}

let [port, portWeb] = process.argv.slice(3).map(Number)

//authenticate須給: 未給者啟動時即有一則提示, 會使log.wait('log')提早放行
let srv = await new WComorMqttServer({ port, portWeb, authenticate: () => true, funcs: makeFuncs(), funLog })

let scenes = {

    'reject': async function() {
        broker.persistence.asyncPersistence.delWill = async function() {
            throw new Error('storage failed while deleting will')
        }
        let c = await openChannel({ port, portWeb })
        await log.wait('log')
        let r = await callRaw(c.s, c.ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })
        obs.output = r.output
        c.s.end()
        await srv.close()
    },

    'after-close': async function() {
        let release = null
        let gate = new Promise(function(resolve) {
            release = resolve
        })
        broker.persistence.asyncPersistence.delWill = async function() {
            log.push('held')
            await gate
            throw new Error('storage closed while deleting will')
        }
        let s = await openRaw({ port, portWeb })
        s.send(encConnect({ clientId: 'will-after-close', username: 'ok' }))
        await log.wait('held')
        s.end()
        await srv.close()
        release()
        await log.wait('log')
    },

}

await scenes[scene]()
process.stdout.write('RESULT ' + JSON.stringify(obs) + '\n', function() {
    process.exit(0)
})
