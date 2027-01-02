import assert from 'assert/strict'
import net from 'net'
import { closeClients, startClient, waitUntil, withTimeout } from './tools/helper.mjs'
import { resetWarned, startServerLogged, TAG, watchUnhandled, withHooks } from './tools/kit.mjs'
import { openChannel, callRaw, encConnect, encPublish, encSubscribe, openRaw } from './tools/rawMqtt.mjs'
import { withStallClock } from './tools/stallClock.mjs'


//spec(src/WComorMqttServer.mjs jsdoc之opt.stallTimeoutMs; sgud/rule/rulebook_server.md R44):
//  待送之資料連續opt.stallTimeoutMs毫秒沒有進度之連線會被中斷, 有進度者不論送多久皆不中斷; 其他連線之呼叫照常
//  被中斷之使用者端自行重連, 其後可再呼叫
//  opt.stallTimeoutMs為1~2147483647之整數, 未給或給了而無效者取預設20000
//  中斷時於opt.debug為true者輸出固定訊息, 每個行程一次; close()後沒有檢查用之計時器
//port皆由listen(0)取得


let KB = 1024


//funcs, big回傳n個字元之文字
let funcs = {
    add: ({ p1, p2 }) => p1 + p2,
    big: (n) => 'x'.repeat(n),
}


//request, 於通道ch送出一則請求而不等待回覆
function request(s, ch, _id, func, input) {
    s.send(encPublish(ch, JSON.stringify({ token: 'ok', _id, func, input })))
}


//fill, 使連線c不再讀取, 並每次送出n則各得100KB回覆之請求, 至雙方之緩衝皆滿(送往該連線之資料不再增減而仍有未送出者)後返回; 緩衝之大小依平台而異
async function fill(c, sock, n = 300) {
    c.s.sock.pause()
    let sent = 0
    do {
        for (let i = 0; i < n; i++) {
            request(c.s, c.ch, `big-${sent + i}`, 'big', 100 * KB)
        }
        sent += n
        await settled(sock)
    } while (sock.bytesWritten >= sent * 100 * KB)
}


//settled, 等到送往該連線之資料不再增減
async function settled(sock) {
    let last = -1
    let same = 0
    await waitUntil(function() {
        same = sock.bytesWritten === last ? same + 1 : 0
        last = sock.bytesWritten
        return same >= 15 && last > 100 * KB
    }, 'nothing more can be sent', 20000)
}


//noUnhandled, 於describe內登記: 各案不得留下未處理之拒絕(中斷係於非同步之檢查內執行, 其拋錯mocha不判為失敗, 故自行收集)
function noUnhandled() {
    let w = null
    before(function() {
        w = watchUnhandled()
    })
    afterEach(function() {
        assert.deepEqual(w.list.splice(0), [])
    })
    after(function() {
        w.stop()
    })
}


