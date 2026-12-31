import assert from 'assert'
import net from 'net'
import { Aedes } from 'aedes'
import { MqttClient } from 'mqtt'
import get from 'lodash-es/get.js'
import maskDiagErr from 'wsemi/src/maskDiagErr.mjs'
import WComorMqttServer from '../src/WComorMqttServer.mjs'
import WComorMqttClient from '../src/WComorMqttClient.mjs'
import { startServerFree, getFreePorts, expectRejects, withTimeout, makeFuncs } from './tools/helper.mjs'
import { resetWarned } from './tools/kit.mjs'
import { openChannel, callRaw, encPublish } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs, src/WComorMqttClient.mjs jsdoc; sgud/rule/rulebook_access.md R16與rulebook_client.md R17):
//  opt於建立時讀取一次(非一般物件之opt, port, portWeb, authenticate, filterFuncs給了而無效者皆於建構時以Promise reject拒絕, 不改為預設)
//  回覆之錯誤訊息為固定詞彙(can not authenticate token, can not filter functions, can not find function, can not serialize output)且皆帶reject旗標, 不含輸入與原生錯誤文字
//  函數名稱須為非空字串且同時為opt.funcs之自有函數與該token可用者; opt.funcs非一般物件視為未給; filterFuncs之結果非陣列、拋錯、拒絕皆以同一固定訊息回覆
//  使用者端不寫回呼叫端之opt, opt只讀取一次, 輸入無法序列化以W_COMOR_INVALID_INPUT拒絕, W_COMOR_DISCONNECTED不帶原生錯誤文字, 不採用非陣列之函數清單


//isPortFree, 該port目前是否可綁定(以不指定位址監聽, 與被測物之綁定方式一致)
async function isPortFree(p) {
    let s = net.createServer()
    let ok = await new Promise(function(resolve) {
        s.once('error', function() {
            resolve(false)
        })
        s.listen(p, function() {
            resolve(true)
        })
    })
    if (ok) {
        await new Promise(function(resolve) {
            s.close(resolve)
        })
    }
    return ok
}


//getFuncsOf, 以原始連線呼叫getFuncs, 回傳可用函數名稱清單
async function getFuncsOf(srvInfo, token = 'ok') {
    let { s, ch } = await openChannel(srvInfo)
    try {
        let r = await callRaw(s, ch, { token, func: 'getFuncs' })
        return r.output.funcs
    }
    finally {
        s.end()
    }
}


