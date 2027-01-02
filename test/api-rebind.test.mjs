import assert from 'assert/strict'
import { MqttClient } from 'mqtt'
import WComorMqttClient from '../src/WComorMqttClient.mjs'
import { createEventLog, withTimeout, waitUntil } from './tools/helper.mjs'
import { startServerLogged, withHooks, withMockTimers, watchUnhandled, flush } from './tools/kit.mjs'


//spec(src/WComorMqttClient.mjs jsdoc; sgud/rule/rulebook_client.md R42):
//  操作物件之函數恆經當前之連線送出: 重連後(含於opt.open內)呼叫先前取得之函數即成功, 不待重新取得名單; 該次取得名單失敗者亦同
//  於opt.open內發出之呼叫, 於通道訂閱成功後依發出次序送出, 各恰執行一次; 訂閱不成者以W_COMOR_DISCONNECTED失敗而不送出, 其間close()者以W_COMOR_CLOSED失敗
//port皆由listen(0)取得


for (let ws of [false, true]) {
    describe(`api-rebind[${ws ? 'ws' : 'tcp'}]`, function() {

        this.timeout(60000)

        //withPair, 起伺服器與使用者端並取得操作物件wo, 執行fn後關閉; reconnect(onOpen)中斷連線並重連, 於該次之opt.open內執行onOpen
        async function withPair(opt, fn, hookOpt) {
            let w = watchUnhandled()
            try {
                await withHooks(async function() {
                    await withMockTimers(async function(tick) {
                        let ran = []
                        let r = await startServerLogged({
                            funcs: {
                                mark: async function(v) {
                                    ran.push(v)
                                    return v
                                },
                            },
                            ...opt,
                        })
                        let log = createEventLog()
                        let onOpen = null
                        let pm = new WComorMqttClient({
                            url: ws ? `ws://127.0.0.1:${r.portWeb}` : `mqtt://127.0.0.1:${r.port}`,
                            token: 'ok',
                            open: function() {
                                if (onOpen !== null) {
                                    onOpen()
                                }
                                log.push('open')
                            },
                            close: () => log.push('close'),
                            error: (err) => log.push('error', err),
                        })
                        try {
                            let wo = await withTimeout(pm, 15000, 'funcs')
                            await fn({
                                pm,
                                wo,
                                ran,
                                log,
                                reconnect: async function(f) {
                                    onOpen = f
                                    let n = log.count('open')
                                    for (let client of r.live()) {
                                        client.conn.end()
                                    }
                                    await log.wait('close', n)
                                    await flush()
                                    tick(5000)
                                    await log.wait('open', n + 1)
                                },
                            })
                        }
                        finally {
                            await pm.close()
                            await r.srv.close()
                        }
                    })
                }, hookOpt)
                await flush()
                assert.deepEqual(w.list, [])
            }
            finally {
                w.stop()
            }
        }


        it('T-REB-01 重連後於opt.open內呼叫先前取得之函數: 依發出次序送出, 各恰執行一次並得其結果, opt.error 0次', async function() {
            await withPair({}, async function({ wo, ran, log, reconnect }) {
                let old = wo.mark
                for (let round = 0; round < 2; round++) {
                    let pms = []
                    let want = [0, 1, 2, 3, 4].map((i) => `${round}-${i}`)
                    await reconnect(function() {
                        for (let v of want) {
                            pms.push(old(v))
                        }
                    })
                    assert.deepEqual(await withTimeout(Promise.all(pms), 10000, 'calls in open'), want)
                    assert.deepEqual(ran.splice(0), want)
                }

                //重新取得名單後, 新舊之函數皆可呼叫
                await waitUntil(() => wo.mark !== old, 'rebound', 10000)
                assert.deepEqual(await withTimeout(Promise.all([old('a'), wo.mark('b')]), 10000, 'both'), ['a', 'b'])
                assert.equal(log.count('error'), 0)
            })
        })

        it('T-REB-02 重連後取得名單失敗: opt.error一次, 先前取得之函數仍可呼叫', async function() {
            let deny = false
            await withPair({
                filterFuncs: function(token, names) {
                    if (deny) {
                        throw new Error('can not filter')
                    }
                    return names
                },
            }, async function({ wo, ran, log, reconnect }) {
                deny = true
                await reconnect(null)
                await log.wait('error', 1)
                assert.equal(log.datas('error')[0].code, 'W_COMOR_REMOTE_ERROR')
                deny = false
                assert.equal(await withTimeout(wo.mark('kept'), 10000, 'kept'), 'kept')
                assert.deepEqual(ran, ['kept'])
                assert.equal(log.count('error'), 1)
            })
        })

        it('T-REB-03 重連後通道訂閱被拒: 於opt.open內與其後發出之呼叫皆以W_COMOR_DISCONNECTED失敗而不執行, 連線不中斷', async function() {
            let deny = false
            await withPair({}, async function({ wo, ran, log, reconnect }) {
                deny = true
                let st = null
                await reconnect(function() {
                    st = wo.mark('in-open').then((v) => v, (err) => err)
                })
                let err = await withTimeout(st, 10000, 'call in open')
                assert.deepEqual([err.code, err.message], ['W_COMOR_DISCONNECTED', 'can not send: mark'])
                await log.wait('error', 1)
                await assert.rejects(withTimeout(wo.mark('later'), 10000, 'later'), { code: 'W_COMOR_DISCONNECTED', message: 'can not send: mark' })
                assert.equal(log.count('close'), 1)

                //再次重連而訂閱成功者恢復
                deny = false
                await reconnect(null)
                assert.equal(await withTimeout(wo.mark('again'), 10000, 'again'), 'again')
                assert.deepEqual(ran, ['again'])
            }, {
                wrapOpt: function(opt) {
                    return {
                        ...opt,
                        authorizeSubscribe: function(client, sub, cb) {
                            if (deny) {
                                cb(null, null)
                                return
                            }
                            opt.authorizeSubscribe.call(this, client, sub, cb)
                        },
                    }
                },
            })
        })

        it('T-REB-04 於opt.open內呼叫後隨即close(): 以W_COMOR_CLOSED失敗而不執行', async function() {
            await withPair({}, async function({ pm, wo, ran, reconnect }) {
                let st = null
                await reconnect(function() {
                    st = wo.mark('in-open').then((v) => v, (err) => err)
                    pm.close()
                })
                assert.equal((await withTimeout(st, 10000, 'call in open')).code, 'W_COMOR_CLOSED')
                await pm.close()
                await flush(10)
                assert.deepEqual(ran, [])
            })
        })

        it('T-REB-05 斷線後、重連前呼叫先前取得之函數: 立即以W_COMOR_DISCONNECTED失敗, 重連後不補送', async function() {
            await withPair({}, async function({ wo, ran, log, reconnect }) {
                let old = wo.mark
                let st = null
                log.wait('close', 1).then(function() {
                    st = old('offline').then((v) => v, (err) => err)
                })
                await reconnect(null)
                assert.equal((await withTimeout(st, 10000, 'offline')).code, 'W_COMOR_DISCONNECTED')
                assert.equal(await withTimeout(old('after'), 10000, 'after'), 'after')
                assert.deepEqual(ran, ['after'])
            })
        })

        for (let [name, act, code] of [
            ['close()', (pm) => pm.close(), 'W_COMOR_CLOSED'],
            ['離線', (pm, client) => client.emit('offline'), 'W_COMOR_DISCONNECTED'],
        ]) {
            it(`T-REB-06 於opt.open內呼叫, 通道訂閱成功之通知送達後隨即${name}: 以${code}失敗而不送出`, async function() {
                let orig = { subscribe: MqttClient.prototype.subscribe, publish: MqttClient.prototype.publish }
                let pubs = []
                let after = null
                MqttClient.prototype.subscribe = function(topic, opt, cb) {
                    return orig.subscribe.call(this, topic, opt, (...args) => {
                        cb(...args)
                        if (after !== null) {
                            after(this)
                        }
                    })
                }
                MqttClient.prototype.publish = function(topic, payload, ...args) {
                    pubs.push(JSON.parse(payload).func)
                    return orig.publish.call(this, topic, payload, ...args)
                }
                try {
                    await withPair({}, async function({ pm, wo, ran, reconnect }) {
                        let st = null
                        await reconnect(function() {
                            pubs = []
                            st = wo.mark('in-open').then((v) => v, (err) => err)
                            after = (client) => act(pm, client)
                        })
                        assert.equal((await withTimeout(st, 10000, 'call in open')).code, code)
                        await pm.close()
                        await flush(10)
                        assert.deepEqual([pubs.filter((v) => v === 'mark'), ran], [[], []])
                    })
                }
                finally {
                    Object.assign(MqttClient.prototype, orig)
                }
            })
        }

    })
}
