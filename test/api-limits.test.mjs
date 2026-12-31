import assert from 'assert'
import { mock } from 'node:test'
import { Aedes } from 'aedes'
import { startServerFree, startClient, closeClients, withTimeout, makeFuncs } from './tools/helper.mjs'
import { connectRaw, subscribeRaw, unsubscribeRaw, encConnect, encSubscribe, encUnsubscribe, encPublish, encDisconnect, openRaw } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈訂閱數上限〉〈MQTT協定版本〉, sgud/rule/rulebook_server.md R18、R19):
//  每個連線之訂閱過濾式數上限為opt.maxSubscriptions(未給或無效取10), 超出之過濾式該主題之SUBACK為失敗碼128, 連線不中斷, 且不核准(不得發布到該通道)
//  authorizeSubscribe之每條路徑皆回呼: 被拒、出錯、超出上限、還原訂閱後, 同一連線之下一個SUBSCRIBE仍被處理
//  只接受MQTT 3.1與3.1.1, 其餘版本(MQTT 5.0)回CONNACK 1後中斷連線
//port皆由listen(0)取得


//channels, 產生n個相異之字面通道, 回傳[[主題, qos], ...]
function channels(prefix, n) {
    let list = []
    for (let i = 0; i < n; i++) {
        list.push([`topic|${prefix}-${i}`, 1])
    }
    return list
}


//grantedOf, 依SUBACK回傳碼分出核准與被拒之主題序位
function grantedOf(granted) {
    return granted.map(function(v) {
        return v === 128 ? 'refused' : 'granted'
    })
}


//subackWaiter, 須於送出封包前(或同一同步段內)呼叫, 回傳等待id之SUBACK之Promise
function subackWaiter(s, id) {
    return s.waitFor(function(p) {
        return p.type === 'suback' && p.id === id
    })
}


