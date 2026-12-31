import assert from 'assert/strict'
import { Aedes } from 'aedes'
import { startServerFree, waitUntil, withTimeout } from './tools/helper.mjs'
import { openRaw, connectRaw, subscribeRaw, callRaw, encConnect, encSubscribe, encPublish } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈通道授權〉〈MQTT協定版本〉〈大小上限〉, sgud/rule/rulebook_server.md R19、R28、R39):
//  不可能發布之遺囑(主題非字面通道或層數逾100)不影響連線: 驗證通過者照常得CONNACK 0, 不通過者照常得CONNACK 5
//  不等CONNACK即送出之封包: 通過者於CONNACK後依送出次序全部處理, 被拒者(驗證不通過、協定版本不支援)一則也不執行
//  clean為false之工作階段: 未完成之QoS 2訊息於重連後仍計入該工作階段之上限, clean為true重連者不計
//port皆由listen(0)取得


//withBroker, 執行期間攔截aedes.createBroker以取得broker, extra為另加之broker選項
async function withBroker(extra, fn) {
    let broker = null
    let orig = Aedes.createBroker
    Aedes.createBroker = async function(opt) {
        broker = await orig.call(this, { ...opt, ...extra })
        return broker
    }
    let r = null
    try {
        r = await fn()
    }
    finally {
        Aedes.createBroker = orig
    }
    return { ...r, broker }
}


//outputs, 該連線已收到之回覆之output, 依到達次序
function outputs(s) {
    return s.packets.filter(function(p) {
        return p.type === 'publish' && p.payload.includes('"output"')
    }).map(function(p) {
        return JSON.parse(p.payload).output
    })
}


