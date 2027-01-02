import assert from 'assert/strict'
import net from 'net'
import WComorMqttServer from '../src/WComorMqttServer.mjs'
import { getFreePorts, expectRejects, toLogRecord, withTimeout } from './tools/helper.mjs'
import { TAG, startServerLogged, watchUnhandled, withHooks, withConsole, flush } from './tools/kit.mjs'
import { openChannel, callRaw } from './tools/rawMqtt.mjs'
import * as nsFuncs from './tools/nsFuncs.mjs'


//spec(src/WComorMqttServer.mjs jsdoc; sgud/rule/rulebook_access.md R06、R16與rulebook_server.md〈監聽位址與埠0〉):
//  未給opt.authenticate者於全部選項檢查通過後、開始監聽前固定提示一次, 不受opt.debug影響, funLog之失敗不影響啟動
//  opt.host未給則監聽全部網路介面, 給了而無效者拒絕; port與portWeb為0者由系統配發, 回傳與啟動輸出皆為實際埠
//  opt.funcs須為一般物件(含Object.create(null)與模組命名空間), 其餘視為未給


const HINT = `[${TAG}] no verification is set, anyone who can connect can use this service; set opt.authenticate to require it`
const HINT_INFO = { fn: TAG, reason: 'noAuthenticate' }


//isHint, 是否為未設驗證之提示
function isHint(args) {
    return args[1] && args[1].reason === 'noAuthenticate'
}