for (let ws of [false, true]) {
    let name = ws ? 'ws' : 'tcp'
    describe(`api-stall[${name}]`, function() {

        this.timeout(60000)

        noUnhandled()
        after(closeClients)

        it('T-STALL-01 完全不讀取者於時限後被中斷, 其他連線之呼叫照常', async function() {
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ funcs, stallTimeoutMs: 2000 })
                try {
                    let good = await openChannel(r, { ws })
                    let bad = await openChannel(r, { ws })
                    let sock = hooks.socks[1]
                    await fill(bad, sock)
                    assert.equal(hooks.broker.mq.current, hooks.broker.mq.concurrency, 'precondition')
                    assert.equal(sock.destroyed, false)
                    let rep = await callRaw(good.s, good.ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } }, 15000)
                    assert.equal(rep.output, 3)
                    assert.equal(sock.destroyed, true)
                    await waitUntil(() => hooks.broker.mq.current === 0, 'nothing is left in the broker', 5000)
                    assert.equal(r.live().length, 1)
                    good.s.end()
                    bad.s.end()
                }
                finally {
                    await r.srv.close()
                }
            })
        })

        it('T-STALL-02 讀得慢而有進度者: 傳送總時長為時限之3倍以上仍不中斷, 內容完整, 其後可再呼叫', async function() {
            await withHooks(async function(hooks) {
                let ms = 2000
                let size = 14 * 1024 * KB
                let r = await startServerLogged({ funcs, stallTimeoutMs: ms })
                try {
                    let c = await openChannel(r, { ws })
                    assert.equal(hooks.brokerOpt.drainTimeout, 0)

                    //每50毫秒至多讀取100KB(約每秒2MB)
                    let left = 0
                    c.s.sock.on('data', function(b) {
                        left -= b.length
                        if (left <= 0) {
                            c.s.sock.pause()
                        }
                    })
                    let timer = setInterval(function() {
                        left = Math.min(left, 0) + 100 * KB
                        if (left > 0) {
                            c.s.sock.resume()
                        }
                    }, 50)
                    let t = Date.now()
                    let rep = null
                    try {
                        rep = await callRaw(c.s, c.ch, { token: 'ok', func: 'big', input: size }, 50000)
                    }
                    finally {
                        clearInterval(timer)
                    }
                    assert.ok(Date.now() - t >= ms * 3, `precondition: took ${Date.now() - t} ms`)
                    assert.equal(rep.output.length, size)
                    left = Infinity
                    c.s.sock.resume()
                    rep = await callRaw(c.s, c.ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })
                    assert.equal(rep.output, 3)
                    assert.equal(hooks.socks[0].destroyed, false)
                    c.s.end()
                }
                finally {
                    await r.srv.close()
                }
            })
        })

        it('T-STALL-06 一條連線有大量資料未送完時, 其他連線之呼叫照常; 該連線恢復讀取後全部送達而次序不變', async function() {
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ funcs, stallTimeoutMs: 2147483647 })
                try {
                    let good = await openChannel(r, { ws })
                    let slow = await openChannel(r, { ws })
                    let mq = hooks.broker.mq
                    let size = 200 * KB
                    let n = slow.s.packets.length
                    let want = []

                    //不讀取而逐則發布至broker之待辦達上限; WebSocket之串流逐則送出, 達上限者須待全部送完才減少, 故只發布50則
                    slow.s.sock.pause()
                    while (ws ? want.length < 50 : mq.current < mq.concurrency) {
                        let s = `${want.length}-`
                        want.push(s)
                        hooks.broker.publish({ cmd: 'publish', topic: slow.ch, payload: s.padEnd(size, 'x'), qos: 0, retain: false }, () => {})
                        await new Promise((resolve) => setTimeout(resolve, 5))
                    }

                    //讀取至待辦減少(WebSocket為收到20則)後不再讀取
                    let onData = () => {
                        if (ws ? slow.s.packets.length - n >= 20 : mq.current < mq.concurrency) {
                            slow.s.sock.off('data', onData)
                            slow.s.sock.pause()
                        }
                    }
                    slow.s.sock.on('data', onData)
                    slow.s.sock.resume()
                    await waitUntil(() => slow.s.sock.isPaused(), 'reading is stopped', 20000)
                    await settled(hooks.socks[1])
                    assert.ok(slow.s.packets.length - n < want.length, 'precondition')
                    if (!ws) {
                        let left = want.length * size - hooks.socks[1].bytesWritten
                        assert.ok(left > 5 * KB * KB, `precondition: ${left} bytes are not sent yet`)
                    }
                    let rep = await callRaw(good.s, good.ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })
                    assert.equal(rep.output, 3)
                    slow.s.sock.resume()
                    await waitUntil(() => slow.s.packets.length - n >= want.length, 'everything is received', 20000)
                    let got = slow.s.packets.slice(n).map((p) => String(p.payload))
                    assert.deepEqual(got.map((v) => v.replace(/x+$/, '')), want)
                    assert.ok(got.every((v) => v.length === size), 'length')
                    good.s.end()
                    slow.s.end()
                }
                finally {
                    await r.srv.close()
                }
            })
        })

        it('T-STALL-03 本套件之使用者端被中斷: 等待中之呼叫以W_COMOR_DISCONNECTED失敗, 自行重連後先前取得之函數可再呼叫', async function() {
            await withHooks(async function(hooks) {
                let entered = 0
                let release = null
                let gate = new Promise((resolve) => {
                    release = resolve
                })
                let r = await startServerLogged({
                    stallTimeoutMs: 1000,
                    funcs: {
                        ...funcs,
                        late: async function(n) {
                            entered++
                            await gate
                            return funcs.big(n)
                        },
                    },
                })
                let ups = []

                //front, 使用者端與伺服器之間之轉送者, 供停止讀取伺服器送來之資料; 處理函數另以on掛上, 使hooks不記錄其連線
                let front = net.createServer()
                front.on('connection', function(sock) {
                    let up = net.connect(ws ? r.portWeb : r.port, '127.0.0.1')
                    ups.push(up)
                    up.on('error', () => sock.destroy())
                    sock.on('error', () => up.destroy())
                    sock.on('close', () => up.destroy())
                    up.on('close', () => sock.destroy())
                    sock.on('data', (b) => up.write(b))
                    up.on('data', (b) => sock.write(b))
                })
                await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve))
                try {
                    let c = startClient(`${ws ? 'ws' : 'mqtt'}://127.0.0.1:${front.address().port}`, 'ok')
                    let wo = await withTimeout(c.pm, 10000, 'functions')
                    let pms = Array.from({ length: 20 }, () => wo.late(1024 * KB).then(() => 'done', (err) => err.code))
                    await waitUntil(() => entered === 20, 'every call is running', 10000)
                    ups[0].pause()
                    release()
                    await waitUntil(() => hooks.socks[0].destroyed, 'closed by the server', 15000)
                    ups[0].resume()
                    let rs = await withTimeout(Promise.all(pms), 15000, 'every call is settled')
                    assert.equal(rs.includes('W_COMOR_DISCONNECTED'), true)
                    assert.deepEqual(rs.filter((v) => v !== 'done' && v !== 'W_COMOR_DISCONNECTED'), [])
                    await c.log.wait('open', 2, 20000)
                    assert.equal(await withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, 'call again'), 3)
                    assert.deepEqual([c.log.count('close'), c.log.count('reconn')], [1, 1])

                    //中斷時系統可能以重設(RST)結束連線, 此時另有該錯誤之通知
                    assert.deepEqual(c.log.datas('error').filter((err) => err.code !== 'ECONNRESET'), [])
                }
                finally {
                    await closeClients()
                    await r.srv.close()
                    await new Promise((resolve) => front.close(resolve))
                }
            })
        })

        //以下各情形之時限為最大值, 故結果與時限無關
        for (let [what, act, connectOpt] of [
            ['使用者端中斷連線', (c) => c.s.end()],
            ['保留session(clean為false)之使用者端離線', (c) => c.s.end(), { clean: false }],
            ['以同一識別碼之另一連線接手', async function(c, r) {
                let s = await openRaw({ ...r, ws })
                s.send(encConnect({ clientId: c.clientId, username: 'ok' }))
                return s
            }],
        ]) {
            it(`T-STALL-04 待送之資料未送完時${what}: 伺服器端無殘留之待辦, 其他連線之呼叫照常`, async function() {
                await withHooks(async function(hooks) {
                    let r = await startServerLogged({ funcs, stallTimeoutMs: 2147483647 })
                    try {
                        let good = await openChannel(r, { ws })
                        let clientId = `stall-${name}`
                        let s = await openRaw({ ...r, ws })
                        let pm = s.waitFor((p) => p.type === 'connack')
                        s.send(encConnect({ clientId, username: 'ok', ...connectOpt }))
                        assert.equal((await pm).returnCode, 0)
                        let ch = `topic|stall-${name}`
                        pm = s.waitFor((p) => p.type === 'suback')
                        s.send(encSubscribe(1, [[ch, 1]]))
                        await pm
                        let c = { s, ch, clientId }
                        await fill(c, hooks.socks[1])
                        assert.equal(hooks.broker.mq.current, hooks.broker.mq.concurrency, 'precondition')
                        let other = await act(c, r)
                        await waitUntil(() => hooks.broker.mq.current === 0, 'nothing is left in the broker', 15000)
                        let rep = await callRaw(good.s, good.ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })
                        assert.equal(rep.output, 3)
                        if (other) {
                            other.end()
                        }
                        s.end()
                        good.s.end()
                    }
                    finally {
                        await r.srv.close()
                    }
                })
            })
        }

        for (let [what, act] of [
            ['送出DISCONNECT', (c) => c.s.send(Buffer.from([0xe0, 0x00]))],
            ['只結束本端之送出', (c) => c.s.halfClose()],
        ]) {
            it(`T-STALL-05 使用者端${what}而不再讀取: 至遲於時限後中斷, 伺服器端無殘留之待辦`, async function() {
                await withHooks(async function(hooks) {
                    let r = await startServerLogged({ funcs, stallTimeoutMs: 1500 })
                    try {
                        let c = await openChannel(r, { ws })

                        //50則(少於broker同時處理之則數), 故其後送出者會被讀到
                        await fill(c, hooks.socks[0], 50)
                        await act(c)
                        await waitUntil(() => hooks.socks[0].destroyed, 'closed by the server', 15000)
                        await waitUntil(() => hooks.broker.mq.current === 0 && r.live().length === 0, 'nothing is left in the broker', 5000)
                        c.s.end()
                    }
                    finally {
                        await r.srv.close()
                    }
                })
            })
        }

    })
}


