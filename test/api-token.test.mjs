import assert from 'assert'
import { MqttClient } from 'mqtt'
import WComorMqttClient from '../src/WComorMqttClient.mjs'
import { startServerFree, createEventLog, withTimeout } from './tools/helper.mjs'


//spec(src/WComorMqttClient.mjs jsdoc; sgud/rule/rulebook_client.md R17):
//  opt.token未給(undefined、null)取預設'*', 合法之非空字串原樣使用; 給了而無效以固定訊息reject建構之Promise, 不建立連線、不起計時器、不讀其餘之鍵
//  opt給了而非一般物件以'invalid opt: must be a readable object' reject; opt為undefined、null各鍵取預設
//  opt.url內之使用者名稱與密碼一律不用, 連線與每則請求之驗證皆只收到opt.token
//  UTF-8編碼逾65535位元組之token超過MQTT之欄位上限: opt.error回報一次, 不重連, 建構之Promise以W_COMOR_DISCONNECTED失敗(R36)


const MSG_TOKEN = 'invalid opt.token: must be a non-empty well-formed string'
const MSG_OPT = 'invalid opt: must be a readable object'
const MSG_OVERLONG = 'Connect refused: username must not exceed 65535 bytes'


let r = null
let connects = [] //mqtt之connect()呼叫(含mqtt自行重連), 每筆{ self, username, port }
let origConnect = null
let made = [] //本檔建立之使用者端, after統一關閉(失敗案例不殘留重連計時器)


//create, 建立使用者端並記錄其落定狀態
function create(opt) {
    let pm = new WComorMqttClient(opt)
    made.push(pm)
    let st = { state: 'pending', value: undefined }
    pm.then(function(v) {
        st.state = 'resolved'
        st.value = v
    }, function(e) {
        st.state = 'rejected'
        st.value = e
    })
    return { pm, st }
}


//tokensSince, authenticate於from之後收到之token清單
function tokensSince(from) {
    return r.log.datas('token').slice(from)
}


