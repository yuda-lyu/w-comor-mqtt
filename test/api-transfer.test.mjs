import assert from 'assert/strict'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import { MqttClient } from 'mqtt'
import WComorMqttServer from '../src/WComorMqttServer.mjs'
import { getFreePorts, expectRejects, startClient, closeClients, withTimeout } from './tools/helper.mjs'
import { TAG, startServerLogged, startFakeBroker, flush, withConsole } from './tools/kit.mjs'
import { openChannel, callRaw } from './tools/rawMqtt.mjs'


//spec(src jsdoc; sgud/rule/rulebook.md 〈輸入與結果之傳輸〉〈保留名稱〉〈opt.funcs〉〈使用者端之錯誤〉):
//  結果與輸入之判定與送出為同一次序列化; 結果序列化後消失者以'can not serialize output'失敗, 輸入序列化後消失者以W_COMOR_INVALID_INPUT拒絕而不送出, undefined以null傳輸
//  識別碼相符而沒有output亦沒有reject之回覆, 該次呼叫以'invalid reply'失敗; 自己之請求(帶func)之回送不處理
//  getFuncs為保留名稱, 不列入名單並於啟動時提示一次; opt.funcs讀不到者拒絕; filterFuncs之結果只取其元素, 不呼叫該陣列自身之方法


const REMOTE = 'W_COMOR_REMOTE_ERROR'
const SER = 'can not serialize output'
const RESERVED = { n: 2, msg: `[${TAG}] opt.funcs.getFuncs is ignored, getFuncs is a reserved name`, info: { fn: TAG, reason: 'reservedName' }, reason: 'reservedName' }


//genToJSON, 帶toJSON之物件與其執行次數: fn收到該次之鍵名與次序(1起)
function genToJSON(fn) {
    let r = { n: 0, v: null }
    r.v = {
        toJSON: function(k) {
            r.n++
            return fn(k, r.n)
        },
    }
    return r
}


//settled, 取得pm之結果, 逾ms未落定者為pending
async function settled(pm, ms = 10000) {
    return withTimeout(pm.then((v) => ({ v }), (err) => ({ code: err.code, message: err.message })), ms, 'pending').catch((err) => ({ state: err.message }))
}


//withServer, 啟動伺服器後執行fn({ r, s, ch, wo, log }), 結束時關閉: s與ch為原始連線與其通道, wo為使用者端之操作物件, log為其回呼紀錄
async function withServer(opt, fn) {
    let r = await startServerLogged({ authenticate: () => true, ...opt })
    try {
        let { s, ch } = await openChannel(r)
        let { pm, log } = startClient(`mqtt://127.0.0.1:${r.port}`, 'ok')
        let wo = await withTimeout(pm, 15000, 'funcs')
        await fn({ r, s, ch, wo, log })
        s.end()
    }
    finally {
        await closeClients()
        await r.srv.close()
    }
}


//repliesOf, 原始連線所收到之該識別碼之回覆; 自己發布之請求亦會送回, 以有無func分辨
function repliesOf(s, _id) {
    return s.packets.filter((p) => p.type === 'publish').map((p) => JSON.parse(p.payload)).filter((d) => d._id === _id && d.func === undefined)
}