describe('api-stall: 選項與計時器', function() {

    this.timeout(60000)
    noUnhandled()

    //withStalled, 以stallTimeoutMs為value起伺服器, 使一條連線之待送資料停住, 其後之時間由測試推進(clock); 檢查之間隔至多1000毫秒, 其餘計時器(如aedes之keep-alive檢查)不接管
    async function withStalled(value, fn, ws = false) {
        await withHooks((hooks) => withStallClock(async function(clock) {
            let r = await startServerLogged({ funcs, stallTimeoutMs: value })
            try {
                let c = await openChannel(r, { ws })
                await fill(c, hooks.socks[0], 20)
                await fn(clock, hooks.socks[0], r, hooks)
                c.s.end()
            }
            finally {
                await r.srv.close()
            }
        }, (delay) => delay <= 1000))
    }

    for (let ws of [false, true]) {
        it(`T-STALL-11 [${ws ? 'ws' : 'tcp'}] 未給者之時限恰為20000毫秒`, async function() {
            await withStalled(undefined, async function(clock, sock, r, hooks) {

                //另一連線晚1毫秒停住: 檢查每1000毫秒一次, 前者滿20000毫秒之該次檢查時其為19999毫秒, 不中斷
                await clock.advance(1)
                let c = await openChannel(r, { ws })
                await fill(c, hooks.socks[1], 20)
                let states = () => [sock.destroyed, hooks.socks[1].destroyed]

                await clock.advance(19998)
                assert.deepEqual(states(), [false, false])
                await clock.advance(1)
                assert.deepEqual(states(), [true, false])
                await clock.advance(999)
                assert.deepEqual(states(), [true, false])
                await clock.advance(1)
                assert.deepEqual(states(), [true, true])
                c.s.end()
            }, ws)
        })
    }

    it('T-STALL-12 有效值(整數與字串型整數, 含界線1與2147483647)依所給', async function() {
        for (let [value, ms] of [[1, 1], [1500, 1500], ['30000', 30000]]) {
            await withStalled(value, async function(clock, sock) {
                await clock.advance(ms - 1)
                assert.equal(sock.destroyed, false, `${value}`)
                await clock.advance(1)
                assert.equal(sock.destroyed, true, `${value}`)
            })
        }
        await withStalled(2147483647, async function(clock, sock) {
            await clock.advance(200000)
            assert.equal(sock.destroyed, false)
            clock.jump(2147483647)
            await clock.advance(1000)
            assert.equal(sock.destroyed, true)
        })
    })

    it('T-STALL-13 無效值(null、0、負數、小數、逾上限、非數字)一律取預設20000, 不拒絕啟動亦不成為不檢查', async function() {
        for (let value of [null, 0, -1, 1.5, 2147483648, 'abc', '', NaN, Infinity, true, [], {}]) {
            await withStalled(value, async function(clock, sock) {
                await clock.advance(19999)
                assert.equal(sock.destroyed, false, String(value))
                await clock.advance(1)
                assert.equal(sock.destroyed, true, String(value))
            })
        }
    })

    it('T-STALL-14 無效值於opt.debug為true時警告一次: 固定詞彙、不含傳入之值', async function() {
        let r = await startServerLogged({ debug: true, stallTimeoutMs: 'SECRET' })
        await r.srv.close()
        let want = `[${TAG}] invalid opt.stallTimeoutMs: must be an integer from 1 to 2147483647, using default 20000`
        assert.deepEqual(r.logs.map((v) => v.msg), [want])
        resetWarned()
    })

    it('T-STALL-15 close(): 仍有資料待送時關閉, 其後檢查用之計時器為0個', async function() {
        await withStalled(undefined, async function(clock, sock, r) {
            assert.deepEqual(clock.timers().map((t) => [t.delay, t.unref]), [[1000, true]])
            await r.srv.close()
            assert.equal(sock.destroyed, true)
            assert.equal(clock.timers().length, 0)
        })
    })

    it('T-STALL-16 中斷之警告: 未開opt.debug者不輸出; 開啟者每個行程恰一次(未給opt.funLog者以console.warn), 內容固定', async function() {
        for (let debug of [false, true]) {
            await withHooks(async function(hooks) {
                let r = await startServerLogged({ funcs, stallTimeoutMs: 500, debug, funLog: undefined })
                let warn = console.warn
                let logs = []
                try {
                    console.warn = (...args) => logs.push(args)
                    let cs = []
                    for (let ws of [false, true]) {
                        cs.push(await openChannel(r, { ws }))
                    }
                    await Promise.all(cs.map((c, i) => fill(c, hooks.socks[i], 20).catch(() => {})))
                    await waitUntil(() => hooks.socks.every((v) => v.destroyed), 'both are closed', 15000)
                    cs.forEach((c) => c.s.end())
                    let want = [`[${TAG}] a connection is closed, no data could be sent to it within opt.stallTimeoutMs`, { fn: TAG, reason: 'stallTimeoutMs' }]
                    assert.deepEqual(logs, debug ? [want] : [])
                }
                finally {
                    console.warn = warn
                    await r.srv.close()
                }
            })
        }
    })

})
