import assert from 'assert/strict'
import net from 'net'
import { MqttClient } from 'mqtt'
import { createEventLog, startClient, closeClients, withTimeout } from './tools/helper.mjs'
import { startServerLogged, startFakeBroker, flush, withMockTimers } from './tools/kit.mjs'
import { openChannel } from './tools/rawMqtt.mjs'


//spec(src jsdoc; sgud/rule/rulebook_server.md與rulebook_client.md 〈關閉〉):
//  close()於執行任何關閉動作之前即記下所回傳之Promise, 關閉途中再呼叫者(含於onClientChange內)得同一個Promise, 關閉動作恰一次
//  於onClientChange內關閉者, 最後一次通知為空陣列
//  伺服器端之close()待兩個port皆關閉後才完成
//  使用者端之close()待其連線皆結束後才完成
//  使用者端關閉後不再呼叫open、close、error、reconn


describe('api-close-reentry: 伺服器端於onClientChange內呼叫close', function() {

    for (let ws of [false, true]) {
        let t = ws ? 'WebSocket' : 'TCP'

        it(`${t}: 關閉途中之各次通知皆再呼叫close者, 各次皆得同一個Promise而完成, 最後一次通知為空陣列`, async function() {
            let ns = []
            let inner = []
            let on = false
            let r = await startServerLogged({
                authenticate: () => true,
                onClientChange: function(clients) {
                    ns.push(clients.length)
                    if (on) {
                        inner.push(r.srv.close())
                    }
                },
            })
            let list = [await openChannel(r, { ws }), await openChannel(r, { ws })]
            assert.deepEqual(ns, [1, 2])
            on = true
            let p = r.srv.close()
            assert.equal(await withTimeout(p, 10000, 'close'), undefined)
            assert.deepEqual(ns, [1, 2, 1, 0])
            assert.deepEqual(inner.map((v) => v === p), [true, true])
            assert.equal(r.srv.close(), p)
            await Promise.all(list.map(({ s }) => withTimeout(s.closedPm, 5000, 'disconnected')))
            assert.deepEqual(r.logs, [])
        })

        it(`${t}: 於連線之通知內關閉者, 最後一次通知為空陣列, 該連線中斷而其請求(取得名單)不處理`, async function() {
            let ns = []
            let asked = 0
            let got = createEventLog()
            let p = null
            let r = await startServerLogged({
                authenticate: () => true,
                filterFuncs: function(token, funcs) {
                    asked++
                    return funcs
                },
                onClientChange: function(clients) {
                    ns.push(clients.length)
                    p = r.srv.close()
                    got.push('change')
                },
            })
            let c = startClient(ws ? `ws://127.0.0.1:${r.portWeb}` : `mqtt://127.0.0.1:${r.port}`, 'ok')
            try {
                await got.wait('change', 1, 10000)
                assert.equal(await withTimeout(p, 10000, 'close'), undefined)
                await c.log.wait('close', 1, 10000)
                await flush(5)
                assert.deepEqual([ns, asked], [[1, 0], 0])
                assert.equal(r.srv.close(), p)
                assert.deepEqual(r.logs, [])
            }
            finally {
                await closeClients()
            }
        })

    }

})


describe('api-close-reentry: 伺服器端之停止', function() {

    for (let [name, key] of [['nodejs', 'port'], ['瀏覽器端', 'portWeb']]) {

        it(`${name}之port尚未關閉完成者, close()不完成; 其關閉後隨即完成`, async function() {
            let got = createEventLog()
            let r = await startServerLogged({ authenticate: () => true })
            let orig = net.Server.prototype.close
            let release = null
            let p = null
            net.Server.prototype.close = function(cb) { //只留住該port之完成通知
                if (this.address().port !== r[key]) {
                    return orig.call(this, cb)
                }
                return orig.call(this, function() {
                    release = cb
                    got.push('held')
                })
            }
            try {
                p = r.srv.close()
            }
            finally {
                net.Server.prototype.close = orig
            }
            p.then(() => got.push('done'))
            await got.wait('held', 1, 10000)
            await flush(50)
            assert.equal(got.count('done'), 0)
            release()
            assert.equal(await withTimeout(p, 10000, 'close'), undefined)
        })

    }

})