for (let transport of ['tcp', 'ws']) {
    describe(`api-connect[${transport}]`, function() {

        this.timeout(60000)

        let srv = null
        let log = null
        let broker = null
        let ports = null
        let ran = []
        let socks = []

        before(async function() {
            let r = await withBroker({ maxInflightInbound: 3 }, function() {
                return startServerFree({
                    verify: async function(token) {
                        await new Promise(function(resolve) {
                            setImmediate(resolve)
                        })
                        return token === 'ok'
                    },
                    funLog: function() {},
                    funcs: {
                        mark: async function(v) {
                            ran.push(v)
                            return v
                        },
                    },
                })
            })
            srv = r.srv
            log = r.log
            broker = r.broker
            ports = { port: r.port, portWeb: r.portWeb, ws: transport === 'ws' }
        })

        after(async function() {
            for (let s of socks) {
                s.end()
            }
            await srv.close()
        })


        it('T-CONN-01 遺囑主題為空、含萬用字元、層數逾100、非通道者: 連線照常得CONNACK 0並可訂閱與呼叫, 該遺囑不寫入', async function() {
            let topics = ['', 'a/#', '#', 'topic|+', 'a/+/b', 'other', `topic|${'/'.repeat(100)}`]
            for (let i = 0; i < topics.length; i++) {
                let id = `will-bad-${transport}-${i}`
                let { s, ack } = await connectRaw(ports, { clientId: id, username: 'ok', will: { topic: topics[i], payload: 'x' } })
                socks.push(s)
                assert.equal(ack && ack.returnCode, 0, topics[i].slice(0, 20))
                let ch = `topic|${id}`
                assert.deepEqual(await subscribeRaw(s, [[ch, 1]]), [1])
                assert.equal((await callRaw(s, ch, { token: 'ok', func: 'mark', input: i })).output, i)
                assert.equal(await broker.persistence.getWill({ id }), undefined, topics[i].slice(0, 20))
                s.end()
            }
        })

        it('T-CONN-02 遺囑主題為字面通道者照舊寫入, 層數恰100者亦然', async function() {
            for (let topic of ['topic|own', `topic|${'/'.repeat(99)}`]) {
                let id = `will-ok-${transport}-${topic.length}`
                let { s, ack } = await connectRaw(ports, { clientId: id, username: 'ok', will: { topic, payload: 'x' } })
                socks.push(s)
                assert.equal(ack.returnCode, 0)
                assert.equal((await broker.persistence.getWill({ id })).topic, topic)
                s.end()
            }
        })

        it('T-CONN-03 遺囑主題無效而token不通過者: 仍經authenticate判定而得CONNACK 5', async function() {
            let n = log.count('token')
            let { s, ack } = await connectRaw(ports, { clientId: `will-refused-${transport}`, username: 'no', will: { topic: 'a/#', payload: 'x' } })
            socks.push(s)
            assert.equal(ack && ack.returnCode, 5)
            assert.equal(log.count('token'), n + 1)
        })

        it('T-CONN-04 與CONNECT同時送達之封包: 通過者於CONNACK後依送出次序全部執行並回覆', async function() {
            ran = []
            let ch = `topic|early-pass-${transport}`
            let want = Array.from({ length: 20 }, function(v, i) {
                return i
            })
            let s = await openRaw(ports)
            socks.push(s)
            s.sendParts([
                encConnect({ clientId: `early-pass-${transport}`, username: 'ok' }),
                encSubscribe(1, [[ch, 0]]),
                ...want.map(function(i) {
                    return encPublish(ch, JSON.stringify({ _id: `e${i}`, token: 'ok', func: 'mark', input: i }), { qos: 1, id: i + 10 })
                }),
            ])
            await waitUntil(function() {
                return s.closed || outputs(s).length >= want.length
            }, 'all early calls are answered', 15000)
            assert.equal(s.packets[0].type, 'connack')
            assert.equal(s.packets[0].returnCode, 0)
            assert.deepEqual(ran, want)
            assert.deepEqual(outputs(s).sort((a, b) => a - b), want)
        })

        it('T-CONN-05 與CONNECT同時送達之封包: 驗證不通過(CONNACK 5)與MQTT 5.0(CONNACK 1)者一則也不執行, 不登記連線', async function() {
            for (let [name, opt, code] of [['token', { username: 'no' }, 5], ['v5', { username: 'ok', version: 5 }, 1]]) {
                ran = []
                let clients = log.count('clients')
                let id = `early-${name}-${transport}`
                let ch = `topic|${id}`
                let parts = [encConnect({ clientId: id, ...opt }), encSubscribe(1, [[ch, 0]])]
                for (let i = 0; i < 20; i++) {
                    parts.push(encPublish(ch, JSON.stringify({ _id: `e${i}`, token: 'ok', func: 'mark', input: i }), { qos: 1, id: i + 10 }))
                }
                let s = await openRaw(ports)
                socks.push(s)
                s.sendParts(parts)
                await withTimeout(s.closedPm, 15000, `${name} connection closed`)
                assert.deepEqual(s.packets, [{ type: 'connack', sessionPresent: false, returnCode: code }], name)

                //哨兵: 另一連線其後之呼叫已執行, 而被拒者之封包仍無一執行
                let c = await connectRaw(ports, { clientId: `sentry-${name}-${transport}`, username: 'ok' })
                socks.push(c.s)
                let cc = `topic|sentry-${name}-${transport}`
                await subscribeRaw(c.s, [[cc, 0]])
                await callRaw(c.s, cc, { token: 'ok', func: 'mark', input: 'sentry' })
                assert.deepEqual(ran, ['sentry'], name)
                assert.equal(log.count('clients'), clients + 1, name) //只有哨兵登記
                c.s.end()
                await log.wait('clients', clients + 2)
            }
        })

        it('T-CONN-06 clean為false者未完成之QoS 2訊息於重連後仍計入上限(逾者中斷連線), 以clean為true重連者不計', async function() {
            let isRec = function(p) {
                return p.type === 'type5' //PUBREC
            }
            for (let clean of [false, true]) {
                let id = `qos2-${transport}-${clean}`
                let ch = `topic|${id}`
                let a = await connectRaw(ports, { clientId: id, username: 'ok', clean: false })
                socks.push(a.s)
                assert.equal(a.ack.sessionPresent, false)
                await subscribeRaw(a.s, [[ch, 0]])
                for (let i = 1; i <= 3; i++) {
                    let pm = a.s.waitFor(isRec)
                    a.s.send(encPublish(ch, 'x', { qos: 2, id: i })) //收到PUBREC後不送PUBREL
                    assert.ok(await pm)
                }
                let n = log.count('clients')
                a.s.end()
                await log.wait('clients', n + 1)

                let b = await connectRaw(ports, { clientId: id, username: 'ok', clean })
                socks.push(b.s)
                assert.equal(b.ack.returnCode, 0)
                assert.equal(b.ack.sessionPresent, !clean)
                await subscribeRaw(b.s, [[ch, 0]])
                let pm = b.s.waitFor(isRec)
                b.s.send(encPublish(ch, 'y', { qos: 2, id: 9 }))
                assert.equal(await pm !== null, clean) //null為連線已中斷
                b.s.end()
            }
        })

    })
}
