import assert from 'assert/strict'
import net from 'net'
import { startServer, startClient, closeClients, createEventLog, withTimeout, waitUntil } from './tools/helper.mjs'
import { startServerLogged, watchUnhandled, flush } from './tools/kit.mjs'


//spec(src/WComorMqttServer.mjs與src/WComorMqttClient.mjs jsdoc; sgud/rule/rulebook_client.md R07、R13, rulebook_access.md R11):
//  離線後只由本套件每5秒重連一次, 不另由下層函式庫重連; 伺服器端檢查逾時而中斷者, 使用者端照常重連而恢復
//  驗證不通過與找不到函數: 該次呼叫以W_COMOR_REMOTE_ERROR失敗; 函數自己resolve含err之資料者仍為resolve
//本檔之重連以真實時間驗(下層之重連計時器約1秒, 與本套件之5秒並存時才看得出), 兩個port同時進行


//urlOf, 兩個port之網址
function urlOf(r, ws) {
    return ws ? `ws://127.0.0.1:${r.portWeb}` : `mqtt://127.0.0.1:${r.port}`
}


//quiet, 否定式之斷言需時間窗: 下層之重連間隔為1秒, 觀察逾兩期
function quiet(ms = 2500) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}


//errsOf, 使用者端收到之錯誤通知; 伺服器端中斷TCP連線時mqtt可能先發出底層之ECONNRESET, 有無取決於當時是否有未讀之資料, 與本檔所驗者無關, 不計
function errsOf(c) {
    return c.log.datas('error').filter((e) => !(e && e.code === 'ECONNRESET'))
}


//both, 對兩個port同時執行fn(ws)
async function both(fn) {
    let rs = await Promise.allSettled([false, true].map(fn))
    for (let r of rs) {
        if (r.status === 'rejected') {
            throw r.reason
        }
    }
}


describe('api-heal: 離線後之重連', function() {

    let un = null

    beforeEach(function() {
        un = watchUnhandled()
    })

    afterEach(async function() {
        await closeClients()
        un.stop()
    })

    it('T3 第一次驗證逾時、其後通過: 5秒重連後取得映射並可呼叫, open恰1次, 未獲接受之通知恰1次', async function() {
        await both(async function(ws) {
            let n = 0
            let r = await startServerLogged({
                checkTimeoutMs: 200,
                authenticate: function() {
                    n++
                    return n === 1 ? new Promise(function() {}) : true
                },
            })
            let c = startClient(urlOf(r, ws), 'ok')
            try {
                await c.log.wait('close', 1)
                assert.equal(c.log.count('open'), 0)
                await c.log.wait('reconn', 1)
                let wo = await withTimeout(c.pm, 15000, 'funcs')
                assert.equal(await withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, 'add'), 3)
                await quiet(1500)
                assert.deepEqual([c.log.count('open'), c.log.count('close'), c.log.count('reconn')], [1, 1, 1])
                assert.deepEqual(errsOf(c).map((err) => String(err)), ['Error: connection is closed before it is accepted, will reconnect'])
                assert.equal(r.live().length, 1)
                assert.deepEqual(r.logs.map((v) => v.msg), ['[w-comor-mqtt WComorMqttServer] authenticate (timeout) failed'])
            }
            finally {
                await c.pm.close() //只關閉本port者, 另一port同時進行中
                await r.srv.close()
            }
        })
        assert.deepEqual(un.list, [])
    })

    it('T22 伺服器關閉後立即於同埠重開: open共恰2次, 無錯誤通知, 伺服器端登錄恰1條, 使用者端close()後0條', async function() {
        await both(async function(ws) {
            let r = await startServerLogged()
            let c = startClient(urlOf(r, ws), 'ok')
            let wo = await withTimeout(c.pm, 15000, 'funcs')
            let old = wo.add
            await r.srv.close()
            let s2 = await startServer(r.port, { portWeb: r.portWeb })
            try {
                await c.log.wait('open', 2)
                await waitUntil(() => wo.add !== old, 'rebound', 10000)
                await quiet()
                assert.deepEqual([c.log.count('open'), c.log.count('close'), c.log.count('reconn')], [2, 1, 1])
                assert.deepEqual(errsOf(c), [])
                assert.equal(s2.live().length, 1)
                assert.equal(s2.log.datas('clients').length, 1, 'only one connection was ever registered')
                assert.equal(await withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, 'add'), 3)
                await withTimeout(c.pm.close(), 10000, 'client close')
                await waitUntil(() => s2.live().length === 0, 'no client left', 10000)
            }
            finally {
                await s2.srv.close()
            }
        })
        assert.deepEqual(un.list, [])
    })

    it('T22 於opt.close回呼內即close(): 其後伺服器端0條連線, 無reconn', async function() {
        await both(async function(ws) {
            let r = await startServerLogged()
            let c = startClient(urlOf(r, ws), 'ok')
            await withTimeout(c.pm, 15000, 'funcs')
            let closing = null

            //opt於建立時已讀取, 故以事件紀錄之push攔下close回呼
            let push = c.log.push
            c.log.push = function(type, data) {
                push(type, data)
                if (type === 'close') {
                    closing = c.pm.close()
                }
            }
            await r.srv.close()
            let s2 = await startServer(r.port, { portWeb: r.portWeb })
            try {
                await c.log.wait('close', 1)
                await withTimeout(closing, 10000, 'client close')
                await quiet()

                //以驗證次數判定有無再連線: 使用者端於連上後才自行結束者, 不會出現在已訂閱之清單
                assert.deepEqual(s2.log.datas('token'), [], 'no further connection attempt')
                assert.deepEqual(s2.log.datas('clients'), [])
                assert.deepEqual([c.log.count('open'), c.log.count('close'), c.log.count('reconn')], [1, 1, 0])
                assert.deepEqual(errsOf(c), [])
            }
            finally {
                await s2.srv.close()
            }
        })
        assert.deepEqual(un.list, [])
    })

    it('T22 離線時等待回覆中之呼叫: 以W_COMOR_DISCONNECTED與固定訊息失敗, opt.close先於該次呼叫之失敗', async function() {
        await both(async function(ws) {
            let entered = createEventLog()
            let r = await startServerLogged({
                funcs: {
                    hang: function() {
                        entered.push('enter')
                        return new Promise(function() {})
                    },
                },
            })
            let c = startClient(urlOf(r, ws), 'ok')
            let wo = await withTimeout(c.pm, 15000, 'funcs')
            let err = null
            let pm = wo.hang().catch(function(e) {
                err = e
                c.log.push('rejected')
            })
            await entered.wait('enter', 1)
            await r.srv.close()
            await withTimeout(pm, 10000, 'rejected')
            await c.log.wait('close', 1)
            assert.equal(err.code, 'W_COMOR_DISCONNECTED')
            assert.equal(err.message, 'connection is offline before getting the reply')
            assert.deepEqual(c.log.list.map((v) => v.type).filter((v) => v !== 'error'), ['open', 'close', 'rejected'])
            assert.deepEqual(errsOf(c), [])
        })
        assert.deepEqual(un.list, [])
    })

    it('T22 連線即被中斷之埠: 第一次嘗試後2.5秒內沒有第二次, 5秒時才由本套件重連', async function() {
        let times = []
        let server = net.createServer(function(sock) {
            times.push(Date.now())
            sock.on('error', function() {})
            sock.destroy()
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        try {
            let c = startClient(`mqtt://127.0.0.1:${server.address().port}`, 'ok')
            await c.log.wait('close', 1)
            await quiet()
            assert.equal(times.length, 1)
            await c.log.wait('reconn', 1)
            await waitUntil(() => times.length === 2, 'second attempt', 5000)
            assert.ok(times[1] - times[0] >= 4900, `${times[1] - times[0]}ms`)
        }
        finally {
            await closeClients()
            await new Promise((resolve) => server.close(resolve))
        }
    })

})


