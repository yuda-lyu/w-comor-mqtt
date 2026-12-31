import assert from 'assert'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import { Aedes } from 'aedes'
import { startServerFree, getFreePorts, withTimeout } from './tools/helper.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈執行期失敗之回報〉, sgud/rule/rulebook_server.md R23):
//  訂閱時aedes讀取保留訊息失敗不使行程結束, 以opt.funLog回報(reason為'broker'), 訊息只含固定詞彙與錯誤之安全摘要; 正常紀錄照常讀出
//可能使行程結束之案(修前即uncaughtException)在子行程(test/tools/retainedChild.mjs, 不掛uncaughtException處理器)內跑
const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tools', 'retainedChild.mjs')
const REPORT = '[w-comor-mqtt WComorMqttServer] retained stream failed' //固定詞彙, 錯誤之安全摘要(類別)在第2引數


//runChild, 執行子行程情境, 回傳{ code, obs, stdout, stderr }, obs為RESULT行之內容(無該行則null)
async function runChild(scene) {
    let ports = await getFreePorts(2)
    return withTimeout(new Promise(function(resolve, reject) {
        let cp = spawn(process.execPath, [CHILD, scene, ...ports.map(String)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000 })
        let out = ''
        let err = ''
        cp.stdout.on('data', function(b) {
            out += b.toString('utf8')
        })
        cp.stderr.on('data', function(b) {
            err += b.toString('utf8')
        })
        cp.on('error', reject)
        cp.on('close', function(code) {
            let line = out.split(/\r?\n/).filter(function(s) {
                return s.startsWith('RESULT ')
            }).pop()
            resolve({ code, obs: line ? JSON.parse(line.slice(7)) : null, stdout: out, stderr: err })
        })
    }), 60000, `child ${scene}`)
}


//assertReported, 子行程未結束於未捕捉之錯誤, 且恰回報一次, 第1、2引數不含原生錯誤訊息
function assertReported(r, raw) {
    assert.strictEqual(r.code, 0, `child exit ${r.code}: ${r.stderr.slice(0, 2000)}`)
    assert.ok(r.obs, `child沒有RESULT行: ${r.stderr.slice(0, 2000)}`)
    assert.strictEqual(r.obs.logs.length, 1, JSON.stringify(r.obs.logs))
    assert.strictEqual(r.obs.logs[0].reason, 'broker')
    assert.strictEqual(r.obs.logs[0].msg, REPORT)
    assert.deepStrictEqual(r.obs.logs[0].info, { fn: 'w-comor-mqtt WComorMqttServer', reason: 'broker', errType: 'Error' }) //第1、2引數不含錯誤訊息
    assert.ok(r.obs.logs[0].err.message.includes(raw), JSON.stringify(r.obs.logs[0].err)) //第3引數為遮蔽憑證後之錯誤, 供使用端追查
    assert.ok(!r.stderr.includes(raw), r.stderr.slice(0, 2000))
}


describe('api-retained-error', function() {

    this.timeout(90000)

    it('T-RET-01 訂閱時保留訊息讀取拋錯: 行程不結束, 以broker回報, 同一連線之呼叫照常', async function() {
        let r = await runChild('bad-topic')
        assertReported(r, 'too many words')
        assert.strictEqual(r.obs.output, 3)
    })

    it('T-RET-02 保留訊息之讀取於close()之後才失敗: 行程不結束, 仍回報', async function() {
        let r = await runChild('after-close')
        assertReported(r, 'storage closed while reading')
    })

    it('T-RET-03 兩種保留訊息串流(createRetainedStream, createRetainedStreamCombi): 正常紀錄照常讀出且不回報, 讀取失敗以broker回報', async function() {
        let broker = null
        let origCreate = Aedes.createBroker
        Aedes.createBroker = async function(...args) {
            broker = await origCreate.apply(this, args)
            return broker
        }
        let logs = []
        let srv = null
        try {
            let r = await startServerFree({
                funLog: function(msg, info) {
                    logs.push({ msg, reason: info ? info.reason : undefined })
                },
            })
            srv = r.srv
            let read = async function(stream) {
                let topics = []
                for await (let packet of stream) {
                    topics.push(packet.topic)
                }
                return topics
            }
            let calls = {
                createRetainedStream: function() {
                    return broker.persistence.createRetainedStream('#')
                },
                createRetainedStreamCombi: function() {
                    return broker.persistence.createRetainedStreamCombi(['#'])
                },
            }

            await broker.persistence.storeRetained({ topic: 'topic|keep', payload: Buffer.from('v') })
            for (let [name, call] of Object.entries(calls)) {
                assert.deepStrictEqual(await withTimeout(read(call()), 15000, name), ['topic|keep'], name)
            }
            assert.deepStrictEqual(logs, [])

            await broker.persistence.storeRetained({ topic: Array(101).fill('z').join('/'), payload: Buffer.from('x') })
            for (let [name, call] of Object.entries(calls)) {
                logs.length = 0
                await assert.rejects(withTimeout(read(call()), 15000, name), /too many words/, name)
                assert.strictEqual(logs.length, 1, name)
                assert.strictEqual(logs[0].reason, 'broker', name)
                assert.strictEqual(logs[0].msg, REPORT, name)
            }
        }
        finally {
            Aedes.createBroker = origCreate
            if (srv) {
                await srv.close()
            }
        }
    })

})
