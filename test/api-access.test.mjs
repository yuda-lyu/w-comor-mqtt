import assert from 'assert/strict'
import { withTimeout, createEventLog } from './tools/helper.mjs'
import { TAG, startServerLogged, watchUnhandled, withMockTimers, flush } from './tools/kit.mjs'
import { openRaw, connectRaw, openChannel, callRaw, encConnect } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈身份驗證〉〈執行期失敗之回報〉; sgud/rule/rulebook_access.md R06、R11、R15):
//  authenticate之結果(直接回傳或Promise之resolve值)恰為true才通過, 其餘一律不通過, 連線時與每則請求以同一判定; 不通過之連線回CONNACK 5, 不通過之請求回固定訊息並帶reject旗標, 函數不執行
//  逾opt.checkTimeoutMs視為不通過: 連線時不回CONNACK而直接中斷, 請求照不通過回覆; true與false以外者每次各回報一筆, 標籤可分辨三種情形
//  filterFuncs拋錯、reject、逾時或結果非陣列時, 該次呼叫以固定訊息失敗且函數不執行, 原因只於伺服器端回報


//SENTINEL, 置於檢查函數之結果與錯誤內之文字, 不得出現在回覆與回報之第1、2引數
const SENTINEL = 'SENTINEL-TEXT'


//revokedProxy與badCode, 讀取其屬性即拋錯之拒絕值
function revokedProxy() {
    let r = Proxy.revocable({}, {})
    r.revoke()
    return r.proxy
}
function badCode() {
    return Object.defineProperty({}, 'code', {
        get: function() {
            throw new Error(SENTINEL)
        },
    })
}


//cells, authenticate之結果: [名稱, 產生結果之函數, 是否通過, 回報之標籤(不回報者為null), 第3引數]
const NOT_BOOL = 'authenticate (result is not a boolean) failed'
const NOT_BOOL_ERR = 'invalid authenticate result: must be true or false'
let cells = []
for (let [name, gen] of [
    ['true', () => true],
    ['false', () => false],
    ['undefined', () => undefined],
    ['null', () => null],
    ['0', () => 0],
    ['空字串', () => ''],
    ['1', () => 1],
    ['字串true', () => 'true'],
    ['字串false', () => 'false'],
    ['{}', () => ({})],
    ['{ err }', () => ({ err: SENTINEL })],
    ['[]', () => []],
    ['Object(true)', () => Object(true)],
]) {
    let label = name === 'true' || name === 'false' ? null : NOT_BOOL
    cells.push([`直接回傳${name}`, gen, name === 'true', label, NOT_BOOL_ERR])
    cells.push([`resolve ${name}`, async () => gen(), name === 'true', label, NOT_BOOL_ERR])
}
cells.push(['同步拋錯', () => {
    throw new Error(`${SENTINEL} password=hunter2pw`)
}, false, 'authenticate failed', `${SENTINEL} password=***`])
cells.push(['reject錯誤', () => Promise.reject(new Error(`${SENTINEL} password=hunter2pw`)), false, 'authenticate failed', `${SENTINEL} password=***`])
cells.push(['reject undefined', () => Promise.reject(undefined), false, 'authenticate failed'])
cells.push(['reject已撤銷之Proxy', () => Promise.reject(revokedProxy()), false, 'authenticate failed'])
cells.push(['reject code為拋錯存取器之物件', () => Promise.reject(badCode()), false, 'authenticate failed'])
cells.push(['reject { reason: "cancelled" }', () => Promise.reject({ reason: 'cancelled' }), false, 'authenticate failed'])


//assertReport, 核對一筆回報: 標籤與reason, 第2引數只含固定之鍵(errCode只在有給時才有該鍵), 第1、2引數不含錯誤與結果之文字, 任何引數皆不含憑證
function assertReport(rec, reason, label, errMessage, hint, errCode) {
    assert.equal(rec.msg, `[${TAG}] ${label}`, hint)
    assert.equal(rec.n, 3, hint)
    assert.deepEqual(Object.keys(rec.info).sort(), [...(errCode === undefined ? [] : ['errCode']), 'errType', 'fn', 'reason'], hint)
    assert.equal(rec.info.errCode, errCode, hint)
    assert.equal(rec.info.fn, TAG, hint)
    assert.equal(rec.info.reason, reason, hint)
    assert.ok(!JSON.stringify([rec.msg, rec.info]).includes(SENTINEL), hint)
    assert.ok(!JSON.stringify(rec).includes('hunter2pw'), hint)
    if (errMessage !== undefined) {
        assert.equal(rec.err.message, errMessage, hint)
    }
}


