import assert from 'assert/strict'
import WComorMqttServer from '../src/WComorMqttServer.mjs'
import { getFreePorts, toLogRecord, waitUntil } from './tools/helper.mjs'
import { TAG, watchUnhandled, withHooks, withConsole, flush } from './tools/kit.mjs'
import { connectRaw, openChannel, callRaw, encPublish } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈執行期失敗之回報〉; sgud/rule/rulebook_access.md R15):
//  執行期失敗交opt.funLog(msg, { fn, reason, errType, errCode }, err), 未給函數者用console.warn(msg, { fn, reason, errType, errCode }); opt.logDetail恰為true時console.warn之第2引數改為遮蔽憑證後之錯誤
//  前二個引數只含固定詞彙與錯誤之類別及允許之代碼, 不含錯誤訊息; errCode只在代碼為允許之系統錯誤代碼時才有


//boom, 注入之錯誤: 訊息含可辨識文字與憑證樣式, 代碼為允許之系統錯誤代碼
function boom(name) {
    return Object.assign(new TypeError(`RAW-${name} password=hunter2pw`), { code: 'ECONNRESET' })
}


//sites, 各回報站點: [名稱, reason, 標籤, 觸發方式]; 觸發方式收到{ hooks, ports, inject }
//由公開輸入無法觸發者(broker與server之錯誤事件、發布失敗、請求處理之拒絕、CONNACK之回呼拋錯)以替身注入
let sites = [
    ['onClientChange拋錯', 'onClientChange', 'onClientChange failed', async function({ ports, inject }) {
        inject.onClientChange = () => {
            throw boom('x')
        }
        let { s } = await connectRaw(ports, { clientId: 'occ', username: 'ok' })
        return () => s.end()
    }],
    ['onClientChange拒絕', 'onClientChange', 'onClientChange failed', async function({ ports, inject }) {
        inject.onClientChange = () => Promise.reject(boom('x'))
        let { s } = await connectRaw(ports, { clientId: 'occ', username: 'ok' })
        return () => s.end()
    }],
    ['node端server之error', 'server', 'server error failed', async function({ hooks }) {
        hooks.servers.node.emit('error', boom('x'))
    }],
    ['web端server之error', 'server', 'server error failed', async function({ hooks }) {
        hooks.servers.web.emit('error', boom('x'))
    }],
    ['broker之error', 'broker', 'broker error failed', async function({ hooks }) {
        hooks.broker.emit('error', boom('x'))
    }],
    ['保留訊息之串流', 'broker', 'retained stream failed', async function({ hooks }) {
        hooks.broker.persistence.createRetainedStream('x').emit('error', boom('x'))
    }],
    ['刪除舊遺囑', 'broker', 'will deletion failed', async function({ hooks }) {
        hooks.broker.persistence.asyncPersistence.delWill = () => Promise.reject(boom('x'))
        await hooks.broker.persistence.delWill({ id: 'none' })
    }],
    ['發布之回呼帶錯誤', 'publish', 'publish failed', async function({ hooks, ports }) {
        let { s, ch } = await openChannel(ports)
        let orig = hooks.broker.publish
        hooks.broker.publish = function(packet, client, done) {
            //伺服器自己發布者只給(packet, 回呼)
            if (typeof client === 'function') {
                client(boom('x'))
                return
            }
            orig.call(this, packet, client, done)
        }
        s.send(encPublish(ch, JSON.stringify({ _id: 'p', token: 'ok', func: 'add', input: { p1: 1, p2: 1 } })))
        return () => s.end()
    }],
    ['發布時同步拋錯', 'publish', 'publish failed', async function({ hooks, ports }) {
        let { s, ch } = await openChannel(ports)
        let orig = hooks.broker.publish
        hooks.broker.publish = function(packet, client, done) {
            //只對回覆拋錯: broker自己發布之系統訊息($SYS)不在此列
            if (typeof client === 'function' && packet.topic === ch) {
                throw boom('x')
            }
            orig.call(this, packet, client, done)
        }
        s.send(encPublish(ch, JSON.stringify({ _id: 'p', token: 'ok', func: 'add', input: { p1: 1, p2: 1 } })))
        return () => s.end()
    }],
    ['請求處理之拒絕', 'execFunction', 'execFunction failed', async function({ hooks, ports }) {
        let { s, ch } = await openChannel(ports)
        Object.defineProperty(hooks.broker, 'closed', {
            configurable: true,
            get: function() {
                throw boom('x')
            },
        })
        s.send(encPublish(ch, JSON.stringify({ _id: 'p', token: 'ok', func: 'add', input: { p1: 1, p2: 1 } })))
        return function() {
            Object.defineProperty(hooks.broker, 'closed', { configurable: true, writable: true, value: false })
            s.end()
        }
    }],
    ['CONNACK之回呼拋錯', 'authenticate', 'authenticate failed', async function({ ports, inject }) {
        inject.connackThrow = true
        let { openRaw, encConnect } = await import('./tools/rawMqtt.mjs')
        let s = await openRaw(ports)
        s.send(encConnect({ clientId: 'cb', username: 'ok' }))
        return () => s.end()
    }],
    ['authenticate拒絕', 'authenticate', 'authenticate failed', async function({ ports, inject }) {
        inject.authenticate = () => Promise.reject(boom('x'))
        let { s } = await connectRaw(ports, { clientId: 'au', username: 'ok' })
        return () => s.end()
    }],
    ['filterFuncs拒絕', 'filterFuncs', 'filterFuncs failed', async function({ ports, inject }) {
        let { s, ch } = await openChannel(ports)
        inject.filterFuncs = () => Promise.reject(boom('x'))
        await callRaw(s, ch, { token: 'ok', func: 'add' })
        return () => s.end()
    }],
]


