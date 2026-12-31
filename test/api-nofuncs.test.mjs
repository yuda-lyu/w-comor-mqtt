import assert from 'assert/strict'
import net from 'net'
import { MqttClient } from 'mqtt'
import WComorMqttClient from '../src/WComorMqttClient.mjs'
import { createEventLog, withTimeout, waitUntil } from './tools/helper.mjs'
import { resetWarned, startServerLogged, startFakeBroker, watchUnhandled, withMockTimers, withConsole, flush } from './tools/kit.mjs'


//尚未取得函數名單之使用者端
//spec(src/WComorMqttClient.mjs jsdoc; sgud/rule/rulebook_client.md R36、R37):
//  連線已永久終止(連線被拒絕而mqtt不再重連: CONNACK回非0者, 或token逾65535位元組)而名單尚未取得者, 建構之Promise以W_COMOR_DISCONNECTED落定; 已取得名單者不受影響, 已呼叫close者維持不落定; opt.error之次數不變
//  其餘之中斷每5秒重連, Promise不落定
//  取得名單失敗(含名單尚未取得時之連線失敗)而沒有可用之opt.error者, opt.debug恰為true時警告一次, 其後不再輸出; 名單已取得後之重連失敗只通知opt.error
//  名單已取得而連線永久終止者, 其後之呼叫立即以W_COMOR_DISCONNECTED失敗


const CODE = 'W_COMOR_DISCONNECTED'
const REFUSED = 'connection is refused and will not reconnect'


//track, 建立使用者端並依序記錄各回呼與Promise之落定(settled); hook(事件名)於各回呼內呼叫
let made = []
function track(opt, hook = () => {}) {
    let log = createEventLog()
    let on = (name) => (v) => {
        log.push(name, v)
        hook(name)
    }
    let pm = new WComorMqttClient({ token: 'ok', open: on('open'), close: on('close'), error: on('error'), reconn: on('reconn'), ...opt })
    made.push(pm)
    let settled = []
    pm.then((v) => settled.push(['resolved', v]), (e) => settled.push(['rejected', e]))
    return { pm, log, settled, types: () => log.list.map((v) => v.type) }
}


//dropAll, 由伺服器端結束目前全部連線(經onClientChange取得之連線物件)
function dropAll(r) {
    for (let client of r.live()) {
        client.conn.end()
    }
}


//startHeld, 起伺服器, 要求名單者一律不回覆; asked為已收到之要求數(訂閱已完成而名單未回覆, 其時中斷者只有opt.close通知)
async function startHeld(opt = {}) {
    let s = await startServerLogged({
        filterFuncs: () => {
            s.asked++
            return new Promise(() => {})
        },
        ...opt,
    })
    s.asked = 0
    return s
}


//startRefuser, 起一個收到連線封包後以CONNACK回指定碼而不自行斷線之假伺服器, 未給埠者由系統配發
async function startRefuser(rc, port = 0) {
    let socks = []
    let server = net.createServer(function(sock) {
        socks.push(sock)
        sock.on('error', () => {})
        sock.once('data', () => sock.write(Buffer.from([0x20, 0x02, 0x00, rc])))
    })
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
    return {
        url: `mqtt://127.0.0.1:${server.address().port}`,
        close: async function() {
            socks.forEach((sock) => sock.destroy())
            await new Promise((resolve) => server.close(resolve))
        },
    }
}


//assertGone, Promise落定為固定訊息之W_COMOR_DISCONNECTED
async function assertGone(pm, hint) {
    let err = await withTimeout(pm, 15000, 'settle').then(() => null, (e) => e)
    assert.ok(err instanceof Error, hint)
    assert.deepEqual({ code: err.code, message: err.message }, { code: CODE, message: REFUSED }, hint)
}