describe('api-close-reentry: 使用者端', function() {

    afterEach(closeClients)

    it('關閉途中重入者得同一個Promise而完成, 各連線恰結束一次, 不觸發任何回呼', async function() {
        let r = await startServerLogged({ authenticate: () => true })
        let orig = MqttClient.prototype.end
        try {
            let { pm, log } = startClient(`mqtt://127.0.0.1:${r.port}`, 'ok')
            await withTimeout(pm, 15000, 'funcs')
            let inner = []
            MqttClient.prototype.end = function(...args) {
                if (inner.length < 3) { //上限僅防止無窮遞迴
                    inner.push(null)
                    inner[inner.length - 1] = pm.close()
                }
                return orig.apply(this, args)
            }
            let p = pm.close()
            MqttClient.prototype.end = orig
            assert.deepEqual(inner.map((v) => v === p), [true])
            assert.equal(await withTimeout(p, 10000, 'close'), undefined)
            assert.equal(pm.close(), p)
            assert.deepEqual(log.list.map((v) => v.type), ['open'])
        }
        finally {
            MqttClient.prototype.end = orig
            await closeClients()
            await r.srv.close()
        }
    })

    it('連線尚未結束完成者, close()不完成; 其結束後隨即完成', async function() {
        let got = createEventLog()
        let r = await startServerLogged({ authenticate: () => true })
        let orig = MqttClient.prototype.end
        let release = () => {}
        try {
            let { pm } = startClient(`mqtt://127.0.0.1:${r.port}`, 'ok')
            await withTimeout(pm, 15000, 'funcs')
            MqttClient.prototype.end = function(force, opts, cb) { //只留住其完成通知
                return orig.call(this, force, opts, function() {
                    release = cb
                    got.push('held')
                })
            }
            let p = pm.close()
            MqttClient.prototype.end = orig
            p.then(() => got.push('done'))
            await got.wait('held', 1, 10000)
            await flush(50)
            assert.equal(got.count('done'), 0)
            release()
            assert.equal(await withTimeout(p, 10000, 'close'), undefined)
        }
        finally {
            MqttClient.prototype.end = orig
            release()
            await closeClients()
            await r.srv.close()
        }
    })

    //列: [通知, 其所由之mqtt事件, 使該事件發生之方式(不給者自然發生), 於事件內關閉之方式, 所得之通知]
    //於事件內先於本套件之監聽關閉; 名單失敗者於該次呼叫失敗後、通知前之微任務關閉
    let now = (fn) => fn()
    let sites = [
        ['open', 'connect', null, now, []],
        ['名單失敗之error', 'message', null, queueMicrotask, ['open']],
        ['連線層之error', 'error', (client) => client.emit('error', new Error('x')), now, ['open']],
        ['close', 'offline', (client) => client.stream.destroy(), now, ['open']],
    ]
    for (let [site, event, cause, when, want] of sites) {
        it(`於${site}之通知前一刻關閉者, 該次與其後皆不通知, 不再重連`, async function() {
            let got = createEventLog()
            let b = await startFakeBroker(async function(d, send) {
                if (cause === null) {
                    await send({ _id: d._id, output: { err: 'x' }, reject: true })
                }
            })
            let orig = MqttClient.prototype.connect
            let client = null
            let c = null
            let p = null
            try {
                await withMockTimers(async function(tick) {
                    MqttClient.prototype.connect = function(...args) {
                        client = this
                        got.push('connect')
                        this.prependOnceListener(event, () => when(function() {
                            p = c.pm.close()
                            got.push('closed')
                        }))
                        return orig.apply(this, args)
                    }
                    c = startClient(b.url, 'ok')
                    if (cause !== null) {
                        await c.log.wait('open', 1, 10000)
                        cause(client)
                    }
                    await got.wait('closed', 1, 10000)
                    await withTimeout(p, 10000, 'close')
                    await flush(5)
                    tick(60000)
                    await flush(5)
                    assert.deepEqual(c.log.list.map((v) => v.type), want)
                    assert.equal(got.count('connect'), 1)
                })
            }
            finally {
                MqttClient.prototype.connect = orig
                await closeClients()
                await b.close()
            }
        })
    }

})
