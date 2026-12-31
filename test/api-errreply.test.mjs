import assert from 'assert'
import vm from 'vm'
import { startServerFree, startClient, closeClients, withTimeout } from './tools/helper.mjs'
import { openChannel, callRaw } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc; sgud/rule/rulebook_access.md R11):
//  函數reject或拋錯之值以wsemi cvErr轉為{ err, name, code }與reject旗標回覆: err恆為非空字串, name與code只在該值為錯誤時才可能有(code只收有限數字與非空字串),
//  憑證樣式與名稱為password等之鍵值先遮蔽, 函數與類別回'[Function]'(不傳原始碼), 不含stack與cause
//  使用者端之呼叫以W_COMOR_REMOTE_ERROR reject, message為err, remoteName與remoteCode為name與code(有才有)


//FORBIDDEN, 連線上實際送出之回覆原始文字不得出現者: 憑證原文, 函數原始碼之標記, 自訂stack之標記, 真stack所含之本檔檔名
const FORBIDDEN = ['pa55word', 'SRC-TEXT', 'STACK-TEXT', 'api-errreply.test']


let err = (msg, props = {}) => {
    let e = new Error(msg)
    for (let k of Object.keys(props)) {
        Object.defineProperty(e, k, { value: props[k], configurable: true, writable: true, enumerable: true })
    }
    return e
}

let throwToString = () => ({
    toString: () => {
        throw new Error('GETTER-SECRET-TEXT')
    },
})


//cases: [案名, 產生被拒絕之值, 回覆之output]
let cases = [

    //函數丟出或拒絕函數: 改前整段原始碼送到使用者端
    ['函數', () => function secretSource() {
        return 'SRC-TEXT'
    }, { err: '[Function]' }],
    ['async函數', () => async () => 'SRC-TEXT', { err: '[Function]' }],
    ['類別', () => class SecretClass {
        source() {
            return 'SRC-TEXT'
        }
    }, { err: '[Function]' }],
    ['非錯誤物件之message為函數', () => ({ message: () => 'SRC-TEXT' }), { err: '[Function]' }],
    ['非錯誤物件之cause為函數', () => ({ cause: () => 'SRC-TEXT' }), { err: '{}' }],

    //含憑證之訊息: 已遮, 不變
    ['錯誤訊息含連線字串', () => new Error('connect mongodb://user:pa55word@db.local/x'), { err: 'connect mongodb://***@db.local/x', name: 'Error' }],
    ['字串含連線字串', () => 'connect mongodb://user:pa55word@db.local/x', { err: 'connect mongodb://***@db.local/x' }],
    ['物件之password鍵值', () => ({ password: 'pa55word' }), { err: '{"password":"***"}' }],

    //帶字串message之非錯誤物件: 只有message之文字
    ['物件帶字串message與code', () => ({ message: 'm', code: 'E1' }), { err: 'm' }],
    ['物件帶字串message與stack', () => ({ message: 'm', stack: 'STACK-TEXT' }), { err: 'm' }],

    //錯誤之code為空字串、NaN、Infinity: 不帶code
    ['錯誤code空字串', () => err('c', { code: '' }), { err: 'c', name: 'Error' }],
    ['錯誤code為NaN', () => err('c', { code: NaN }), { err: 'c', name: 'Error' }],
    ['錯誤code為Infinity', () => err('c', { code: Infinity }), { err: 'c', name: 'Error' }],

    //他realm之錯誤: 當成錯誤, 有name
    ['他realm之RangeError', () => vm.runInNewContext('let e = new RangeError("other realm"); e.code = "R1"; e'), { err: 'other realm', name: 'RangeError', code: 'R1' }],

    //其餘: 結果不變
    ['Error', () => new Error('boom'), { err: 'boom', name: 'Error' }],
    ['TypeError帶字串code', () => Object.assign(new TypeError('bad type'), { code: 'T1' }), { err: 'bad type', name: 'TypeError', code: 'T1' }],
    ['錯誤code為0', () => err('c', { code: 0 }), { err: 'c', name: 'Error', code: 0 }],
    ['錯誤code為5', () => err('c', { code: 5 }), { err: 'c', name: 'Error', code: 5 }],
    ['錯誤訊息為空字串', () => new Error(''), { err: 'Error', name: 'Error' }],
    ['AggregateError', () => new AggregateError([new Error('e1')], 'outer'), { err: 'outer', name: 'AggregateError' }],
    ['字串', () => 'string boom', { err: 'string boom' }],
    ['一般物件', () => ({ a: 1 }), { err: '{"a":1}' }],
    ['空物件', () => ({}), { err: '{}' }],
    ['陣列', () => [1, 2], { err: '[1,2]' }],
    ['他realm之一般物件', () => vm.runInNewContext('({ a: 1 })'), { err: '{"a":1}' }],
    ['undefined', () => undefined, { err: 'undefined' }],
    ['null', () => null, { err: 'null' }],
    ['數字0', () => 0, { err: '0' }],
    ['布林', () => false, { err: 'false' }],
    ['BigInt', () => 10n, { err: '10' }],
    ['Symbol', () => Symbol('s'), { err: 'Symbol(s)' }],

    //其餘與原packErr之文字差異(README之行為變更逐項列出)
    ['空字串', () => '', { err: 'unknown error' }],
    ['NaN', () => NaN, { err: 'NaN' }],
    ['Infinity', () => Infinity, { err: 'Infinity' }],
    ['負Infinity', () => -Infinity, { err: '-Infinity' }],
    ['物件message空字串', () => ({ message: '', code: 'E1' }), { err: 'unknown error' }],
    ['物件message非字串', () => ({ message: 123 }), { err: '123' }],
    ['物件message為null', () => ({ message: null }), { err: 'null' }],
    ['物件帶cause無message', () => ({ a: 1, cause: 'why' }), { err: '{"a":1}' }],
    ['物件帶錯誤cause無message', () => ({ a: 1, cause: new Error('inner') }), { err: '{"a":1}' }],
    ['循環物件', () => {
        let o = { a: 1 }
        o.self = o
        return o
    }, { err: '{"a":1,"self":"[Circular]"}' }],
    ['重複參照(非循環)之物件', () => {
        let s = { x: 1 }
        return { p: s, q: s }
    }, { err: '{"p":{"x":1},"q":"[Circular]"}' }],
    ['深度逾6層之物件', () => ({ l1: { l2: { l3: { l4: { l5: { l6: { l7: 1 } } } } } } }), { err: '{"l1":{"l2":{"l3":{"l4":{"l5":{"l6":"[Deep]"}}}}}}' }],
    ['物件內含BigInt', () => ({ n: 10n }), { err: '{"n":"10"}' }],
    ['Date', () => new Date(Date.UTC(2026, 0, 2, 3, 4, 5)), { err: '2026-01-02T03:04:05.000Z' }],
    ['Map', () => new Map([['a', 1]]), { err: '[object Map]' }],
    ['Set', () => new Set([1]), { err: '[object Set]' }],
    ['RegExp', () => /ab/g, { err: '/ab/g' }],
    ['Buffer', () => Buffer.from('hi'), { err: '[Binary 2 bytes]' }],
    ['toJSON回undefined之物件', () => ({ toJSON: () => undefined }), { err: 'unknown error' }],
    ['toJSON回字串之物件', () => ({ toJSON: () => 'from toJSON' }), { err: 'from toJSON' }],
    ['toJSON拋錯之物件', () => ({
        toJSON: () => {
            throw new Error('x')
        },
    }), { err: 'unknown error' }],
    ['只有自訂toString之物件', () => ({ toString: () => 'custom text' }), { err: 'custom text' }],
    ['String物件', () => Object('x'), { err: 'x' }], //Object(字串)即String物件
    ['物件message為物件', () => ({ message: { a: 1 } }), { err: '{"a":1}' }],
    ['錯誤message非字串', () => err('x', { message: 123 }), { err: 'Error', name: 'Error' }],
    ['錯誤message為toString拋錯之物件', () => err('x', { message: throwToString() }), { err: 'Error', name: 'Error' }],
    ['錯誤name非字串', () => err('n', { name: 5 }), { err: 'n' }],
    ['錯誤name為空字串', () => err('n', { name: '' }), { err: 'n' }],
    ['錯誤name為toString拋錯之物件', () => err('x', { name: throwToString() }), { err: 'x' }],
    ['錯誤message與name皆空字串', () => err('', { name: '' }), { err: 'unknown error' }],
]


