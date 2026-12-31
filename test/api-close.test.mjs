import assert from 'assert/strict'
import net from 'net'
import http from 'http'
import crypto from 'crypto'
import { createEventLog, withTimeout, waitUntil } from './tools/helper.mjs'
import { startServerLogged, watchUnhandled, withHooks, flush } from './tools/kit.mjs'
import { openRaw, connectRaw, openChannel, callRaw, encConnect, wsFrame, WS_BAD_FRAME } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc; sgud/rule/rulebook_server.md R03與〈瀏覽器端port對一般HTTP請求之回應〉):
//  close()立即中斷全部連線(含尚未完成連線交握者)並關閉兩個port, 重複呼叫回同一個Promise; 開始關閉後才到之連線直接中斷; 其後才完成之驗證不產生未處理之rejection
//  中斷作用於底層之TCP連線: 送出不合規之WebSocket框而不配合關閉之對端, 於close()、broker自行結束該連線、驗證結束(逾時、不通過、通過)時皆立即中斷, 不等待對端
//  瀏覽器端port收到一般HTTP請求時不論路徑與方法皆回426 Upgrade Required並關閉該連線, 不收其本體, 方法為CONNECT者直接關閉連線而不回應; 升級請求不受影響


//settleWithin, 斷言pm於ms內結算; 時限到時先讓已排入之事件執行完才判定, 使整機停頓不被誤判為未結算
async function settleWithin(pm, ms, label) {
    let done = false
    let mark = () => {
        done = true
    }
    pm.then(mark, mark)
    await withTimeout(pm, ms, label).catch(function() {})
    await flush(10)
    assert.equal(done, true, label)
}


