import assert from 'assert/strict'
import net from 'net'
import WComorMqttClient from '../src/WComorMqttClient.mjs'
import { createEventLog, withTimeout, waitUntil } from './tools/helper.mjs'
import { flush, resetWarned, startServerLogged, startReceiver, withMockTimers } from './tools/kit.mjs'
import { leaks } from './tools/leak.mjs'


//spec(src/WComorMqttClient.mjs jsdoc; sgud/rule/rulebook_client.md R31、R43、R47):
//  opt.error收到之錯誤不含token與網址所帶之憑證, 其訊息或代碼仍可辨識原因
//  網址之路徑與查詢含非ASCII文字者, 於Node.js送出者與瀏覽器相同(以UTF-8百分比編碼)
//  未獲接受即中斷者(WebSocket握手被拒、對端接受TCP連線後即關閉等)下層mqtt.js不交出錯誤, 由本套件於每一段連不上之期間以固定訊息通知opt.error一次; 已有其他通知者不重複
//port皆由listen(0)取得


let SEC = 'SECRETfake0123456789abcdefXYZ'


describe('api-client-error', function() {

    this.timeout(60000)

    let ends = []
    afterEach(async function() {
        for (let fn of ends.splice(0).reverse()) {
            await fn()
        }
    })

    function client(url, opt = {}) {
        let log = createEventLog()
        let pm = new WComorMqttClient({ url, token: SEC, open: () => log.push('open'), close: () => log.push('close'), error: (err) => log.push('error', err), ...opt })
        pm.catch(() => {})
        ends.push(() => pm.close())
        return { pm, log }
    }

    //startGate, 起一個於伺服器r之前之轉送者, 回傳{ url, n, pass, drop }: n為收到之連線數; pass為false時不接受連線(WebSocket者對升級請求回401, TCP者接受後隨即關閉), 為true時轉送; drop()正常關閉目前全部連線
    async function startGate(ws, r) {
        let socks = []
        let g = { n: 0, pass: false, drop: () => socks.forEach((sock) => sock.end()) }
        let server = net.createServer(function(sock) {
            g.n++
            socks.push(sock)
            sock.on('error', () => {})
            if (g.pass) {
                let up = net.connect(ws ? r.portWeb : r.port, '127.0.0.1')
                socks.push(up)
                up.on('error', () => {})
                sock.pipe(up).pipe(sock)
            }
            else if (ws) {
                sock.once('data', () => sock.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'))
            }
            else {
                sock.end()
            }
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        g.url = `${ws ? 'ws' : 'mqtt'}://127.0.0.1:${server.address().port}/?api_key=${SEC}`
        ends.push(async function() {
            socks.forEach((sock) => sock.destroy())
            await new Promise((resolve) => server.close(resolve))
        })
        return g
    }

    let types = (log) => log.list.map((v) => v.type)

    async function server(opt) {
        let r = await startServerLogged(opt)
        ends.push(() => r.srv.close())
        return r
    }

    for (let [name, target, want] of [
        ['TCP, 連線被拒', () => 'mqtt://127.0.0.1:1', /ECONNREFUSED/],
        ['WebSocket, 連線被拒', () => 'ws://127.0.0.1:1', /ECONNREFUSED/],
        ['TCP, 驗證不通過', async () => `mqtt://127.0.0.1:${(await server({ verify: () => false })).port}`, /Not authorized/],
        ['WebSocket, 驗證不通過', async () => `ws://127.0.0.1:${(await server({ verify: () => false })).portWeb}`, /Not authorized/],
        ['TCP, 取得名單失敗', async () => `mqtt://127.0.0.1:${(await server({ filterFuncs: () => null })).port}`, /can not filter functions/],
    ]) {
        it(`T-ERR-01 ${name}: opt.error之錯誤不含token與網址所帶之憑證, 原因可辨識`, async function() {
            let { log } = client(`${await target()}/?api_key=${SEC}`)
            await log.wait('error', 1, 10000)
            let err = log.datas('error')[0]
            assert.equal(err instanceof Error, true)
            assert.match(`${err.code} ${err.message}`, want)
            assert.deepEqual(leaks(err, SEC), [])
        })
    }

    for (let [ws, name] of [[true, 'WebSocket, 握手被反向代理拒絕(401)'], [false, 'TCP, 對端接受連線後隨即關閉']]) {

        it(`T-ERR-03 ${name}: 每一段連不上之期間通知opt.error恰一次, 先於該次之opt.close, 每次嘗試仍各通知opt.close一次並重連; 連上後再連不上者再通知一次`, async function() {
            await withMockTimers(async function(tick) {
                let r = await server({})
                let g = await startGate(ws, r)
                let { pm, log } = client(g.url)

                //attempt, 等第n次中斷後推進至下一次嘗試
                async function attempt(n) {
                    await log.wait('close', n, 10000)
                    await flush()
                    tick(5000)
                }
                await attempt(1)
                await attempt(2)
                await log.wait('close', 3, 10000)
                g.pass = true
                await attempt(3)
                let wo = await withTimeout(pm, 10000, 'functions')
                assert.equal(await withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, 'call'), 3)
                g.pass = false
                g.drop()
                await attempt(4)
                await attempt(5)
                await log.wait('close', 6, 10000)
                assert.deepEqual(types(log), ['error', 'close', 'close', 'close', 'open', 'close', 'error', 'close', 'close'])
                assert.equal(g.n, 6)
                for (let err of log.datas('error')) {
                    assert.equal(err instanceof Error, true)
                    assert.deepEqual([err.code, err.message], ['W_COMOR_DISCONNECTED', 'connection is closed before it is accepted, will reconnect'])
                    assert.deepEqual(leaks(err, SEC), [])
                }
            })
        })

        it(`T-ERR-04 ${name}: 於opt.error內呼叫close()者, 其後沒有回呼且不再連線`, async function() {
            await withMockTimers(async function(tick) {
                let g = await startGate(ws)
                let c = client(g.url, {
                    error: () => {
                        c.log.push('error')
                        c.pm.close()
                    }
                })
                await c.log.wait('error', 1, 10000)
                await withTimeout(c.pm.close(), 10000, 'close')
                await flush(5)
                tick(20000)
                await flush(5)
                assert.deepEqual([types(c.log), g.n], [['error'], 1])
            })
        })

        it(`T-ERR-05 ${name}: 沒有可用之opt.error而名單尚未取得者, opt.debug為true時警告一次`, async function() {
            resetWarned()
            let g = await startGate(ws)
            let logs = []
            let { log } = client(g.url, { error: undefined, debug: true, funLog: (msg) => logs.push(msg) })
            await log.wait('close', 1, 10000)
            assert.deepEqual(logs, ['[w-comor-mqtt WComorMqttClient] invalid opt.error: must be a function to receive why the function list can not be obtained, using default none'])
        })

    }

    for (let [name, target, want] of [
        ['TCP, 連線被拒', () => 'mqtt://127.0.0.1:1', /ECONNREFUSED/],
        ['WebSocket, 連線被拒', () => 'ws://127.0.0.1:1', /ECONNREFUSED/],
    ]) {
        it(`T-ERR-06 ${name}: 每次嘗試通知opt.error恰一次, 不另通知`, async function() {
            await withMockTimers(async function(tick) {
                let { log } = client(target())
                await log.wait('close', 1, 10000)
                await flush()
                tick(5000)
                await log.wait('close', 2, 10000)
                assert.deepEqual(types(log), ['error', 'close', 'error', 'close'])
                log.datas('error').forEach((err) => assert.match(`${err.code} ${err.message}`, want))
            })
        })
    }

    for (let [name, ws] of [['TCP', false], ['WebSocket', true]]) {
        it(`T-ERR-07 ${name}, 連上後才中斷者(驗證不通過、取得名單後中斷)不另通知`, async function() {
            let r = await server({ verify: (token) => token === SEC })
            let bad = client(ws ? `ws://127.0.0.1:${r.portWeb}` : `mqtt://127.0.0.1:${r.port}`, { token: 'bad' })
            await bad.pm.then(() => assert.fail('must be refused'), () => {})
            await flush(5)
            assert.deepEqual([types(bad.log), bad.log.datas('error')[0].message], [['error'], 'Connection refused: Not authorized'])

            let good = client(ws ? `ws://127.0.0.1:${r.portWeb}` : `mqtt://127.0.0.1:${r.port}`)
            await withTimeout(good.pm, 10000, 'functions')
            r.live().forEach((c) => c.conn.end())
            await good.log.wait('close', 1, 10000)
            assert.deepEqual(types(good.log), ['open', 'close'])
        })
    }

    it('T-ERR-02 經WebSocket而路徑與查詢含非ASCII文字之網址: 送出者與瀏覽器相同, #之後不送出; 本套件之伺服器照常連線', async function() {
        let r = await server({})
        for (let tail of ['/中文', '/é/𠮷', '/a?q=中文', '/a?q=é&r=%E4%B8%AD', '/a#中文', '?q=中文']) {
            let rec = await startReceiver()
            ends.push(rec.close)
            client(`ws://127.0.0.1:${rec.port}${tail}`)
            await waitUntil(() => rec.conns.length > 0 && rec.conns[0].includes('\r\n\r\n'), 'the upgrade request', 10000)
            let u = new URL(`ws://127.0.0.1:1${tail}`)
            assert.equal(rec.conns[0].split('\r\n')[0], `GET ${u.pathname}${u.search} HTTP/1.1`, tail)

            let { pm } = client(`ws://127.0.0.1:${r.portWeb}${tail}`)
            let wo = await withTimeout(pm, 10000, tail)
            assert.equal(await withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, tail), 3)
        }
    })

})