describe('api-errreply: 函數拒絕或拋錯之值之回覆(cvErr)', function() {

    let r = null
    let wo = null
    let raw = null

    before(async function() {
        let funcs = {}
        cases.forEach(function([, make], i) {
            funcs[`c${i}`] = function() {
                return Promise.reject(make())
            }
        })
        funcs['syncThrow'] = function() {
            throw Object.assign(new TypeError('sync bad'), { code: 'S1' })
        }
        r = await startServerFree({ funcs })
        let c = startClient(`mqtt://localhost:${r.port}`, 'ok')
        wo = await withTimeout(c.pm, 15000, 'client funcs')
        raw = await openChannel(r)
    })

    after(async function() {
        if (raw) {
            raw.s.end()
        }
        await closeClients()
        await r.srv.close()
    })

    //check, 一案: 經原始連線比對連線上之回覆(含原始文字), 另經真實之使用者端比對reject之錯誤
    async function check(func, out) {
        let from = raw.s.packets.length //只查本次呼叫之後到達之封包, 前案之回覆不計
        let rep = await callRaw(raw.s, raw.ch, { token: 'ok', func })
        assert.deepStrictEqual(rep.output, out)
        assert.strictEqual(rep.reject, true)

        let wire = raw.s.packets.slice(from).filter(function(p) {
            return p.type === 'publish'
        }).map(function(p) {
            return p.payload
        }).join('\n')
        for (let t of FORBIDDEN) {
            assert.ok(!wire.includes(t), `reply on wire must not contain ${t}`)
        }

        await assert.rejects(withTimeout(wo[func]({}), 10000, func), function(e) {
            assert.strictEqual(e.code, 'W_COMOR_REMOTE_ERROR')
            assert.strictEqual(e.message, out.err)
            assert.strictEqual(e.remoteName, out.name)
            assert.strictEqual(e.remoteCode, out.code)
            return true
        })
    }

    cases.forEach(function([title, , out], i) {
        it(`拒絕之值為${title}: 回覆為${JSON.stringify(out)}`, async function() {
            await check(`c${i}`, out)
        })
    })

    it('函數同步拋錯: 同拒絕之處理', async function() {
        await check('syncThrow', { err: 'sync bad', name: 'TypeError', code: 'S1' })
    })

})
