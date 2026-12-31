import assert from 'assert/strict'
import { startClient, closeClients, createEventLog, withTimeout, waitUntil } from './tools/helper.mjs'
import { TAG, startServerLogged, withHooks, flush } from './tools/kit.mjs'
import { openRaw, connectRaw, openChannel, callRaw, encConnect, encSubscribe, encPublish, WS_BAD_FRAME } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈大小上限〉; sgud/rule/rulebook_server.md〈大小上限〉):
//  使用者端送來之單一MQTT封包至多opt.maxMessageBytes位元組, 恰等於者照收, 超過者中斷該連線且函數不執行; 伺服器之回覆不受此限; 未給或給了而無效者取預設104857600
//  通過驗證前每條連線至多收取524288位元組且至多分4096次取得, 超過即中斷(含先送出不合規之WebSocket框者); 只計CONNECT本身, 其後接著送來之資料不計入; 通過後解除


const PRE_BYTES = 524288
const PRE_READS = 4096


//READ_CHUNK, 底層每次讀取之最大位元組數: 逾上限係於讀入後才判定, 故實際讀入量至多為上限加此值
const READ_CHUNK = 65536


//sizedCall, 組出線上大小恰為size位元組之呼叫封包
function sizedCall(ch, size, _id) {
    function make(n) {
        return encPublish(ch, JSON.stringify({ _id, token: 'ok', func: 'len', input: { v: 'x'.repeat(n) } }))
    }
    let n = size - make(0).length
    for (let i = n - 4; i <= n + 4; i++) {
        let b = make(Math.max(i, 0))
        if (b.length === size) {
            return b
        }
    }
    throw new Error(`can not make a packet of ${size} bytes`)
}


//connectHead, 宣告剩餘長度為remain之CONNECT封包之固定標頭
function connectHead(remain) {
    let out = [0x10]
    do {
        let b = remain % 128
        remain = Math.floor(remain / 128)
        out.push(remain > 0 ? b | 0x80 : b)
    } while (remain > 0)
    return Buffer.from(out)
}