describe('api-close: close()不等待未完成交握之連線', function() {

    let un = null

    beforeEach(function() {
        un = watchUnhandled()
    })

    afterEach(function() {
        un.stop()
    })

    //states, 各種未完成交握之連線: 開啟後回傳連線, 於伺服器端已收到該連線時才結算
    let states = {
        'TCP只連線': async function(r) {
            return openRaw(r)
        },
        'WebSocket只升級': async function(r) {
            return openRaw({ ...r, ws: true })
        },
        'TCP送出一半之CONNECT': async function(r) {
            let s = await openRaw(r)
            s.send(encConnect({ clientId: 'half', username: 'ok' }).subarray(0, 10))
            return s
        },
        'WebSocket送出一半之CONNECT': async function(r) {
            let s = await openRaw({ ...r, ws: true })
            s.send(encConnect({ clientId: 'half', username: 'ok' }).subarray(0, 10))
            return s
        },
        'WebSocket port只連線(未送HTTP請求)': async function(r) {
            return openRaw({ ...r, ws: 'raw' })
        },
        'WebSocket port只送出一半之HTTP標頭': async function(r, hooks) {
            let s = await openRaw({ ...r, ws: 'raw' })
            s.send(Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n'))
            await waitUntil(() => hooks.socks.length === 1 && hooks.socks[0].bytesRead > 0, 'server side read', 5000)
            return s
        },
    }
    for (let [name, open] of Object.entries(states)) {
        it(`T11 ${name}: close()即時結算, 該連線被中斷, 重複呼叫為同一個Promise, 兩個port可立即再監聽`, async function() {
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ authenticate: () => true })
                let s = await open(r, hooks)
                await waitUntil(() => hooks.socks.length === 1, 'server side socket', 5000)
                let pm = r.srv.close()
                assert.equal(r.srv.close(), pm)
                await withTimeout(pm, 5000, 'close must not wait')
                await withTimeout(s.closedPm, 5000, 'connection must be closed')
                for (let p of [r.port, r.portWeb]) {
                    let probe = net.createServer()
                    await new Promise(function(resolve, reject) {
                        probe.once('error', reject)
                        probe.listen(p, resolve)
                    })
                    await new Promise((resolve) => probe.close(resolve))
                }
                assert.deepEqual(un.list, [])
                assert.deepEqual(r.logs, [])
            })
        })
    }

    for (let auth of [false, true]) {
        it(`T11 WebSocket於通過驗證${auth ? '後' : '前'}送出不合規之框且對端不關閉: close()於1秒內結算, 伺服器端之底層連線已中斷`, async function() {
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ authenticate: () => true })
                let s = await openRaw({ ...r, ws: true, stay: true })
                if (auth) {
                    let pm = s.waitFor((v) => v.type === 'connack')
                    s.send(encConnect({ clientId: 'bad', username: 'ok' }))
                    assert.equal((await pm).returnCode, 0)
                }

                //收到伺服器端之關閉框即其已判定不合規
                s.sendRaw(WS_BAD_FRAME)
                await withTimeout(s.closeFramePm, 5000, 'close frame')
                assert.equal(hooks.socks[0].destroyed, false, 'precondition: the socket is left for the peer to close')

                await settleWithin(r.srv.close(), 1000, 'close must not wait for the peer')
                assert.equal(hooks.socks[0].destroyed, true)
                s.end()
                assert.deepEqual(un.list, [])
            })
        })
    }

    for (let ws of [false, true]) {
        for (let result of ['通過', '不通過', 'reject', '逾時']) {
            it(`T11 ${ws ? 'WebSocket' : 'TCP'}驗證未完成時close(): 即時結算, 不得CONNACK; 其後驗證才${result}亦無未處理之rejection, 不登錄連線`, async function() {
                let ev = createEventLog()
                let done = null
                let r = await startServerLogged({
                    checkTimeoutMs: result === '逾時' ? 300 : 10000,
                    authenticate: function() {
                        ev.push('called')
                        return new Promise(function(resolve, reject) {
                            done = {
                                '通過': () => resolve(true),
                                '不通過': () => resolve(false),
                                'reject': () => reject(new Error('late')),
                                '逾時': () => {},
                            }[result]
                        })
                    },
                })
                let s = await openRaw({ ...r, ws })
                s.send(encConnect({ clientId: 'pend', username: 'x' }))
                await ev.wait('called', 1)
                await withTimeout(r.srv.close(), 5000, 'close must not wait')
                await withTimeout(s.closedPm, 5000, 'closed')
                assert.deepEqual(s.packets, [])
                done()
                if (result === '逾時') {
                    await waitUntil(() => r.logs.length === 1, 'timeout report', 5000)
                }
                await flush(5)
                assert.deepEqual(un.list, [])
                assert.deepEqual(r.logs.map((v) => v.reason), result === '通過' || result === '不通過' ? [] : ['authenticate'])
                assert.deepEqual(r.log.datas('clients'), [])
            })
        }
    }

    it('T11 開始關閉後才完成升級之連線: 直接中斷, 不交給broker; 其夾帶之不合規資料不使行程結束', async function() {
        for (let junk of [Buffer.alloc(0), Buffer.from([0xff, 0xff, 0xff, 0xff])]) {
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ authenticate: () => true })
                let web = hooks.servers.web

                //扣住升級事件, 使連線於close()開始後才交來
                let held = null
                let emit = web.emit
                let got = createEventLog()
                web.emit = function(name, ...args) {
                    if (name === 'upgrade') {
                        held = () => emit.call(web, name, ...args)
                        got.push('held')
                        return true
                    }
                    return emit.call(web, name, ...args)
                }
                let handled = 0
                let handle = hooks.broker.handle
                hooks.broker.handle = function(...args) {
                    handled++
                    return handle.apply(this, args)
                }
                let sock = net.connect({ host: '127.0.0.1', port: r.portWeb })
                sock.on('error', function() {})
                sock.resume() //不讀取者收不到對端之結束
                let closed = new Promise((resolve) => sock.once('close', resolve))
                sock.write(Buffer.concat([
                    Buffer.from(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: mqtt\r\n\r\n`),
                    junk,
                ]))
                await got.wait('held', 1)
                let pm = r.srv.close()
                held()
                await withTimeout(pm, 5000, 'close')
                await withTimeout(closed, 5000, 'connection must be closed')
                await flush(3)
                assert.equal(handled, 0)
                assert.deepEqual(un.list, [])
            })
        }
    })

    it('T11 已結束之連線不再保留: close()時不對其呼叫destroy', async function() {
        await withHooks(async function(hooks) {
            let r = await startServerLogged({ authenticate: () => true })
            let s = await openRaw(r)
            await waitUntil(() => hooks.socks.length === 1, 'server side socket', 5000)
            let sock = hooks.socks[0]
            s.end()
            await waitUntil(() => sock.destroyed, 'server side closed', 5000)
            await flush(3)
            let n = 0
            sock.destroy = function() {
                n++
                return sock
            }
            await withTimeout(r.srv.close(), 5000, 'close')
            assert.equal(n, 0)
        })
    })

})


describe('api-close: broker自行結束之連線', function() {

    //各案皆先送出不合規之框且對端不關閉: 其底層連線原由WebSocket層留待對端關閉(至多30秒), broker其後決定結束該連線時須立即中斷
    let cases = {
        '未於時限內送來CONNECT': {
            wrapOpt: (opt) => ({ ...opt, connectTimeout: 1500 }),
            connect: null,
            act: async function() {},
        },
        'keep-alive逾時': {
            connect: { keepalive: 1 },
            act: async function() {},
        },
        '同id之連線接手': {
            connect: {},
            act: async function(r) {
                let { s, ack } = await connectRaw(r, { clientId: 'same', username: 'ok' })
                assert.equal(ack.returnCode, 0)
                s.end()
            },
        },
    }
    for (let [name, { wrapOpt, connect, act }] of Object.entries(cases)) {
        it(`T11 ${name}: 底層連線立即中斷, 不等待對端`, async function() {
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ authenticate: () => true })
                try {
                    let s = await openRaw({ ...r, ws: true, stay: true })
                    if (connect !== null) {
                        let pm = s.waitFor((v) => v.type === 'connack')
                        s.send(encConnect({ clientId: 'same', username: 'ok', ...connect }))
                        assert.equal((await pm).returnCode, 0)
                    }
                    s.sendRaw(WS_BAD_FRAME)
                    await withTimeout(s.closeFramePm, 5000, 'close frame')
                    await act(r)
                    await waitUntil(() => hooks.socks[0].destroyed, 'server side socket must be closed', 8000)
                    s.end()
                }
                finally {
                    await r.srv.close()
                }
            }, { wrapOpt })
        })
    }

    //CONNECT與不合規之框同時到達者, 驗證期間該連線即由WebSocket層標為已中斷, 其後不論驗證結果皆不回覆、不登錄, 並中斷底層連線
    for (let [result, value] of [['逾時', null], ['不通過', false], ['通過', true]]) {
        it(`T11 CONNECT與不合規之框於同一次寫入送達, 其後驗證${result}: 底層連線立即中斷, 不等待對端; 不得CONNACK, 不登錄連線`, async function() {
            let un = watchUnhandled()
            try {
                await withHooks(async function(hooks) {
                    let ev = createEventLog()
                    let done = null
                    let r = await startServerLogged({
                        checkTimeoutMs: value === null ? 1500 : 10000,
                        authenticate: function() {
                            ev.push('called')
                            return new Promise(function(resolve) {
                                done = resolve
                            })
                        },
                    })
                    try {
                        let s = await openRaw({ ...r, ws: true, stay: true })
                        s.sendRaw(Buffer.concat([wsFrame(encConnect({ clientId: 'mix', username: 'ok' })), WS_BAD_FRAME]))
                        await ev.wait('called', 1, 5000)
                        await withTimeout(s.closeFramePm, 5000, 'close frame')
                        assert.equal(hooks.socks[0].destroyed, false, 'precondition: the socket is left for the peer to close')
                        if (value !== null) {
                            done(value)
                        }
                        await waitUntil(() => hooks.socks[0].destroyed, 'server side socket must be closed', 8000)
                        await flush(5)
                        s.end()
                        assert.deepEqual(s.packets, [])
                        assert.equal(ev.count('called'), 1)
                        assert.deepEqual(r.log.datas('clients'), [])
                        assert.deepEqual(r.logs.map((v) => v.reason), value === null ? ['authenticate'] : [])
                    }
                    finally {
                        await r.srv.close()
                    }
                })
                await flush(5)
                assert.deepEqual(un.list, [])
            }
            finally {
                un.stop()
            }
        })
    }

})


describe('api-close: 瀏覽器端port收到一般HTTP請求', function() {

    let r = null
    let tokens = 0

    before(async function() {
        r = await startServerLogged({
            authenticate: function() {
                tokens++
                return true
            },
        })
    })

    after(async function() {
        await r.srv.close()
    })

    //assertWs, 其後MQTT over WebSocket之連線與呼叫正常
    async function assertWs() {
        let { s, ch } = await openChannel(r, { ws: true })
        assert.equal((await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
        s.end()
    }

    it('T20 GET: 回426、text/plain、Upgrade Required並關閉連線(即使使用保持連線之agent), 不呼叫authenticate', async function() {
        let agent = new http.Agent({ keepAlive: true })
        let n = tokens
        try {
            let got = await withTimeout(new Promise(function(resolve, reject) {
                let req = http.get({ host: '127.0.0.1', port: r.portWeb, path: '/', agent }, function(res) {
                    let bs = []
                    res.on('data', (b) => bs.push(b))
                    res.on('end', () => resolve({ code: res.statusCode, text: res.statusMessage, headers: res.headers, body: Buffer.concat(bs).toString('utf8'), sock: res.socket }))
                })
                req.on('error', reject)
            }), 10000, 'http reply')
            assert.equal(got.code, 426)
            assert.equal(got.headers['content-type'], 'text/plain')
            assert.equal(got.headers['content-length'], '16')
            assert.equal(got.headers.connection, 'close')
            assert.equal(got.body, 'Upgrade Required')
            await waitUntil(() => got.sock.destroyed, 'connection closed', 5000)
        }
        finally {
            agent.destroy()
        }
        assert.equal(tokens, n)
        await assertWs()
    })

    it('T20 任何路徑與方法皆回426並關閉連線; CONNECT不回應而直接關閉; 皆不呼叫authenticate', async function() {
        let n = tokens
        for (let [line, want] of [
            ['GET /a/b?c=1', 'HTTP/1.1 426 Upgrade Required'],
            ['HEAD /', 'HTTP/1.1 426 Upgrade Required'],
            ['OPTIONS *', 'HTTP/1.1 426 Upgrade Required'],
            ['PUT /x', 'HTTP/1.1 426 Upgrade Required'],
            ['DELETE /x', 'HTTP/1.1 426 Upgrade Required'],
            ['CONNECT x:80', ''],
        ]) {
            let sock = net.connect({ host: '127.0.0.1', port: r.portWeb })
            let text = ''
            sock.on('error', function() {})
            sock.on('data', function(b) {
                text += b.toString('latin1')
            })
            let pmClosed = new Promise((resolve) => sock.once('close', resolve))
            sock.write(`${line} HTTP/1.1\r\nHost: x\r\n\r\n`)
            await withTimeout(pmClosed, 10000, line)
            assert.equal(text.split('\r\n')[0], want, line)
        }
        assert.equal(tokens, n)
        await assertWs()
    })

    //先收到回應才送本體者必得426; 與標頭一併送出者, 對端關閉時仍有未讀之資料, 本端可能只見連線被重設而讀不到回應, 故只驗送不完
    for (let [name, waitReply] of [['收到回應後才送本體', true], ['本體緊接標頭送出', false]]) {
        it(`T20 宣告大本體之POST(${name}): 連線被關閉, 送不完5MB; 不呼叫authenticate`, async function() {
            let n = tokens
            let total = 5 * 1024 * 1024
            let sock = net.connect({ host: '127.0.0.1', port: r.portWeb, allowHalfOpen: true })
            let text = ''
            let sent = 0
            let got = createEventLog()
            sock.on('error', function() {})
            sock.on('data', function(b) {
                text += b.toString('latin1')
                got.push('data')
            })
            let pmClosed = new Promise((resolve) => sock.once('close', resolve))
            sock.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${total}\r\n\r\n`)
            if (waitReply) {
                await got.wait('data', 1, 5000)
                assert.ok(text.startsWith('HTTP/1.1 426 '), text.slice(0, 40))
            }
            let chunk = Buffer.alloc(16 * 1024)
            for (let i = 0; i < total / chunk.length; i++) {
                let err = await new Promise(function(resolve) {
                    sock.write(chunk, resolve)
                })
                if (err || sock.destroyed) {
                    break
                }
                sent += chunk.length
                await flush(1)
            }
            await withTimeout(pmClosed, 10000, 'connection must be closed')
            assert.ok(sent < total, `sent ${sent}`)
            assert.equal(tokens, n)
            await assertWs()
        })
    }

})
