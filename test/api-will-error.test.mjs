import assert from 'assert'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import { Aedes } from 'aedes'
import { startServerFree, getFreePorts, withTimeout, waitUntil } from './tools/helper.mjs'
import { connectRaw, subscribeRaw } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈執行期失敗之回報〉, sgud/rule/rulebook_server.md R24):
//  aedes於連線時刪除舊遺囑失敗不使行程結束, 以opt.funLog回報(reason為'broker'), 訊息只含固定詞彙與錯誤之安全摘要; 連線與呼叫照常
//可能使行程結束之案(修前即unhandledRejection)在子行程(test/tools/willChild.mjs, 不掛unhandledRejection處理器)內跑
const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tools', 'willChild.mjs')
const REPORT = '[w-comor-mqtt WComorMqttServer] will deletion failed' //固定詞彙, 錯誤之安全摘要(類別)在第2引數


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


describe('api-will-error', function() {

    this.timeout(90000)

    it('T-WILL-01 連線時刪除舊遺囑失敗: 行程不結束, 以broker回報, 該連線之訂閱與呼叫照常', async function() {
        let r = await runChild('reject')
        assertReported(r, 'storage failed while deleting will')
        assert.strictEqual(r.obs.output, 3)
    })

    it('T-WILL-02 刪除舊遺囑於close()之後才失敗: 行程不結束, 仍回報', async function() {
        let r = await runChild('after-close')
        assertReported(r, 'storage closed while deleting will')
    })

    it('T-WILL-03 delWill: 成功時回傳值照舊為被刪之遺囑; 拒絕時回傳undefined並以broker回報', async function() {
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

            await broker.persistence.putWill({ id: 'w-ok' }, { cmd: 'publish', topic: 'topic|x', payload: Buffer.from('p'), qos: 0, retain: false })
            let removed = await withTimeout(broker.persistence.delWill({ id: 'w-ok' }), 15000, 'delWill成功')
            assert.strictEqual(removed.topic, 'topic|x')
            assert.strictEqual(await broker.persistence.getWill({ id: 'w-ok' }), undefined)
            assert.deepStrictEqual(logs, [])

            let orig = broker.persistence.asyncPersistence.delWill
            broker.persistence.asyncPersistence.delWill = async function() {
                throw new Error('boom')
            }
            try {
                assert.strictEqual(await withTimeout(broker.persistence.delWill({ id: 'w-bad' }), 15000, 'delWill拒絕'), undefined)
            }
            finally {
                broker.persistence.asyncPersistence.delWill = orig
            }
            assert.deepStrictEqual(logs, [{ msg: REPORT, reason: 'broker' }])
        }
        finally {
            Aedes.createBroker = origCreate
            if (srv) {
                await srv.close()
            }
        }
    })

    it('T-WILL-04 正常路徑照舊: 正常DISCONNECT與異常斷線後遺囑紀錄皆移除, 正常DISCONNECT不發布遺囑, 皆無回報', async function() {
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
                funLog: function(msg) {
                    logs.push(msg)
                },
            })
            srv = r.srv
            let ports = { port: r.port, portWeb: r.portWeb }

            //watcher訂閱遺囑主題(知道通道字面名稱者可訂閱該通道)
            let ch = 'topic|will-own'
            let { s: watcher } = await connectRaw(ports, { clientId: 'will-watcher', username: 'ok' })
            assert.deepStrictEqual(await subscribeRaw(watcher, [[ch, 1]]), [1])

            //bye, 以遺囑連線並訂閱該通道(核准, 其後之遺囑發布才被允許), 回傳連線
            async function bye(clientId, text) {
                let { s } = await connectRaw(ports, { clientId, username: 'ok', will: { topic: ch, payload: text, qos: 0 } })
                assert.deepStrictEqual(await subscribeRaw(s, [[ch, 1]]), [1])
                return s
            }

            //gone, 等到該clientId之遺囑紀錄移除(以持久化之可觀察狀態為條件, 共用waitUntil, 逾時為防懸置上限)
            async function gone(clientId) {
                await waitUntil(async function() {
                    return (await broker.persistence.getWill({ id: clientId })) === undefined
                }, `${clientId} will record must be removed`, 15000)
            }

            //正常DISCONNECT: 遺囑不發布, 紀錄移除
            let a = await bye('will-clean', 'BYE-CLEAN')
            assert.strictEqual((await broker.persistence.getWill({ id: 'will-clean' })).topic, ch) //有紀錄可移除, 否則其後之判定無鑑別力
            a.send(Buffer.from([0xe0, 0x00]))
            a.end()
            await gone('will-clean')

            //不送DISCONNECT直接中斷: aedes發布遺囑之流程跑完後紀錄移除
            let b = await bye('will-drop', 'BYE-DROP')
            assert.strictEqual((await broker.persistence.getWill({ id: 'will-drop' })).topic, ch)
            b.end()
            await gone('will-drop')

            assert.ok(!watcher.packets.some(function(p) {
                return p.type === 'publish' && p.payload === 'BYE-CLEAN'
            }), '正常斷線不得發布遺囑')
            assert.deepStrictEqual(logs, [])
            watcher.end()
        }
        finally {
            Aedes.createBroker = origCreate
            if (srv) {
                await srv.close()
            }
        }
    })

})
