import assert from 'assert/strict'
import { startServerLogged } from './tools/kit.mjs'
import { openChannel, callRaw, encPublish } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc; sgud/rule/rulebook_access.md R11、R16):
//  非物件者與無法解析之訊息不處理亦不回覆, 其餘每則請求皆有回覆
//  回覆只含_id、output與reject, 不含請求之token、func、input與其他鍵; 函數正常完成者無reject, 其餘情形reject一律為true
//  回覆無法序列化者改回固定訊息, 連_id亦無法序列化者不帶_id而仍回覆


//deep, 巢狀過深而JSON.stringify會拋錯之JSON文字: 帶名為toJSON之鍵使Node 26走遞迴之序列化(純陣列者走非遞迴之快速路徑, 不拋錯), 以前提斷言確認
const DEEP = `{"toJSON":1,"a":${'['.repeat(5000)}${']'.repeat(5000)}}`


describe('api-reply: 請求之解析與回覆之內容', function() {

    let r = null
    let calls = []

    before(async function() {
        r = await startServerLogged({
            authenticate: (token) => token === 'ok',
            filterFuncs: function(token, funcs) {
                return calls.includes('no-list') ? null : funcs
            },
            funcs: {
                'fine': function(input) {
                    calls.push('fine')
                    return 'FINE'
                },
                'undef': function() {},
                'boom': function() {
                    return Promise.reject(new Error('boom'))
                },
                'big': function() {
                    return 10n
                },
                'omit': function() {
                    return function() {}
                },
            },
        })
    })

    after(async function() {
        await r.srv.close()
    })

    beforeEach(function() {
        calls = []
        r.logs.length = 0
    })

    //repliesOf, 送出一則原文後以同一連線之正常請求為閘門, 回傳其間收到之回覆(同一連線依序處理, 閘門之回覆到達時其前之請求必已處理完)
    //自己發布之請求亦會送回, 以頂層有無output鍵分辨
    async function repliesOf(raw) {
        let { s, ch } = await openChannel(r)
        s.send(encPublish(ch, raw))
        let gate = await callRaw(s, ch, { token: 'ok', func: 'undef' })
        assert.deepEqual(gate, { _id: gate._id, output: null })
        let reps = []
        for (let p of s.packets) {
            if (p.type !== 'publish') {
                continue
            }
            let d = null
            try {
                d = JSON.parse(p.payload)
            }
            catch (err) {
                continue
            }
            if (d !== null && typeof d === 'object' && Object.hasOwn(d, 'output') && d._id !== gate._id) {
                reps.push(d)
            }
        }
        s.end()
        return reps
    }

    it('T9 前提: 所用之巢狀內容可解析而無法再序列化', function() {
        assert.throws(() => JSON.stringify(JSON.parse(DEEP)), RangeError)
    })

    it('T9 _id無法再序列化: 五種路徑皆恰有一則不帶_id之固定回覆', async function() {
        for (let rest of [
            '"token":"ok","func":"fine"',
            '"token":"ok","func":"boom"',
            '"token":"ok","func":"nope"',
            '"token":"ok","func":"getFuncs"',
            '"token":"bad","func":"fine"',
        ]) {
            assert.deepEqual(await repliesOf(`{"_id":${DEEP},${rest}}`), [{ output: { err: 'can not serialize output' }, reject: true }], rest)
        }
    })

    it('T9 token、func、clientId、多餘鍵、input無法再序列化: 不影響回覆(回覆不含該等欄位), 各為驗證不通過、找不到函數與函數之正常結果', async function() {
        let table = [
            [`"token":${DEEP},"func":"fine"`, { _id: 'd1', output: { err: 'can not authenticate token' }, reject: true }],
            [`"token":"ok","func":${DEEP}`, { _id: 'd1', output: { err: 'can not find function' }, reject: true }],
            [`"token":"ok","func":"fine","clientId":${DEEP}`, { _id: 'd1', output: 'FINE' }],
            [`"token":"ok","func":"fine","extra":${DEEP}`, { _id: 'd1', output: 'FINE' }],
            [`"token":"ok","func":"fine","input":${DEEP}`, { _id: 'd1', output: 'FINE' }],
        ]
        for (let [rest, expected] of table) {
            assert.deepEqual(await repliesOf(`{"_id":"d1",${rest}}`), [expected], rest.slice(0, 40))
        }
    })

    it('T9 非JSON、截斷之JSON、二進位、空字串與非物件之JSON: 不回覆, 不呼叫函數', async function() {
        let table = [
            'not json',
            '{"_id":"d2","token":"ok","func":"fine"',
            Buffer.from([0x00, 0xff, 0xfe, 0x80]),
            '',
            'null',
            '5',
            '"str"',
            '[{"_id":"d2","token":"ok","func":"fine"}]',
        ]
        for (let raw of table) {
            assert.deepEqual(await repliesOf(raw), [], String(raw))
        }
        assert.deepEqual(calls, [])

        //空物件為可解析之請求: 有回覆(token為空, 驗證不通過)
        assert.deepEqual(await repliesOf('{}'), [{ output: { err: 'can not authenticate token' }, reject: true }])
    })

    it('T10 回覆之鍵: 成功者恰為_id與output, 失敗者恰為_id、output與reject(恰為true); 請求未帶_id者回覆亦無_id; 整則回覆不含請求之token、func、input與其他鍵之值', async function() {
        //req, 各欄位置入可辨識之文字(token與func須為有效值者除外)
        function req(o) {
            return { input: { v: 'IN-SENTINEL' }, extra: 'EX-SENTINEL', clientId: 'CL-SENTINEL', reject: true, ...o }
        }
        let table = [
            ['getFuncs', { token: 'ok', func: 'getFuncs' }, { sys: 'sys', funcs: ['fine', 'undef', 'boom', 'big', 'omit'] }, false],
            ['一般值', { token: 'ok', func: 'fine' }, 'FINE', false],
            ['undefined', { token: 'ok', func: 'undef' }, null, false],
            ['函數拒絕', { token: 'ok', func: 'boom' }, { err: 'boom', name: 'Error' }, true],
            ['無法序列化', { token: 'ok', func: 'big' }, { err: 'can not serialize output' }, true],
            ['被省略', { token: 'ok', func: 'omit' }, { err: 'can not serialize output' }, true],
            ['找不到函數', { token: 'ok', func: 'FN-SENTINEL' }, { err: 'can not find function' }, true],
            ['驗證不通過', { token: 'TK-SENTINEL', func: 'fine' }, { err: 'can not authenticate token' }, true],
            ['名單失敗', { token: 'ok', func: 'fine' }, { err: 'can not filter functions' }, true],
        ]
        for (let [name, o, output, failed] of table) {
            for (let withId of [true, false]) {
                calls = name === '名單失敗' ? ['no-list'] : []
                let raw = JSON.stringify(req(withId ? { _id: 'k1', ...o } : o))

                //名單失敗者其閘門亦失敗, 故改以callRaw直接取回覆; 其餘以閘門核對恰有一則
                let reps = []
                if (name === '名單失敗') {
                    let { s, ch } = await openChannel(r)
                    s.send(encPublish(ch, raw))
                    let p = await s.waitFor((v) => v.type === 'publish' && v.payload.includes('"output"'))
                    reps.push(JSON.parse(p.payload))
                    s.end()
                }
                else {
                    reps = await repliesOf(raw)
                }
                assert.equal(reps.length, 1, name)
                assert.deepEqual(reps[0], { ...(withId ? { _id: 'k1' } : {}), output, ...(failed ? { reject: true } : {}) }, `${name} withId=${withId}`)
                assert.ok(!JSON.stringify(reps[0]).includes('SENTINEL'), name)
            }
        }
    })

})