describe('api-start: 未設驗證之提示', function() {

    let un = null

    beforeEach(function() {
        un = watchUnhandled()
    })

    afterEach(async function() {
        await flush()
        un.stop()
        assert.deepEqual(un.list, [])
    })

    it('T5 未給、undefined、null: 不論debug, funLog恰收到一次提示, 恰2個引數; 於開始監聽之前; 仍全部放行', async function() {
        for (let given of [{}, { authenticate: undefined }, { authenticate: null }]) {
            for (let debug of [undefined, true]) {
                await withHooks(async function(hooks) {
                    let [port, portWeb] = await getFreePorts(2)
                    let calls = []
                    let srv = await new WComorMqttServer({
                        port,
                        portWeb,
                        debug,
                        ...given,
                        funcs: { add: ({ p1, p2 }) => p1 + p2 },
                        funLog: function(...args) {
                            calls.push({ args, servers: Object.keys(hooks.servers).length })
                        },
                    })
                    try {
                        assert.deepEqual(calls.map((v) => v.args), [[HINT, HINT_INFO]])
                        assert.equal(calls[0].servers, 0, 'before any server is created')
                        let { s, ch } = await openChannel({ port, portWeb }, { username: 'anyone' })
                        assert.equal((await callRaw(s, ch, { token: 'anyone', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
                        assert.equal(calls.length, 1)
                        s.end()
                    }
                    finally {
                        await srv.close()
                    }
                })
            }
        }
    })

    it('T5 未給funLog或非函數: 以console.warn輸出同一提示恰一次', async function() {
        for (let given of [{}, { funLog: 'x' }]) {
            await withConsole(async function(got) {
                let [port, portWeb] = await getFreePorts(2)
                let srv = await new WComorMqttServer({ port, portWeb, ...given })
                await srv.close()
                assert.deepEqual(got.warns, [[HINT, HINT_INFO]])
            })
        }
    })

    it('T5 funLog拋錯或回傳被拒絕之Promise: 仍啟動成功', async function() {
        for (let fail of [() => {
            throw new Error('log')
        }, () => Promise.reject(new Error('log'))]) {
            let [port, portWeb] = await getFreePorts(2)
            let n = 0
            let srv = await new WComorMqttServer({
                port,
                portWeb,
                funLog: function() {
                    n++
                    return fail()
                },
            })
            assert.equal(srv.port, port)
            await srv.close()
            assert.equal(n, 1)
        }
    })

    it('T5 給了函數者與選項無效而拒絕者0次; 選項有效而埠被占用者恰1次', async function() {
        let calls = []
        let funLog = (...args) => calls.push(args)
        let [port, portWeb] = await getFreePorts(2)

        let srv = await new WComorMqttServer({ port, portWeb, funLog, authenticate: () => true })
        await srv.close()
        assert.deepEqual(calls, [])

        for (let bad of [{ port: -1 }, { port: 65530, portWeb: undefined }, { host: '' }, { filterFuncs: 1 }, { authenticate: 'x' }, {
            funcs: new Proxy({}, {
                ownKeys: function() {
                    throw new Error('keys')
                },
            })
        }]) {
            await expectRejects(() => new WComorMqttServer({ port, portWeb, funLog, ...bad }))
        }
        assert.deepEqual(calls, [])

        let blocker = net.createServer()
        await new Promise((resolve) => blocker.listen(port, resolve))
        try {
            let err = await expectRejects(() => new WComorMqttServer({ port, portWeb, funLog }))
            assert.equal(err.code, 'EADDRINUSE')
        }
        finally {
            await new Promise((resolve) => blocker.close(resolve))
        }
        assert.equal(calls.length, 1)
        assert.ok(isHint(calls[0]))
    })

    it('T5 鍵名拼錯(authentication): 有提示; debug為true時另有未宣告之鍵之警告, 已宣告之全部鍵則無', async function() {
        for (let debug of [false, true]) {
            let r = await startServerLogged({ debug, authenticate: undefined, authentication: () => true })
            await r.srv.close()
            let expected = [{ n: 2, msg: HINT, info: HINT_INFO, reason: 'noAuthenticate' }]
            if (debug) {
                expected.unshift({ n: 2, msg: `[${TAG}] invalid opt.authentication: unknown option, ignored`, info: { fn: TAG, reason: 'unknown', key: 'authentication' }, reason: 'unknown' })
            }
            assert.deepEqual(r.logs, expected)
        }

        //全部已宣告之鍵皆給有效值
        let r = await startServerLogged({
            debug: true,
            logDetail: false,
            host: '127.0.0.1',
            authenticate: () => true,
            filterFuncs: (token, funcs) => funcs,
            checkTimeoutMs: 5000,
            getUserIdByToken: () => 'u',
            maxMessageBytes: 1000000,
            maxNodes: 1000000,
            maxSubscriptions: 5,
            stallTimeoutMs: 5000,
            onClientChange: function() {},
            funcs: {},
        })
        await r.srv.close()
        assert.deepEqual(r.logs, [])
    })

})


describe('api-start: 監聽位址與埠', function() {

    //start, 啟動伺服器並收集啟動輸出, 回傳{ srv, lines, node, web }, node與web為兩個server之address()
    async function start(opt) {
        return withHooks(async function(hooks) {
            return withConsole(async function(got) {
                let srv = await new WComorMqttServer({ authenticate: () => true, funcs: { add: ({ p1, p2 }) => p1 + p2 }, ...opt })
                return { srv, lines: got.lines.map((v) => v.join(' ')), node: hooks.servers.node.address(), web: hooks.servers.web.address(), listen: hooks }
            })
        })
    }

    //usable, 兩個port皆可實際連線並呼叫
    async function usable(srv) {
        for (let ws of [false, true]) {
            let { s, ch } = await openChannel(srv, { ws })
            assert.equal((await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
            s.end()
        }
    }

    it('T12 host給127.0.0.1: 兩個port皆只監聽該位址(給定之埠照用), 啟動輸出為該位址; 未給、undefined、null: 監聽全部介面, 啟動輸出為localhost', async function() {
        let a = await start({ port: 0, host: '127.0.0.1' })
        try {
            assert.equal(a.node.address, '127.0.0.1')
            assert.equal(a.web.address, '127.0.0.1')
            assert.deepEqual(a.lines, [`Server running for node at: mqtt://127.0.0.1:${a.srv.port}`, `Server running for browser at: mqtt://127.0.0.1:${a.srv.portWeb}`])
            await usable(a.srv)
        }
        finally {
            await a.srv.close()
        }

        //同時給埠者
        let [port, portWeb] = await getFreePorts(2)
        let p = await start({ port, portWeb, host: '127.0.0.1' })
        try {
            assert.deepEqual([p.node.port, p.web.port, p.srv.port, p.srv.portWeb], [port, portWeb, port, portWeb])
        }
        finally {
            await p.srv.close()
        }

        //對照: 不給host之net伺服器於本機監聽全部介面時之位址
        let ref = net.createServer()
        await new Promise((resolve) => ref.listen(0, resolve))
        let all = ref.address().address
        await new Promise((resolve) => ref.close(resolve))
        for (let given of [{}, { host: undefined }, { host: null }]) {
            let b = await start({ port: 0, ...given })
            try {
                assert.equal(b.node.address, all)
                assert.equal(b.web.address, all)
                assert.deepEqual(b.lines, [`Server running for node at: mqtt://localhost:${b.srv.port}`, `Server running for browser at: mqtt://localhost:${b.srv.portWeb}`])
                await usable(b.srv)
            }
            finally {
                await b.srv.close()
            }
        }
    })

    it('T12 host為IPv6位址: 啟動輸出之主機加方括號', async function() {
        let r = null
        try {
            r = await start({ port: 0, host: '::1' })
        }
        catch (err) {
            //本機未啟用IPv6者無法監聽, 屬環境條件
            assert.ok(['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(err.code), err.code)
            this.skip()
        }
        assert.equal(r.node.address, '::1')
        assert.deepEqual(r.lines, [`Server running for node at: mqtt://[::1]:${r.srv.port}`, `Server running for browser at: mqtt://[::1]:${r.srv.portWeb}`])
        await r.srv.close()
    })

    it('T12 host給了而無效(空字串、數字、物件、布林、存取器拋錯): 以固定訊息拒絕, 不建立伺服器, 不改為監聽全部介面', async function() {
        let [port, portWeb] = await getFreePorts(2)
        let bad = {
            port,
            portWeb,
            get host() {
                throw new Error('HOST-SENTINEL')
            },
        }
        for (let opt of [{ port, portWeb, host: '' }, { port, portWeb, host: 5 }, { port, portWeb, host: {} }, { port, portWeb, host: true }, bad]) {
            await withHooks(async function(hooks) {
                await expectRejects(() => new WComorMqttServer(opt), 'invalid opt.host: must be a non-empty string')
                assert.deepEqual(hooks.servers, {})
            })
        }
    })

    it('T12 埠0之組合: 未給portWeb者兩者皆由系統配發; 0與指定值混用者各依所給; 回傳與啟動輸出皆為實際埠且可連線; onClientChange之opt為呼叫端之原物件', async function() {
        let [n] = await getFreePorts(1)
        let [m] = await getFreePorts(1)
        for (let [port, portWeb] of [[0, undefined], ['0', undefined], [0, 0], [0, n], [m, 0]]) {
            let hint = `${String(port)}, ${String(portWeb)}`
            let opts = []
            let opt = { port, portWeb, authenticate: () => true, funcs: { add: ({ p1, p2 }) => p1 + p2 }, onClientChange: (clients, o) => opts.push(o) }
            let r = await withConsole(async function(got) {
                let srv = await new WComorMqttServer(opt)
                return { srv, lines: got.lines.map((v) => v.join(' ')) }
            })
            try {
                for (let [given, real] of [[port, r.srv.port], [portWeb, r.srv.portWeb]]) {
                    if (Number(given) > 0) {
                        assert.equal(real, given, hint)
                    }
                    else {
                        assert.ok(Number.isInteger(real) && real >= 1024, `${hint}: must be assigned by the system, got ${real}`)
                    }
                }
                assert.notEqual(r.srv.port, r.srv.portWeb, hint)
                assert.deepEqual(r.lines, [`Server running for node at: mqtt://localhost:${r.srv.port}`, `Server running for browser at: mqtt://localhost:${r.srv.portWeb}`], hint)
                await usable(r.srv)
                assert.ok(opts.length > 0 && opts.every((o) => o === opt), hint)
                assert.equal(opt.port, port, hint)
            }
            finally {
                await withTimeout(r.srv.close(), 10000, 'close')
            }
        }
    })

    it('T12 host無法監聽(非本機之位址): 以原生錯誤拒絕並保留code, 不另回報', async function() {
        let logs = []
        let err = await expectRejects(() => new WComorMqttServer({ port: 0, host: '192.0.2.1', authenticate: () => true, funLog: (...args) => logs.push(toLogRecord(args)) }))
        assert.equal(err.code, 'EADDRNOTAVAIL')
        assert.deepEqual(logs, [])
    })

})


describe('api-start: opt.funcs之種類', function() {

    //listOf, 以funcs啟動並取得函數清單與警告
    async function listOf(funcs) {
        let r = await startServerLogged({ debug: true, funcs, authenticate: () => true })
        try {
            let { s, ch } = await openChannel(r)
            let list = (await callRaw(s, ch, { token: 'ok', func: 'getFuncs' })).output.funcs
            let rep = await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })
            s.end()
            return { list, rep, logs: r.logs.map((v) => v.msg) }
        }
        finally {
            await r.srv.close()
        }
    }

    it('T13 一般物件、Object.create(null)、模組命名空間: 收, 函數可呼叫, 無警告', async function() {
        let add = ({ p1, p2 }) => p1 + p2
        for (let [name, funcs] of [['一般物件', { add }], ['Object.create(null)', Object.assign(Object.create(null), { add })], ['模組命名空間', nsFuncs]]) {
            let r = await listOf(funcs)
            assert.deepEqual(r.list, ['add'], name)
            assert.equal(r.rep.output, 3, name)
            assert.deepEqual(r.logs, [], name)
        }
    })

    it('T13 類別實例、Object.create(父物件)、陣列、字串、數字、Map、函數: 視為未給, 函數不可呼叫, debug時警告', async function() {
        let add = ({ p1, p2 }) => p1 + p2
        class Funcs {
            constructor() {
                this.add = add
            }
        }
        let fn = Object.assign(function() {}, { add })
        for (let [name, funcs] of [
            ['類別實例', new Funcs()],
            ['Object.create(父物件)', Object.assign(Object.create({ parent: add }), { add })],
            ['陣列', Object.assign([], { add })],
            ['字串', 'add'],
            ['數字', 5],
            ['Map', new Map([['add', add]])],
            ['函數', fn],
        ]) {
            let r = await listOf(funcs)
            assert.deepEqual(r.list, [], name)
            assert.deepEqual(r.rep.output, { err: 'can not find function' }, name)
            assert.equal(r.rep.reject, true, name)
            assert.deepEqual(r.logs, [`[${TAG}] invalid opt.funcs: must be a plain object, using default none`], name)
        }
    })

})