describe('api-heal: 被拒之呼叫一律reject', function() {

    after(async function() {
        await closeClients()
    })

    it('T21 取得映射後驗證改為不通過、或函數不再列於該token可用者: 頂層與巢狀名稱之呼叫皆以W_COMOR_REMOTE_ERROR失敗, 函數不執行; 條件恢復後同一映射物件之呼叫正常', async function() {
        for (let ws of [false, true]) {
            let deny = false
            let hide = false
            let called = 0
            let r = await startServerLogged({
                authenticate: () => !deny,
                filterFuncs: (token, funcs) => hide ? [] : funcs,
                funcs: {
                    'add': function({ p1, p2 }) {
                        called++
                        return p1 + p2
                    },
                    'group.mul': function({ p1, p2 }) {
                        called++
                        return p1 * p2
                    },
                    'data1': () => ({ err: 'can not find function' }),
                    'data2': () => ({ err: 'can not authenticate token' }),
                },
            })
            try {
                let c = startClient(urlOf(r, ws), 'ok')
                let wo = await withTimeout(c.pm, 15000, 'funcs')
                for (let [on, off, message] of [
                    [() => {
                        deny = true
                    }, () => {
                        deny = false
                    }, 'can not authenticate token'],
                    [() => {
                        hide = true
                    }, () => {
                        hide = false
                    }, 'can not find function'],
                ]) {
                    called = 0
                    on()
                    for (let f of [wo.add, wo.group.mul]) {
                        let err = await withTimeout(f({ p1: 2, p2: 3 }), 10000, message).then((v) => v, (e) => e)
                        assert.ok(err instanceof Error, `must reject, got ${JSON.stringify(err)}`)
                        assert.equal(err.code, 'W_COMOR_REMOTE_ERROR')
                        assert.equal(err.message, message)
                        assert.equal(Object.hasOwn(err, 'remoteName'), false)
                        assert.equal(Object.hasOwn(err, 'remoteCode'), false)
                    }
                    assert.equal(called, 0)
                    off()
                    assert.equal(await withTimeout(wo.add({ p1: 2, p2: 3 }), 10000, 'add'), 5)
                    assert.equal(await withTimeout(wo.group.mul({ p1: 2, p2: 3 }), 10000, 'mul'), 6)
                }

                //對照: 函數自己resolve含err之資料者仍為resolve
                assert.deepEqual(await withTimeout(wo.data1(), 10000, 'data1'), { err: 'can not find function' })
                assert.deepEqual(await withTimeout(wo.data2(), 10000, 'data2'), { err: 'can not authenticate token' })
                await flush()
                assert.deepEqual([c.log.count('error'), c.log.count('close')], [0, 0])
            }
            finally {
                await closeClients()
                await r.srv.close()
            }
        }
    })

})
