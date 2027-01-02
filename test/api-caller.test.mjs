import assert from 'assert/strict'
import { closeClients, expectRejects, startClient, withTimeout } from './tools/helper.mjs'
import { startServerLogged, TAG } from './tools/kit.mjs'
import { openChannel, callRaw } from './tools/rawMqtt.mjs'
import WComorMqttServer from '../src/WComorMqttServer.mjs'


//spec(src/WComorMqttServer.mjs jsdoc之opt.getUserIdByToken; sgud/rule/rulebook_access.md R45; 四個w-comor-*套件同一契約):
//  以token反查執行者, 可同步或非同步; 得非空字串者, 遠端函數以(input, { userId })執行, 第2引數每次為新物件且不含token; 使用者端於input自報之userId不影響第2引數
//  於驗證、過濾與函數名稱判定皆通過之後、執行函數之前執行, 每次呼叫皆執行而不快取, 取得函數名單(getFuncs)不執行
//  其他值、拋錯、reject、逾opt.checkTimeoutMs者函數不執行, 以固定訊息'can not identify user'失敗, 伺服端留一筆不含token之診斷
//  未給者函數只收到input; 給了而非函數者拒絕建構
//port皆由listen(0)取得


const REASON = 'getUserIdByToken'


describe('api-caller', function() {

    this.timeout(60000)

    let ends = []
    afterEach(async function() {
        await closeClients()
        for (let fn of ends.splice(0).reverse()) {
            await fn()
        }
    })

    //server, 起伺服器, ran為遠端函數who與其各次收到之引數
    async function server(opt) {
        let ran = []
        let r = await startServerLogged({
            funcs: {
                who: function(...args) {
                    ran.push(args)
                    return args.length
                },
            },
            ...opt,
        })
        ends.push(() => r.srv.close())
        return { ...r, ran }
    }

    async function connect(r, ws = false, token = 'tk') {
        let c = startClient(ws ? `ws://127.0.0.1:${r.portWeb}` : `mqtt://127.0.0.1:${r.port}`, token)
        return withTimeout(c.pm, 10000, 'functions')
    }

    let fail = (pm) => withTimeout(pm, 10000, 'call').then(() => 'resolved', (err) => [err.code, err.message])

    it('T-CAL-01 未給(省略、undefined、null): 函數只收到input', async function() {
        for (let opt of [{}, { getUserIdByToken: undefined }, { getUserIdByToken: null }]) {
            let r = await server(opt)
            let wo = await connect(r)
            await wo.who({ a: 1 })
            assert.deepEqual(r.ran, [[{ a: 1 }]])
            assert.deepEqual(r.logs, [])
        }
    })

    it('T-CAL-02 給了而非函數: 建構以固定訊息拒絕, 不含傳入之值', async function() {
        for (let v of ['user', '', 0, 1, true, false, {}, [], Promise.resolve('x')]) {
            await expectRejects(() => new WComorMqttServer({ port: 0, host: '127.0.0.1', authenticate: () => true, getUserIdByToken: v }), 'invalid opt.getUserIdByToken: must be a function')
        }
    })

    for (let ws of [false, true]) {
        it(`T-CAL-03 [${ws ? 'ws' : 'tcp'}] 同步與非同步之結果皆以第2引數{ userId }傳入, 每次為新物件而不含token; input自報之userId不影響`, async function() {
            for (let fn of [(token) => `id-of-${token}`, async (token) => `id-of-${token}`]) {
                let r = await server({ getUserIdByToken: fn })
                let wo = await connect(r, ws, 'tk-1')
                assert.equal(await wo.who({ userId: 'admin' }), 2)
                assert.equal(await wo.who(null), 2)
                assert.deepEqual(r.ran, [[{ userId: 'admin' }, { userId: 'id-of-tk-1' }], [null, { userId: 'id-of-tk-1' }]])
                assert.ok(r.ran[0][1] !== r.ran[1][1], 'a new object for each call')
                assert.deepEqual(r.logs, [])
            }
        })
    }

    it('T-CAL-04 執行時點: 依序為驗證、過濾、取得執行者、函數, 每次呼叫各一次而不快取; 取得函數名單時不執行', async function() {
        let steps = []
        let n = 0
        let r = await server({
            authenticate: () => steps.push('authenticate') > 0,
            filterFuncs: (token, funcs) => {
                steps.push('filterFuncs')
                return funcs
            },
            getUserIdByToken: () => {
                steps.push('getUserIdByToken')
                n++
                return `user-${n}`
            },
            funcs: {
                who: (input, caller) => {
                    steps.push('who')
                    return caller.userId
                },
            },
        })
        let wo = await connect(r)
        assert.deepEqual(steps.splice(0), ['authenticate', 'authenticate', 'filterFuncs'])
        assert.equal(await wo.who(), 'user-1')
        assert.equal(await wo.who(), 'user-2')
        let once = ['authenticate', 'filterFuncs', 'getUserIdByToken', 'who']
        assert.deepEqual(steps, [...once, ...once])
    })

    it('T-CAL-05 驗證不通過、過濾失敗、找不到函數者: 不執行getUserIdByToken', async function() {
        let n = 0
        let pass = true
        let allow = (token, funcs) => funcs
        let r = await server({
            authenticate: () => pass,
            filterFuncs: (token, funcs) => allow(token, funcs),
            getUserIdByToken: () => `user-${++n}`,
        })
        let { s, ch } = await openChannel(r)
        let call = async (func) => (await callRaw(s, ch, { token: 'ok', func, input: null })).output
        assert.deepEqual(await call('none'), { err: 'can not find function' })
        allow = () => []
        assert.deepEqual(await call('who'), { err: 'can not find function' })
        allow = () => null
        assert.deepEqual(await call('who'), { err: 'can not filter functions' })
        pass = false
        assert.deepEqual(await call('who'), { err: 'can not authenticate token' })
        assert.equal(n, 0)
        s.end()
    })

    it('T-CAL-06 結果非非空字串、拋錯、reject、逾時: 函數不執行, 以can not identify user失敗, 各留一筆不含token之診斷; 其後恢復者照常', async function() {
        let fn = null
        let token = 'SECRETtoken0123456789'
        let r = await server({ getUserIdByToken: (t) => fn(t), checkTimeoutMs: 300 })
        let wo = await connect(r, false, token)
        let bad = 'getUserIdByToken (result is not a non-empty string)'
        let boom = new TypeError('no such user')
        let rows = [
            ...[undefined, null, '', 0, 1, true, {}, [], ['u'], { userId: 'u' }].flatMap((v) => [
                [() => v, bad, 'Error'],
                [async () => v, bad, 'Error'],
            ]),
            [() => {
                throw boom
            }, 'getUserIdByToken', 'TypeError'],
            [() => Promise.reject(boom), 'getUserIdByToken', 'TypeError'],
            [() => new Promise(() => {}), 'getUserIdByToken (timeout)', 'Error', 'TIMEOUT'],
        ]
        for (let [f, what, errType, errCode] of rows) {
            fn = f
            assert.deepEqual(await fail(wo.who(1)), ['W_COMOR_REMOTE_ERROR', 'can not identify user'])
            assert.deepEqual(r.ran, [])
            let logs = r.logs.splice(0)
            assert.equal(logs.length, 1, what)
            assert.equal(logs[0].msg, `[${TAG}] ${what} failed`)
            assert.deepEqual(logs[0].info, { fn: TAG, reason: REASON, errType, ...(errCode ? { errCode } : {}) })
            if (!errCode) {
                assert.equal(logs[0].err.message, what === bad ? 'invalid getUserIdByToken result: must be a non-empty string' : boom.message)
            }
            assert.equal(JSON.stringify(logs).includes(token), false)
        }
        fn = () => 'u'
        assert.equal(await wo.who(1), 2)
        assert.deepEqual(r.ran, [[1, { userId: 'u' }]])
    })

    it('T-CAL-07 未給opt.authenticate而給本項: 可用, 啟動時未設驗證之提示照舊', async function() {
        let r = await server({ authenticate: undefined, getUserIdByToken: (token) => `id-of-${token}` })
        assert.deepEqual(r.logs.map((v) => v.reason), ['noAuthenticate'])
        let wo = await connect(r, false, 'x')
        await wo.who(1)
        assert.deepEqual(r.ran, [[1, { userId: 'id-of-x' }]])
    })

})
