import assert from 'assert/strict'
import net from 'net'
import { inspect } from 'util'
import attempt from 'lodash-es/attempt.js'
import isError from 'lodash-es/isError.js'
import toPath from 'lodash-es/toPath.js'
import { MqttClient } from 'mqtt'
import WComorMqttClient from '../src/WComorMqttClient.mjs'
import { createEventLog, withTimeout, waitUntil, startServer, startClient, closeClients, makeFuncs } from './tools/helper.mjs'
import { resetWarned, startServerLogged, startFakeBroker, startReceiver, runChild, watchUnhandled, withMockTimers, flush } from './tools/kit.mjs'
import { withNames, runNames, bindInChild } from './tools/bindHelper.mjs'


//spec(src/WComorMqttClient.mjs jsdoc; sgud/rule/rulebook_client.md R13、R17與〈使用者端之錯誤〉〈名單綁定〉):
//  opt.url給了而無效(含不是〔協定://主機〕之形式、協定不在所列七種、主機含會被下層截斷之字元與無法解析者)、或首次建立連線即拋錯者, 以固定訊息reject建構之Promise並停止: 不連線、不起計時器、不呼叫任何回呼; 前者亦不讀其餘之鍵
//  opt.url之協定可用mqtt、mqtts、tcp、ssl、tls、ws、wss(不分大小寫), 皆連往所寫之主機; 其後之部分不限, 但去頭尾空白後任何一處含空白、控制字元或看不見之格式字元者不收; 使用者名稱與密碼內之/、\、?、#須以百分比編碼, 未編碼者即為主機段之結束
//  opt.url之主機為IPv6者, 各協定於Node.js與瀏覽器皆可連線
//  對端以reject旗標回覆者以W_COMOR_REMOTE_ERROR失敗, 訊息為其err之文字, 無文字者為'unknown error'; name與code有給者分別為remoteName與remoteCode
//  取得函數名稱清單失敗: opt.error每條連線恰收到一次, 連線不中斷, 建構之Promise不落定; 等待名單期間斷線者只有opt.close, 無opt.error
//  識別碼相符而沒有output亦沒有reject(恰為true)之回覆, 該次呼叫以'invalid reply'失敗(案例見api-transfer); 自己之請求(帶func)之回送不處理
//  名單綁定: 只取字串, 名稱以路徑解讀, 結果與名單之次序無關; 上層名稱與其下層皆可用, 各層皆為一般物件; 與函數本身之屬性同名者、路徑只有then一段者、任一段為constructor、prototype、__proto__者略過, 其餘照綁, 皆不通知opt.error
//  close()後不再呼叫open、close、error、reconn, 含於opt.error回呼內呼叫close()者


const MSG_URL = 'invalid opt.url: must be a non-empty string'
const MSG_CONNECT = 'invalid opt.url: can not create a connection'
const MSG_TOKEN = 'invalid opt.token: must be a non-empty well-formed string'


//watchConnect, 執行fn期間記錄mqtt之connect()呼叫(client為該mqtt連線物件), impl給了則以之取代(供注入); 結束時還原
async function watchConnect(fn, impl) {
    let orig = MqttClient.prototype.connect
    let list = []
    MqttClient.prototype.connect = function(...args) {
        list.push({ host: this.options.hostname || this.options.host, port: Number(this.options.port), protocol: this.options.protocol, client: this })
        return impl ? impl.call(this, () => orig.apply(this, args), list.length) : orig.apply(this, args)
    }
    try {
        return await fn(list)
    }
    finally {
        MqttClient.prototype.connect = orig
    }
}


//noConnect, 供watchConnect取代connect()而不實際連線: 給未連線之底層, 使其後之關閉照常結束
function noConnect() {
    this.stream = new net.Socket()
    return this
}


//watchTimers, 執行fn期間記錄fn內同步段所起之計時器(毫秒數)
function watchTimers(fn) {
    let orig = globalThis.setTimeout
    let list = []
    globalThis.setTimeout = function(f, ms, ...args) {
        list.push(ms)
        return orig(f, ms, ...args)
    }
    try {
        return { value: fn(), list }
    }
    finally {
        globalThis.setTimeout = orig
    }
}


//hasIpv6, 本機是否有IPv6迴路: 只有位址不存在或不支援IPv6者為否, 其他錯誤拋出
async function hasIpv6() {
    let probe = net.createServer()
    let err = await new Promise(function(resolve) {
        probe.once('error', resolve)
        probe.listen(0, '::1', () => resolve(null))
    })
    if (err === null) {
        await new Promise((resolve) => probe.close(resolve))
        return true
    }
    if (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT') {
        return false
    }
    throw err
}
const IPV6 = await hasIpv6()


//track, 建立使用者端並記錄其落定狀態與回呼
function track(opt) {
    let log = createEventLog()
    let pm = new WComorMqttClient({
        token: 'ok',
        open: () => log.push('open'),
        close: () => log.push('close'),
        error: (e) => log.push('error', e),
        reconn: () => log.push('reconn'),
        ...opt,
    })
    let st = { state: 'pending' }
    pm.then(function(v) {
        st.state = 'resolved'
        st.value = v
    }, function(e) {
        st.state = 'rejected'
        st.value = e
    })
    return { pm, log, st }
}