for (let transport of ['tcp', 'ws']) {
    describe(`api-limits[${transport}]: 訂閱數上限(maxSubscriptions)`, function() {

        let socks = []
        let srvs = []
        let seq = 0

        after(async function() {
            for (let s of socks) {
                s.end()
            }
            await closeClients()
            for (let srv of srvs) {
                await srv.close()
            }
        })

        //server, 以listen(0)啟動伺服器, 回傳{ ports, srv, log }
        async function server(extra = {}) {
            let r = await startServerFree(extra)
            srvs.push(r.srv)
            return { ports: { port: r.port, portWeb: r.portWeb, ws: transport === 'ws' }, srv: r.srv, log: r.log }
        }

        //conn, 原始連線(此傳輸)並完成CONNECT
        async function conn(ports, connectOpt = {}) {
            seq++
            let r = await connectRaw(ports, { clientId: `lm-${transport}-${seq}`, username: 'tok', ...connectOpt })
            socks.push(r.s)
            assert.strictEqual(r.ack.returnCode, 0, 'connect must be accepted')
            return r.s
        }

        it('預設上限10: 單一SUBSCRIBE帶2000個相異通道, 只核准前10個, 其餘SUBACK為128, 連線不中斷, 其他連線仍可服務(GHSA-7rcr-g932-x8pv)', async function() {
            //spec: 超出上限之過濾式SUBACK為128且不核准, 連線不中斷
            let { ports } = await server()
            let s = await conn(ports)
            let list = channels('flood', 2000)
            let granted = await subscribeRaw(s, list)
            assert.strictEqual(granted.length, 2000)
            assert.deepStrictEqual(grantedOf(granted.slice(0, 10)), new Array(10).fill('granted'))
            assert.deepStrictEqual(grantedOf(granted.slice(10)), new Array(1990).fill('refused'))
            assert.strictEqual(s.closed, false)

            //其他連線之訂閱不受影響(上限以連線計)
            let other = await conn(ports)
            assert.deepStrictEqual(await subscribeRaw(other, [['topic|other-own', 1]]), [1])
        })

        it('逐一訂閱: 第10個核准、第11個為128; 被拒之通道未核准(對其發布即中斷連線), 已核准之通道可發布', async function() {
            //spec: 超出上限之過濾式不核准, 只能發布到核准之通道
            let { ports } = await server()
            let s = await conn(ports)
            for (let i = 0; i < 10; i++) {
                assert.deepStrictEqual(await subscribeRaw(s, [[`topic|seq-${transport}-${i}`, 1]]), [1], `subscription ${i + 1}`)
            }
            assert.deepStrictEqual(await subscribeRaw(s, [[`topic|seq-${transport}-10`, 1]]), [128])
            assert.strictEqual(s.closed, false)

            //已核准者可發布(回送到自己)
            let p = s.waitFor(function(v) {
                return v.type === 'publish' && v.payload === 'echo-approved'
            })
            s.send(encPublish(`topic|seq-${transport}-9`, 'echo-approved'))
            assert.ok((await p) !== null)

            //超出上限者未核准, 發布即中斷
            s.send(encPublish(`topic|seq-${transport}-10`, 'x'))
            await withTimeout(s.closedPm, 10000, 'close after publishing to unapproved channel')
        })

        it('取消訂閱釋出名額; 已訂閱之主題重新訂閱不另占名額', async function() {
            //spec: 上限計算相異且目前訂閱中之過濾式
            let { ports } = await server()
            let s = await conn(ports)
            let list = channels(`free-${transport}`, 10)
            assert.deepStrictEqual(await subscribeRaw(s, list), new Array(10).fill(1))

            //已訂閱者重送(含不同qos)仍核准
            assert.deepStrictEqual(await subscribeRaw(s, [[list[0][0], 1]]), [1])
            assert.deepStrictEqual(await subscribeRaw(s, [[list[1][0], 0]]), [0])

            //滿額時之新主題被拒, 取消一個後可訂
            assert.deepStrictEqual(await subscribeRaw(s, [['topic|free-extra', 1]]), [128])
            assert.strictEqual(await unsubscribeRaw(s, [list[0][0]]), true)
            assert.deepStrictEqual(await subscribeRaw(s, [['topic|free-extra', 1]]), [1])
        })

        it('opt.maxSubscriptions=2與數字字串"2": 第3個為128; 1: 第2個為128', async function() {
            //spec: opt.maxSubscriptions指定上限, 須為正整數(字串型整數亦可)
            for (let [value, max] of [[2, 2], ['2', 2], [' 2 ', 2], [1, 1]]) {
                let { ports } = await server({ maxSubscriptions: value })
                let s = await conn(ports)
                let list = channels(`cap-${transport}-${max}-${seq}`, max + 1)
                let granted = await subscribeRaw(s, list)
                assert.deepStrictEqual(grantedOf(granted), [...new Array(max).fill('granted'), 'refused'], `value[${value}]`)
            }
        })

        it('被授權拒絕之過濾式不累積占用名額(分屬不同封包時)', async function() {
            //spec: 上限計算目前訂閱中之過濾式, 被拒者未成為訂閱
            let { ports } = await server({ maxSubscriptions: 2 })
            let s = await conn(ports)
            for (let t of ['#', 'foo', '$SYS/#']) {
                assert.deepStrictEqual(await subscribeRaw(s, [[t, 1]]), [128])
            }
            assert.deepStrictEqual(await subscribeRaw(s, channels(`deny-${transport}`, 2)), [1, 1])
        })

    })
}