describe('api-optcheck: 伺服器opt之建構時檢查', function() {

    it('opt給了而非一般物件(數字, 字串, 陣列, 函數, 類別實例, 已撤銷之Proxy): 建構以Promise reject拒絕, 訊息固定, 不同步拋錯', async function() {
        //spec: opt給了而非一般物件或不可讀者, 因port等為嚴格讀取之鍵而拒絕invalid opt: must be a readable object(dspec V4); 未給(undefined, null)見下方預設值之案
        let revoked = Proxy.revocable({}, {})
        revoked.revoke()
        for (let v of [5, 'str', [], function() {}, new Map(), revoked.proxy]) {
            await expectRejects(function() {
                return new WComorMqttServer(v)
            }, 'invalid opt: must be a readable object')
        }
    })

    it('authenticate與filterFuncs給了而非函數: 建構以Promise reject拒絕(訊息固定, 不含傳入之值, 不改為不驗證或全部可用), 未給(undefined與null)則正常啟動', async function() {
        //spec: 給了而非函數者拒絕invalid opt.<key>: must be a function; undefined與null視為未給
        let [port, portWeb] = await getFreePorts(2)
        for (let key of ['authenticate', 'filterFuncs']) {
            for (let v of ['x-SECRET-1', 1, true, {}, [], 'function']) {
                await expectRejects(function() {
                    return new WComorMqttServer({ port, portWeb, [key]: v })
                }, `invalid opt.${key}: must be a function`)
            }
            for (let v of [undefined, null]) {
                let srv = await new WComorMqttServer({ port, portWeb, [key]: v })
                await srv.close()
            }
        }
    })

    it('port給了而無效(負數, 逾65535, 小數, 非數字字串, 十六進位字串, 空字串, Infinity, NaN, 布林, 物件, 陣列): 拒絕, 不取預設8080, 亦不留下已綁定之port', async function() {
        //spec: opt.port須為0~65535之整數(字串型整數亦可), 給了而無效者拒絕(0為由系統配發, 見api-start)
        let [, portWeb] = await getFreePorts(2)
        for (let v of [-1, 65536, 70000, 1.5, '0x10', 'abc', '', Infinity, NaN, true, {}, []]) {
            await expectRejects(function() {
                return new WComorMqttServer({ port: v, portWeb })
            }, 'invalid opt.port: must be an integer from 0 to 65535')
        }
        assert.strictEqual(await isPortFree(portWeb), true, 'portWeb must not be left bound')
    })

    it('portWeb給了而無效: 拒絕, 且port不留下已綁定之綁定', async function() {
        //spec: opt.portWeb同port之規則
        let [port] = await getFreePorts(2)
        for (let v of [-1, 65536, 1.5, 'abc', '', Infinity, NaN, true, {}, []]) {
            await expectRejects(function() {
                return new WComorMqttServer({ port, portWeb: v })
            }, 'invalid opt.portWeb: must be an integer from 0 to 65535')
        }
        assert.strictEqual(await isPortFree(port), true, 'port must not be left bound')
    })

    it('portWeb未給則為port+10, 其值逾65535者拒絕; port與portWeb為字串型整數可用且回傳為數值', async function() {
        //spec: opt.portWeb預設為opt.port+10, 逾65535者拒絕
        await expectRejects(function() {
            return new WComorMqttServer({ port: 65535 })
        }, 'invalid opt.portWeb: must be an integer from 0 to 65535, the default opt.port + 10 is out of range')

        //找一對port與port+10皆可用者
        let p = 0
        for (let i = 0; i < 30 && p === 0; i++) {
            let [c] = await getFreePorts(1)
            if (c + 10 <= 65535 && await isPortFree(c + 10)) {
                p = c
            }
        }
        assert.ok(p > 0, 'need a free port pair')
        let srv = await new WComorMqttServer({ port: p })
        assert.strictEqual(srv.port, p)
        assert.strictEqual(srv.portWeb, p + 10)
        await srv.close()

        let [a, b] = await getFreePorts(2)
        let srv2 = await new WComorMqttServer({ port: String(a), portWeb: String(b) })
        assert.strictEqual(srv2.port, a)
        assert.strictEqual(srv2.portWeb, b)
        await srv2.close()
    })

    it('portWeb未給之預設值(port+10)恰為65535者可用, 逾65535一者拒絕(界線)', async function() {
        //spec: opt.portWeb預設為opt.port+10, 逾65535者拒絕; port為65525時預設portWeb為65535, 屬合法
        //該兩埠可能被其他程式占用(於高位之暫用埠範圍), 啟動失敗時只要不是portWeb範圍之拒絕即可
        let srv = null
        try {
            srv = await new WComorMqttServer({ port: 65525 })
        }
        catch (err) {
            assert.ok(!String(get(err, 'message')).includes('invalid opt.portWeb'), `65535 must be accepted as default portWeb, got: ${get(err, 'message')}`)
        }
        if (srv !== null) {
            assert.strictEqual(srv.port, 65525)
            assert.strictEqual(srv.portWeb, 65535)
            await srv.close()
        }
        await expectRejects(function() {
            return new WComorMqttServer({ port: 65526 })
        }, 'invalid opt.portWeb: must be an integer from 0 to 65535, the default opt.port + 10 is out of range')
    })

    it('port與portWeb皆未給(opt為{}, 或opt本身未給: undefined, null): 預設為8080與8090(啟動成功者其port與portWeb為該值; 該埠被他行程占用而失敗者, 錯誤所指之埠亦為該值)', async function() {
        //spec: opt.port預設為8080, opt.portWeb預設為opt.port+10(README: Parameters); opt本身未給(undefined, null)視為未給, 各鍵取預設(dspec V4)
        let cases = [['{}', {}], ['undefined', undefined], ['null', null]]
        for (let [name, opt] of cases) {
            let srv = null
            try {
                srv = await new WComorMqttServer(opt)
            }
            catch (err) {
                assert.ok([8080, 8090].includes(get(err, 'port')), `opt ${name}: startup failure must be on a default port, got: ${get(err, 'code')} ${get(err, 'port')}`)
                continue
            }
            try {
                assert.strictEqual(srv.port, 8080, `opt ${name}: port`)
                assert.strictEqual(srv.portWeb, 8090, `opt ${name}: portWeb`)
            }
            finally {
                await srv.close()
            }
        }
    })

    it('未開debug(省略或false)時opt無效不產生警告(funLog收不到reason為invalid者)', async function() {
        //spec: 無效opt之警告只在opt.debug恰為true時輸出
        for (let debug of [undefined, false, 'true', 1]) {
            resetWarned()
            let logs = []
            let [port, portWeb] = await getFreePorts(2)
            let srv = await new WComorMqttServer({
                port,
                portWeb,
                debug,
                funLog: function(msg, info) {
                    logs.push({ msg, info })
                },
                funcs: 'SECRET-FUNCS-VALUE',
                onClientChange: 12345,
            })
            await srv.close()
            assert.ok(!logs.some(function(v) {
                return v.info && v.info.reason === 'invalid'
            }), `debug=${String(debug)} must not warn, got ${JSON.stringify(logs)}`)
        }
    })

    it('debug為true時opt無效之警告交funLog(不含傳入之值)', async function() {
        //spec: opt.debug須恰為true才輸出警告; opt.funLog收(msg, { fn, reason, key })
        resetWarned()
        let logs = []
        let [port, portWeb] = await getFreePorts(2)
        let srv = await new WComorMqttServer({
            port,
            portWeb,
            debug: true,
            funLog: function(msg, info) {
                logs.push({ msg, info })
            },
            authenticate: () => true, //未給者另有一則不屬opt無效之提示
            funcs: 'SECRET-FUNCS-VALUE',
            onClientChange: 12345,
        })
        await srv.close()
        let tag = 'w-comor-mqtt WComorMqttServer'
        let got = {}
        for (let v of logs) {
            got[v.info.key] = v.msg
        }
        assert.deepStrictEqual(got, {
            onClientChange: `[${tag}] invalid opt.onClientChange: must be a function, using default none`,
            funcs: `[${tag}] invalid opt.funcs: must be a plain object, using default none`,
        })
        assert.ok(logs.every(function(v) {
            return v.info.fn === 'w-comor-mqtt WComorMqttServer' && v.info.reason === 'invalid' && !v.msg.includes('SECRET-FUNCS-VALUE') && !v.msg.includes('12345')
        }))
    })

})