describe('api-client: opt.url之檢查', function() {

    it('T15 給了而無效之10種值: 以固定訊息reject, 不連線、不起計時器、不讀其餘之鍵、不呼叫回呼, close()仍可呼叫', async function() {
        let table = [
            ['空字串', () => ''],
            ['0', () => 0],
            ['123', () => 123],
            ['true', () => true],
            ['物件', () => ({})],
            ['陣列', () => []],
            ['函數', () => () => 'mqtt://127.0.0.1'],
            ['Symbol', () => Symbol('u')],
            ['包裝字串', () => Object('mqtt://127.0.0.1:1')],
            ['存取器拋錯', () => {
                throw new Error('URL-SENTINEL')
            }],
        ]
        await watchConnect(async function(connects) {
            for (let [name, get] of table) {
                let reads = []
                let opt = { token: 'ok' }
                Object.defineProperty(opt, 'url', { enumerable: true, get })
                for (let k of ['open', 'close', 'error', 'reconn']) {
                    Object.defineProperty(opt, k, {
                        enumerable: true,
                        get: function() {
                            reads.push(k)
                            return function() {
                                reads.push(`${k}()`)
                            }
                        },
                    })
                }
                let { value: pm, list: timers } = watchTimers(() => new WComorMqttClient(opt))
                await assert.rejects(withTimeout(pm, 5000, name), { message: MSG_URL }, name)
                assert.deepEqual(timers, [], name)
                assert.deepEqual(reads, [], name)
                await withTimeout(pm.close(), 5000, `${name} close`)
            }
            assert.deepEqual(connects, [])
        })
    })

    it('T15 不是〔協定://主機〕之形式、協定不在所列七種、主機含英數與- _ .以外之字元或過長、埠為0或無法解析之網址: 以固定訊息(不含該網址)reject, 不連線、不起計時器、不讀其餘之鍵', async function() {
        await watchConnect(async function(connects) {
            for (let url of [
                'localhost:8080', 'iot.example:8080', '127.0.0.1:8080', '127.0.0.1', '//127.0.0.1:8080', //漏寫協定
                'mqtt:127.0.0.1:8080', 'mqtt:/127.0.0.1:1', 'mqtt:///127.0.0.1:1', 'mqtt:////127.0.0.1:1', //斜線數不對
                'ws:127.0.0.1:1', 'ws:/127.0.0.1:1', 'ws:///127.0.0.1:1', 'ws:////127.0.0.1:1', 'wss:/127.0.0.1:1', 'wss:///127.0.0.1:1', 'WS:/127.0.0.1:1', ' ws:/127.0.0.1:1',
                'ws:\\\\127.0.0.1:1', 'ws:/\\127.0.0.1:1', 'ws://\\127.0.0.1:1', 'ws:/\t/127.0.0.1:1', 'ws://\t/127.0.0.1:1', //以反斜線或Tab充當或隔開斜線
                'mqtt://', 'ws://', 'mqtt:///x', 'mqtt://:8080', 'ws://:8090', 'mqtt://u:p@', '/mqtt', //不含主機
                'not a url', ' ', 'mqtt://127.0.0.1:99999', 'mqtt://a b:1', //無法解析

                //協定不在所列七種, 含與所列者只差起首、結尾或中段者
                ...['http', 'https', 'HTTP', 'ftp', 'mqtt+unix', 'mqtts+unix', 'ws+unix', 'wss+unix', 'wx', 'wxs', 'wsx', 'ali', 'alis', 'mqttx', 'mqttss', 'xmqtt', 'mqt', 'tcps', 'xtcp', 'ssls', 'tlsv1', 'wsss', 'xws', 'w', 's', 'mqttws', 'mqtt-ws', 'mqtt.ws'].map((v) => `${v}://127.0.0.1:1/x`),
                'mqtt+unix:///x/y', 'ws+unix:///x/y',

                //去頭尾空白後任何一處含空白、控制字元或格式字元: 各處各一
                ...[' ', '\t', '\n', '\r', '\v', '\f', '\u00a0', '\u2028', '\u3000', '\ufeff', '\0', '\x01', '\x1f', '\x7f', '\x85', '\x9f', '\u200b', '\u00ad', '\u2060', '\u200d', '\u202e'].flatMap((v) => [`mq${v}tt://srv:1`, `mqtt:/${v}/srv:1`, `mqtt://${v}srv:1`, `mqtt://s${v}rv:1`, `mqtt://srv${v}:1`, `mqtt://srv:${v}1`, `mqtt://srv:1${v}/`, `mqtt://u${v}:p@srv:1`, `ws://s${v}rv:1`, `ws://srv:1/a${v}b`, `ws://srv:1/?a${v}b`, `ws://srv:1/#a${v}b`, `ws://[::${v}1]:1`]),

                //帳密內未編碼之/、\、?、#: 其前者為主機段
                ...['/', '\\', '?', '#'].flatMap((v) => [`mqtt://u:p${v}x@srv:1`, `ws://u:p${v}x@srv:1`]),

                //主機過長(總長逾253, 單段逾63)、埠為0
                ...[`${'a'.repeat(63)}.`.repeat(3) + 'a'.repeat(62), 'a'.repeat(300), 'a'.repeat(64), `srv.${'a'.repeat(64)}.x`].flatMap((v) => [`mqtt://${v}:1`, `ws://${v}:1`]),
                'mqtt://srv:0', 'ws://srv:00', 'mqtt://srv:65536', 'mqtt://srv:1x', 'mqtt://srv:-1',

                //主機含不收之字元: 起首、中段、結尾, 各於不經與經WebSocket之協定
                ...['%73', '{', '}', '"', '\'', '`', ';', '!', '$', '&', '(', ')', '*', ',', '=', '~', '+'].flatMap((v) => [`${v}srv`, `s${v}rv`, `srv${v}`]).flatMap((v) => [`mqtt://${v}:1`, `ws://${v}:1`]),
                `mqtt://\${host}:1`, 'mqtt://%31%32%37.0.0.1:1', 'mqtt://127.0.0.1%2e:1', 'mqtt://u:p@127.0.0.1;x:1', 'mqtt://u;{x}@127.0.0.1;x:1', 'mqtt://127.0.0.1;x', 'mqtt://127.0.0.1;',
                'mqtt://127.0.0.1;x:1/@y', 'mqtt://127.0.0.1;x:1\\@y', 'mqtt://127.0.0.1;x:1?@y', 'mqtt://127.0.0.1;x:1#@y', //主機之後才出現之@不使其成為帳密段
            ]) {
                let reads = []
                let opt = { token: 'ok', url }
                Object.defineProperty(opt, 'error', { enumerable: true, get: () => reads.push('error') })
                let { value: pm, list: timers } = watchTimers(() => new WComorMqttClient(opt))
                pm.catch(function() {})
                assert.equal(connects.length, 0, url)
                let err = await withTimeout(pm, 5000, url).then(() => null, (e) => e)
                assert.ok(err instanceof Error, url)
                assert.equal(err.message, MSG_CONNECT, url)
                assert.equal(err.cause, undefined, url)
                assert.deepEqual(timers, [], url)
                assert.deepEqual(reads, [], url)
                await withTimeout(pm.close(), 5000, `${url} close`)
            }
        }, noConnect)
    })

    it('T15 所列七種協定(不分大小寫)之網址: 連往所寫之主機與埠, 使用者名稱、密碼與路徑含特殊字元者照常; 主機以解析後之形式連線; 主機不是IPv6者不另給選項', async function() {
        await watchConnect(async function(connects) {
            for (let [url, host, port] of [
                ...['mqtt', 'mqtts', 'tcp', 'ssl', 'tls', 'ws', 'wss', 'MQTT', 'Mqtts', 'TCP', 'SSL', 'TLS', 'WS', 'WSS'].map((v) => [`${v}://127.0.0.1:1`, '127.0.0.1', 1]),
                ['mqtt://localhost', 'localhost', NaN], //未寫埠者由mqtt依協定取預設
                ['ws://localhost:1', 'localhost', 1],
                ['WS://localhost:1/x?y=1#z', 'localhost', 1],
                [' ws://localhost:1 ', 'localhost', 1],
                ['mqtt://localhost?x', 'localhost', NaN],
                ['mqtt://localhost#x', 'localhost', NaN],
                ['mqtt://localhost\\x', 'localhost', NaN],
                ['ws://localhost:1/a%20b;{c}?d=\'e\'&f="`#%;', 'localhost', 1],
                ['ws://localhost:1/a@127.0.0.1:2;x', 'localhost', 1],
                ['ws://localhost:1/a%0A%20b', 'localhost', 1], //空白與控制字元以百分比編碼者可用
                ['\t\r\n\u3000\ufeffws://localhost:1/a \t', 'localhost', 1], //頭尾空白先去除
                ...['%2F', '%5C', '%3F', '%23'].flatMap((v) => [`mqtt://u${v}:p${v}@localhost:1`, `ws://u${v}:p${v}@localhost:1`]).map((v) => [v, 'localhost', 1]), //帳密內之/、\、?、#編碼後可用
                ['ws://u:p@localhost:1', 'localhost', 1],
                ...['%20', '{', '}', '"', '\'', '`', ';'].flatMap((v) => [`mqtt://${v}u:${v}p${v}@localhost:1`, `ws://${v}u:${v}p${v}@localhost:1`]).map((v) => [v, 'localhost', 1]),
                ['mqtt://a@b;@localhost:1', 'localhost', 1], //最後一個@之前皆為帳密段
                ['mqtt://u%zz:100%@localhost:1', 'localhost', 1], //帳密不取用, 不是合法之百分號編碼者亦可
                ['mqtt://LocalHost:0080', 'localhost', 80],
                ['mqtt://中文.example:1', 'xn--fiq228c.example', 1],
                ['ws://中文.example:1', 'xn--fiq228c.example', 1],
                ['mqtt://s_r-v.example:65535', 's_r-v.example', 65535],
                ...[`${'a'.repeat(63)}.`.repeat(3) + 'a'.repeat(61)].flatMap((v) => [[`mqtt://${v}:1`, v, 1], [`ws://${v}:1`, v, 1]]), //總長253
            ]) {
                connects.length = 0
                let c = track({ url })
                assert.deepEqual(connects.map((v) => [v.host, v.port]), [[host, port]], url)
                assert.deepEqual(['hostname', 'transformWsUrl'].filter((k) => Object.hasOwn(connects[0].client.options, k)), [], url)
                await withTimeout(c.pm.close(), 5000, 'close')
                assert.equal(c.st.state, 'pending', url)
            }
        }, noConnect)
    })

    it('T15 主機含% { } " \' ` ;之網址: 所寫之埠與其他位址皆收不到連線; 只有使用者名稱或密碼含這些字元者, 照常連往所寫之主機並送出opt.token', async function() {
        let written = await startReceiver()
        let other = await startReceiver()
        let cs = []
        try {

            //連線之目標不是所寫之主機與埠者, 一律改導至other, 不實際連往他處
            await watchConnect(async function(connects) {
                let p = written.port
                for (let host of ['%31%32%37.0.0.1', '%6cocalhost', '{srv}', '"127.0.0.1"', '\'broker.example\'', '127.0.0.1;x', '127.0.0.1%2e', 's%72v', `\${host}`, 'srv;x', '`srv`']) {
                    for (let protocol of ['mqtt', 'ws']) {
                        let url = `${protocol}://${host}:${p}`
                        let c = track({ url })
                        cs.push(c)
                        await assert.rejects(withTimeout(c.pm, 5000, url), { message: MSG_CONNECT }, url)
                    }
                }
                assert.equal(connects.length, 0)

                //對照, 兩個收取者皆收得到: 同一伺服器依到達次序收取, 故此時各只有對照者即為前面皆未送達
                let urls = ['%7b', '{', '}', '"', '\'', '`', ';'].map((v) => `mqtt://${v}u:p${v}@127.0.0.1:${p}`)
                for (let url of [...urls, 'mqtt://127.0.0.1']) {
                    cs.push(track({ url, token: 'TOKEN-OK' }))
                }
                await waitUntil(() => [...written.conns, ...other.conns].filter((v) => v.includes('TOKEN-OK')).length >= urls.length + 1, 'both receivers get the token')
                assert.deepEqual([written.conns.length, other.conns.length], [urls.length, 1])
            }, function(go) {
                if ((this.options.hostname || this.options.host) !== '127.0.0.1' || Number(this.options.port) !== written.port) {
                    this.options.hostname = '127.0.0.1'
                    this.options.port = other.port
                }
                return go()
            })
        }
        finally {
            await Promise.all(cs.map((c) => c.pm.close()))
            await written.close()
            await other.close()
        }
    })

    it('T15 執行環境對非標準協定之網址不解析出主機者(較舊之瀏覽器): 判定相同', async function() {
        let orig = globalThis.URL
        globalThis.URL = class extends orig {
            get hostname() {
                return ['http:', 'https:', 'ws:', 'wss:', 'ftp:'].includes(this.protocol) ? super.hostname : ''
            }
        }
        try {
            assert.equal(new URL('mqtt://localhost:1').hostname, '', 'precondition')
            await watchConnect(async function(connects) {
                let c = track({ url: 'mqtt://localhost:1' })
                assert.deepEqual(connects.map((v) => [v.host, v.port]), [['localhost', 1]])
                await withTimeout(c.pm.close(), 5000, 'close')
                assert.equal(c.st.state, 'pending')
                connects.length = 0
                for (let url of ['localhost:1', 'mqtt://', 'mqtt:///localhost:1']) {
                    await assert.rejects(withTimeout(new WComorMqttClient({ url }), 5000, url), { message: MSG_CONNECT }, url)
                }
                assert.deepEqual(connects, [])
            }, noConnect)
        }
        finally {
            globalThis.URL = orig
        }
    })

    it('T15 主機為IPv6之網址: 經WebSocket者開啟帶方括號之網址(含路徑與查詢字串), 不經者以不帶方括號之主機連線; 其後重連所開啟之網址相同', async function() {

        //opens, 取得各次連線實際開啟之WebSocket網址(下層所記), 不經WebSocket者為undefined
        let opens = (connects) => connects.map((v) => v.client.stream && v.client.stream.url)

        await watchConnect(async function(connects) {
            for (let [url, open] of [
                ['ws://[::1]:1', 'ws://[::1]:1/'],
                ['wss://[::1]:1', 'wss://[::1]:1/'],
                [' WS://[::1]:1', 'ws://[::1]:1/'],
                ['ws://u:p@[0:0:0:0:0:0:0:1]:1/x?y=1#z', 'ws://[::1]:1/x?y=1'],
                ['mqtt://[::1]:1', undefined],
                ['tcp://[::1]:1', undefined],
                ['tls://[::1]:1', undefined],
            ]) {
                connects.length = 0
                let c = track({ url })
                try {
                    assert.deepEqual(opens(connects), [open], url)
                    let o = connects[0].client.options
                    assert.ok(net.isIPv6(o.hostname || o.host), url) //不帶方括號
                }
                finally {
                    await withTimeout(c.pm.close(), 5000, 'close')
                }
                assert.equal(c.st.state, 'pending', url)
            }

            //重連
            connects.length = 0
            await withMockTimers(async function(tick) {
                let c = track({ url: 'ws://[::1]:1/x?y=1' })
                try {
                    for (let i = 1; i <= 2; i++) {
                        await c.log.wait('close', i, 10000)
                        tick(5000)
                        await flush()
                        assert.equal(c.log.count('reconn'), i)
                    }
                    assert.deepEqual(opens(connects), Array(3).fill('ws://[::1]:1/x?y=1'))
                }
                finally {
                    await withTimeout(c.pm.close(), 5000, 'close')
                }
            })
        })
    })

    //沒有IPv6迴路者以固定理由略過(理由列於案名)
    let itIpv6 = IPV6 ? it : it.skip
    itIpv6(`T15 主機為IPv6之網址(兩個port): 可連線並呼叫, 連線驗證收到者為opt.token${IPV6 ? '' : '[略過: 本機沒有IPv6迴路(::1)]'}`, async function() {
        let logs = createEventLog()
        let r = await startServer(0, {
            portWeb: 0,
            host: '::1',
            authenticate: function(token) {
                logs.push('token', token)
                return true
            },
        })
        try {
            await watchConnect(async function(connects) {
                for (let [url, open] of [
                    [`mqtt://[::1]:${r.srv.port}`, undefined],
                    [`ws://[::1]:${r.srv.portWeb}`, `ws://[::1]:${r.srv.portWeb}/`],
                    [`ws://[0:0:0:0:0:0:0:1]:${r.srv.portWeb}`, `ws://[::1]:${r.srv.portWeb}/`],
                ]) {
                    connects.length = 0
                    let c = track({ url })
                    try {
                        let wo = await withTimeout(c.pm, 15000, url)
                        assert.equal(await withTimeout(wo.add({ p1: 1, p2: 2 }), 5000, url), 3, url)
                        assert.equal(c.log.count('error'), 0, url)
                        assert.deepEqual(connects.map((v) => v.client.stream.url), [open], url)
                    }
                    finally {
                        await c.pm.close()
                    }
                }
            })
            assert.deepEqual([...new Set(logs.datas('token'))], ['ok'])
        }
        finally {
            await r.srv.close()
        }
    })

    it('T15 於瀏覽器(mqtt之瀏覽器建置檔加替身WebSocket): 七種協定皆以WebSocket開啟所寫之主機, 主機為IPv6者帶方括號; 主機含不收之字元或過長者不開啟', async function() {
        let table = [
            ['mqtt', 'ws'], ['tcp', 'ws'], ['ws', 'ws'],
            ['mqtts', 'wss'], ['ssl', 'wss'], ['tls', 'wss'], ['wss', 'wss'],
        ].flatMap(([protocol, by]) => [
            [`${protocol}://[::1]:1`, `${by}://[::1]:1/`],
            [`${protocol}://[::1]`, `${by}://[::1]:${by === 'ws' ? 80 : 443}/`],
            [`${protocol}://localhost:1`, `${by}://localhost:1/`],
        ])
        table.push(
            ['mqtt://中文.example:1', 'ws://xn--fiq228c.example:1/'],
            ['mqtt://ＳＲＶ:1', 'ws://srv:1/'], //全形字母與大寫皆以解析後之形式連線
            ['ws://$u,:p%zz@srv:1/a/b?x=1', 'ws://srv:1/a/b?x=1'],
        )
        let refused = ['!', '$', '&', '(', ')', '*', ',', '=', '~', '+', ';', '{', '}'].flatMap((v) => [`mqtt://${v}srv:1`, `mqtt://s${v}rv:1`, `mqtt://srv${v}:1`])
        refused.push('mqtt://$host:1', 'mqtt://srv1,srv2:1', `mqtt://${'a'.repeat(300)}:1`, 'mqtt://srv:0')
        let rows = await runChild('browserChild.mjs', [JSON.stringify([...table.map(([url]) => url), ...refused])])
        assert.deepEqual(rows, [
            ...table.map(([url, open]) => ({ url, opened: [open], err: null })),
            ...refused.map((url) => ({ url, opened: [], err: MSG_CONNECT })),
        ])
    })

    it('T15 token與url皆無效者為token之訊息; 未給、undefined、null者仍連mqtt://localhost:8080', async function() {
        await watchConnect(async function(connects) {
            await assert.rejects(withTimeout(new WComorMqttClient({ token: '', url: '' }), 5000, 'both'), { message: MSG_TOKEN })
            assert.deepEqual(connects, [])
            for (let given of [{}, { url: undefined }, { url: null }]) {
                connects.length = 0
                let c = track(given)
                assert.deepEqual(connects.map((v) => [v.host, v.port, v.protocol]), [['localhost', 8080, 'mqtt']])
                await withTimeout(c.pm.close(), 5000, 'close')
                assert.equal(c.st.state, 'pending')
            }
        }, noConnect)
    })

    it('T15 已宣告之鍵不警告, 未宣告之鍵於debug為true時警告', async function() {
        resetWarned()
        let logs = []
        await watchConnect(async function() {
            let pm = new WComorMqttClient({
                url: 'mqtt://127.0.0.1:1',
                token: 'ok',
                open: function() {},
                close: function() {},
                error: function() {},
                reconn: function() {},
                debug: true,
                funLog: (...args) => logs.push(args),
                tokne: 'x',
            })
            await pm.close()
        }, noConnect)
        let fn = 'w-comor-mqtt WComorMqttClient'
        assert.deepEqual(logs, [[`[${fn}] invalid opt.tokne: unknown option, ignored`, { fn, reason: 'unknown', key: 'tokne' }]])
    })

    it('T16 首次建立連線即拋錯之網址: 以固定訊息(不含該網址)reject並停止, 不起計時器, reconn與error皆0次, 其後時間經過亦不重試', async function() {
        for (let url of ['not a url', ' ', 'mqtt://127.0.0.1:99999', 'mqtt://127.0.0.1:1', 'ws://127.0.0.1:1']) {

            //後二者為有效網址, 以注入使建立連線拋錯
            await watchConnect(async function() {
                await withMockTimers(async function(tick) {
                    let c = track({ url })
                    await flush()
                    assert.equal(c.st.state, 'rejected', url)
                    assert.equal(c.st.value.message, MSG_CONNECT, url)
                    tick(60000)
                    await flush()
                    assert.deepEqual(c.log.list, [], url)
                    await withTimeout(c.pm.close(), 5000, 'close')
                })
                let { value: pm, list: timers } = watchTimers(() => new WComorMqttClient({ url }))
                await assert.rejects(pm, { message: MSG_CONNECT }, url)
                assert.deepEqual(timers, [], url)
            }, function() {
                throw new Error('CONNECT-SENTINEL')
            })
        }
    })

    it('T16 重連中建立連線才拋錯者維持重連: 每5秒再試, 建構之Promise不落定', async function() {
        await withMockTimers(async function(tick) {
            await watchConnect(async function(connects) {
                let c = track({ url: 'mqtt://127.0.0.1:1' })
                await c.log.wait('close', 1)
                assert.equal(connects.length, 1)
                for (let i = 1; i <= 3; i++) {
                    tick(4999)
                    await flush()
                    assert.equal(c.log.count('reconn'), i - 1)
                    tick(1)
                    await flush()
                    assert.equal(c.log.count('reconn'), i)
                    assert.equal(connects.length, 1 + i)
                }
                assert.equal(c.st.state, 'pending')
                await withTimeout(c.pm.close(), 5000, 'close')
            }, function(go, n) {
                if (n > 1) {
                    throw new Error('CONNECT-SENTINEL')
                }
                return go()
            })
        })
    })

})