describe('api-limits: maxSubscriptions之選項讀取', function() {

    let socks = []
    let srvs = []
    let seq = 0

    after(async function() {
        for (let s of socks) {
            s.end()
        }
        await closeClients()
        for (let srv of srvs) {
            await srv.close()
        }
    })

    async function subscribeEleven(extra) {
        let r = await startServerFree(extra)
        srvs.push(r.srv)
        seq++
        let c = await connectRaw({ port: r.port, portWeb: r.portWeb }, { clientId: `opt-${seq}`, username: 'tok' })
        socks.push(c.s)
        assert.strictEqual(c.ack.returnCode, 0)
        return grantedOf(await subscribeRaw(c.s, channels(`optread-${seq}`, 11)))
    }

    it('未給、null與無效值(0、-1、1.5、"abc"、NaN、Infinity、true、[]、{})一律取預設10, 不拒絕啟動, 亦不成為不限', async function() {
        //spec: 給了而無效者取預設10(不取0之不限)
        let expected = [...new Array(10).fill('granted'), 'refused']
        for (let v of [undefined, null, 0, -1, 1.5, 'abc', '', NaN, Infinity, true, [], {}]) {
            assert.deepStrictEqual(await subscribeEleven({ maxSubscriptions: v }), expected, `value[${String(v)}]`)
        }
    })

    it('大於預設值之上限生效: 1000時11個全數核准', async function() {
        //spec: opt.maxSubscriptions指定上限
        assert.deepStrictEqual(await subscribeEleven({ maxSubscriptions: 1000 }), new Array(11).fill('granted'))
    })

    it('debug為true且給了無效值時經funLog警告一次: 固定詞彙、不含傳入之值', async function() {
        //spec: opt無效之警告須opt.debug為true才輸出
        let warns = []
        let extra = {
            maxSubscriptions: 'secret-value-xyz',
            debug: true,
            funLog: function(msg, info) {
                warns.push({ msg, info })
            },
        }
        await subscribeEleven(extra)
        let hit = warns.filter(function(w) {
            return w.info.key === 'maxSubscriptions'
        })
        assert.strictEqual(hit.length, 1)
        assert.strictEqual(hit[0].msg, '[w-comor-mqtt WComorMqttServer] invalid opt.maxSubscriptions: must be a positive integer, using default 10')
        assert.ok(!hit[0].msg.includes('secret-value-xyz'))
    })

})


//injectSubscribeError, 使authorizeSubscribe於核准該主題時拋錯(Set.prototype.add對該主題拋錯), 回傳{ hits, restore }
function injectSubscribeError(topic) {
    let add = Set.prototype.add
    let hits = { n: 0 }
    let m = mock.method(Set.prototype, 'add', function(v) {
        if (v === topic) {
            hits.n++
            throw new Error('injected approve failure')
        }
        return add.call(this, v)
    })
    return {
        hits,
        restore: function() {
            m.mock.restore()
        },
    }
}