describe('api-optcheck: opt.funcs與filterFuncs之處理(函數清單與函數名稱)', function() {

    it('opt.funcs非物件(字串, 陣列, 數字, null, undefined): 視為未給, 函數清單為空(字串不被展開為索引)', async function() {
        //spec: 非物件之opt.funcs視為未給(全部函數皆不可用)
        for (let v of ['abc', ['a', 'b'], 5, null, undefined]) {
            let r = await startServerFree({ funcs: v })
            try {
                assert.deepStrictEqual(await getFuncsOf(r), [], `funcs=${JSON.stringify(v)}`)
            }
            finally {
                await r.srv.close()
            }
        }
    })

    it('opt.funcs之成員無法讀取(存取器拋錯, 代理物件列舉拋錯): 建構以Promise reject拒絕, 訊息固定(不含原生錯誤文字), 不同步拋錯, 不留下已綁定之port', async function() {
        //spec: opt.funcs為物件但其成員無法讀取時, 與opt無效同樣以回傳之Promise reject回應
        let [port, portWeb] = await getFreePorts(2)
        let withGetter = {
            add: function() {},
        }
        Object.defineProperty(withGetter, 'bad', {
            enumerable: true,
            get: function() {
                throw new Error('GETTER-SECRET-TEXT')
            },
        })
        let withProxy = new Proxy({}, {
            ownKeys: function() {
                throw new Error('KEYS-SECRET-TEXT')
            },
        })
        for (let v of [withGetter, withProxy]) {
            await expectRejects(function() {
                return new WComorMqttServer({ port, portWeb, funcs: v })
            }, 'invalid opt.funcs: must be a readable object')
        }
        assert.strictEqual(await isPortFree(port), true)
        assert.strictEqual(await isPortFree(portWeb), true)
    })

    it('函數清單只含opt.funcs之自有且為函數之鍵(不含Object.prototype之鍵名, 非函數之值, Symbol鍵), 呼叫該等名稱者皆為can not find function並帶reject旗標', async function() {
        //spec: 清單只含自有且為函數之鍵
        let funcs = {
            own: function() {
                return Promise.resolve('OWN')
            },
        }
        funcs.num = 5
        funcs.str = 'text'
        funcs.nul = null
        funcs.obj = { a: 1 }
        funcs[Symbol('s')] = function() {
            return Promise.resolve('SYM')
        }
        let r = await startServerFree({ funcs })
        try {
            assert.deepStrictEqual(await getFuncsOf(r), ['own'])
            let { s, ch } = await openChannel(r)
            for (let func of ['toString', 'constructor', 'hasOwnProperty', 'num', 'str', 'nul', 'obj', 'own2']) {
                let rep = await callRaw(s, ch, { token: 'ok', func })
                assert.deepStrictEqual(rep.output, { err: 'can not find function' }, func)
                assert.strictEqual(rep.reject, true, func)
            }
            assert.strictEqual((await callRaw(s, ch, { token: 'ok', func: 'own' })).output, 'OWN')
            s.end()
        }
        finally {
            await r.srv.close()
        }
    })

    it('filterFuncs回傳非陣列或拋錯或拒絕: 該次呼叫以固定訊息can not filter functions回覆(reject旗標), 不使請求懸置, 回覆不含其回傳之值與錯誤文字; 回傳之名稱只保留opt.funcs內者', async function() {
        //spec: filterFuncs reject, 拋錯或結果非陣列時, 該次呼叫以固定訊息'can not filter functions'失敗, 函數不執行; 原因只於伺服器端回報(見api-access)
        let r = await startServerFree({
            filterFuncs: function(token, funcs) {
                if (token === 'f-str') {
                    return Promise.resolve('SENTINEL-FILTER-RESULT')
                }
                if (token === 'f-obj') {
                    return Promise.resolve({ 0: 'add', length: 1 })
                }
                if (token === 'f-null') {
                    return Promise.resolve(null)
                }
                if (token === 'f-undef') {
                    return Promise.resolve(undefined)
                }
                if (token === 'f-rej') {
                    return Promise.reject(new Error('FILTER-REJ password=hunter2pw'))
                }
                if (token === 'f-throw') {
                    throw new Error('FILTER-THROW password=hunter2pw')
                }
                if (token === 'f-extra') {
                    return Promise.resolve(['add', 'nonexist', '__proto__', 'constructor', 'toString'])
                }
                return Promise.resolve(funcs)
            },
        })
        try {
            let { s, ch } = await openChannel(r)
            for (let token of ['f-str', 'f-obj', 'f-null', 'f-undef']) {
                for (let func of ['getFuncs', 'add']) {
                    let rep = await callRaw(s, ch, { token, func, input: { p1: 1, p2: 2 } })
                    assert.strictEqual(rep.reject, true, `${token} ${func}`)
                    assert.deepStrictEqual(rep.output, { err: 'can not filter functions' }, `${token} ${func}`)
                    assert.ok(!JSON.stringify(rep).includes('SENTINEL-FILTER-RESULT'))
                }
            }
            for (let token of ['f-rej', 'f-throw']) {
                let rep = await callRaw(s, ch, { token, func: 'add', input: { p1: 1, p2: 2 } })
                assert.strictEqual(rep.reject, true)
                assert.deepStrictEqual(rep.output, { err: 'can not filter functions' })
                assert.ok(!/FILTER-|hunter2pw/.test(JSON.stringify(rep)), 'error text must not be replied')
            }

            //回傳之名稱只保留opt.funcs內者
            assert.deepStrictEqual((await callRaw(s, ch, { token: 'f-extra', func: 'getFuncs' })).output.funcs, ['add'])
            let rn = await callRaw(s, ch, { token: 'f-extra', func: 'nonexist' })
            assert.deepStrictEqual(rn.output, { err: 'can not find function' })
            assert.strictEqual(rn.reject, true)
            s.end()
        }
        finally {
            await r.srv.close()
        }
    })

    it('函數名稱須為非空字串: 陣列, 物件, 數字, 布林, null, 空字串(即使opt.funcs有名為空字串之函數), 前後空白, 大小寫不同者皆為can not find function且函數不被執行', async function() {
        //spec: func須為非空字串且同時為opt.funcs之函數與該token可用者(陣列['add']不得被轉為'add'而執行; 空字串之鍵雖在函數清單內, 以空字串呼叫亦被拒)
        let called = 0
        let funcs = makeFuncs()
        funcs['add'] = function({ p1, p2 }) {
            called++
            return Promise.resolve(p1 + p2)
        }
        funcs[''] = function() {
            called++
            return Promise.resolve('empty-name')
        }
        let r = await startServerFree({ funcs })
        try {
            let { s, ch } = await openChannel(r)
            for (let func of [['add'], ['add', 'x'], { toString: 'add' }, { a: 1 }, 5, true, null, '', ' add', 'add ', 'ADD', 'add\u0000']) {
                let rep = await callRaw(s, ch, { token: 'ok', func, input: { p1: 1, p2: 2 } })
                assert.deepStrictEqual(rep.output, { err: 'can not find function' }, JSON.stringify(func))
                assert.strictEqual(rep.reject, true, JSON.stringify(func))
            }
            assert.strictEqual(called, 0, 'function must not be executed')
            assert.strictEqual((await callRaw(s, ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)
            assert.strictEqual(called, 1)
            s.end()
        }
        finally {
            await r.srv.close()
        }
    })

})


describe('api-optcheck: 回覆訊息為固定詞彙, 使用者函數之錯誤經遮罩', function() {

    let r = null
    let omitCalls = { omitFn: 0, omitSym: 0, omitJson: 0 }
    let weird = new Error('weird')
    Object.defineProperty(weird, 'message', {
        get: function() {
            throw new Error('GETTER-SECRET-TEXT')
        },
    })

    //訊息或名稱為toString會拋錯之物件: maskDiagErr原樣回傳該錯誤, 組回覆時才拋錯, 回覆改以固定訊息
    let weirdMsg = new Error('x')
    Object.defineProperty(weirdMsg, 'message', {
        value: {
            toString: function() {
                throw new Error('GETTER-SECRET-TEXT')
            },
        },
    })
    let weirdName = new Error('x')
    Object.defineProperty(weirdName, 'name', {
        value: {
            toString: function() {
                throw new Error('GETTER-SECRET-TEXT')
            },
        },
    })

    before(async function() {
        let circ = {}
        circ.self = circ
        let leakMsg = 'GET https://user:hunter2secret@example.invalid/x failed with Bearer abcdef0123456789abcdef0123456789 password=hunter2pw'
        let coded = new RangeError('coded boom')
        coded.code = 'E_CODED'
        r = await startServerFree({
            verify: function(token) {
                return token === 'ok'
            },
            funcs: {
                'ok': function() {
                    return Promise.resolve('fine')
                },
                'bad': 123,
                'big': function() {
                    return Promise.resolve(10n)
                },
                'circ': function() {
                    return Promise.resolve(circ)
                },
                'leak': function() {
                    return Promise.reject(new Error(leakMsg))
                },
                'weird': function() {
                    return Promise.reject(weird)
                },
                'coded': function() {
                    return Promise.reject(coded)
                },
                'rejnull': function() {
                    return Promise.reject(null)
                },
                'weirdMsg': function() {
                    return Promise.reject(weirdMsg)
                },
                'weirdName': function() {
                    return Promise.reject(weirdName)
                },
                'x': function() {
                    return Promise.resolve('x-called')
                },
                'omitFn': function() {
                    omitCalls.omitFn++
                    return Promise.resolve(function() {})
                },
                'omitSym': function() {
                    omitCalls.omitSym++
                    return Promise.resolve(Symbol('s'))
                },
                'omitJson': function() {
                    omitCalls.omitJson++
                    return Promise.resolve({
                        toJSON: function() {
                            return undefined
                        },
                    })
                },
            },
        })
    })

    after(async function() {
        await r.srv.close()
    })

    it('驗證不通過: 回覆為{ err: "can not authenticate token" }並帶reject旗標, 整則回覆不含token與函數名稱', async function() {
        //spec: 固定詞彙, 不含使用者端傳入之token
        let { s, ch } = await openChannel(r)
        let rep = await callRaw(s, ch, { token: 'tok-SECRET-123', func: 'ok' })
        assert.deepStrictEqual(rep.output, { err: 'can not authenticate token' })

        //回覆只含_id、output與reject, 不含請求之其他欄位
        assert.deepStrictEqual(Object.keys(rep).sort(), ['_id', 'output', 'reject'])
        assert.ok(!JSON.stringify(rep).includes('tok-SECRET-123'))
        assert.strictEqual(rep.reject, true)
        s.end()
    })

    it('找不到函數與非函數之值: 皆為{ err: "can not find function" }並帶reject旗標(整則回覆不含函數名稱, 不含<name> is not a function)', async function() {
        //spec: 固定詞彙; '<name> is not a function'併入can not find function
        let { s, ch } = await openChannel(r)
        for (let func of ['nope-SECRET-456', 'bad']) {
            let rep = await callRaw(s, ch, { token: 'ok', func })
            assert.deepStrictEqual(rep.output, { err: 'can not find function' }, func)
            assert.strictEqual(rep.reject, true, func)
            assert.ok(!JSON.stringify(rep).includes('SECRET-456'))
            assert.ok(!JSON.stringify(rep).includes('not a function'))
        }
        assert.ok(!(await getFuncsOf(r)).includes('bad'))
        s.end()
    })

    it('輸出無法序列化(BigInt, 循環參照): 回覆為{ err: "can not serialize output" }並帶reject旗標, 其後之請求仍正常', async function() {
        //spec: 固定詞彙can not serialize output, reject旗標為true
        let { s, ch } = await openChannel(r)
        for (let func of ['big', 'circ']) {
            let rep = await callRaw(s, ch, { token: 'ok', func })
            assert.deepStrictEqual(Object.keys(rep).sort(), ['_id', 'output', 'reject'])
            assert.deepStrictEqual(rep.output, { err: 'can not serialize output' }, func)
            assert.strictEqual(rep.reject, true)
        }
        assert.strictEqual((await callRaw(s, ch, { token: 'ok', func: 'ok' })).output, 'fine')
        s.end()
    })

    it('輸出經JSON序列化會被省略(函數, Symbol, toJSON回傳undefined): 回覆為{ err: "can not serialize output" }並帶reject旗標, 函數只被執行一次(缺output鍵之回覆不被當作請求再處理)', async function() {
        //spec: 回覆必含output鍵; 無法以JSON表示之輸出視同無法序列化, 以固定詞彙與reject旗標回覆
        let { s, ch } = await openChannel(r)
        for (let func of ['omitFn', 'omitSym', 'omitJson']) {
            let rep = await callRaw(s, ch, { token: 'ok', func }, 5000)
            assert.ok(Object.hasOwn(rep, 'output'), func)
            assert.deepStrictEqual(rep.output, { err: 'can not serialize output' }, func)
            assert.strictEqual(rep.reject, true, func)
        }

        //其後之請求仍正常, 且各函數只被執行一次(回覆若被當作請求會反覆執行)
        assert.strictEqual((await callRaw(s, ch, { token: 'ok', func: 'ok' })).output, 'fine')
        assert.deepStrictEqual(omitCalls, { omitFn: 1, omitSym: 1, omitJson: 1 })
        s.end()
    })

    it('使用者函數之錯誤: 回覆形狀為{ err, name, code }與reject旗標, 訊息經maskDiagErr遮蔽憑證(不遮一般文字), 無法讀取之錯誤以固定訊息回覆', async function() {
        //spec: 使用者函數之錯誤以maskDiagErr遮蔽, 保留{ err, name, code }形狀與reject旗標
        let { s, ch } = await openChannel(r)

        //憑證被遮蔽, 其餘文字保留, 與maskDiagErr之結果一致
        let rep = await callRaw(s, ch, { token: 'ok', func: 'leak' })
        let expected = maskDiagErr(new Error('GET https://user:hunter2secret@example.invalid/x failed with Bearer abcdef0123456789abcdef0123456789 password=hunter2pw')).message
        assert.strictEqual(rep.reject, true)
        assert.deepStrictEqual(rep.output, { err: expected, name: 'Error' })
        assert.ok(expected.includes('failed with'), 'plain text must be kept')
        for (let secret of ['hunter2secret', 'abcdef0123456789abcdef0123456789', 'hunter2pw']) {
            assert.ok(!JSON.stringify(rep).includes(secret), `${secret} must be masked`)
        }

        //code與name保留
        let rc = await callRaw(s, ch, { token: 'ok', func: 'coded' })
        assert.deepStrictEqual(rc.output, { err: 'coded boom', name: 'RangeError', code: 'E_CODED' })
        assert.strictEqual(rc.reject, true)

        //message存取器拋錯之錯誤與rejection為null: 不使回覆中斷, 回覆為字串訊息, 不含存取器內之文字
        for (let func of ['weird', 'rejnull']) {
            let rw = await callRaw(s, ch, { token: 'ok', func })
            assert.strictEqual(rw.reject, true, func)
            assert.strictEqual(typeof rw.output.err, 'string', func)
            assert.ok(!JSON.stringify(rw).includes('GETTER-SECRET-TEXT'), func)
        }
        s.end()
    })

    it('錯誤之訊息或名稱無法轉為字串(toString拋錯): 不呼叫其toString, 訊息取name、name略過, 回覆帶reject旗標; rejection為null者回覆{ err: "null" }; 回覆皆不含錯誤內之文字', async function() {
        //spec: cvErr只採字串之message與name, 非字串者略過(message非字串時err取name, name非字串時不帶name), 不使回覆中斷而讓使用者端永懸
        let { s, ch } = await openChannel(r)
        for (let [func, output] of [['weirdMsg', { err: 'Error', name: 'Error' }], ['weirdName', { err: 'x' }]]) {
            let rw = await callRaw(s, ch, { token: 'ok', func })
            assert.strictEqual(rw.reject, true, func)
            assert.deepStrictEqual(rw.output, output, func)
            assert.ok(!JSON.stringify(rw).includes('GETTER-SECRET-TEXT'), func)
        }
        let rn = await callRaw(s, ch, { token: 'ok', func: 'rejnull' })
        assert.strictEqual(rn.reject, true)
        assert.deepStrictEqual(rn.output, { err: 'null' })
        s.end()
    })

    it('請求未帶func欄位: 視為空名稱, 回覆{ err: "can not find function" }並帶reject旗標(伺服器即使有名為x等之函數亦不被呼叫)', async function() {
        //spec: 函數名稱須為非空字串且同時為opt.funcs之自有函數與該token可用者; 未帶func者以空名稱處理
        let { s, ch } = await openChannel(r)
        let rep = await callRaw(s, ch, { token: 'ok' })
        assert.deepStrictEqual(rep.output, { err: 'can not find function' })
        assert.strictEqual(rep.reject, true)

        //對照: 帶func: 'x'則正常呼叫(證明x確為可用之函數, 上案非因x不存在而通過)
        assert.strictEqual((await callRaw(s, ch, { token: 'ok', func: 'x' })).output, 'x-called')
        s.end()
    })

    it('請求內容含無效UTF-8之位元組: 仍照常處理(位元組以替代字元解碼, 與舊版一致); 請求含__proto__鍵: 不被誤判為伺服器自己之回覆', async function() {
        //spec: 解碼不改為嚴格UTF-8(嚴格版遇無效位元組回空字串而使請求被忽略, 非等價, 不更換); 以解析後之頂層鍵判斷回覆(繼承鍵與__proto__之內容不計)
        let { s, ch } = await openChannel(r)

        let head = Buffer.from('{"token":"ok","_id":"u1","func":"echo","input":{"v":"a', 'utf8')
        let bad = Buffer.from([0xc3, 0x28])
        let tail = Buffer.from('b"}}', 'utf8')
        s.send(encPublish(ch, Buffer.concat([head, bad, tail])))

        //echo函數不在本伺服器之funcs內, 回覆為can not find function即證明請求被處理(被忽略則無回覆)
        let rep = await s.waitFor(function(v) {
            return v.type === 'publish' && v.payload.includes('"_id":"u1"') && v.payload.includes('"output"')
        })
        assert.ok(rep !== null, 'request with invalid utf-8 must still be processed')
        assert.deepStrictEqual(JSON.parse(rep.payload), { _id: 'u1', output: { err: 'can not find function' }, reject: true })

        s.send(encPublish(ch, '{"__proto__":{"output":1},"token":"ok","_id":"h1","func":"ok"}'))
        let rep2 = await s.waitFor(function(v) {
            return v.type === 'publish' && v.payload.includes('"_id":"h1"') && v.payload.includes('"output":"fine"')
        })
        assert.ok(rep2 !== null, 'request with __proto__ key must be processed')
        s.end()
    })

})


describe('api-optcheck: 使用者端(WComorMqttClient)', function() {

    let r = null
    let called = 0

    before(async function() {
        let funcs = makeFuncs()
        funcs['add'] = function({ p1, p2 }) {
            called++
            return Promise.resolve(p1 + p2)
        }
        funcs['shape'] = function() {
            return Promise.resolve({ sys: 'sys', funcs: ['injected', 'group.evil'] })
        }
        r = await startServerFree({ funcs })
    })

    after(async function() {
        await r.srv.close()
    })

    function url() {
        return `mqtt://localhost:${r.port}`
    }

    it('一般呼叫之回傳值即使形狀同函數清單({ sys: "sys", funcs: [...] })亦不被採用: 呼叫者收到該值, 使用者端之函數物件不被改動', async function() {
        //spec: 函數清單只採用本次getFuncs呼叫之回覆(以_id配對), 一般呼叫之回傳值不改動函數物件
        let pm = new WComorMqttClient({ url: url(), token: 'ok' })
        let wo = await withTimeout(pm, 15000, 'client funcs')
        let keysBefore = JSON.stringify(Object.keys(wo).sort())
        let groupBefore = JSON.stringify(Object.keys(wo.group || {}).sort())
        assert.deepStrictEqual(await withTimeout(wo.shape({}), 10000, 'shape'), { sys: 'sys', funcs: ['injected', 'group.evil'] })

        //再呼叫一次一般函數, 確認前一則回覆已處理完(同一連線依序送達)
        assert.strictEqual(await withTimeout(wo.add({ p1: 1, p2: 1 }), 10000, 'add'), 2)
        assert.strictEqual(typeof wo.injected, 'undefined')
        assert.strictEqual(JSON.stringify(Object.keys(wo).sort()), keysBefore)
        assert.strictEqual(JSON.stringify(Object.keys(wo.group || {}).sort()), groupBefore)
        await pm.close()
    })

    it('不寫回呼叫端之opt(未給token時不被補上預設值)', async function() {
        //spec: 給定opt於建立時讀取一次且不寫回
        let opt = { url: url() }
        let snap = JSON.stringify(opt)
        let pm = new WComorMqttClient(opt)
        let wo = await withTimeout(pm, 15000, 'client funcs')
        assert.strictEqual(await withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, 'add'), 3)
        assert.strictEqual(JSON.stringify(opt), snap)
        assert.deepStrictEqual(Object.keys(opt), ['url'])
        await pm.close()
    })

    it('opt各鍵只讀取一次(url, token, open, close, error, reconn), 其後之呼叫與關閉不再讀取', async function() {
        //spec: 給定opt於建立時讀取一次
        let reads = {}
        let opt = {}
        for (let [k, v] of [['url', url()], ['token', 'ok'], ['open', function() {}], ['close', function() {}], ['error', function() {}], ['reconn', function() {}]]) {
            reads[k] = 0
            Object.defineProperty(opt, k, {
                enumerable: true,
                get: function() {
                    reads[k]++
                    return v
                },
            })
        }
        let pm = new WComorMqttClient(opt)
        let wo = await withTimeout(pm, 15000, 'client funcs')
        assert.strictEqual(await withTimeout(wo.add({ p1: 1, p2: 3 }), 10000, 'add'), 4)
        await pm.close()
        assert.deepStrictEqual(reads, { url: 1, token: 1, open: 1, close: 1, error: 1, reconn: 1 })
    })

    it('opt各鍵給了而無效: 僅debug為true時警告交funLog(固定詞彙, 不含傳入之值), 其餘取預設; 未開debug則不警告', async function() {
        //spec: opt.debug須恰為true才輸出警告; opt.funLog收(msg, { fn, reason, key }); 警告為固定詞彙, 不含傳入之值(K9); token與url給了而無效不屬本案(reject, 見api-token與api-client)
        let tag = 'w-comor-mqtt WComorMqttClient'
        let expects = [
            ['open', `[${tag}] invalid opt.open: must be a function, using default none`],
            ['close', `[${tag}] invalid opt.close: must be a function, using default none`],
            ['error', `[${tag}] invalid opt.error: must be a function, using default none`],
            ['reconn', `[${tag}] invalid opt.reconn: must be a function, using default none`],
        ]
        for (let debug of [true, false, undefined]) {
            resetWarned()
            let logs = []
            let pm = new WComorMqttClient({
                debug,
                funLog: function(msg, info) {
                    logs.push({ msg, info })
                },
                url: url(),
                open: 'SECRET-OPEN',
                close: 'SECRET-CLOSE',
                error: 'SECRET-ERROR',
                reconn: 'SECRET-RECONN',
            })
            await pm.close()
            if (debug === true) {
                assert.deepStrictEqual(logs.map(function(v) {
                    return [v.info.key, v.msg]
                }), expects)
                assert.ok(logs.every(function(v) {
                    return v.info.fn === tag && v.info.reason === 'invalid' && !/SECRET/.test(v.msg)
                }))
            }
            else {
                assert.deepStrictEqual(logs, [], `debug=${String(debug)} must not warn`)
            }
        }
    })

    it('輸入無法序列化(BigInt, 循環參照): 以W_COMOR_INVALID_INPUT拒絕, 訊息固定, 不送出(伺服器端函數不被執行), 其後之呼叫仍正常', async function() {
        //spec: 輸入以o2j序列化, 失敗者以W_COMOR_INVALID_INPUT與固定訊息拒絕
        let pm = new WComorMqttClient({ url: url(), token: 'ok' })
        let wo = await withTimeout(pm, 15000, 'client funcs')
        let before = called
        let circ = {}
        circ.self = circ
        for (let input of [{ p1: 10n, p2: 1 }, circ]) {
            await assert.rejects(withTimeout(wo.add(input), 10000, 'add invalid'), function(err) {
                assert.strictEqual(err.code, 'W_COMOR_INVALID_INPUT')
                assert.strictEqual(err.message, 'can not serialize input')
                return true
            })
        }
        assert.strictEqual(called, before, 'function must not be executed')
        assert.strictEqual(await withTimeout(wo.add({ p1: 2, p2: 3 }), 10000, 'add'), 5)
        await pm.close()
    })

    it('送出失敗之錯誤: W_COMOR_DISCONNECTED與W_COMOR_INVALID_INPUT之訊息不帶原生錯誤文字', async function() {
        //spec: W_COMOR_DISCONNECTED之訊息不含原生錯誤之訊息
        let pm = new WComorMqttClient({ url: url(), token: 'ok' })
        let wo = await withTimeout(pm, 15000, 'client funcs')
        let orig = MqttClient.prototype.publish
        try {
            //送出之回調回報錯誤(如連線中斷)
            MqttClient.prototype.publish = function(topic, payload, opts, cb) {
                setImmediate(function() {
                    cb(new Error('NATIVE-TEXT-AAA password=hunter2pw'))
                })
                return this
            }
            await assert.rejects(withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, 'add cb error'), function(err) {
                assert.strictEqual(err.code, 'W_COMOR_DISCONNECTED')
                assert.strictEqual(err.message, 'can not send: add')
                return true
            })

            //送出時同步拋錯
            MqttClient.prototype.publish = function() {
                throw new Error('NATIVE-TEXT-BBB password=hunter2pw')
            }
            await assert.rejects(withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, 'add throw'), function(err) {
                assert.strictEqual(err.code, 'W_COMOR_INVALID_INPUT')
                assert.strictEqual(err.message, 'can not send: add')
                return true
            })
        }
        finally {
            MqttClient.prototype.publish = orig
        }
        assert.strictEqual(await withTimeout(wo.add({ p1: 4, p2: 5 }), 10000, 'add after restore'), 9)
        await pm.close()
    })

    //withFakeFuncsServer, 起一個只回覆getFuncs請求(回覆之函數清單由funcs指定, 只回覆一次)之假伺服器, 供fn(url)使用後關閉
    //fn(url, acked): acked為Promise, 於使用者端確認收到「函數清單回覆之後所發布之標記訊息」時resolve(標記為QoS 1, 不含_id與output, 使用者端之訊息處理會略過它);
    //同一連線依序處理, 使用者端回送標記之PUBACK時, 其前之函數清單回覆必已處理完(其後續之綁定為微任務, 亦已跑完), 供「不採用」類斷言作為必然晚於回覆之同步點
    //確認之判定: aedes之'ack'事件不帶被確認之封包(實測為undefined), 故於持久化之outgoingClearMessageId(每個PUBACK與PUBCOMP皆經過)判定封包之cmd;
    //使用者端訂閱為QoS 2, 其自己發布之請求會以QoS 2回送給它(確認為pubcomp), 故cmd為puback者只有標記(唯一之QoS 1訊息)
    async function withFakeFuncsServer(funcs, fn) {
        const SENTINEL = 'funcs-reply-sentinel'
        let aedes = await Aedes.createBroker()
        let server = net.createServer(aedes.handle)
        let [p] = await getFreePorts(1)
        await new Promise(function(resolve) {
            server.listen(p, resolve)
        })
        let resolveAcked = null
        let acked = new Promise(function(resolve) {
            resolveAcked = resolve
        })
        let clearMessageId = aedes.persistence.outgoingClearMessageId
        aedes.persistence.outgoingClearMessageId = function(client, packet) {
            if (packet.cmd === 'puback') {
                resolveAcked()
            }
            return clearMessageId.apply(this, arguments)
        }
        aedes.on('publish', function(packet, client) {
            if (!client || !packet.topic.startsWith('topic|')) {
                return
            }
            let d = JSON.parse(packet.payload.toString('utf8'))
            if (d.func !== 'getFuncs') {
                return
            }
            aedes.publish({
                topic: packet.topic,
                payload: JSON.stringify({ _id: d._id, output: { sys: 'sys', funcs } }),
                qos: 0,
                retain: false,
            }, function() {
                //回覆已交付該連線後才發布標記, 標記必在回覆之後送達
                aedes.publish({
                    topic: packet.topic,
                    payload: SENTINEL,
                    qos: 1,
                    retain: false,
                }, function() {})
            })
        })
        try {
            await fn(`mqtt://localhost:${p}`, acked)
        }
        finally {
            await new Promise(function(resolve) {
                aedes.close(resolve)
            })
            await new Promise(function(resolve) {
                server.close(resolve)
            })
        }
    }

    it('伺服器回傳之函數清單非陣列(字串, 物件)者不採用: 不展開為函數, 映射之Promise維持未決', async function() {
        //spec: 伺服器端回傳之函數名稱清單須為陣列(字串'xyz'不得被展開為函數x, y, z)
        for (let funcs of ['xyz', { a: 1 }]) {
            await withFakeFuncsServer(funcs, async function(url, acked) {
                let pm = new WComorMqttClient({ url, token: 'ok' })
                let state = 'pending'
                pm.then(function() {
                    state = 'resolved'
                }, function() {
                    state = 'rejected'
                })

                //採用時映射會於處理函數清單回覆當下resolve(對照: 陣列者見下一案); 不採用時無事件可等其「未發生」,
                //改等一個必然晚於該回覆之事件(使用者端確認收到回覆之後的標記訊息, 見withFakeFuncsServer), 再斷言映射仍未決; 逾時為防懸置上限
                try {
                    await withTimeout(acked, 15000, 'client acks the message published after the funcs reply')
                    await new Promise(function(resolve) {
                        setImmediate(resolve)
                    })
                    assert.strictEqual(state, 'pending', `funcs=${JSON.stringify(funcs)} must not be adopted`)
                }
                finally {
                    await pm.close()
                }
            })
        }
    })

    it('伺服器回傳之函數清單為陣列者只採用非空字串之元素(含巢狀名稱), 其餘略過', async function() {
        //spec: 非字串或空字串之元素略過
        await withFakeFuncsServer(['a', 5, '', null, 'b.c', {}, 'd'], async function(url) {
            let pm = new WComorMqttClient({ url, token: 'ok' })
            try {
                let wo = await withTimeout(pm, 15000, 'client funcs')
                assert.deepStrictEqual(Object.keys(wo).sort(), ['a', 'b', 'd'])
                assert.strictEqual(typeof wo.a, 'function')
                assert.strictEqual(typeof wo.b.c, 'function')
                assert.strictEqual(typeof wo.d, 'function')
            }
            finally {
                await pm.close()
            }
        })
    })

})