describe('api-client: 對端以reject旗標回覆', function() {

    let un = null

    beforeEach(function() {
        un = watchUnhandled()
    })

    afterEach(function() {
        un.stop()
    })

    it('T17 output之各種內容: 皆落定, 訊息為err之文字或unknown error, 帶remoteName與remoteCode者只在有給時才有該鍵; 其後之呼叫正常', async function() {
        const NO = Symbol('no output')
        let table = [
            [{ err: 'text' }, 'text'],
            [{ err: 5 }, '5'],
            [{ err: false }, 'false'],
            [{ err: '' }, 'unknown error'],
            [{}, 'unknown error'],
            [5, 'unknown error'],
            ['str', 'unknown error'],
            [null, 'unknown error'],
            [NO, 'unknown error'],
            [{ err: null }, 'unknown error'],
            [{ err: { a: 1 } }, '{"a":1}'],
            [{ err: ['a', 'b'] }, '["a","b"]'],
            [{ err: {} }, '{}'],
            [{ err: [] }, '[]'],
            [{ err: { message: 'm' } }, 'm'],
            [{ err: { message: '' } }, 'unknown error'],
            [{ err: { toString: 5 } }, '{"toString":5}'],
            [{ err: { toString: 1, valueOf: 1 } }, '{"toString":1,"valueOf":1}'],
            [{ err: 'e', name: 'N' }, 'e', { remoteName: 'N' }],
            [{ err: 'e', code: 'C' }, 'e', { remoteCode: 'C' }],
            [{ err: 'e', name: 'N', code: 7 }, 'e', { remoteName: 'N', remoteCode: 7 }],
            [{ err: 'e', name: null, code: null }, 'e', { remoteName: null, remoteCode: null }],
        ]
        let uncaught = []
        let next = null
        let b = await startFakeBroker(function(d, send) {
            if (d.func === 'getFuncs') {
                send({ _id: d._id, output: { sys: 'sys', funcs: ['f', 'ok'] } })
                return
            }
            if (d.func === 'ok') {
                send({ _id: d._id, output: 'fine' })
                return
            }
            send({ _id: d._id, reject: true, ...(next === NO ? {} : { output: next }) })
        })
        let c = track({ url: b.url })
        try {
            let wo = await withTimeout(c.pm, 15000, 'funcs')
            for (let [output, message, extra = {}] of table) {
                next = output
                let hint = output === NO ? 'no output' : JSON.stringify(output)
                let err = await withTimeout(wo.f(), 5000, hint).then(() => null, (e) => e)
                assert.ok(err instanceof Error, hint)
                assert.equal(err.code, 'W_COMOR_REMOTE_ERROR', hint)
                assert.equal(err.message, message, hint)
                for (let k of ['remoteName', 'remoteCode']) {
                    assert.equal(Object.hasOwn(err, k), Object.hasOwn(extra, k), `${hint} ${k}`)
                    assert.equal(err[k], extra[k], `${hint} ${k}`)
                }
                assert.equal(await withTimeout(wo.ok(), 5000, `${hint} next`), 'fine')
            }
            assert.deepEqual(uncaught, [])
            assert.deepEqual(un.list, [])
            assert.equal(c.log.count('error'), 0)
        }
        finally {
            await c.pm.close()
            await b.close()
        }
    })

    it('T17 自己之請求於同一通道之回送(含帶reject旗標非true者)、無法解析者: 不視為回覆', async function() {
        let topics = []
        let b = await startFakeBroker(async function(d, send, topic) {
            topics.push(topic)
            if (d.func === 'getFuncs') {
                send({ _id: d._id, output: { sys: 'sys', funcs: ['f'] } })
                return
            }

            //前四則皆不是回覆, 第五則才是
            await send(d)
            await send({ _id: d._id, func: d.func, reject: false })
            await send({ _id: d._id, func: '', reject: 1 })
            await send('not json')
            await b.marker(topic)
            state.push('marked')
            await send({ _id: d._id, output: 0 })
        })
        let state = []
        let c = track({ url: b.url })
        try {
            let wo = await withTimeout(c.pm, 15000, 'funcs')
            let r = await withTimeout(wo.f().then(function(v) {
                state.push('settled')
                return v
            }), 5000, 'f')
            assert.equal(r, 0)
            assert.deepEqual(state, ['marked', 'settled'])
            assert.deepEqual(un.list, [])
        }
        finally {
            await c.pm.close()
            await b.close()
        }
    })

})