describe('api-transfer: 函數之結果只序列化一次, 無法傳輸者以固定訊息失敗', function() {

    //列: [案名, toJSON, 使用者端所得(null為失敗)]
    let rows = [
        ['依鍵名回傳, 單獨序列化時有值而作為回覆時為undefined', (k) => k === '' ? 'preview' : undefined, null],
        ['首次有值而其後不同', (k, n) => `v${n}`, { v: 'v1' }],
        ['首次有值而其後為undefined', (k, n) => n === 1 ? 'v1' : undefined, { v: 'v1' }],
        ['首次為undefined而其後有值', (k, n) => n === 1 ? undefined : 'v2', null],
        ['恆為undefined', () => undefined, null],
        ['為函數', () => () => 1, null],
        ['為null', () => null, { v: null }],
        ['拋錯', () => {
            throw new Error('toJSON')
        }, null],
    ]
    for (let [name, fn, want] of rows) {
        it(`toJSON${name}: ${want === null ? '以固定訊息失敗' : `得${JSON.stringify(want.v)}`}, toJSON恰執行一次, 回覆恰一則`, async function() {
            let made = []
            let funcs = {
                f: () => {
                    let r = genToJSON(fn)
                    made.push(r)
                    return r.v
                },
                ok: () => 'ok',
            }
            await withServer({ funcs }, async function({ r, s, ch, wo }) {
                let rep = await callRaw(s, ch, { token: 'ok', func: 'f' })
                assert.deepEqual(rep, { _id: rep._id, ...(want === null ? { output: { err: SER }, reject: true } : { output: want.v }) })
                assert.equal((await callRaw(s, ch, { token: 'ok', func: 'ok' })).output, 'ok') //同一連線依序處理, 其後不再有前一則之回覆
                assert.equal(repliesOf(s, rep._id).length, 1)
                assert.deepEqual(await settled(wo.f()), want === null ? { code: REMOTE, message: SER } : want)
                assert.deepEqual(made.map((v) => v.n), [1, 1])
                assert.deepEqual(r.logs, [])
            })
        })
    }

    it('結果為函數、類別、Symbol、BigInt: 以固定訊息失敗, 其後之呼叫正常', async function() {
        let vals = [() => 1, class {}, Symbol('a'), 10n]
        await withServer({ funcs: { f: (i) => vals[i], ok: () => undefined } }, async function({ wo }) {
            for (let i = 0; i < vals.length; i++) {
                assert.deepEqual(await settled(wo.f(i)), { code: REMOTE, message: SER }, String(vals[i]))
                assert.deepEqual(await settled(wo.ok()), { v: null })
            }
        })
    })

})


describe('api-transfer: 輸入序列化後消失者不送出', function() {

    let gone = [
        ['函數', () => () => 1],
        ['類別', () => class {}],
        ['Symbol', () => Symbol('a')],
        ['toJSON回傳undefined之物件', () => ({ toJSON: () => undefined })],
        ['toJSON回傳函數之物件', () => ({ toJSON: () => () => 1 })],
        ['toJSON只於單獨序列化時有值之物件', () => ({ toJSON: (k) => k === '' ? 'preview' : undefined })],
    ]
    it('以W_COMOR_INVALID_INPUT與固定訊息拒絕, 伺服器端執行0次, 其後之呼叫正常', async function() {
        let got = []
        await withServer({ funcs: { f: (...args) => got.push(args) } }, async function({ wo }) {
            for (let [name, get] of gone) {
                assert.deepEqual(await settled(wo.f(get())), { code: 'W_COMOR_INVALID_INPUT', message: 'can not serialize input' }, name)
            }
            assert.deepEqual(await settled(wo.f('ok')), { v: 1 })
            assert.deepEqual(got, [['ok']])
        })
    })

    it('toJSON恰執行一次, 送出者即該次所得', async function() {
        await withServer({ funcs: { f: (v) => v } }, async function({ wo }) {
            let r = genToJSON((k, n) => `v${n}`)
            assert.deepEqual(await settled(wo.f(r.v)), { v: 'v1' })
            assert.equal(r.n, 1)
        })
    })

    it('對照: 明給undefined、未給、null與toJSON回傳null者皆以null送出而照常執行; 內層消失者依JSON之規則', async function() {
        let got = []
        let f = function(...args) {
            got.push(args)
            return 1
        }
        await withServer({ funcs: { f } }, async function({ wo }) {
            for (let args of [[undefined], [], [null], [{ toJSON: () => null }], [{ a: undefined, b: () => 1 }], [[undefined, () => 1]]]) {
                assert.deepEqual(await settled(wo.f(...args)), { v: 1 })
            }
            assert.deepEqual(got, [[null], [null], [null], [null], [{}], [[null, null]]])
        })
    })

})