describe('api-nofuncs', function() {

    let un = null
    let r = null
    let refuser = null

    before(async function() {
        r = await startServerLogged({ authenticate: (token) => token === 'ok' })
        refuser = await startRefuser(3)
    })

    after(async function() {
        await r.srv.close()
        await refuser.close()
    })

    beforeEach(function() {
        un = watchUnhandled()
    })

    afterEach(async function() {
        await Promise.all(made.splice(0).map((pm) => pm.close()))
        await flush()
        un.stop()
        assert.deepEqual(un.list, [])
    })

    //列: [案名, 選項]; 皆於連線時被拒絕而不再重連, 未曾取得名單
    let rows = [
        ['驗證不通過(TCP)', () => ({ url: `mqtt://127.0.0.1:${r.port}`, token: 'bad' })],
        ['驗證不通過(WebSocket)', () => ({ url: `ws://127.0.0.1:${r.portWeb}`, token: 'bad' })],
        ['token逾65535位元組(TCP)', () => ({ url: `mqtt://127.0.0.1:${r.port}`, token: 'a'.repeat(65536) })],
        ['token逾65535位元組(WebSocket)', () => ({ url: `ws://127.0.0.1:${r.portWeb}`, token: 'a'.repeat(65536) })],
        ['伺服器回其他之拒絕碼而不自行斷線', () => ({ url: refuser.url })],
    ]


    describe('R36 連線永久終止而名單尚未取得: 建構之Promise以W_COMOR_DISCONNECTED落定', function() {

        for (let [name, getOpt] of rows) {

            it(`${name}: 落定一次, opt.error一次而無其他回呼, 其後不再連線, close仍可呼叫且得同一個Promise`, async function() {
                await withMockTimers(async function(tick) {
                    let c = track(getOpt())
                    await assertGone(c.pm)

                    //逾重連間隔(5秒)與mqtt自身者(1秒)
                    tick(20000)
                    await flush(5)
                    assert.deepEqual([c.types(), c.settled.length], [['error'], 1])

                    let p = c.pm.close()
                    assert.equal(c.pm.close(), p)
                    assert.equal(await withTimeout(p, 5000, 'close'), undefined)
                    await assertGone(c.pm)
                })
            })

            it(`${name}: 終止前已呼叫close者維持不落定, 沒有回呼`, async function() {
                let c = track(getOpt())
                await withTimeout(c.pm.close(), 5000, 'close')
                await flush(5)
                assert.deepEqual([c.types(), c.settled], [[], []])
            })

            it(`${name}: 於opt.error內呼叫close者維持不落定`, async function() {
                let c = track(getOpt(), () => c.pm.close())
                await c.log.wait('error', 1)
                await withTimeout(c.pm.close(), 5000, 'close')
                await flush(5)
                assert.deepEqual([c.types(), c.settled], [['error'], []])
            })

        }

        it('未給任何回呼者亦落定', async function() {
            let pm = new WComorMqttClient({ url: `mqtt://127.0.0.1:${r.port}`, token: 'bad' })
            made.push(pm)
            await assertGone(pm)
        })

        it('連線中斷而重連者不落定, 其後重連時才被拒絕者落定', async function() {
            await withMockTimers(async function(tick) {
                let pass = true
                let s = await startHeld({ authenticate: () => pass })
                let c = track({ url: `mqtt://127.0.0.1:${s.port}` })
                try {

                    //連線時通過而名單未回覆, 此時中斷
                    await waitUntil(() => s.asked === 1, 'list requested')
                    pass = false
                    dropAll(s)
                    await c.log.wait('close', 1)
                    await flush(5)
                    assert.deepEqual(c.settled, [])

                    tick(5000)
                    await assertGone(c.pm)
                    assert.deepEqual(c.types(), ['open', 'close', 'reconn', 'error'])
                }
                finally {
                    await c.pm.close()
                    await s.srv.close()
                }
            })
        })

        //列: [案名, 網址, 於中斷前使其後之重連被拒絕]
        for (let [name, getUrl, refuse] of [
            ['驗證不通過(TCP)', (s) => `mqtt://127.0.0.1:${s.port}`, (s) => {
                s.pass = false
            }],
            ['驗證不通過(WebSocket)', (s) => `ws://127.0.0.1:${s.portWeb}`, (s) => {
                s.pass = false
            }],
            ['伺服器於同一個埠重開而回其他之拒絕碼', (s) => `mqtt://127.0.0.1:${s.port}`, async (s) => {
                await s.srv.close()
                s.refuser = await startRefuser(3, s.port)
            }],
        ]) {
            it(`對照: 名單已取得而重連時被拒絕, ${name}: Promise不受影響, 中斷起之呼叫一律立即以W_COMOR_DISCONNECTED失敗`, async function() {
                await withMockTimers(async function(tick) {
                    let s = await startServerLogged({ authenticate: () => s === undefined || s.pass !== false, funcs: { 'f': () => 1, 'g.h': () => 2 } })
                    let logs = []
                    let c = track({ url: getUrl(s), debug: true, funLog: (...args) => logs.push(args) })

                    //assertFast, 兩個函數各呼叫一次, 皆於微任務內失敗(不經計時器與網路)
                    async function assertFast(wo, code, text) {
                        let got = []
                        wo.f().catch((e) => got.push([e.code, e.message]))
                        wo.g.h().catch((e) => got.push([e.code, e.message]))
                        for (let i = 0; i < 10; i++) {
                            await Promise.resolve()
                        }
                        assert.deepEqual(got, [[code, `client is ${text}, can not call: f`], [code, `client is ${text}, can not call: g.h`]])
                    }

                    try {
                        let wo = await withTimeout(c.pm, 15000, 'funcs')
                        assert.deepEqual(await Promise.all([wo.f(), wo.g.h()]), [1, 2])
                        await refuse(s)
                        dropAll(s)
                        await c.log.wait('close', 1)
                        await flush()
                        let n = c.log.count('error') //伺服器關閉時, 作業系統可能以連線重設結束該連線而另有一則錯誤
                        await assertFast(wo, CODE, 'disconnected') //等待重連
                        tick(5000)
                        assert.equal(c.log.count('reconn'), 1)
                        await assertFast(wo, CODE, 'disconnected') //連線中
                        await c.log.wait('error', n + 1)
                        await flush(5)
                        await assertFast(wo, CODE, 'disconnected') //已永久終止
                        tick(20000)
                        await flush(5)
                        await assertFast(wo, CODE, 'disconnected')
                        assert.deepEqual([c.types().slice(-2), c.log.count('open'), c.log.count('close')], [['reconn', 'error'], 1, 1])
                        assert.deepEqual([c.settled, logs], [[['resolved', wo]], []])
                        await c.pm.close()
                        await assertFast(wo, 'W_COMOR_CLOSED', 'closed')
                    }
                    finally {
                        await c.pm.close()
                        await s.srv.close()
                        await s.refuser?.close()
                    }
                })
            })
        }

        it('對照: 連不上者(沒有伺服器)照常重連, Promise不落定', async function() {
            await withMockTimers(async function(tick) {
                let c = track({ url: 'mqtt://127.0.0.1:1' })
                for (let i = 1; i <= 2; i++) {
                    await c.log.wait('close', i)
                    await flush(5)
                    tick(5000)
                    assert.equal(c.log.count('reconn'), i)
                }
                assert.deepEqual(c.settled, [])
            })
        })

    })


    describe('R37 取得名單失敗而沒有可用之opt.error: opt.debug為true時恰警告一次', function() {

        const TAG = 'w-comor-mqtt WComorMqttClient'
        const INFO = { fn: TAG, reason: 'invalid', key: 'error' }
        const INVALID = [`[${TAG}] invalid opt.error: must be a function, using default none`, INFO]
        const NO_LIST = [`[${TAG}] invalid opt.error: must be a function to receive why the function list can not be obtained, using default none`, INFO]
        const MARK = 'MARK-remote-text' //放於對端之文字與token, 不得出現於警告

        //failTimes, 建立使用者端並取得名單失敗times次(每條連線一次), 其間未落定
        async function failTimes(opt, times) {
            resetWarned() //警告每行程一次, 各案前重設
            await withMockTimers(async function(tick) {
                let n = 0
                let s = await startFakeBroker(async function(d, send, topic) {
                    await send({ _id: d._id, output: { err: `${MARK}-${d.token}` }, reject: true })
                    await s.marker(topic)
                    n++
                })
                let opens = createEventLog()
                let pm = new WComorMqttClient({ url: s.url, token: MARK, open: () => opens.push('open'), close: () => opens.push('close'), ...opt })
                made.push(pm)
                let settled = false
                pm.then(() => {
                    settled = true
                }, () => {
                    settled = true
                })
                try {
                    for (let i = 1; i <= times; i++) {
                        await opens.wait('open', i)
                        await waitUntil(() => n === i, `failure ${i}`)
                        await flush(5)
                        assert.equal(settled, false)
                        if (i < times) {
                            s.drop()
                            await opens.wait('close', i)
                            await flush()
                            tick(5000)
                        }
                    }
                }
                finally {
                    await pm.close()
                    await s.close()
                }
            })
        }

        for (let times of [1, 3]) {
            for (let debug of [true, false, undefined, 'true']) {
                for (let [name, given, warns] of [
                    ['未給', {}, [NO_LIST]],
                    ['為undefined', { error: undefined }, [NO_LIST]],
                    ['給了而無效', { error: MARK }, [INVALID, NO_LIST]],
                ]) {
                    let expected = debug === true ? warns : []
                    it(`opt.debug為${JSON.stringify(debug)}, opt.error${name}, 失敗${times}次: 警告${expected.length}則`, async function() {
                        let logs = []
                        await failTimes({ debug, ...given, funLog: (...args) => logs.push(args) }, times)
                        assert.deepEqual(logs, expected)
                    })
                }
            }
            it(`對照: opt.debug為true而給了opt.error, 失敗${times}次: 只通知${times}次, 不警告`, async function() {
                let logs = []
                let errs = []
                await failTimes({ debug: true, error: (err) => errs.push(err.message), funLog: (...args) => logs.push(args) }, times)
                assert.deepEqual([logs, errs], [[], Array(times).fill(`${MARK}-${MARK}`)])
            })
        }

        it('未給opt.funLog者以console.warn輸出; 未開opt.debug者不輸出', async function() {
            await withConsole(async function({ warns }) {
                await failTimes({ debug: true }, 2)
                await failTimes({}, 1)
                assert.deepEqual(warns, [[NO_LIST[0]]])
            })
        })

        it('收到失敗之同時關閉者不警告', async function() {
            resetWarned()
            let logs = []
            let s = await startFakeBroker((d, send) => send({ _id: d._id, output: { err: MARK }, reject: true }))

            //conn, 取得其mqtt連線物件(建立時即同步呼叫connect), 供於使用者端處理回覆之後、其後續步驟之前關閉
            let conn = null
            let orig = MqttClient.prototype.connect
            MqttClient.prototype.connect = function(...args) {
                conn = this
                return orig.apply(this, args)
            }
            let c = null
            try {
                c = track({ url: s.url, debug: true, error: undefined, funLog: (...args) => logs.push(args) })
            }
            finally {
                MqttClient.prototype.connect = orig
            }
            try {
                let n = 0
                conn.on('message', (topic, message) => {
                    if (String(message).includes(MARK)) {
                        n++
                        c.pm.close()
                    }
                })
                await waitUntil(() => n > 0, 'reply received')
                await flush(5)
                assert.deepEqual([logs, c.settled], [[], []])
            }
            finally {
                await c.pm.close()
                await s.close()
            }
        })

        //名單尚未取得之連線失敗亦為取得名單失敗(不論次數只警告一次)
        for (let [given, extra, warns, errs] of [
            ['未給opt.error', { error: undefined }, [NO_LIST], 0],
            ['opt.error無效', { error: MARK }, [INVALID, NO_LIST], 0],
            ['對照: 給了opt.error', {}, [], 1],
            ['對照: 未給opt.error而未開opt.debug', { error: undefined, debug: false }, [], 0],
        ]) {
            for (let [name, getOpt] of rows) {
                it(`連線被拒絕, ${name}, ${given}: 警告${warns.length}則`, async function() {
                    resetWarned()
                    let logs = []
                    let c = track({ ...getOpt(), debug: true, funLog: (...args) => logs.push(args), ...extra })
                    await assertGone(c.pm)
                    await flush(5)
                    assert.deepEqual([logs, c.types()], [warns, Array(errs).fill('error')])
                })
            }
            for (let [name, url] of [['TCP', 'mqtt://127.0.0.1:1'], ['WebSocket', 'ws://127.0.0.1:1']]) {
                it(`連不上兩次(${name}), ${given}: 警告${warns.length}則`, async function() {
                    resetWarned()
                    let logs = []
                    await withMockTimers(async function(tick) {
                        let c = track({ url, debug: true, funLog: (...args) => logs.push(args), ...extra })
                        await c.log.wait('close', 1)
                        await flush(5)
                        assert.deepEqual(logs, warns)
                        tick(5000)
                        await c.log.wait('close', 2)
                        await flush(5)
                        assert.deepEqual([logs, c.log.count('error'), c.settled], [warns, errs * 2, []])
                        await c.pm.close()
                    })
                })
            }
        }

        it('對照: 等待名單時只有中斷而沒有錯誤者由opt.close通知, 不警告', async function() {
            resetWarned()
            let logs = []
            let s = await startHeld()
            try {
                let c = track({ url: `mqtt://127.0.0.1:${s.port}`, debug: true, error: undefined, funLog: (...args) => logs.push(args) })
                await waitUntil(() => s.asked === 1, 'list requested')
                dropAll(s)
                await c.log.wait('close', 1)
                await flush(5)
                assert.deepEqual(logs, [])
                await c.pm.close()
            }
            finally {
                await s.srv.close()
            }
        })

        for (let [name, stop] of [
            ['連不上', (s) => s.srv.close()],
            ['被拒絕', (s) => {
                s.pass = false
                dropAll(s)
            }],
        ]) {
            it(`對照: 名單已取得後之重連失敗(${name})只通知opt.error, 不警告`, async function() {
                resetWarned()
                await withMockTimers(async function(tick) {
                    let logs = []
                    let s = await startServerLogged({ authenticate: () => s === undefined || s.pass !== false, funcs: { f: () => 1 } })
                    let conns = 0 //已結束之連線數: opt.error未給, 以mqtt連線物件之結束得知重連已失敗
                    let c = track({ url: `mqtt://127.0.0.1:${s.port}`, debug: true, error: undefined, funLog: (...args) => logs.push(args) })
                    await withTimeout(c.pm, 15000, 'funcs')
                    let orig = MqttClient.prototype.connect
                    MqttClient.prototype.connect = function(...args) {
                        this.on('error', () => conns++)
                        return orig.apply(this, args)
                    }
                    try {
                        await stop(s)
                        await c.log.wait('close', 1)
                        await flush()
                        tick(5000)
                        await waitUntil(() => conns === 1, 'reconnection failed')
                        await flush(5)
                        assert.deepEqual(logs, [])
                    }
                    finally {
                        MqttClient.prototype.connect = orig
                        await c.pm.close()
                        await s.srv.close()
                    }
                })
            })
        }

        it('於連線失敗之警告內(opt.funLog)關閉者: Promise維持不落定, 其後沒有任何回呼', async function() {
            resetWarned()
            let ps = []
            let c = track({ url: refuser.url, debug: true, error: undefined, funLog: () => ps.push(c.pm.close()) })
            await waitUntil(() => ps.length === 1, 'closed in the warning')
            await withTimeout(ps[0], 5000, 'close')
            await flush(5)
            assert.deepEqual([c.types(), c.settled], [[], []])
        })

    })

})