for (let transport of ['tcp', 'ws']) {
    describe(`api-limits[${transport}]: authorizeSubscribe每條路徑皆回呼(同一連線之下一個SUBSCRIBE仍被處理)`, function() {

        let socks = []
        let srv = null
        let ports = null
        let seq = 0

        before(async function() {
            let r = await startServerFree({ maxSubscriptions: 3 })
            srv = r.srv
            ports = { port: r.port, portWeb: r.portWeb, ws: transport === 'ws' }
        })

        after(async function() {
            for (let s of socks) {
                s.end()
            }
            await srv.close()
        })

        async function conn(connectOpt = {}) {
            seq++
            let r = await connectRaw(ports, { clientId: `cb-${transport}-${seq}`, username: 'tok', ...connectOpt })
            socks.push(r.s)
            assert.strictEqual(r.ack.returnCode, 0)
            return r.s
        }

        //pipelined, 兩個SUBSCRIBE封包一次寫出(不等第一個之SUBACK), 回傳兩者之granted
        async function pipelined(s, first, second) {
            s.send(Buffer.concat([encSubscribe(1, first), encSubscribe(2, second)]))
            let w1 = subackWaiter(s, 1)
            let w2 = subackWaiter(s, 2)
            let [a, b] = await Promise.all([w1, w2])
            assert.ok(a !== null && b !== null, 'both SUBACK must arrive')
            return [a.granted, b.granted]
        }

        it('被拒之路徑: 非字面通道後緊接之SUBSCRIBE仍處理', async function() {
            //spec: 被拒以SUBACK失敗碼回覆且連線不中斷
            let s = await conn()
            let [a, b] = await pipelined(s, [['#', 1]], [[`topic|after-deny-${seq}`, 1]])
            assert.deepStrictEqual(a, [128])
            assert.deepStrictEqual(b, [1])
        })

        it('出錯之路徑: 核准時拋錯者回128(不核准), 其後之SUBSCRIBE仍處理', async function() {
            //spec: 授權判斷出錯視為拒絕, 不中斷連線亦不擋住後續訂閱
            let s = await conn()
            let boom = `topic|boom-${transport}`
            let inj = injectSubscribeError(boom)
            try {
                let [a, b] = await pipelined(s, [[boom, 1]], [[`topic|after-err-${seq}`, 1]])
                assert.strictEqual(inj.hits.n, 1, 'injected failure must be reached')
                assert.deepStrictEqual(a, [128])
                assert.deepStrictEqual(b, [1])
            }
            finally {
                inj.restore()
            }
            //該通道未核准, 發布即中斷
            s.send(encPublish(boom, 'x'))
            await withTimeout(s.closedPm, 10000, 'close after publishing to failed channel')
        })

        it('超出上限之路徑: 超額之SUBSCRIBE後緊接之UNSUBSCRIBE與SUBSCRIBE仍處理', async function() {
            //spec: 超出上限以SUBACK失敗碼回覆, 依序處理不受影響
            let s = await conn()
            assert.deepStrictEqual(await subscribeRaw(s, channels(`q-${transport}-${seq}`, 3)), [1, 1, 1])
            s.send(Buffer.concat([
                encSubscribe(1, [[`topic|over-${seq}`, 1]]),
                encUnsubscribe(2, [`topic|q-${transport}-${seq}-0`]),
                encSubscribe(3, [[`topic|after-over-${seq}`, 1]]),
            ]))
            let w1 = subackWaiter(s, 1)
            let w2 = s.waitFor(function(p) {
                return p.type === 'unsuback' && p.id === 2
            })
            let w3 = subackWaiter(s, 3)
            let [a, u, c] = await Promise.all([w1, w2, w3])
            assert.deepStrictEqual(a.granted, [128])
            assert.ok(u !== null)
            assert.deepStrictEqual(c.granted, [1])
        })

        it('還原訂閱之路徑(clean: false): 不核准之還原不擋住CONNACK與其後之SUBSCRIBE', async function() {
            //spec: 由持久化還原之訂閱不核准, 使用者端連線後重新訂閱
            seq++
            let clientId = `cb-restore-${transport}-${seq}`
            let ch = `topic|restore-${transport}-${seq}`
            let c1 = await connectRaw(ports, { clientId, username: 'tok', clean: false })
            socks.push(c1.s)
            assert.deepStrictEqual(await subscribeRaw(c1.s, [[ch, 1]]), [1])
            c1.s.send(encDisconnect())
            await withTimeout(c1.s.closedPm, 10000, 'first connection closed')

            let c2 = await connectRaw(ports, { clientId, username: 'tok', clean: false })
            socks.push(c2.s)
            assert.ok(c2.ack !== null, 'CONNACK must arrive after restore')
            assert.strictEqual(c2.ack.returnCode, 0)
            let [a, b] = await pipelined(c2.s, [[ch, 1]], [[`topic|restore2-${seq}`, 1]])
            assert.deepStrictEqual(a, [1])
            assert.deepStrictEqual(b, [1])
        })

    })
}


describe('api-limits: 被拒之訂閱不寫入持久訂閱(clean: false)', function() {

    let socks = []
    let srv = null
    let ports = null
    let broker = null
    let createBroker = Aedes.createBroker

    before(async function() {
        //取得本服務建立之broker實例, 以讀取其持久化之訂閱
        Aedes.createBroker = async function(opts) {
            broker = await createBroker.call(Aedes, opts)
            return broker
        }
        try {
            let r = await startServerFree()
            srv = r.srv
            ports = { port: r.port, portWeb: r.portWeb }
        }
        finally {
            Aedes.createBroker = createBroker
        }
    })

    after(async function() {
        for (let s of socks) {
            s.end()
        }
        await srv.close()
    })

    it('混合訂閱封包: 只有核准之通道寫入持久訂閱, 被拒之主題不寫入(GHSA-mc7q-4fqm-xcc7)', async function() {
        //spec: 被拒之主題不成為訂閱, 離線期間不為其累積訊息
        let clientId = 'persist-mixed'
        let c = await connectRaw(ports, { clientId, username: 'tok', clean: false })
        socks.push(c.s)
        assert.deepStrictEqual(await subscribeRaw(c.s, [['#', 1], ['topic|persist-own', 1]]), [128, 1])
        let subs = await broker.persistence.subscriptionsByClient({ id: clientId })
        assert.deepStrictEqual(subs.map((v) => v.topic), ['topic|persist-own'])
    })

})