for (let transport of ['tcp', 'ws']) {
    let ws = transport === 'ws'

    describe(`api-size[${transport}]: 單一封包之上限(opt.maxMessageBytes)`, function() {

        let r = null
        let called = 0

        before(async function() {
            r = await startServerLogged({
                maxMessageBytes: 4096,
                authenticate: () => true,
                funcs: {
                    len: function({ v }) {
                        called++
                        return v.length
                    },
                    big: function() {
                        return 'y'.repeat(100000)
                    },
                },
            })
        })

        after(async function() {
            await closeClients()
            await r.srv.close()
        })

        beforeEach(function() {
            called = 0
        })

        it('T7 線上大小恰為上限者有回覆, 多1位元組者該連線被中斷且函數不執行; 回覆大於上限者照送', async function() {
            let { s, ch } = await openChannel(r, { ws })
            s.send(sizedCall(ch, 4096, 'fit'))
            let p = await s.waitFor((v) => v.type === 'publish' && v.payload.includes('"output"'))
            assert.equal(JSON.parse(p.payload)._id, 'fit')
            assert.equal(called, 1)
            assert.equal((await callRaw(s, ch, { token: 'ok', func: 'big' })).output.length, 100000)

            s.send(sizedCall(ch, 4097, 'over'))
            await withTimeout(s.closedPm, 10000, 'connection must be closed')
            assert.equal(called, 1)

            //其後他連線正常
            let c2 = await openChannel(r, { ws })
            assert.equal((await callRaw(c2.s, c2.ch, { token: 'ok', func: 'len', input: { v: 'abc' } })).output, 3)
            c2.s.end()
        })

        it('T7 上限亦適用於帶token之連線封包: 恰等於者通過, 多1位元組者不得CONNACK而被中斷', async function() {
            let base = encConnect({ clientId: 'c', username: '' }).length
            for (let over of [0, 1]) {
                //剩餘長度逾127者固定標頭多1位元組, 以實際長度校正
                let username = 'u'.repeat(4096 - base - 1 + over)
                let b = encConnect({ clientId: 'c', username })
                assert.equal(b.length, 4096 + over)
                let s = await openRaw({ ...r, ws })
                let pm = s.waitFor((v) => v.type === 'connack')
                s.send(b)
                let ack = await pm
                assert.equal(ack === null ? 'closed' : ack.returnCode, over === 0 ? 0 : 'closed')
                s.end()
            }
        })

        it('T7 本套件之使用者端送出逾上限之呼叫: 以W_COMOR_DISCONNECTED失敗, 5秒後重連, 其後之呼叫正常', async function() {
            let c = startClient(ws ? `ws://127.0.0.1:${r.portWeb}` : `mqtt://127.0.0.1:${r.port}`, 'ok')
            let wo = await withTimeout(c.pm, 15000, 'client funcs')
            let old = wo.len
            await assert.rejects(withTimeout(wo.len({ v: 'x'.repeat(5000) }), 15000, 'over'), { code: 'W_COMOR_DISCONNECTED' })
            assert.equal(called, 0)
            await c.log.wait('open', 2)
            await waitUntil(() => wo.len !== old, 'rebound', 15000)
            assert.equal(await withTimeout(wo.len({ v: 'abcd' }), 15000, 'len'), 4)
        })

    })

    describe(`api-size[${transport}]: 通過驗證前之收取量`, function() {

        it('T8 未送完之CONNECT遠逾上限者被中斷, 不回任何封包, 不呼叫authenticate, 不回報', async function() {
            let tokens = 0
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ authenticate: () => ++tokens > 0 })
                try {
                    let s = await openRaw({ ...r, ws })
                    s.send(Buffer.concat([connectHead(2 * 1024 * 1024), Buffer.alloc(1024 * 1024)]))
                    await withTimeout(s.closedPm, 10000, 'closed')
                    assert.deepEqual(s.packets, [])
                    assert.equal(tokens, 0)
                    assert.deepEqual(r.logs, [])
                    await waitUntil(() => hooks.socks[0].destroyed, 'server side destroyed', 5000)
                }
                finally {
                    await r.srv.close()
                }
            })
        })

        if (ws) {
            it('T8 先送不合規之框再送遠逾上限之資料且不配合關閉: 仍於上限中斷, 伺服器端讀入量不超過上限加一次讀取, 不呼叫authenticate', async function() {
                let tokens = 0
                await withHooks(async function(hooks) {
                    let r = await startServerLogged({ authenticate: () => ++tokens > 0 })
                    try {
                        let s = await openRaw({ ...r, ws, stay: true })
                        let sock = hooks.socks[0]
                        let base = sock.bytesRead
                        s.sendRaw(WS_BAD_FRAME)
                        await withTimeout(s.closeFramePm, 5000, 'close frame')
                        assert.equal(sock.destroyed, false, 'precondition: the socket is left for the peer to close')
                        s.sendRaw(Buffer.alloc(4 * 1024 * 1024))
                        await waitUntil(() => sock.destroyed, 'server side destroyed', 10000)
                        assert.ok(sock.bytesRead - base <= PRE_BYTES + READ_CHUNK, `read ${sock.bytesRead - base}`)
                        assert.equal(tokens, 0)
                        s.end()
                    }
                    finally {
                        await r.srv.close()
                    }
                })
            })
        }

        it('T8 五個欄位各65535位元組之CONNECT通過(與上案同一封裝方式); 通過後單則1MB之呼叫正常', async function() {
            let f = 'a'.repeat(65535)
            let got = []
            let r = await startServerLogged({
                authenticate: function(token) {
                    got.push(token.length)
                    return true
                },
            })
            try {
                let b = encConnect({ clientId: f, username: f, password: f, will: { topic: f, payload: f, qos: 0 } })
                assert.equal(b.length, 327699)
                let s = await openRaw({ ...r, ws })
                let pm = s.waitFor((v) => v.type === 'connack')
                s.send(b)
                let ack = await pm
                assert.notEqual(ack, null)
                assert.equal(ack.returnCode, 0)
                assert.deepEqual(got, [65535])
                let ch = 'topic|five'
                s.send(encSubscribe(1, [[ch, 1]]))
                await s.waitFor((v) => v.type === 'suback')
                let big = 'z'.repeat(1024 * 1024)
                assert.equal((await callRaw(s, ch, { token: 'ok', func: 'echo', input: { big } })).output.big.length, big.length)
                s.end()
            }
            finally {
                await r.srv.close()
            }
        })

        it('T8 不等CONNACK即接著送出大量資料之合法連線不被中斷: 連線、訂閱與發布於同一次送出, 各大小各3次皆得CONNACK與PUBACK', async function() {
            let r = await startServerLogged({ authenticate: async () => true })
            try {
                let i = 0
                for (let size of [100, 600000, 1048576, 2097152]) {
                    for (let k = 0; k < 3; k++) {
                        i++
                        let ch = `topic|pipe-${transport}-${i}`
                        let s = await openRaw({ ...r, ws })
                        let pmAck = s.waitFor((v) => v.type === 'connack')
                        let pmPub = s.waitFor((v) => v.type === 'type4', 20000)
                        s.sendParts([
                            encConnect({ clientId: `pipe-${transport}-${i}`, username: 'ok' }),
                            encSubscribe(1, [[ch, 0]]),
                            encPublish(ch, Buffer.alloc(size, 0x20), { qos: 1, id: 7 }),
                        ])
                        let ack = await pmAck
                        assert.equal(ack === null ? 'closed' : ack.returnCode, 0, `size ${size} #${k}`)
                        assert.notEqual(await pmPub, null, `size ${size} #${k} puback`)
                        s.end()
                    }
                }
            }
            finally {
                await r.srv.close()
            }
        })

        it('T8 驗證完成前底層連線停讀: 其間底層被要求續讀(如ws自身之流量控制)亦不讀取, 放行後照常; 其間被要求暫停者放行後維持暫停, 至其要求續讀', async function() {
            for (let want of ['resume', 'pause']) {

                //TCP之底層即交給aedes之連線, 由aedes停讀, 無另一方會對其呼叫pause與resume
                if (!ws && want === 'pause') {
                    continue
                }
                await withHooks(async function(hooks) {
                    let ev = createEventLog()
                    let pass = null
                    let r = await startServerLogged({
                        authenticate: function() {
                            ev.push('called')
                            return new Promise(function(resolve) {
                                pass = resolve
                            })
                        },
                    })
                    try {
                        let ch = `topic|hold-${transport}-${want}`
                        let s = await openRaw({ ...r, ws })
                        let pmAck = s.waitFor((v) => v.type === 'connack')
                        let pmPub = s.waitFor((v) => v.type === 'type4', 20000)
                        s.send(encConnect({ clientId: `hold-${transport}-${want}`, username: 'ok' }))
                        await ev.wait('called', 1)
                        let sock = hooks.socks[0]
                        if (ws) {
                            assert.equal(sock[want](), sock, 'chainable as usual')
                        }
                        let before = sock.bytesRead
                        s.sendParts([encSubscribe(1, [[ch, 0]]), encPublish(ch, Buffer.alloc(1048576, 0x20), { qos: 1, id: 7 })])

                        //否定式之斷言需時間窗: 未停讀者於此期間即讀入逾上限而被中斷
                        await new Promise((resolve) => setTimeout(resolve, 200))
                        assert.equal(sock.destroyed, false, want)
                        assert.ok(sock.bytesRead - before < PRE_BYTES, `${want}: must not keep reading, got ${sock.bytesRead - before}`)

                        pass(true)
                        let ack = await pmAck
                        assert.equal(ack === null ? 'closed' : ack.returnCode, 0, want)
                        if (want === 'pause') {
                            await flush(5)
                            assert.equal(sock.isPaused(), true, 'must stay paused as requested')
                            sock.resume()
                        }
                        assert.notEqual(await pmPub, null, want)
                        s.end()
                    }
                    finally {
                        await r.srv.close()
                    }
                })
            }
        })

        it('T8 分段次數: 每次1位元組, 恰4096次仍連線, 多1次即中斷, 該次補齊CONNECT者亦不呼叫authenticate', async function() {
            let tokens = 0
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ authenticate: () => ++tokens > 0 })
                try {
                    let s = await openRaw({ ...r, ws })
                    await waitUntil(() => hooks.socks.length === 1, 'server side socket', 5000)
                    let sock = hooks.socks[0]

                    //base, 升級請求不計入(連線交來前已收取)
                    let base = sock.bytesRead
                    let total = 0

                    //step, 送出一段並等伺服器讀到, 使每段各為一次取得
                    async function step(b) {
                        total += b.length
                        s.sendRaw(b)
                        while (sock.bytesRead - base < total && !s.closed) {
                            await flush(1)
                        }
                        await flush(1)
                    }

                    //一則完整之CONNECT分成4097次送出: 第1次為開頭(WebSocket者含框標頭, 遮罩為0), 其後每次1位元組, 最後1次才補齊
                    let body = encConnect({ clientId: 'split', username: 'u'.repeat(PRE_READS + 100) })
                    let cut = body.length - PRE_READS
                    let head = ws ? Buffer.from([0x82, 0xfe, body.length >> 8, body.length & 0xff, 0, 0, 0, 0]) : Buffer.alloc(0)
                    await step(Buffer.concat([head, body.subarray(0, cut)]))
                    for (let i = 2; i <= PRE_READS; i++) {
                        await step(body.subarray(cut + i - 2, cut + i - 1))
                    }
                    assert.equal(sock.bytesRead - base, total)
                    assert.equal(sock.destroyed, false, 'the last allowed read')
                    s.sendRaw(body.subarray(-1))
                    await withTimeout(s.closedPm, 10000, 'one more read')
                    await flush(5)
                    assert.equal(tokens, 0)
                    assert.deepEqual(s.packets, [])
                }
                finally {
                    await r.srv.close()
                }
            })
        })

        it('T8 通過驗證後解除: 其後以1位元組分段逾4096次仍連線且呼叫正常', async function() {
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ authenticate: () => true })
                try {
                    let { s, ch } = await openChannel(r, { ws })
                    let sock = hooks.socks[0]
                    let parts = 0
                    let body = encPublish(ch, JSON.stringify({ _id: 'slow', token: 'ok', func: 'add', input: { p1: 1, p2: 2, pad: 'x'.repeat(4500) } }))
                    let frame = ws ? Buffer.concat([Buffer.from([0x82, 0xfe, body.length >> 8, body.length & 0xff]), Buffer.alloc(4), body]) : body
                    let base = sock.bytesRead
                    let pm = s.waitFor((v) => v.type === 'publish' && v.payload.includes('"output"'), 30000)
                    for (let i = 0; i < frame.length; i++) {
                        s.sendRaw(frame.subarray(i, i + 1))
                        while (sock.bytesRead - base < i + 1 && !s.closed) {
                            await flush(1)
                        }
                        parts++
                    }
                    assert.ok(parts > PRE_READS)
                    let p = await pm
                    assert.notEqual(p, null)
                    assert.deepEqual(JSON.parse(p.payload), { _id: 'slow', output: 3 })
                    s.end()
                }
                finally {
                    await r.srv.close()
                }
            })
        })

    })
}


