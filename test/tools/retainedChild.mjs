import { Aedes } from 'aedes'
import WComorMqttServer from '../../src/WComorMqttServer.mjs'
import { makeFuncs, createEventLog, toLogRecord } from './helper.mjs'
import { openChannel, callRaw } from './rawMqtt.mjs'


//retainedChild, 供api-retained-error.test.mjs以子行程執行: 本行程不掛uncaughtException與unhandledRejection之處理器, 故任何逃逸之錯誤皆表現為行程結束(離開碼不為0, 無RESULT行);
//情境結束後印一行RESULT <json>
//用法: node retainedChild.mjs <scene> <port> <portWeb> (port與portWeb由父行程以getFreePorts取得)
//  bad-topic: 保留訊息內寫入101層之主題(aedes持久化之主題匹配器拋too many words), 其後連線訂閱自己之通道並呼叫函數
//  after-close: 模擬具儲存層之持久化: 保留訊息之讀取先扣住, 服務close()之後才失敗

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

    'bad-topic': async function() {
        await broker.persistence.storeRetained({ topic: Array(101).fill('z').join('/'), payload: Buffer.from('x') })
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
        broker.persistence.asyncPersistence.createRetainedStreamCombi = function() {
            return (async function*() {
                log.push('held')
                await gate
                throw new Error('storage closed while reading')
            })()
        }
        let c = await openChannel({ port, portWeb })
        await log.wait('held')
        c.s.end()
        await srv.close()
        release()
        await log.wait('log')
    },

}

await scenes[scene]()
process.stdout.write('RESULT ' + JSON.stringify(obs) + '\n', function() {
    process.exit(0)
})
