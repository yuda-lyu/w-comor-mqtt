import assert from 'assert/strict'
import http from 'http'
import WComorMqttClient from '../src/WComorMqttClient.mjs'
import { createEventLog, withTimeout, waitUntil } from './tools/helper.mjs'
import { startServerLogged, startReceiver } from './tools/kit.mjs'
import { leaks } from './tools/leak.mjs'


//spec(src/WComorMqttClient.mjs jsdoc; sgud/rule/rulebook_client.md R31、R43):
//  opt.error收到之錯誤不含token與網址所帶之憑證, 其訊息或代碼仍可辨識原因
//  網址之路徑與查詢含非ASCII文字者, 於Node.js送出者與瀏覽器相同(以UTF-8百分比編碼)
//  握手被拒而沒有錯誤代碼者, 下層mqtt.js不交出錯誤, 只觸發opt.close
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

    function client(url) {
        let log = createEventLog()
        let pm = new WComorMqttClient({ url, token: SEC, open: () => log.push('open'), close: () => log.push('close'), error: (err) => log.push('error', err) })
        pm.catch(() => {})
        ends.push(() => pm.close())
        return { pm, log }
    }

    //refuse, 對升級請求回401之HTTP伺服器, 回傳其埠
    async function refuse() {
        let hs = http.createServer(() => {})
        hs.on('upgrade', (req, sock) => {
            sock.on('error', () => {})
            sock.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        })
        await new Promise((resolve) => hs.listen(0, '127.0.0.1', resolve))
        ends.push(function() {
            hs.closeAllConnections()
            hs.close()
        })
        return hs.address().port
    }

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

    it('T-ERR-03 WebSocket, 握手被反向代理拒絕(401): 每次嘗試通知opt.close一次, opt.error 0次, 仍會重連', async function() {
        let { log } = client(`ws://127.0.0.1:${await refuse()}`)
        await log.wait('close', 2, 15000) //重連間隔為5秒
        assert.deepEqual([log.count('open'), log.count('error')], [0, 0])
    })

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