describe('api-size[tcp]: 通過驗證前之位元組數界線', function() {

    it('T8 恰524288位元組仍連線, 多1位元組即中斷', async function() {
        await withHooks(async function(hooks) {
            let r = await startServerLogged({ authenticate: () => true })
            try {
                let s = await openRaw(r)
                let head = connectHead(1024 * 1024)
                s.send(Buffer.concat([head, Buffer.alloc(PRE_BYTES - head.length)]))
                await waitUntil(() => hooks.socks.length === 1 && hooks.socks[0].bytesRead === PRE_BYTES, 'all bytes read', 10000)
                await flush(5)
                assert.equal(hooks.socks[0].destroyed, false)
                assert.equal(s.closed, false)
                s.send(Buffer.from([0]))
                await withTimeout(s.closedPm, 10000, 'one more byte')
                assert.deepEqual(s.packets, [])
            }
            finally {
                await r.srv.close()
            }
        })
    })

    it('T8 CONNECT收齊後、驗證開始前到達之資料不計入: 逾4096段仍連線, 通過後照常處理', async function() {
        let pings = PRE_READS / 2 + 1

        //由用戶端送出者無法固定於此空檔到達, 故於CONNECT收齊當下直接放入伺服器端連線之緩衝, 每段1位元組
        let wrapOpt = (opt) => ({
            ...opt,
            preConnect: function(client, packet, callback) {
                opt.preConnect(client, packet, callback)
                for (let i = 0; i < pings; i++) {
                    client.conn.push(Buffer.from([0xc0])) //PINGREQ之固定標頭
                    client.conn.push(Buffer.from([0x00]))
                }
            },
        })
        await withHooks(async function() {
            let r = await startServerLogged({ authenticate: () => true })
            try {
                let { s, ack } = await connectRaw(r, { clientId: 'gap', username: 'ok' })
                assert.equal(ack === null ? 'closed' : ack.returnCode, 0)
                await waitUntil(() => s.packets.filter((v) => v.type === 'type13').length === pings, 'all replied', 10000)
                assert.equal(s.closed, false)
                s.end()
            }
            finally {
                await r.srv.close()
            }
        }, { wrapOpt })
    })

})


