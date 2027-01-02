import assert from 'assert/strict'
import { closeClients, startClient, waitUntil, withTimeout } from './tools/helper.mjs'
import { resetWarned, startServerLogged, TAG } from './tools/kit.mjs'
import { openChannel, callRaw, encPublish } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc之opt.maxNodes; sgud/rule/rulebook_server.md R46; 四個w-comor-*套件同一契約):
//  使用者端送來之單則請求之元素數(訊息文字中字串以外之「{」「[」「,」之個數)至多opt.maxNodes個, 恰等於者照收; 預設5000000, 未給或給了而無效者取預設而不取不限
//  超過者不解析、不執行函數, 以固定訊息'too many elements in message'回覆該次呼叫, 連線不中斷, 不影響其他呼叫, 伺服端留一筆不含內容之診斷
//  無從得知是哪一次呼叫者同無法解析之訊息: 不回覆, 連線不中斷, 診斷照留; 伺服端自己之回覆不受此限
//port皆由listen(0)取得


const MSG = 'too many elements in message'
const LOG = {
    n: 3,
    msg: `[${TAG}] execFunction (${MSG}) failed`,
    info: { fn: TAG, reason: 'execFunction', errType: 'Error' },
    reason: 'execFunction',
    err: { name: 'Error', message: MSG, code: undefined },
}


//zeros, n個0之陣列之文字, 元素數為n
function zeros(n) {
    return `[${'0,'.repeat(n - 1)}0]`
}