describe('api-transfer: 識別碼相符而沒有output亦沒有reject之回覆', function() {

    after(closeClients)

    let odds = [{}, { reject: false }, { reject: 'true' }, { reject: 1 }, { reject: null }, { other: 1 }]

    it('該次呼叫以固定訊息失敗, 其後之呼叫正常; 帶func者為自己之請求, 不處理而仍等待回覆', async function() {
        let b = await startFakeBroker(async function(d, send, topic) {
            if (d.func === 'getFuncs') {
                await send({ _id: d._id, output: { sys: 'sys', funcs: ['f'] } })
            }
            else if (d.input === null) {
                await send({ _id: d._id, func: 'f' })
                await send({ _id: d._id, func: '', input: 1 })
                await b.marker(topic) //使用者端確認收到此訊息時, 其前者必已處理完
                await send({ _id: d._id, output: 'good' })
            }
            else {
                await send({ _id: d._id, ...odds[d.input] })
                await send({ _id: d._id, output: 'late' })
            }
        })
        try {
            let { pm, log } = startClient(b.url, 'ok')
            let wo = await withTimeout(pm, 15000, 'funcs')
            for (let i = 0; i < odds.length; i++) {
                assert.deepEqual(await settled(wo.f(i)), { code: REMOTE, message: 'invalid reply' }, JSON.stringify(odds[i]))
            }
            assert.deepEqual(await settled(wo.f()), { v: 'good' })
            assert.equal(log.count('error'), 0)
        }
        finally {
            await closeClients()
            await b.close()
        }
    })

    it('取名單時得此回覆者: opt.error恰一次, 建構之Promise不落定, 連線不中斷', async function() {
        let b = await startFakeBroker((d, send) => send({ _id: d._id }))
        try {
            let { pm, log } = startClient(b.url, 'ok')
            await log.wait('error', 1, 10000)
            let [err] = log.datas('error')
            assert.deepEqual([err.code, err.message], [REMOTE, 'invalid reply'])
            assert.deepEqual(await settled(pm, 50), { state: 'timeout: pending' })
            assert.deepEqual([log.count('error'), log.count('close')], [1, 0])
        }
        finally {
            await closeClients()
            await b.close()
        }
    })

})


describe('api-transfer: 訂閱回覆通道失敗', function() {

    afterEach(closeClients)

    //列: [案名, opt.error所得, 於連線成功時使訂閱失敗之方式]
    let rows = [
        ['訂閱未完成', 'subscribe error: no send', (client) => {
            client.subscribe = (topic, opt, cb) => cb(new Error('MARK'))
        }],
        ['訂閱時已不在連線狀態', 'subscribe error: no connect', (client) => {
            client.connected = false
        }],
    ]
    for (let [name, message, sabotage] of rows) {
        it(`${name}: opt.error恰得一次固定字串(不含原生錯誤之文字), 建構之Promise不落定, 不呼叫opt.close`, async function() {
            let r = await startServerLogged({ authenticate: () => true })
            let orig = MqttClient.prototype.connect
            MqttClient.prototype.connect = function(...args) {
                this.prependOnceListener('connect', () => sabotage(this))
                return orig.apply(this, args)
            }
            try {
                let { pm, log } = startClient(`mqtt://127.0.0.1:${r.port}`, 'ok')
                await log.wait('error', 1, 10000)
                assert.deepEqual(await settled(pm, 50), { state: 'timeout: pending' })
                assert.deepEqual(log.datas('error'), [message])
                assert.deepEqual([log.count('open'), log.count('close')], [1, 0])
            }
            finally {
                MqttClient.prototype.connect = orig
                await closeClients()
                await r.srv.close()
            }
        })
    }

})