for (let transport of ['tcp', 'ws']) {
    describe(`api-limits[${transport}]: MQTT協定版本`, function() {

        let socks = []
        let srv = null
        let log = null
        let ports = null

        before(async function() {
            let r = await startServerFree()
            srv = r.srv
            log = r.log
            ports = { port: r.port, portWeb: r.portWeb, ws: transport === 'ws' }
        })

        after(async function() {
            for (let s of socks) {
                s.end()
            }
            await srv.close()
        })

        it('MQTT 3.1(MQIsdp)與3.1.1接受並可訂閱字面通道', async function() {
            //spec: 只接受MQTT 3.1與3.1.1
            for (let version of [3, 4]) {
                let { s, ack } = await connectRaw(ports, { clientId: `v${version}-${transport}`, username: 'tok', version })
                socks.push(s)
                assert.strictEqual(ack.returnCode, 0, `version ${version}`)
                assert.deepStrictEqual(await subscribeRaw(s, [[`topic|v${version}-${transport}`, 1]]), [1])
            }
        })

        it('MQTT 5.0: 回CONNACK 1後中斷連線, 不呼叫authenticate, 連線數不變, 之後3.1.1仍可連線', async function() {
            //spec: 其餘版本回CONNACK 1(不支援之協定版本)後中斷連線
            let tokens = log.datas('token').length
            let clients = log.datas('clients').length
            let s = await openRaw(ports)
            socks.push(s)
            s.send(encConnect({ clientId: `v5-${transport}`, username: 'tok', version: 5 }))
            await withTimeout(s.closedPm, 10000, 'v5 connection closed')
            assert.deepStrictEqual(s.packets, [{ type: 'connack', sessionPresent: false, returnCode: 1 }], 'CONNACK 1 for MQTT 5')
            assert.strictEqual(log.datas('token').length, tokens, 'authenticate must not be called')
            assert.strictEqual(log.datas('clients').length, clients, 'client must not be registered')

            let c = await connectRaw(ports, { clientId: `after-v5-${transport}`, username: 'tok' })
            socks.push(c.s)
            assert.strictEqual(c.ack.returnCode, 0)
            //正向對照: 被接受之版本確實呼叫authenticate, 故上列「未呼叫」之斷言有鑑別力
            assert.strictEqual(log.datas('token').length, tokens + 1)
        })

    })
}


describe('api-limits: 大型訊息與本套件使用端(預設之封包大小上限內)', function() {

    let srv = null
    let ports = null

    before(async function() {
        //本套件之使用端每個連線只訂閱一個通道, 上限設1亦可正常使用
        let r = await startServerFree({ maxSubscriptions: 1, funcs: makeFuncs() })
        srv = r.srv
        ports = { port: r.port, portWeb: r.portWeb }
    })

    after(async function() {
        await closeClients()
        await srv.close()
    })

    it('maxSubscriptions=1時本套件之使用端可呼叫函數, 2MB輸入可往返(TCP與WebSocket)', async function() {
        //spec: 單一封包至多opt.maxMessageBytes(預設104857600)位元組, 其內者照收; 每個使用端連線訂閱一個通道
        let big = 'x'.repeat(2 * 1024 * 1024)
        for (let url of [`mqtt://127.0.0.1:${ports.port}`, `ws://127.0.0.1:${ports.portWeb}`]) {
            let c = startClient(url, 'tok')
            let wo = await withTimeout(c.pm, 30000, `client ready ${url}`)
            let out = await withTimeout(wo.echo({ big }), 30000, `echo big ${url}`)
            assert.strictEqual(out.big.length, big.length)
            assert.strictEqual(out.big, big)
        }
    })

})