describe('api-nodes', function() {

    this.timeout(120000)

    let ends = []
    afterEach(async function() {
        await closeClients()
        for (let fn of ends.splice(0).reverse()) {
            await fn()
        }
    })

    async function server(opt) {
        let ran = []
        let r = await startServerLogged({
            funcs: {
                size: function(v) {
                    ran.push(v.length)
                    return v.length
                },
                list: (n) => new Array(n).fill(0),
            },
            ...opt,
        })
        ends.push(() => r.srv.close())
        return { ...r, ran }
    }

    for (let ws of [false, true]) {
        it(`T-NOD-01 [${ws ? 'ws' : 'tcp'}] 界線: 恰等於上限者照收, 多1個即以固定訊息reject而函數不執行; 連線不中斷, 同時之其他呼叫照常, 診斷一筆而不含內容`, async function() {
            let r = await server({ maxNodes: 10 })
            let c = startClient(ws ? `ws://127.0.0.1:${r.portWeb}` : `mqtt://127.0.0.1:${r.port}`, 'tk')
            let wo = await withTimeout(c.pm, 10000, 'functions')

            //{"token":…,"_id":…,"func":…,"input":[…]}之元素數為4加陣列之元素數
            let st = (pm) => withTimeout(pm, 10000, 'call').then((v) => v, (err) => [err.code, err.message])
            assert.deepEqual(await Promise.all([
                st(wo.size([1, 2, 3, 4, 5, 6])),
                st(wo.size([1, 2, 3, 4, 5, 6, 7])),
                st(wo.size('{[,{[,{[,{[,')),
            ]), [6, ['W_COMOR_REMOTE_ERROR', MSG], 12])
            assert.deepEqual(r.ran.sort(), [12, 6])
            assert.deepEqual(r.logs, [LOG])
            assert.equal(await st(wo.size([1])), 1)
            assert.deepEqual([c.log.count('open'), c.log.count('close'), c.log.count('error')], [1, 0, 0])
        })
    }

    it('T-NOD-02 伺服端自己之回覆不受此限: 結果之元素數逾上限者照常送達, 不留診斷', async function() {
        let r = await server({ maxNodes: 10 })
        let c = startClient(`mqtt://127.0.0.1:${r.port}`, 'tk')
        let wo = await withTimeout(c.pm, 10000, 'functions')
        assert.equal((await withTimeout(wo.list(1000), 10000, 'call')).length, 1000)
        assert.deepEqual(r.logs, [])
    })

    it('T-NOD-03 token與函數名稱含input前之字樣者, 仍回覆該次呼叫; 無從得知是哪一次呼叫者不回覆, 連線不中斷, 診斷照留', async function() {
        let r = await server({ maxNodes: 10 })
        let { s, ch } = await openChannel(r)
        let many = JSON.parse(zeros(20))
        for (let [token, func] of [['ok', 'size'], ['a","input":1', 'b,"input":2']]) {
            let rep = await callRaw(s, ch, { token, func, input: many })
            assert.deepEqual({ ...rep, _id: '' }, { _id: '', output: { err: MSG }, reject: true })
        }
        assert.deepEqual(r.logs.splice(0), [LOG, LOG])

        for (let text of [
            zeros(20), //非物件
            JSON.stringify({ input: many, _id: 'late' }), //_id於input之後
            JSON.stringify({ token: 'ok', func: 'size', input: many }), //無_id
            JSON.stringify({ _id: 1, input: many }), //_id非字串
            JSON.stringify({ _id: 'x', list: many }), //無input
            `{"_id":"x",${'['.repeat(20)},"input":1}`, //input以外之部分已逾上限
        ]) {
            let n = s.packets.length
            s.send(encPublish(ch, text))
            await waitUntil(() => r.logs.length === 1, text.slice(0, 30), 10000)
            assert.deepEqual(r.logs.splice(0), [LOG], text.slice(0, 30))

            //其後之呼叫已得回覆, 故其前之回覆(若有)必已送達
            assert.equal((await callRaw(s, ch, { token: 'ok', func: 'size', input: [1] })).output, 1)
            assert.deepEqual(s.packets.slice(n).filter((p) => p.type === 'publish' && p.payload.includes(MSG)), [], text.slice(0, 30))
        }

        //未逾上限者不受影響: 內容恰為下層計數失敗之文字, 或無法解析者, 皆不處理且不留診斷
        for (let text of [JSON.stringify('invalid v: must not have more than opt.maxNodes elements'), '{bad']) {
            s.send(encPublish(ch, text))
        }
        assert.equal((await callRaw(s, ch, { token: 'ok', func: 'size', input: [1] })).output, 1)
        assert.deepEqual(r.logs, [])
        s.end()
    })

    it('T-NOD-04 未給與無效值(null、0、負數、小數、非數字)取預設5000000: 恰等於者照收, 多1個即拒絕; 字串型整數依所給; 下限1與2亦依所給, 仍回覆該次呼叫', async function() {
        let text = (id, n) => `{"token":"ok","_id":"${id}","func":"size","input":${zeros(n - 4)}}`
        let ask = async function(c, id, n) {
            let pm = c.s.waitFor((p) => p.type === 'publish' && p.payload.startsWith(`{"_id":"${id}"`), 60000)
            c.s.send(encPublish(c.ch, text(id, n)))
            let p = await pm
            return p === null ? 'closed' : JSON.parse(p.payload).output
        }
        for (let maxNodes of [undefined, null, 0, -1, 1.5, 'abc', '', NaN, Infinity, true, [], {}]) {
            let r = await server({ maxNodes })
            let c = await openChannel(r)
            assert.deepEqual(await ask(c, 'over', 5000001), { err: MSG }, String(maxNodes))
            if (maxNodes === undefined || maxNodes === 0) {
                assert.equal(await ask(c, 'full', 5000000), 4999996)
            }
            c.s.end()
        }
        let r = await server({ maxNodes: '20' })
        let c = await openChannel(r)
        assert.equal(await ask(c, 'full', 20), 16)
        assert.deepEqual(await ask(c, 'over', 21), { err: MSG })
        c.s.end()

        //input以外之部分({ token, _id, func })本身即3個元素, 上限小於3者仍須取得_id而回覆
        for (let maxNodes of [1, 2]) {
            let r = await server({ maxNodes })
            let c = await openChannel(r)
            assert.deepEqual(await ask(c, 'one', 5), { err: MSG }, String(maxNodes))
            assert.deepEqual(r.ran, [], String(maxNodes))
            c.s.end()
        }
    })

    it('T-NOD-05 無效值於opt.debug為true時警告一次: 固定詞彙、不含傳入之值', async function() {
        let r = await server({ debug: true, maxNodes: 'SECRET' })
        assert.deepEqual(r.logs.map((v) => v.msg), [`[${TAG}] invalid opt.maxNodes: must be a positive integer, using default 5000000`])
        resetWarned()
    })

})