describe('api-size: opt.maxMessageBytes之值', function() {

    it('T7 有效者(1、"4096"、2147483647)照用, 未給與無效者(含0與超出32位元者)取104857600而非不限, 給了而無效者於debug時警告', async function() {
        let invalid = [0, -1, 1.5, 'x', 2147483648, 4294967297]
        let table = [[1, 1], ['4096', 4096], [2147483647, 2147483647], [undefined, 104857600], [null, 104857600]]
        for (let v of invalid) {
            table.push([v, 104857600])
        }
        for (let [v, expected] of table) {
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ debug: true, maxMessageBytes: v })
                try {
                    //有效之小值小於連線封包而連不上, 故以交給broker之設定判定, 不以連線驗
                    assert.equal(hooks.brokerOpt.maximumPacketSize, expected, String(v))
                    assert.deepEqual(r.logs.map((x) => x.msg), invalid.includes(v) ? [`[${TAG}] invalid opt.maxMessageBytes: must be an integer from 1 to 2147483647, using default 104857600`] : [], String(v))
                }
                finally {
                    await r.srv.close()
                }
            })
        }
    })

    it('T7 2147483647者於兩個port仍可連線與呼叫(不因過大而變成極小值)', async function() {
        let r = await startServerLogged({ maxMessageBytes: 2147483647 })
        try {
            for (let ws of [false, true]) {
                let { s, ack } = await connectRaw({ ...r, ws }, { clientId: `max-${ws}`, username: 'ok' })
                assert.equal(ack.returnCode, 0)
                s.end()
            }
        }
        finally {
            await r.srv.close()
        }
    })

})