describe('api-diag: 執行期失敗之回報', function() {

    let un = null

    beforeEach(function() {
        un = watchUnhandled()
    })

    afterEach(function() {
        un.stop()
    })

    //run, 以extra啟動伺服器並觸發一個站點, 回傳該次輸出{ calls: funLog收到之引數, warns: console.warn收到之引數 }
    async function run(site, extra) {
        let inject = {}
        let calls = []
        return withHooks(async function(hooks) {
            return withConsole(async function(got) {
                let [port, portWeb] = await getFreePorts(2)
                let given = extra(calls)
                let srv = await new WComorMqttServer({
                    port,
                    portWeb,
                    authenticate: (token) => inject.authenticate ? inject.authenticate(token) : true,
                    filterFuncs: (token, funcs) => inject.filterFuncs ? inject.filterFuncs() : funcs,
                    onClientChange: () => inject.onClientChange ? inject.onClientChange() : undefined,
                    funcs: { add: ({ p1, p2 }) => p1 + p2 },
                    ...given,
                })
                let done = null
                try {
                    done = await site[3]({ hooks, inject, ports: { port, portWeb } })
                    await waitUntil(() => calls.length + got.warns.length >= 1, `${site[0]} must be reported`, 5000)
                    await flush(3)
                    return { calls: calls.slice(), warns: got.warns.slice() }
                }
                finally {
                    inject.onClientChange = null
                    if (done) {
                        done()
                    }
                    await srv.close()
                }
            })
        }, {
            wrapOpt: function(opt) {
                return {
                    ...opt,
                    authenticate: function(client, username, password, callback) {
                        opt.authenticate(client, username, password, inject.connackThrow
                            ? function() {
                                throw boom('x')
                            }
                            : callback)
                    },
                }
            },
        })
    }

    for (let site of sites) {
        let [name, reason, label] = site
        let msg = `[${TAG}] ${label}`
        let info = { fn: TAG, reason, errType: 'TypeError', errCode: 'ECONNRESET' }
        let raw = 'RAW-x password=***'

        it(`T14 ${name}: funLog恰收到一次(標籤, { fn, reason, errType, errCode }, 遮蔽憑證後之錯誤), 不另輸出至console.warn`, async function() {
            let { calls, warns } = await run(site, (calls) => ({
                funLog: (...args) => calls.push(args),
                logDetail: true, //給了funLog者不受其影響
            }))
            assert.equal(calls.length, 1)
            assert.equal(calls[0].length, 3)
            assert.equal(calls[0][0], msg)
            assert.deepEqual(calls[0][1], info)
            assert.ok(calls[0][2] instanceof Error)
            assert.equal(calls[0][2].message, raw)
            assert.ok(!JSON.stringify(toLogRecord(calls[0])).includes('hunter2pw'))
            assert.deepEqual(warns, [])
            assert.deepEqual(un.list, [])
        })

        it(`T14 ${name}: 未給funLog者以console.warn輸出(標籤, 同一第2引數); logDetail恰為true時第2引數改為遮蔽憑證後之錯誤`, async function() {
            for (let given of [{}, { funLog: 5 }, { logDetail: false }, { logDetail: 1 }, { logDetail: 'true' }]) {
                let { warns } = await run(site, () => given)
                assert.deepEqual(warns, [[msg, info]], JSON.stringify(given))
            }
            let { warns } = await run(site, () => ({ logDetail: true }))
            assert.equal(warns.length, 1)
            assert.equal(warns[0].length, 2)
            assert.equal(warns[0][0], msg)
            assert.ok(warns[0][1] instanceof Error)
            assert.equal(warns[0][1].message, raw)
            assert.deepEqual(un.list, [])
        })
    }

    it('T14 errCode只在代碼為允許之系統錯誤代碼時才有此鍵', async function() {
        for (let [code, has] of [['ECONNRESET', true], ['MY_CODE', false], [undefined, false]]) {
            let site = ['', '', '', async function({ hooks }) {
                hooks.broker.emit('error', Object.assign(new Error('x'), code === undefined ? {} : { code }))
            }]
            let { calls } = await run(site, (calls) => ({ funLog: (...args) => calls.push(args) }))
            assert.deepEqual(calls[0][1], { fn: TAG, reason: 'broker', errType: 'Error', ...(has ? { errCode: code } : {}) })
        }
    })

    it('T14 繼承而來之funLog與logDetail不採用(只讀opt自有之鍵)', async function() {
        let calls = []
        let proto = Object.prototype
        await withConsole(async function(got) {
            let [port, portWeb] = await getFreePorts(2)
            try {
                Object.defineProperty(proto, 'funLog', { configurable: true, enumerable: false, writable: true, value: (...args) => calls.push(args) })
                let srv = await new WComorMqttServer({ port, portWeb })
                await srv.close()
            }
            finally {
                delete proto.funLog
            }
            assert.equal(calls.length, 0)
            assert.equal(got.warns.length, 1)
        })
    })

})