describe('api-access: authenticate之結果恰為true才通過', function() {

    let r = null
    let called = 0
    let names = ['getFuncs', 'add', 'group.mul', 'nope', '']

    before(async function() {
        r = await startServerLogged({
            authenticate: function(token) {
                if (token === 'ok') {
                    return true
                }
                return cells[Number(token)][1]()
            },
            funcs: {
                'add': function({ p1, p2 }) {
                    called++
                    return p1 + p2
                },
                'group.mul': function({ p1, p2 }) {
                    called++
                    return p1 * p2
                },
            },
        })
    })

    after(async function() {
        await r.srv.close()
    })

    beforeEach(function() {
        called = 0
        r.logs.length = 0
    })

    it('T1 連線: 32種結果中只有直接回傳true與resolve true得CONNACK 0, 其餘得CONNACK 5; true與false不回報, 其餘每次恰回報一筆', async function() {
        for (let i = 0; i < cells.length; i++) {
            let [name, , pass, label, errMessage] = cells[i]
            r.logs.length = 0
            let { s, ack } = await connectRaw(r, { clientId: `acc-${i}`, username: String(i) })
            assert.equal(ack.returnCode, pass ? 0 : 5, name)
            assert.equal(r.logs.length, label === null ? 0 : 1, name)
            if (label !== null) {
                assertReport(r.logs[0], 'authenticate', label, errMessage, name)
            }
            s.end()
        }
        assert.equal(cells.length, 32)
    })

    it('T1 每則請求: 同一判定, 不通過者回覆恰為{ _id, output: { err: "can not authenticate token" }, reject: true }且函數不執行, 連線不中斷', async function() {
        let { s, ch } = await openChannel(r)
        for (let i = 0; i < cells.length; i++) {
            let [name, , pass, label, errMessage] = cells[i]
            r.logs.length = 0
            called = 0
            let rep = await callRaw(s, ch, { token: String(i), func: 'add', input: { p1: 1, p2: 2 } })
            assert.equal(called, pass ? 1 : 0, name)
            assert.deepEqual(rep, pass ? { _id: rep._id, output: 3 } : { _id: rep._id, output: { err: 'can not authenticate token' }, reject: true }, name)
            assert.equal(r.logs.length, label === null ? 0 : 1, name)
            if (label !== null) {
                assertReport(r.logs[0], 'authenticate', label, errMessage, name)
            }
        }
        assert.equal(s.closed, false)
        s.end()
    })

    it('T1 不通過之token呼叫各名稱(getFuncs、各函數、不存在者、空名稱): 一律為驗證不通過之回覆, 不透露函數是否存在, 函數不執行', async function() {
        let { s, ch } = await openChannel(r)
        for (let func of names) {
            let rep = await callRaw(s, ch, { token: '2', func, input: { p1: 1, p2: 2 } })
            assert.deepEqual(rep.output, { err: 'can not authenticate token' }, func)
            assert.equal(rep.reject, true, func)
        }
        assert.equal(called, 0)

        //對照: 同一連線以通過之token呼叫則執行
        assert.equal((await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
        s.end()
    })

})


describe('api-access: 檢查之時限(opt.checkTimeoutMs)', function() {

    let un = null

    beforeEach(function() {
        un = watchUnhandled()
    })

    afterEach(function() {
        un.stop()
    })

    it('T2 驗證永不完成: 連線不得CONNACK而被中斷, 請求得固定回覆且該連線不中斷, 其後他連線正常; 逾時後才reject者不成為未處理之rejection', async function() {
        let late = []
        let r = await startServerLogged({
            checkTimeoutMs: 100,
            authenticate: function(token) {
                if (token === 'hang') {
                    return new Promise(function(resolve, reject) {
                        late.push(reject)
                    })
                }
                return true
            },
        })
        try {

            //連線
            let s1 = await openRaw(r)
            s1.send(encConnect({ clientId: 'hang-1', username: 'hang' }))
            await withTimeout(s1.closedPm, 10000, 'timed out connection must be closed')
            assert.deepEqual(s1.packets, [])
            assert.equal(r.logs.length, 1)
            assertReport(r.logs[0], 'authenticate', 'authenticate (timeout) failed', 'timeout[100ms]', 'connect', 'TIMEOUT')
            assert.equal(r.logs[0].err.code, 'TIMEOUT')

            //請求
            let { s, ch } = await openChannel(r)
            let rep = await callRaw(s, ch, { token: 'hang', func: 'add', input: { p1: 1, p2: 2 } })
            assert.deepEqual(rep, { _id: rep._id, output: { err: 'can not authenticate token' }, reject: true })
            assert.equal(r.logs.length, 2)
            assertReport(r.logs[1], 'authenticate', 'authenticate (timeout) failed', 'timeout[100ms]', 'request', 'TIMEOUT')

            //同一連線與他連線皆正常
            assert.equal((await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
            let c2 = await openChannel(r, { ws: true })
            assert.equal((await callRaw(c2.s, c2.ch, { token: 'ok', func: 'add', input: { p1: 2, p2: 2 } })).output, 4)

            //逾時後才reject
            assert.equal(late.length, 2)
            late.forEach(function(reject) {
                reject(new Error('late'))
            })
            await flush(3)
            assert.deepEqual(un.list, [])
            assert.equal(r.logs.length, 2, 'a result after the time limit must not be reported again')
            s.end()
            c2.s.end()
        }
        finally {
            await r.srv.close()
        }
    })

    it('T2 於時限內完成者通過; 同步回傳true者於checkTimeoutMs為1時仍通過; authenticate與filterFuncs各別計時(各約時限之六成, 合計逾時限仍通過)', async function() {
        function after(ms, v) {
            return new Promise(function(resolve) {
                setTimeout(function() {
                    resolve(v)
                }, ms)
            })
        }
        let r1 = await startServerLogged({ checkTimeoutMs: 1, authenticate: () => true })
        try {
            let { s, ack, ch } = await openChannel(r1)
            assert.equal(ack.returnCode, 0)
            assert.equal((await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
            assert.deepEqual(r1.logs, [])
            s.end()
        }
        finally {
            await r1.srv.close()
        }

        //計時器依到期先後執行, 先到期之250ms者必先完成, 不受負載影響
        let r2 = await startServerLogged({ checkTimeoutMs: 400, authenticate: () => after(250, true), filterFuncs: (token, funcs) => after(250, funcs) })
        try {
            let { s, ack, ch } = await openChannel(r2)
            assert.equal(ack.returnCode, 0)
            assert.equal((await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
            assert.deepEqual(r2.logs, [])
            s.end()
        }
        finally {
            await r2.srv.close()
        }
    })

    it('T2 使用方自以代碼TIMEOUT拒絕者視同逾時(只影響標籤與連線時之拒絕方式): 連線不得CONNACK而被中斷, 請求仍為固定回覆', async function() {
        let r = await startServerLogged({
            authenticate: function(token) {
                return token === 'own' ? Promise.reject(Object.assign(new Error('own'), { code: 'TIMEOUT' })) : true
            },
        })
        try {
            let s1 = await openRaw(r)
            s1.send(encConnect({ clientId: 'own-1', username: 'own' }))
            await withTimeout(s1.closedPm, 10000, 'closed')
            assert.deepEqual(s1.packets, [])
            let { s, ch } = await openChannel(r)
            assert.deepEqual((await callRaw(s, ch, { token: 'own', func: 'add' })).output, { err: 'can not authenticate token' })
            assert.deepEqual(r.logs.map((v) => v.msg), [`[${TAG}] authenticate (timeout) failed`, `[${TAG}] authenticate (timeout) failed`])
            s.end()
        }
        finally {
            await r.srv.close()
        }
    })

    it('T4 checkTimeoutMs各值: 有效者(1、"500"、2147483647)照用, 未給與無效者取10000, 給了而無效者於debug時警告; 恰於該毫秒數到期', async function() {
        let invalid = [0, -1, 1.5, 2147483648, 'x', Infinity, {}]
        let table = [[1, 1], ['500', 500], [2147483647, 2147483647], [undefined, 10000], [null, 10000]]
        for (let v of invalid) {
            table.push([v, 10000])
        }
        for (let [v, ms] of table) {
            let hint = `checkTimeoutMs=${String(v)}`
            await withMockTimers(async function(tick) {
                let ev = createEventLog()
                let r = await startServerLogged({
                    debug: true,
                    checkTimeoutMs: v,
                    authenticate: function() {
                        ev.push('called')
                        return new Promise(function() {})
                    },
                })
                try {
                    assert.deepEqual(r.logs, invalid.includes(v) ? [{ n: 2, msg: `[${TAG}] invalid opt.checkTimeoutMs: must be an integer from 1 to 2147483647, using default 10000`, info: { fn: TAG, reason: 'invalid', key: 'checkTimeoutMs' }, reason: 'invalid' }] : [], hint)
                    r.logs.length = 0
                    let s = await openRaw(r)
                    s.send(encConnect({ clientId: 'timer-1', username: 'x' }))
                    await ev.wait('called', 1)
                    await flush()

                    //到期前1毫秒仍在等待
                    tick(ms - 1)
                    await flush()
                    assert.deepEqual(r.logs, [], hint)
                    assert.equal(s.closed, false, hint)

                    //到期
                    tick(1)
                    await withTimeout(s.closedPm, 10000, `${hint} closed`)
                    assert.equal(r.logs.length, 1, hint)
                    assert.equal(r.logs[0].err.message, `timeout[${ms}ms]`, hint)
                }
                finally {
                    await r.srv.close()
                }
            })
        }
    })

})


describe('api-access: 取不到該token可用之函數(filterFuncs)', function() {

    it('T6 filterFuncs拋錯、reject、非陣列、永不完成, 各對getFuncs、存在與不存在之函數: 回覆皆為固定訊息並帶reject旗標, 函數不執行, 每次恰回報一筆且標籤可分辨', async function() {
        const NOT_ARR = 'filterFuncs (result is not an array) failed'
        const NOT_ARR_ERR = 'invalid filterFuncs result: must be an array'
        let table = {
            'throw': [() => {
                throw new Error(`${SENTINEL} password=hunter2pw`)
            }, 'filterFuncs failed', `${SENTINEL} password=***`],
            'reject': [() => Promise.reject(new Error(`${SENTINEL} password=hunter2pw`)), 'filterFuncs failed', `${SENTINEL} password=***`],
            'reject-undefined': [() => Promise.reject(undefined), 'filterFuncs failed'],
            'reject-proxy': [() => Promise.reject(revokedProxy()), 'filterFuncs failed'],
            'reject-code': [() => Promise.reject(badCode()), 'filterFuncs failed'],
            'reject-cancelled': [() => Promise.reject({ reason: 'cancelled' }), 'filterFuncs failed'],
            'hang': [() => new Promise(function() {}), 'filterFuncs (timeout) failed', 'timeout[100ms]', 'TIMEOUT'],
            'undefined': [() => undefined, NOT_ARR, NOT_ARR_ERR],
            'null': [() => Promise.resolve(null), NOT_ARR, NOT_ARR_ERR],
            'string': [() => SENTINEL, NOT_ARR, NOT_ARR_ERR],
            'array-like': [() => Promise.resolve({ 0: 'add', length: 1, s: SENTINEL }), NOT_ARR, NOT_ARR_ERR],
            'number': [() => 5, NOT_ARR, NOT_ARR_ERR],
            'array-throw': [() => new Proxy(['add'], {
                get: function(t, k) {
                    if (k === '0') {
                        throw new Error(`${SENTINEL} password=hunter2pw`)
                    }
                    return t[k]
                },
            }), 'filterFuncs failed'], //為陣列, 而讀取其元素即拋錯
        }
        let called = 0
        let args = []
        let r = await startServerLogged({
            checkTimeoutMs: 100,
            authenticate: () => true,
            filterFuncs: function(token, funcs) {
                args.push([token, funcs])
                return token === 'ok' ? funcs : table[token][0]()
            },
            funcs: {
                add: function({ p1, p2 }) {
                    called++
                    return p1 + p2
                },
            },
        })
        try {
            let { s, ch } = await openChannel(r)
            for (let [token, [, label, errMessage, errCode]] of Object.entries(table)) {
                for (let func of ['getFuncs', 'add', 'nope']) {
                    let hint = `${token} ${func}`
                    r.logs.length = 0
                    let rep = await callRaw(s, ch, { token, func, input: { p1: 1, p2: 2 } })
                    assert.deepEqual(rep, { _id: rep._id, output: { err: 'can not filter functions' }, reject: true }, hint)
                    assert.equal(r.logs.length, 1, hint)
                    assertReport(r.logs[0], 'filterFuncs', label, errMessage, hint, errCode)
                }
            }
            assert.equal(called, 0)

            //對照: 結果為陣列者正常, 傳入者為(token, 全部函數名稱)
            r.logs.length = 0
            assert.equal((await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
            assert.deepEqual(r.logs, [])
            assert.deepEqual(args.at(-1), ['ok', ['add']])
            s.end()
        }
        finally {
            await r.srv.close()
        }
    })

    it('T6 驗證不通過者不呼叫filterFuncs', async function() {
        let n = 0
        let r = await startServerLogged({
            authenticate: (token) => token === 'ok',
            filterFuncs: function(token, funcs) {
                n++
                return funcs
            },
        })
        try {
            let { s, ch } = await openChannel(r)
            assert.deepEqual((await callRaw(s, ch, { token: 'bad', func: 'add' })).output, { err: 'can not authenticate token' })
            assert.equal(n, 0)
            assert.equal((await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
            assert.equal(n, 1)
            s.end()
        }
        finally {
            await r.srv.close()
        }
    })

})