describe('api-client: 取得函數名稱清單失敗', function() {

    let un = null

    beforeEach(function() {
        un = watchUnhandled()
    })

    afterEach(async function() {
        await closeClients()
        un.stop()
    })

    //assertOnce, opt.error恰收到n次, 皆為帶W_COMOR_REMOTE_ERROR之Error, 建構之Promise未決, 無close
    function assertOnce(log, st, n, message, hint) {
        let errs = log.datas('error')
        assert.equal(errs.length, n, hint)
        for (let err of errs) {
            assert.ok(err instanceof Error, hint)
            assert.equal(err.code, 'W_COMOR_REMOTE_ERROR', hint)
            assert.equal(err.message, message, hint)
        }
        assert.equal(st.state, 'pending', hint)
    }

    for (let [name, extra, message] of [
        ['驗證不通過', function(ctl) {
            //連線時通過而其後之請求不通過
            let n = 0
            ctl.reset = () => {
                n = 0
            }
            return { authenticate: () => ++n === 1 }
        }, 'can not authenticate token'],
        ['filterFuncs失敗', () => ({ filterFuncs: () => Promise.reject(new Error('FILTER-SENTINEL')) }), 'can not filter functions'],
    ]) {
        it(`T18 本版伺服器${name}: 首次與重連後各恰一次opt.error, 連線不中斷, Promise未決, close()之後不再有`, async function() {
            await withMockTimers(async function(tick) {
                let ctl = {}
                let r = await startServerLogged(extra(ctl))
                let c = track({ url: `mqtt://127.0.0.1:${r.port}` })
                try {
                    await c.log.wait('error', 1)
                    await flush(5)
                    assertOnce(c.log, c.st, 1, message, 'first')
                    assert.equal(c.log.count('close'), 0)
                    assert.equal(c.log.count('open'), 1)

                    //伺服器端中斷該連線, 5秒後重連再取一次
                    if (ctl.reset) {
                        ctl.reset()
                    }
                    await dropAll(r)
                    await c.log.wait('close', 1)
                    await flush()
                    tick(5000)
                    await c.log.wait('error', 2)
                    await flush(5)
                    assertOnce(c.log, c.st, 2, message, 'reconnected')
                    assert.equal(c.log.count('open'), 2)
                    assert.equal(c.log.count('close'), 1)

                    await withTimeout(c.pm.close(), 5000, 'close')
                    await flush(5)
                    assertOnce(c.log, c.st, 2, message, 'closed')
                    assert.deepEqual(un.list, [])
                }
                finally {
                    await c.pm.close()
                    await r.srv.close()
                }
            })
        })
    }

    for (let [name, reply, message] of [
        ['回覆{ err }而無reject旗標', { output: { err: 'can not authenticate token' } }, 'can not authenticate token'],
        ['funcs非陣列', { output: { sys: 'sys', funcs: 'xyz' } }, 'unknown error'],
        ['output無文字', { output: null }, 'unknown error'],
        ['有陣列而無sys', { output: { funcs: ['a'] } }, 'unknown error'],
        ['以reject旗標回覆而無output', { reject: true }, 'unknown error'],
    ]) {
        it(`T18 對端${name}: opt.error恰一次, Promise未決, 連線不中斷`, async function() {
            let marked = null
            let pmMarked = new Promise(function(resolve) {
                marked = resolve
            })
            let b = await startFakeBroker(async function(d, send, topic) {
                await send({ _id: d._id, ...reply })
                await b.marker(topic)
                marked()
            })
            let c = track({ url: b.url })
            try {
                await withTimeout(pmMarked, 15000, 'marker')
                await flush(3)
                assertOnce(c.log, c.st, 1, message, name)
                assert.equal(c.log.count('close'), 0)
                assert.deepEqual(un.list, [])
                await c.pm.close()
                await flush(3)
                assertOnce(c.log, c.st, 1, message, `${name} closed`)
            }
            finally {
                await c.pm.close()
                await b.close()
            }
        })
    }

    it('T18 於open回呼內即close()者: opt.error 0次', async function() {
        let r = await startServerLogged()
        try {
            let log = createEventLog()
            let pmClose = null
            let pm = new WComorMqttClient({
                url: `mqtt://127.0.0.1:${r.port}`,
                token: 'ok',
                open: function() {
                    log.push('open')
                    pmClose = pm.close()
                },
                close: () => log.push('close'),
                error: (e) => log.push('error', e),
                reconn: () => log.push('reconn'),
            })
            await log.wait('open', 1)
            await withTimeout(pmClose, 5000, 'close')
            await flush(5)
            assert.deepEqual(log.list.map((v) => v.type), ['open'])
            assert.deepEqual(un.list, [])
        }
        finally {
            await r.srv.close()
        }
    })

    for (let ws of [false, true]) {
        it(`T18 等待名單期間(filterFuncs未完成)由伺服器端中斷連線[${ws ? 'ws' : 'tcp'}]: opt.close一次, opt.error 0次`, async function() {
            let ev = createEventLog()
            let r = await startServerLogged({
                filterFuncs: function() {
                    ev.push('filter')
                    return new Promise(function() {})
                },
            })
            let c = track({ url: ws ? `ws://127.0.0.1:${r.portWeb}` : `mqtt://127.0.0.1:${r.port}` })
            try {
                await ev.wait('filter', 1)
                await dropAll(r)
                await c.log.wait('close', 1)
                await flush(5)

                //底層之ECONNRESET不計: 有無取決於伺服器端中斷時是否有未讀之資料(如QoS 2之後續封包), 與本案所驗者無關
                assert.deepEqual(c.log.datas('error').map((e) => e.code).filter((v) => v !== 'ECONNRESET'), [])
                assert.deepEqual([c.log.count('open'), c.log.count('close'), c.log.count('reconn')], [1, 1, 0])
                assert.equal(c.st.state, 'pending')
            }
            finally {
                await c.pm.close()
                await r.srv.close()
            }
            assert.deepEqual(un.list, [])
        })
    }

    it('T18 對端回傳非MQTT之內容而於opt.error回呼內即close()者: 其後opt.close與reconn皆0次', async function() {
        await withMockTimers(async function(tick) {

            //假伺服端: 收到CONNECT後回不合規之位元組
            let server = net.createServer(function(sock) {
                sock.on('error', function() {})
                sock.on('data', () => sock.write(Buffer.from([0x00, 0x00])))
            })
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
            try {
                let log = createEventLog()
                let pmClose = null
                let pm = new WComorMqttClient({
                    url: `mqtt://127.0.0.1:${server.address().port}`,
                    token: 'ok',
                    open: () => log.push('open'),
                    close: () => log.push('close'),
                    error: function() {
                        log.push('error')
                        pmClose = pm.close()
                    },
                    reconn: () => log.push('reconn'),
                })
                await log.wait('error', 1)
                await withTimeout(pmClose, 5000, 'close')
                await flush(10)
                tick(60000)
                await flush(5)
                assert.deepEqual(log.list.map((v) => v.type), ['error'])
                assert.deepEqual(un.list, [])
            }
            finally {
                await new Promise((resolve) => server.close(resolve))
            }
        })
    })

    it('T18 未給opt.error者: 名單失敗不產生未處理之rejection', async function() {
        let r = await startServerLogged({ filterFuncs: () => null })
        try {
            let pm = new WComorMqttClient({ url: `mqtt://127.0.0.1:${r.port}`, token: 'ok' })
            await waitUntil(() => r.logs.length > 0, 'server report', 10000)
            await flush(5)
            await withTimeout(pm.close(), 5000, 'close')
            assert.deepEqual(un.list, [])
        }
        finally {
            await r.srv.close()
        }
    })

    it('T23 名單含互相衝突之名稱(user.name、user.group、user、ok): 上層與其下層皆可呼叫, 函數本身已有之屬性(name)不被覆蓋, opt.error 0次; 首次與重連後皆同', async function() {
        await withMockTimers(async function(tick) {
            let r = await startServerLogged({
                funcs: {
                    'user.name': () => 'N',
                    'user.group': () => 'G',
                    'user': () => 'U',
                    'ok': () => 'K',
                    ...makeFuncs(),
                },
            })
            let c = track({ url: `mqtt://127.0.0.1:${r.port}` })
            try {
                let wo = await withTimeout(c.pm, 15000, 'funcs')
                for (let round of ['first', 'reconnected']) {
                    assert.equal(await withTimeout(wo.user(), 5000, round), 'U')
                    assert.equal(await withTimeout(wo.user.group(), 5000, round), 'G')
                    assert.equal(typeof wo.user.name, 'string')
                    assert.equal(await withTimeout(wo.ok(), 5000, round), 'K')
                    assert.equal(await withTimeout(wo.group.mul({ p1: 2, p2: 3 }), 5000, round), 6)
                    assert.equal(c.log.count('error'), 0)
                    if (round === 'first') {
                        let old = wo.ok
                        await dropAll(r)
                        await c.log.wait('close', 1)
                        await flush()
                        tick(5000)
                        await c.log.wait('open', 2)
                        await waitUntil(() => wo.ok !== old, 'rebound', 10000)
                    }
                }
            }
            finally {
                await c.pm.close()
                await r.srv.close()
            }
        })
    })

    it('T23 重連後以該次之名單更新同一操作物件: 名單已無之名稱(頂層與巢狀)移除, 新增者與仍在者皆可呼叫', async function() {
        await withMockTimers(async function(tick) {
            let allow = ['a1', 'a2', 'keep', 'g.x', 'h.x', 'toString'] //toString: 物件所繼承之名稱, 移除與否須以自有鍵判定
            let fns = ['a1', 'a2', 'keep', 'g.x', 'g.y', 'h.x', 'added', 'toString'].map((name) => [name, () => name])
            let r = await startServerLogged({ filterFuncs: () => allow, funcs: Object.fromEntries(fns) })
            let c = track({ url: `mqtt://127.0.0.1:${r.port}` })
            try {
                let wo = await withTimeout(c.pm, 15000, 'funcs')
                assert.deepEqual(Object.keys(wo).sort(), ['a1', 'a2', 'g', 'h', 'keep', 'toString'])
                assert.deepEqual(Object.keys(wo.g), ['x'])

                allow = ['keep', 'g.y', 'added']
                let old = wo.keep
                await dropAll(r)
                await c.log.wait('close', 1)
                await flush()
                tick(5000)
                await c.log.wait('open', 2)
                await waitUntil(() => wo.keep !== old, 'rebound', 10000)
                await flush()
                assert.deepEqual(Object.keys(wo).sort(), ['added', 'g', 'keep'])
                assert.deepEqual(Object.keys(wo.g), ['y'])
                assert.deepEqual(await runNames(wo, ['keep', 'g.y', 'added']), ['keep', 'g.y', 'added'])
                assert.equal(c.log.count('error'), 0)
            }
            finally {
                await c.pm.close()
                await r.srv.close()
            }
        })
    })

    //permute, 全部排列
    function permute(list) {
        if (list.length <= 1) {
            return [list]
        }
        return list.flatMap((v, i) => permute([...list.slice(0, i), ...list.slice(i + 1)]).map((r) => [v, ...r]))
    }

    //名單, 與每個名稱所在處被呼叫時實際執行之伺服器端函數(null為該處沒有本套件所綁之函數)
    let nameRows = [
        ['上層名稱與其各下層', ['user', 'user.group', 'user.group.list', 'ok'], ['user', 'user.group', 'user.group.list', 'ok']],
        ['函數本身已有之屬性與其下層', ['user', 'user.name', 'user.name.x', 'user.group'], ['user', null, null, 'user.group']],
        ['下層為數字與文字', ['v.0', 'v.b', 'v.10'], ['v.0', 'v.b', 'v.10']],
        ['下層為數字與length', ['a.0', 'a.length', 'ok'], ['a.0', 'a.length', 'ok']],
        ['下層為數字之兩種寫法', ['a.2', 'a[0]', 'ok'], ['a.2', 'a[0]', 'ok']],
        ['同一處之多種寫法: 取最短者', ['a.b', 'a["b"]', 'a[\'b\']', 'ok'], ['a.b', 'a.b', 'a.b', 'ok']],
        ['同一處之多種寫法: 短者之字序在後, 與同長者', ['["b"]', 'b', 'a["b"]', 'a[\'b\']'], ['b', 'b', 'a["b"]', 'a["b"]']],
        ['一段之內含點號者, 與同形之兩段名稱為不同處', ['x.y', '["x.y"].z', 'ok'], ['x.y', '["x.y"].z', 'ok']],
        ['上層名稱以括號書寫而長於其下層', ['["user"]', 'user.x', 'user.group'], ['["user"]', 'user.x', 'user.group']],
        ['函數或物件只由繼承而來之名稱', ['user', 'user.call', 'toString', 'ok'], ['user', 'user.call', 'toString', 'ok']],
        ['函數繼承而來且不可指派之名稱', ['user', 'user.caller', 'user.arguments', 'ok'], ['user', 'user.caller', 'user.arguments', 'ok']],
        ['任一段為constructor、prototype、__proto__者不提供', ['constructor', 'a.__proto__', 'user', 'user.prototype'], [null, null, 'user', null]],
        ['then不提供, then.x與a.then照常', ['then', 'then.x', 'a.then', 'ok'], [null, 'then.x', 'a.then', 'ok']],
        ['then之其他寫法亦不提供', ['["then"]', '[then]', 'then.x', 'ok'], [null, null, 'then.x', 'ok']],
        ['只有then', ['then'], [null]],
        ['toJSON之各種寫法皆不提供, toJSON.x與a.toJSON照常', ['toJSON', '["toJSON"]', 'toJSON.x', 'a.toJSON'], [null, null, 'toJSON.x', 'a.toJSON']],
        ['只有toJSON', ['toJSON'], [null]],
    ]
    for (let [title, names, runs] of nameRows) {
        it(`T23 同一名單之任意排列, 綁定結果相同(${title}): 略過者不影響其餘, opt.error 0次, 未呼叫者不執行`, async function() {
            let shapes = new Set()
            await withNames(async function(bind) {
                for (let list of permute(names)) {
                    let hint = JSON.stringify(list)
                    await bind(list, async function({ wo, called, errs }) {
                        await flush()
                        assert.deepEqual(called, [], hint)
                        assert.deepEqual(await runNames(wo, names), runs, hint)
                        assert.deepEqual(errs, [], hint)
                        shapes.add(inspect(wo, { depth: null }))
                    })
                }
            })
            assert.equal(shapes.size, 1, [...shapes].join('\n')) //整個操作物件之形狀亦相同
        })
    }

    it('T23 對操作物件執行JSON.stringify不送出呼叫, 伺服器端有名為toJSON之函數者亦同', async function() {
        await withNames(async function(bind) {
            await bind(['toJSON', 'a.b', 'ok'], async function({ wo, called }) {
                assert.equal(JSON.stringify(wo), '{"a":{}}')
                assert.equal(await withTimeout(wo.ok(), 5000, 'ok'), 'ok')
                assert.deepEqual(called, ['ok'])
            })
        })
    })

    it('T23 各層皆為一般物件(下層為數字者亦同), 其內容為一般屬性(可列舉、改寫、刪除), 只有名單所列之各處', async function() {
        await withNames(async function(bind) {
            await bind(['a.0', 'b.c.1'], async function({ wo }) {
                assert.deepEqual([wo, wo.a, wo.b, wo.b.c].map((v) => Object.getPrototypeOf(v) === Object.prototype), [true, true, true, true])
                for (let [o, key] of [[wo, 'a'], [wo.a, '0'], [wo.b, 'c'], [wo.b.c, '1']]) {
                    let { enumerable, writable, configurable } = Object.getOwnPropertyDescriptor(o, key)
                    assert.deepEqual({ enumerable, writable, configurable }, { enumerable: true, writable: true, configurable: true }, key)
                }
                //函數之上不多出其他屬性
                let pathsOf = (o) => Object.keys(o).flatMap((k) => [k, ...pathsOf(o[k]).map((v) => `${k}.${v}`)])
                assert.deepEqual(pathsOf(wo).sort(), ['a', 'a.0', 'b', 'b.c', 'b.c.1'])
            })
        })
    })

    it('T23 名單內不是非空字串之元素、過長而無法解讀為路徑之名稱: 略過, 其餘照綁, opt.error 0次', async function() {

        //long, 使toPath拋錯之名稱, 所需長度取決於執行環境, 故以實測取得
        let n = 1024
        while (!isError(attempt(toPath, `["${'a'.repeat(n)}`))) {
            n *= 2
        }
        let long = `["${'a'.repeat(n)}`

        await withNames(async function(bind) {
            for (let names of [[1, null, '', true, {}, ['x'], ['ok2'], 'ok'], [long, 'ok']]) {
                await bind(names, async function({ wo, errs }) {
                    assert.deepEqual(Object.keys(wo), ['ok'])
                    assert.equal(await withTimeout(wo.ok(), 5000, 'ok'), 'ok')
                    assert.deepEqual(errs, [])
                })
            }
        })
    })

    it('T23 名單內之字串包裝物件略過, 不綁定亦不影響其餘', async function() {

        //名單經JSON傳輸, 只有字串, 故於解析時把一個名稱換成包裝物件
        let orig = JSON.parse
        let n = 0
        try {
            JSON.parse = function(text) {
                return orig(text, function(k, v) {
                    if (v !== '@boxed') {
                        return v
                    }
                    n++
                    return new String('boxed') // eslint-disable-line no-new-wrappers
                })
            }
            await withNames(async function(bind) {
                await bind(['ok', '@boxed'], async function({ wo, errs }) {
                    assert.equal(n > 0, true)
                    assert.deepEqual(Object.keys(wo), ['ok'])
                    assert.deepEqual(errs, [])
                })
            })
        }
        finally {
            JSON.parse = orig
        }
    })

    it('T23 名稱含不可用之一段者整個略過, 不留下空的上層; 函數本身屬性之下層略過者亦同: 以三段以內之全部組合驗證', async function() {
        let segs = ['a', 'name', 'length', 'call', 'then', 'constructor', 'prototype', '__proto__']
        let bad = segs.slice(5)
        let paths = segs.flatMap((a) => [[a], ...segs.flatMap((b) => [[a, b], ...segs.map((c) => [a, b, c])])])

        //各組合各置於不同之起首名稱之下, 互不相干: s者只有該名稱, r者起首名稱本身亦為函數
        let names = paths.flatMap((p, i) => [`s${i}.${p.join('.')}`, `r${i}`, `r${i}.${p.join('.')}`])
        await withNames(async function(bind) {
            await bind(names, async function({ wo, errs }) {
                assert.deepEqual(errs, [])

                //leaves, 操作物件內全部函數所在之處; 遇空物件即列出
                let empties = []
                let leaves = (o, at) => Object.keys(o).flatMap(function(k) {
                    let v = o[k]
                    let here = [...at, k]
                    let subs = leaves(v, here)
                    if (typeof v === 'function') {
                        return [here.join('.'), ...subs]
                    }
                    if (subs.length === 0) {
                        empties.push(here.join('.'))
                    }
                    return subs
                })
                let got = leaves(wo, []).sort()
                assert.deepEqual(empties, [])
                let want = paths.flatMap(function(p, i) {
                    let ok = !p.some((k) => bad.includes(k))
                    let own = ['name', 'length'].includes(p[0]) //起首名稱為函數者, 此二者為其自有之屬性
                    return [`r${i}`, ...(ok ? [`s${i}.${p.join('.')}`] : []), ...(ok && !own ? [`r${i}.${p.join('.')}`] : [])]
                }).sort()
                assert.deepEqual(got, want)
                assert.deepEqual([paths.length, want.length], [584, 584 + 155 + 93])
            })
        })
    })

    it('T23 綁定名單前後, 內建物件之自有鍵皆不變(中間段為函數或物件所繼承之成員者, 上層先與下層先各一次)', async function() {
        let rows = [
            [['user', 'user.call.x'], ['user', 'user.call.x']],
            [['user', 'user.call', 'user.call.bind.x'], ['user', 'user.call', 'user.call.bind.x']],
            [['user', 'user.caller.x'], ['user', 'user.caller.x']],
            [['toString', 'toString.call'], ['toString', 'toString.call']],
            [['ok', 'valueOf.a.b'], ['ok', 'valueOf.a.b']],
            [['a.0', 'a.push.x'], ['a.0', 'a.push.x']],
            [['user', 'user.prototype.x', 'user.constructor.x', '__proto__.x', 'a.__proto__.x', 'constructor.prototype.x'], ['user', null, null, null, null, null]],
        ]
        let all = rows.flatMap(([names, runs]) => [{ names, runs }, { names: names.toReversed(), runs: runs.toReversed() }])
        let r = await bindInChild(all.map((v) => v.names))

        //比對本身看得到各種改動且可還原
        assert.deepEqual(r.probe.seen.toSorted(), ['Array.prototype.push.k1 added', 'Function.prototype.bind changed', 'Object.prototype.toString.Symbol(k2) added'])
        assert.deepEqual(r.probe.left, [])

        assert.deepEqual(r.rows, all.map((v) => ({ ...v, changed: [] })))
    })

    it('T18 startClient(兩個port): 驗證不通過之連線由mqtt之原生錯誤通知一次, 不經名單流程', async function() {
        let r = await startServerLogged({ authenticate: () => false })
        try {
            for (let url of [`mqtt://127.0.0.1:${r.port}`, `ws://127.0.0.1:${r.portWeb}`]) {
                let c = startClient(url, 'bad')
                await assert.rejects(withTimeout(c.pm, 15000, url), { code: 'W_COMOR_DISCONNECTED' }) //連線已永久終止(R36)
                await flush(5)
                assert.equal(c.log.count('error'), 1)
                assert.equal(c.log.datas('error')[0].code, 5)
                assert.equal(c.log.count('open'), 0)
            }
        }
        finally {
            await closeClients()
            await r.srv.close()
        }
    })

})


//dropAll, 由伺服器端結束目前全部連線(經onClientChange取得之連線物件); 以end而非destroy, 使使用者端不因未讀之資料收到底層之ECONNRESET
async function dropAll(r) {
    for (let client of r.live()) {
        client.conn.end()
    }
}