describe('api-transfer: getFuncs為保留名稱', function() {

    for (let debug of [undefined, true]) {
        it(`opt.funcs含getFuncs(debug為${debug}): 啟動時提示恰一次, 不列入名單、不交給filterFuncs亦不可由其加入, 該函數不執行, 其餘照常`, async function() {
            let called = 0
            let given = []
            await withServer({
                debug,
                funcs: { getFuncs: () => ++called, f: () => 'ok' },
                filterFuncs: (token, funcs) => {
                    given.push(funcs)
                    return ['getFuncs', ...funcs]
                },
            }, async function({ r, s, ch, wo }) {
                assert.deepEqual(r.logs, [RESERVED])
                assert.deepEqual((await callRaw(s, ch, { token: 'ok', func: 'getFuncs' })).output, { sys: 'sys', funcs: ['f'] })
                assert.deepEqual(Object.keys(wo), ['f'])
                assert.deepEqual(await settled(wo.f()), { v: 'ok' })
                assert.deepEqual(given, [['f'], ['f'], ['f']])
                assert.equal(called, 0)
                assert.equal(r.logs.length, 1)
            })
        })
    }

    it('只有getFuncs者名單為空; 沒有此名稱、其值不是函數、只是含此字樣之名稱者不提示', async function() {
        for (let [funcs, names, logs] of [
            [{ getFuncs: () => 1 }, [], [RESERVED]],
            [{ f: () => 1 }, ['f'], []],
            [{ getFuncs: 5, f: () => 1 }, ['f'], []],
            [{ 'a.getFuncs': () => 1, 'getFuncs.a': () => 1 }, ['a.getFuncs', 'getFuncs.a'], []],
        ]) {
            let r = await startServerLogged({ funcs, authenticate: () => true })
            try {
                let { s, ch } = await openChannel(r)
                assert.deepEqual((await callRaw(s, ch, { token: 'ok', func: 'getFuncs' })).output.funcs, names)
                assert.deepEqual(r.logs, logs)
                s.end()
            }
            finally {
                await r.srv.close()
            }
        }
    })

    it('未給funLog者以console.warn輸出同一提示恰一次', async function() {
        await withConsole(async function(got) {
            let [port, portWeb] = await getFreePorts(2)
            let srv = await new WComorMqttServer({ port, portWeb, authenticate: () => true, funcs: { getFuncs: () => 1 } })
            await srv.close()
            assert.deepEqual(got.warns, [[RESERVED.msg, RESERVED.info]])
        })
    })

    it('選項無效而拒絕者不提示', async function() {
        let logs = []
        await expectRejects(() => new WComorMqttServer({ port: 'x', authenticate: () => true, funcs: { getFuncs: () => 1 }, funLog: (...args) => logs.push(args) }), 'invalid opt.port: must be an integer from 0 to 65535')
        assert.deepEqual(logs, [])
    })

})