describe('api-token: 使用者端opt.token之檢查與長度界線', function() {

    before(async function() {
        r = await startServerFree({})
        origConnect = MqttClient.prototype.connect
        MqttClient.prototype.connect = function(...args) {
            connects.push({ self: this, username: this.options.username, port: Number(this.options.port) })
            //預設網址之8080改指向本案之伺服器(本機不佔用固定port)
            if (Number(this.options.port) === 8080) {
                this.options.port = r.port
            }
            return origConnect.apply(this, args)
        }
    })

    after(async function() {
        await Promise.all(made.map(function(pm) {
            return pm.close()
        }))
        MqttClient.prototype.connect = origConnect
        await r.srv.close()
    })

    function url() {
        return `mqtt://localhost:${r.port}`
    }

    //resolveAdd, 建構之Promise resolve且函數可呼叫, 回傳authenticate於本案收到之token清單
    async function resolveAdd(opt) {
        let from = r.log.datas('token').length
        let { pm } = create(opt)
        let wo = await withTimeout(pm, 15000, 'client funcs')
        assert.strictEqual(await withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, 'add'), 3)
        await pm.close()
        return tokensSince(from)
    }

    it('opt.token未給、undefined、null: 取預設*', async function() {
        for (let opt of [{ url: url() }, { url: url(), token: undefined }, { url: url(), token: null }]) {
            let got = await resolveAdd(opt)
            assert.ok(got.length > 0 && got.every((t) => t === '*'), JSON.stringify(got))
        }
    })

    it('opt為undefined、null: 各鍵取預設(url為mqtt://localhost:8080, token為*)', async function() {
        for (let opt of [undefined, null]) {
            let n = connects.length
            let got = await resolveAdd(opt)
            assert.strictEqual(connects[n].port, 8080)
            assert.ok(got.length > 0 && got.every((t) => t === '*'), JSON.stringify(got))
        }
    })

    it('合法之非空字串(中文、空白、表情符號、"0"、"null"、含NUL字元者等): 原樣使用', async function() {
        for (let token of ['使用者-甲', ' a b ', '😀-token', '0', 'null', 'a\u0000b', 't'.repeat(1000)]) {
            let got = await resolveAdd({ url: url(), token })
            assert.ok(got.length > 0 && got.every((t) => t === token), `${token.slice(0, 20)} -> ${JSON.stringify(got).slice(0, 60)}`)
        }
    })

    it('opt.url含使用者名稱與密碼者(兩個port): 一律不用, 連線與每則請求之驗證皆只收到opt.token', async function() {
        for (let auth of ['u1:p1@', 'u1@', ':p1@', 'token-of-admin:x@']) {
            for (let base of [`mqtt://${auth}localhost:${r.port}`, `ws://${auth}localhost:${r.portWeb}`]) {
                for (let [given, expect] of [['tok', 'tok'], [undefined, '*']]) {
                    let n = connects.length
                    let got = await resolveAdd({ url: base, token: given })
                    let hint = `${base} ${given} -> ${JSON.stringify(got)}`
                    assert.ok(got.length >= 3 && got.every((t) => t === expect), hint) //連線、取得清單、呼叫各一次
                    assert.strictEqual(connects[n].username, expect, hint)
                    assert.strictEqual(connects[n].self.options.password, undefined, hint)
                }
            }
        }
    })

    //rejectsAt, 建構應即時以固定訊息reject: 不建立連線、不起計時器、不讀其餘之鍵, 回傳之Promise之close仍可呼叫
    async function rejects(optOf, message, label) {
        let reads = []
        let opt = optOf(function(o, keysRead) {
            for (let k of keysRead) {
                Object.defineProperty(o, k, {
                    enumerable: true,
                    get: function() {
                        reads.push(k)
                        return k === 'url' ? url() : function() {}
                    },
                })
            }
            return o
        })
        let n = connects.length
        let timers = 0
        let origSetTimeout = globalThis.setTimeout
        let pm = null
        globalThis.setTimeout = function(...args) {
            timers++
            return origSetTimeout.apply(this, args)
        }
        try {
            pm = create(opt).pm
        }
        finally {
            globalThis.setTimeout = origSetTimeout
        }
        await assert.rejects(withTimeout(pm, 10000, label), function(e) {
            assert.ok(e instanceof Error, label)
            assert.strictEqual(e.message, message, label)
            return true
        })
        assert.strictEqual(connects.length, n, `${label}: must not connect`)
        assert.strictEqual(timers, 0, `${label}: must not start timers`)
        assert.deepStrictEqual(reads, [], `${label}: must not read other keys`)
        await withTimeout(pm.close(), 2000, `${label}: close`)
    }

    it('opt.token給了而無效(空字串、數字、布林、物件、陣列、函數、Symbol、孤立代理碼元、讀取拋錯之存取器): 以固定訊息reject(不含傳入之值), 不建立連線、不起計時器、不讀其餘之鍵', async function() {
        let values = [
            ['空字串', ''],
            ['數字', 123],
            ['零', 0],
            ['NaN', NaN],
            ['true', true],
            ['false', false],
            ['物件', {}],
            ['陣列', ['a']],
            ['函數', function() {}],
            ['Symbol', Symbol('s')],
            ['boxed字串', Object('boxed')],
            ['孤立高代理', 'SECRET-TOKEN\uD800'],
            ['孤立低代理', '\uDC00SECRET-TOKEN'],
        ]
        for (let [label, token] of values) {
            await rejects(function(withReads) {
                return withReads({ token }, ['url', 'open', 'close', 'error', 'reconn'])
            }, MSG_TOKEN, label)
        }
        await rejects(function(withReads) {
            let o = {}
            Object.defineProperty(o, 'token', {
                enumerable: true,
                get: function() {
                    throw new Error('GETTER-SECRET-TEXT')
                },
            })
            return withReads(o, ['url', 'open', 'close', 'error', 'reconn'])
        }, MSG_TOKEN, '讀取拋錯之存取器')
    })

    it('opt給了而非一般物件(陣列、數字、字串、布林、Map、類別實例、函數、已撤銷之Proxy): 以固定訊息reject, 不建立連線、不起計時器', async function() {
        let revoked = Proxy.revocable({}, {})
        revoked.revoke()
        class Opt {}
        for (let [label, opt] of [['陣列', []], ['數字', 5], ['字串', 'str'], ['布林', true], ['Map', new Map()], ['類別實例', new Opt()], ['函數', function() {}], ['已撤銷之Proxy', revoked.proxy]]) {
            await rejects(function() {
                return opt
            }, MSG_OPT, label)
        }
    })

    it('token恰為65535位元組(ASCII與多位元組): 照常連線且傳到authenticate, mqtt之重連設定不變', async function() {
        for (let token of ['a'.repeat(65535), '中'.repeat(21845)]) {
            assert.strictEqual(Buffer.byteLength(token), 65535)
            let n = connects.length
            let got = await resolveAdd({ url: url(), token })
            assert.ok(got.length > 0 && got.every((t) => t === token), `${token.length} chars`)
            assert.strictEqual(connects[n].self.options.reconnectPeriod, 1000)
        }
    })

    it('token逾65535位元組(含字數未逾而位元組逾者): opt.error回報一次, 不重連, 建構之Promise以W_COMOR_DISCONNECTED失敗, close可結束', async function() {
        let tokens = ['a'.repeat(65536), '中'.repeat(21846), '😀'.repeat(16384)]
        let from = r.log.datas('token').length
        let cs = tokens.map(function(token) {
            assert.ok(Buffer.byteLength(token) > 65535)
            let log = createEventLog()
            let n = connects.length
            let c = create({
                url: url(),
                token,
                open: () => log.push('open'),
                close: () => log.push('close'),
                error: (e) => log.push('error', e),
                reconn: () => log.push('reconn'),
            })
            return { ...c, log, token, self: connects[n].self }
        })
        await Promise.all(cs.map((c) => c.log.wait('error', 1, 10000)))

        //mqtt之重連間隔預設1000ms, 觀察2500ms(至少兩期)內不得有任何再次嘗試(否定式之斷言需時間窗)
        await new Promise((resolve) => setTimeout(resolve, 2500))
        for (let c of cs) {
            assert.strictEqual(c.log.count('error'), 1)
            assert.strictEqual(c.log.datas('error')[0].message, MSG_OVERLONG)
            assert.strictEqual(c.log.count('open') + c.log.count('close') + c.log.count('reconn'), 0)
            assert.strictEqual(connects.filter((v) => v.username === c.token).length, 1, 'no further connect attempts')
            assert.strictEqual(c.self.options.reconnectPeriod, 0)
            assert.ok(!c.self.reconnectTimer)
            assert.deepStrictEqual([c.st.state, c.st.value.code], ['rejected', 'W_COMOR_DISCONNECTED'])
            assert.ok(!c.st.value.message.includes(c.token.slice(0, 2)), 'message must not hold the token')
            await withTimeout(c.pm.close(), 5000, 'close overlong')
        }
        assert.strictEqual(r.log.datas('token').length, from, 'overlong token must never reach authenticate')
    })

    it('token逾65535位元組且未給任何回呼: 行程不中斷, 建構之Promise以W_COMOR_DISCONNECTED失敗, close可結束', async function() {
        let c = create({ url: url(), token: 'b'.repeat(70000) })
        await assert.rejects(withTimeout(c.pm, 10000, 'settle'), { code: 'W_COMOR_DISCONNECTED' })
        await withTimeout(c.pm.close(), 5000, 'close')
    })

})