describe('api-transfer: opt.funcs讀不到者拒絕', function() {

    let boom = () => {
        throw new Error('MARK')
    }
    let revoked = Proxy.revocable({}, {})
    revoked.revoke()
    let rows = [
        ['為已撤銷之Proxy', () => ({ funcs: revoked.proxy })],
        ['為取原型即拋錯之Proxy', () => ({ funcs: new Proxy({}, { getPrototypeOf: boom }) })],
        ['之存取器拋錯', () => Object.defineProperty({}, 'funcs', { enumerable: true, get: boom })],
        ['為列舉即拋錯之Proxy', () => ({ funcs: new Proxy({}, { ownKeys: boom }) })],
    ]
    for (let [name, getOpt] of rows) {
        it(`opt.funcs${name}: 以固定訊息reject, 不輸出任何提示, 兩個port未被占用`, async function() {
            let logs = []
            let [port, portWeb] = await getFreePorts(2)
            await expectRejects(() => new WComorMqttServer(Object.assign(getOpt(), { port, portWeb, host: '127.0.0.1', funLog: (...args) => logs.push(args) })), 'invalid opt.funcs: must be a readable object')
            assert.deepEqual(logs, [])
            let srv = await new WComorMqttServer({ port, portWeb, host: '127.0.0.1', authenticate: () => true })
            await srv.close()
        })
    }

    it('對照: 讀得到而不是一般物件者視為未給而啟動, debug為true時警告一次; 可讀之Proxy照用', async function() {
        let f = () => 'ok'
        for (let [funcs, names, msgs] of [
            [new Proxy([f], {}), [], [`[${TAG}] invalid opt.funcs: must be a plain object, using default none`]],
            [true, [], [`[${TAG}] invalid opt.funcs: must be a plain object, using default none`]],
            [new Proxy({ f }, {}), ['f'], []],
        ]) {
            getOptReader.resetWarned()
            let r = await startServerLogged({ funcs, debug: true, authenticate: () => true })
            try {
                let { s, ch } = await openChannel(r)
                assert.deepEqual((await callRaw(s, ch, { token: 'ok', func: 'getFuncs' })).output.funcs, names)
                assert.deepEqual(r.logs.map((v) => v.msg), msgs)
                s.end()
            }
            finally {
                await r.srv.close()
            }
        }
    })

    it('啟動後成員改為非函數者: 該函數以找不到函數失敗而不影響其他, 改回後可再呼叫; 名單維持啟動時所定', async function() {
        let funcs = { f: () => 'F', g: () => 'G' }
        await withServer({ funcs }, async function({ r, s, ch, wo }) {
            for (let v of [5, undefined, null, { a: 1 }, 'f']) {
                funcs.f = v
                assert.deepEqual(await settled(wo.f()), { code: REMOTE, message: 'can not find function' }, String(v))
                assert.deepEqual(await settled(wo.g()), { v: 'G' })
            }
            delete funcs.f
            assert.deepEqual(await settled(wo.f()), { code: REMOTE, message: 'can not find function' })
            assert.deepEqual((await callRaw(s, ch, { token: 'ok', func: 'getFuncs' })).output.funcs, ['f', 'g'])
            funcs.f = () => 'F2'
            assert.deepEqual(await settled(wo.f()), { v: 'F2' })
            assert.deepEqual(r.logs, [])
        })
    })

})


describe('api-transfer: filterFuncs之結果為陣列者, 只取其元素, 不呼叫該陣列自身之方法', function() {

    class Mine extends Array {
        filter() {
            return ['f', 'g']
        }
    }
    let rows = [
        ['沒有filter方法', () => Object.assign(['f'], { filter: undefined })],
        ['原型為null', () => Object.setPrototypeOf(['f'], null)],
        ['filter方法被改寫', () => Object.assign(['f'], { filter: () => ['f', 'g'] })],
        ['子類別改寫filter方法', () => Mine.from(['f'])],
        ['含名單以外之其他元素與空位', () => ['ghost', 1, null, undefined, {}, , 'f']], // eslint-disable-line no-sparse-arrays
    ]
    for (let [name, filterFuncs] of rows) {
        it(`${name}: 名單恰為其中可用者, 未列者不可呼叫, 不留紀錄`, async function() {
            let called = 0
            let r = await startServerLogged({ authenticate: () => true, filterFuncs, funcs: { f: () => 'ok', g: () => ++called } })
            try {
                let { s, ch } = await openChannel(r)
                assert.deepEqual((await callRaw(s, ch, { token: 'ok', func: 'getFuncs' })).output, { sys: 'sys', funcs: ['f'] })
                assert.equal((await callRaw(s, ch, { token: 'ok', func: 'f' })).output, 'ok')
                assert.deepEqual((await callRaw(s, ch, { token: 'ok', func: 'g' })).output, { err: 'can not find function' })
                await flush()
                assert.deepEqual([called, r.logs], [0, []])
                s.end()
            }
            finally {
                await r.srv.close()
            }
        })
    }

})
