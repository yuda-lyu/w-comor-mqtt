import assert from 'assert'
import path from 'path'
import net from 'net'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import WComorMqttServer from '../src/WComorMqttServer.mjs'
import { withTimeout, getFreePorts } from './tools/helper.mjs'
import { openRaw, openChannel, callRaw, encPublish, encConnect, encDisconnect } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈執行期失敗之回報〉, sgud/rule/rulebook_access.md R15):
//  任何遠端輸入與使用端注入函數之結果(authenticate拋錯或拒絕, onClientChange拋錯或拒絕, server與broker之error事件, 兩個port之不合規位元組, 各種形狀之請求)皆不使行程結束,
//  且不產生未處理之拒絕; 其後另一連線之呼叫仍正常; 失敗交opt.funLog回報, 其第1、2引數與行程輸出皆不含原生錯誤訊息(第3引數為遮蔽憑證後之錯誤)
//可能使行程結束之案一律在子行程(test/tools/failChild.mjs)內跑, 父行程斷言子行程之離開碼與其後之呼叫
const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tools', 'failChild.mjs')


//startChild, 以作業系統配發之port啟動子行程並提供指令通道; exited為子行程結束後之離開碼(Promise)
async function startChild(scn) {
    let [port, portWeb] = await getFreePorts(2)
    let cp = spawn(process.execPath, [CHILD, JSON.stringify({ ...scn, port, portWeb })], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let buf = ''
    let waiters = new Map()
    let readyRes = null
    let readyRej = null
    let ready = new Promise(function(resolve, reject) {
        readyRes = resolve
        readyRej = reject
    })
    let exitCode = null
    let exited = new Promise(function(resolve) {
        cp.on('exit', function(code) {
            exitCode = code
            let e = new Error(`child exited with code ${code}`)
            readyRej(e)
            for (let w of waiters.values()) {
                w.reject(e)
            }
            waiters.clear()
            resolve(code)
        })
    })
    ready.catch(function() {})
    cp.stdout.on('data', function(b) {
        let s = b.toString('utf8')
        out += s
        buf += s
        let lines = buf.split(/\r?\n/)
        buf = lines.pop()
        for (let line of lines) {
            if (!line.startsWith('@@ ')) {
                continue
            }
            let m = JSON.parse(line.slice(3))
            if (m.t === 'ready') {
                readyRes(m)
            }
            else if (m.t === 'reply' && waiters.has(m.id)) {
                waiters.get(m.id).resolve(m.data)
                waiters.delete(m.id)
            }
        }
    })
    cp.stderr.on('data', function(b) {
        err += b.toString('utf8')
    })

    //子行程已結束時寫入其stdin會產生EPIPE之error事件, 無監聽者將成為測試行程之未捕捉例外; 子行程之結束已由exit事件與cmd之拒絕回報, 此處只吞掉stdin之error
    cp.stdin.on('error', function() {})
    cp.on('error', function(e) {
        readyRej(e)
    })

    let seq = 0
    function cmd(name, arg) {
        seq++
        let id = seq
        return withTimeout(new Promise(function(resolve, reject) {
            if (exitCode !== null) {
                reject(new Error(`child already exited with code ${exitCode}`))
                return
            }
            waiters.set(id, { resolve, reject })
            cp.stdin.write(JSON.stringify({ id, cmd: name, arg }) + '\n')
        }), 15000, `child cmd ${name}`)
    }

    //stop, 要求子行程正常結束並回傳其離開碼與結束前之統計
    async function stop() {
        let stats = await cmd('stop')
        let code = await withTimeout(exited, 15000, 'child exit')
        return { code, stats }
    }

    //dispose, 測試結束時確保子行程已結束(未結束者以其行程控制代碼終止, 不依名稱殺行程)
    async function dispose() {
        if (exitCode === null) {
            try {
                await stop()
            }
            catch (e) {
                cp.kill()
                await withTimeout(exited, 10000, 'child kill')
            }
        }
    }

    return {
        ready: withTimeout(ready, 30000, 'child ready'),
        cmd,
        stop,
        dispose,
        exited,
        get exitCode() {
            return exitCode
        },
        //output, 被測物自身之輸出: 不含夾具以'@@ '協定行回傳之統計(其內有funLog之第3引數, 本即含錯誤訊息)
        get output() {
            return out.split(/\r?\n/).filter(function(line) {
                return !line.startsWith('@@ ')
            }).join('\n') + err
        },
    }
}


//heads, funLog各次之第1、2引數, 供斷言不含原生錯誤訊息
function heads(logs) {
    return JSON.stringify(logs.map(function(v) {
        return [v.msg, v.info]
    }))
}


//call與open, 共用之原始連線工具(test/tools/rawMqtt.mjs): call於已核准之通道送出請求並等待對應回覆(連線中斷或逾時拋錯, 即請求懸置), open連線並訂閱自己之通道
const call = callRaw
const open = openChannel


//settle, 以伺服器結束該連線為同步點(事件, 非固定延時): 本端先半關閉(送完已寫入之位元組後送出FIN), 伺服器讀完並處理全部位元組後才結束連線(其先前已因不合規而中斷者亦同),
//連線結束即代表伺服器已處理完所送之位元組, 之後才中斷本端; 不結束已半關閉之連線者為防懸置上限, 逾時視為失敗
async function settle(s) {
    s.halfClose()
    await withTimeout(s.closedPm, 15000, 'server must end the connection after the client half-closes')
    s.end()
}


//junk, 對指定之port送出一串位元組後等伺服器處理完(不關心其內容, 只要求行程存活), 連線被伺服器中斷與否皆接受(處理完後由本端中斷)
//mode: 'tcp'為TCP埠, 'web-raw'為WebSocket埠(不升級, 直接送位元組), 'web-ws'為WebSocket埠(完成升級, 每段以WebSocket框包裝後送出)
async function junk(info, mode, chunks) {
    let ws = mode === 'tcp' ? false : (mode === 'web-raw' ? 'raw' : true)
    let s = await openRaw({ port: info.port, portWeb: info.portWeb, ws })
    for (let b of chunks) {
        if (mode === 'web-ws') {
            s.send(b)
        }
        else {
            s.sendRaw(b)
        }
    }
    await settle(s)
}


describe('api-failsafe: 遠端輸入與注入函數之結果不使伺服器行程結束', function() {

    let child = null

    afterEach(async function() {
        if (child !== null) {
            await child.dispose()
            child = null
        }
    })

    it('authenticate拋錯, 拒絕, 直接回傳或resolve各種值: 連線(CONNACK)與每則請求皆恰為true才通過(1, "yes", {}, { err }亦不通過), 不懸置, 不結束行程, 不輸出原生錯誤文字', async function() {
        //spec: 結果(直接回傳或Promise之resolve值)恰為true才通過, 其餘一律不通過; 連線時與每則請求以同一判定; 請求不通過者回覆帶reject旗標, 連線不中斷
        child = await startChild({ auth: 'multi' })
        let info = await child.ready

        //CONNACK: 各形狀之authenticate(username即token)
        for (let [username, code] of [['throw', 5], ['reject', 5], ['sync-false', 5], ['nullret', 5], ['deny', 5], ['errobj', 5], ['one', 5], ['yes', 5], ['obj', 5], ['sync-true', 0], ['ok', 0]]) {
            let r = await openRaw({ port: info.port, portWeb: info.portWeb })
            r.send(encConnect({ clientId: `fs-ack-${username}`, username }))
            let ack = await r.waitFor(function(p) {
                return p.type === 'connack'
            })
            assert.ok(ack !== null, `connack must arrive for ${username}`)
            assert.strictEqual(ack.returnCode, code, `connack code for ${username}`)
            r.end()
        }

        //每則請求: token各形狀
        let c = await open(info)
        assert.strictEqual(c.ack.returnCode, 0)
        for (let token of ['throw', 'reject', 'sync-false', 'nullret', 'deny', 'errobj', 'one', 'yes', 'obj']) {
            let r = await call(c.s, c.ch, { token, func: 'add', input: { p1: 1, p2: 2 } })
            assert.deepStrictEqual(r.output, { err: 'can not authenticate token' }, `token ${token}`)
            assert.strictEqual(r.reject, true, `token ${token}`)
        }
        for (let token of ['sync-true', 'ok']) {
            let r = await call(c.s, c.ch, { token, func: 'add', input: { p1: 1, p2: 2 } })
            assert.strictEqual(r.output, 3, `token ${token}`)
        }

        //行程存活, 無未處理之拒絕, 另一連線之呼叫仍正常
        let stats = await child.cmd('stats')
        assert.deepStrictEqual(stats.unhandled, [])
        let c2 = await open(info)
        assert.strictEqual((await call(c2.s, c2.ch, { token: 'ok', func: 'add', input: { p1: 5, p2: 6 } })).output, 11)

        let { code, stats: st } = await child.stop()
        assert.strictEqual(code, 0)
        assert.deepStrictEqual(st.unhandled, [])
        assert.ok(!child.output.includes('AUTH-SECRET-TEXT'), 'raw error text must not be printed')
    })

    for (let occ of ['throw', 'reject']) {
        it(`onClientChange${occ === 'throw' ? '拋錯' : '回傳被拒絕之Promise'}: 不影響連線與請求, 不結束行程, 改交funLog(reason為onClientChange), 回報不含原生錯誤文字`, async function() {
            //spec: onClientChange拋錯或拒絕不使行程結束, 失敗交funLog回報
            child = await startChild({ occ })
            let info = await child.ready
            let c = await open(info)
            assert.strictEqual(c.ack.returnCode, 0)
            assert.strictEqual((await call(c.s, c.ch, { token: 'ok', func: 'add', input: { p1: 2, p2: 3 } })).output, 5)
            c.s.send(encDisconnect())
            await withTimeout(c.s.closedPm, 8000, 'closed')

            //連線與斷線各觸發一次onClientChange, 兩次皆應有回報
            let stats = await child.cmd('stats')
            let rs = stats.logs.filter(function(v) {
                return v.reason === 'onClientChange'
            })
            assert.ok(rs.length >= 2, `expected >=2 onClientChange reports, got ${rs.length}`)
            //第1引數為固定詞彙, 第2引數只含錯誤之類別, 第3引數為該錯誤
            for (let v of rs) {
                assert.strictEqual(v.msg, '[w-comor-mqtt WComorMqttServer] onClientChange failed')
                assert.deepStrictEqual(v.info, { fn: 'w-comor-mqtt WComorMqttServer', reason: 'onClientChange', errType: 'Error' })
                assert.strictEqual(v.err.message, `OCC-SECRET-TEXT ${occ}`)
            }
            assert.deepStrictEqual(stats.unhandled, [])

            let { code } = await child.stop()
            assert.strictEqual(code, 0)
            assert.ok(!child.output.includes('OCC-SECRET-TEXT'), 'raw error text must not be printed')
            assert.ok(!heads(stats.logs).includes('OCC-SECRET-TEXT'), 'raw error text must not enter the first two arguments')
        })
    }

    it('onClientChange傳入之clients為複本: 回呼改動傳入之陣列, 不影響伺服器內部之連線清單(其後之回報數量仍正確)', async function() {
        //spec: onClientChange收到之clients為連線物件之複本
        child = await startChild({ occ: 'mutate' })
        let info = await child.ready
        let a = await open(info)
        let b = await open(info)
        assert.strictEqual(a.ack.returnCode, 0)
        assert.strictEqual(b.ack.returnCode, 0)
        let stats = await child.cmd('stats')

        //前兩次回報為連線1, 連線2(回呼每次皆清空其傳入之陣列, 若傳入者非複本則第二次為1)
        assert.deepStrictEqual(stats.counts.slice(0, 2), [1, 2])
        let { code } = await child.stop()
        assert.strictEqual(code, 0)
    })

    it('funLog本身拋錯或回傳被拒絕之Promise: 被忽略, 不結束行程, 不產生未處理之拒絕', async function() {
        //spec: funLog之拋錯與回傳之rejection皆忽略
        for (let log of ['throw', 'reject']) {
            child = await startChild({ occ: 'throw', log })
            let info = await child.ready
            let c = await open(info)
            assert.strictEqual((await call(c.s, c.ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 1 } })).output, 2)
            let stats = await child.cmd('stats')
            assert.ok(stats.logs.some(function(v) {
                return v.reason === 'onClientChange'
            }), 'funLog must have been called for onClientChange')
            assert.deepStrictEqual(stats.unhandled, [])
            let { code } = await child.stop()
            assert.strictEqual(code, 0)
            assert.ok(!child.output.includes('LOG-SECRET-TEXT'))
            child = null
        }
    })

    it('啟動後server之error事件(node與web兩個port)與broker之error, clientError, connectionError事件: 不結束行程, server與broker之error交funLog回報, 其後呼叫仍正常', async function() {
        //spec: 啟動後server之error事件, aedes之clientError, connectionError, error事件皆不使行程結束
        child = await startChild({})
        let info = await child.ready
        let c = await open(info)
        assert.strictEqual(c.ack.returnCode, 0)

        await child.cmd('emit', 'server-node')
        await child.cmd('emit', 'server-web')
        await child.cmd('emit', 'broker-error')
        await child.cmd('emit', 'broker-clientError')
        let stats = await child.cmd('emit', 'broker-connectionError')
        let reasons = stats.logs.map(function(v) {
            return v.reason
        })
        assert.deepStrictEqual(reasons.filter(function(r) {
            return r === 'server'
        }), ['server', 'server'])
        assert.deepStrictEqual(reasons.filter(function(r) {
            return r === 'broker'
        }), ['broker'])
        assert.ok(!heads(stats.logs).includes('EMIT-SECRET-TEXT'), 'raw error text must not enter the first two arguments')
        assert.ok(!JSON.stringify(stats.logs).includes('hunter2pw'), 'credential must be masked in every argument')
        assert.deepStrictEqual(stats.logs.filter(function(v) {
            return v.reason === 'server' || v.reason === 'broker'
        }).map(function(v) {
            return [v.msg, v.info.errType, v.err.message]
        }), [
            ['[w-comor-mqtt WComorMqttServer] server error failed', 'Error', 'EMIT-SECRET-TEXT password=***'],
            ['[w-comor-mqtt WComorMqttServer] server error failed', 'Error', 'EMIT-SECRET-TEXT password=***'],
            ['[w-comor-mqtt WComorMqttServer] broker error failed', 'Error', 'EMIT-SECRET-TEXT password=***'],
        ])
        assert.deepStrictEqual(stats.unhandled, [])

        //既有連線與新連線之呼叫皆正常
        assert.strictEqual((await call(c.s, c.ch, { token: 'ok', func: 'add', input: { p1: 7, p2: 8 } })).output, 15)
        let c2 = await open(info, { ws: true })
        assert.strictEqual((await call(c2.s, c2.ch, { token: 'ok', func: 'add', input: { p1: 9, p2: 8 } })).output, 17)

        let { code } = await child.stop()
        assert.strictEqual(code, 0)
        assert.ok(!child.output.includes('EMIT-SECRET-TEXT'), 'raw error text must not be printed')
    })

    it('兩個port收到不合規之位元組(隨機位元組, 錯誤標頭, 殘缺封包, 不合HTTP, 升級後不合規之框): 不結束行程, 其後兩個port之呼叫皆正常', async function() {
        //spec: 不合規之位元組不使行程結束
        child = await startChild({})
        let info = await child.ready

        let tcpChunks = [
            [Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])],
            [Buffer.from('this is not mqtt at all\r\n\r\n', 'utf8')],
            [Buffer.from([0x10, 0x0c, 0x00, 0x04, 0x58, 0x58, 0x58, 0x58, 0x04, 0x02, 0x00, 0x3c, 0x00, 0x00])],
            [Buffer.from([0x10, 0xff, 0xff, 0xff, 0xff, 0x7f])],
            [Buffer.from([0x10, 0x10, 0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x04, 0xc2, 0x00, 0x3c, 0x00, 0x02, 0xc3, 0x28, 0x00, 0x01, 0xc3])],
            [encConnect({ clientId: 'fs-junk-a', username: 'ok' }), Buffer.from([0x30, 0x02, 0x00, 0x00]), Buffer.from([0xe0, 0x05, 0x01, 0x02, 0x03])],
            [encConnect({ clientId: 'fs-junk-b', username: 'ok' }), Buffer.from([0x82, 0x02, 0x00, 0x01]), Buffer.from([0x62, 0x02, 0x00, 0x01])],
            [Buffer.alloc(70000, 0x41)],
        ]
        for (let chunks of tcpChunks) {
            await junk(info, 'tcp', chunks)
        }

        //WebSocket埠: 非HTTP位元組, 不完整之升級要求, 升級後之不合規框
        let webRaw = [
            [Buffer.from('GARBAGE\r\n\r\n', 'latin1')],
            [Buffer.from('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n\r\n', 'latin1')],
            [Buffer.from([0xff, 0xfe, 0xfd, 0xfc])],
        ]
        for (let chunks of webRaw) {
            await junk(info, 'web-raw', chunks)
        }

        //升級後: 先以openRaw完成升級, 再以sendRaw直接寫入不合規之框(保留位元, 未遮罩框, 保留之opcode, 文字框含非UTF-8, 超長之長度宣告, MQTT位元組之垃圾)
        let sockUp = [
            Buffer.from([0xc2, 0x80, 0, 0, 0, 0]),
            Buffer.from([0x82, 0x03, 0x01, 0x02, 0x03]),
            Buffer.from([0x83, 0x80, 0, 0, 0, 0]),
            Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0xc3, 0x28]),
            Buffer.from([0x82, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
            Buffer.from([0x88, 0x80, 0, 0, 0, 0, 0x88, 0x80, 0, 0, 0, 0]),
        ]
        for (let b of sockUp) {
            let s = await openRaw({ port: info.port, portWeb: info.portWeb, ws: true })
            s.sendRaw(b)
            await settle(s)
        }
        await junk(info, 'web-ws', [Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), Buffer.from('not mqtt', 'utf8')])

        //行程存活, 其後兩個port之呼叫皆正常
        let stats = await child.cmd('stats')
        assert.deepStrictEqual(stats.unhandled, [])
        let c1 = await open(info)
        assert.strictEqual((await call(c1.s, c1.ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 9 } })).output, 10)
        let c2 = await open(info, { ws: true })
        assert.strictEqual((await call(c2.s, c2.ch, { token: 'ok', func: 'add', input: { p1: 2, p2: 9 } })).output, 11)

        let { code, stats: st } = await child.stop()
        assert.strictEqual(code, 0)
        assert.deepStrictEqual(st.unhandled, [])
    })

    it('各種形狀之請求內容(非物件JSON, 非JSON, 缺欄位, 型別錯誤, 函數拋錯或拒絕): 不結束行程, 回覆不含原生錯誤文字與憑證, 不產生未處理之拒絕, 其後之請求仍正常', async function() {
        //spec: 使用者端傳來之訊息須為JSON物件, 非物件者與無法解析者不處理; 函數reject或拋錯以{ err, name, code }與reject旗標回覆, 錯誤訊息經maskDiagErr遮蔽憑證
        child = await startChild({})
        let info = await child.ready
        let c = await open(info)

        //不處理者(無回覆), 其後以正常請求為閘門: 正常請求之回覆到達時, 其前之請求必已處理完
        for (let raw of ['null', '123', '"abc"', '[1,2]', 'true', '{"output":1}', 'not json at all', '{"_id":"x"', '']) {
            c.s.send(encPublish(c.ch, raw))
        }
        c.s.send(encPublish(c.ch, Buffer.from([0xc3, 0x28, 0xa0, 0xa1])))
        assert.strictEqual((await call(c.s, c.ch, { token: 'ok', func: 'add', input: { p1: 1, p2: 2 } })).output, 3)

        //缺欄位與型別錯誤: 回覆, 不使行程結束
        for (let msg of [{}, { token: 'ok' }, { token: 'ok', func: 'add' }, { token: 'ok', func: 'add', input: null }, { token: { a: 1 }, func: 'add', input: { p1: 1, p2: 2 } }, { token: 'ok', func: 'add', input: 'str' }]) {
            let r = await call(c.s, c.ch, msg)
            assert.ok(r.output !== undefined)
        }

        //函數拒絕或拋錯: reject旗標為true, 錯誤文字之憑證被遮蔽
        for (let func of ['boom', 'throwSync']) {
            let r = await call(c.s, c.ch, { token: 'ok', func, input: null })
            assert.strictEqual(r.reject, true)
            assert.ok(typeof r.output.err === 'string' && typeof r.output.name === 'string')
            assert.ok(!JSON.stringify(r).includes('hunter2pw'), 'credential must be masked')
        }
        let rb = await call(c.s, c.ch, { token: 'ok', func: 'boom', input: null })
        assert.deepStrictEqual(rb.output, { err: 'FUNC-SECRET-TEXT password=***', name: 'Error' })

        let stats = await child.cmd('stats')
        assert.deepStrictEqual(stats.unhandled, [])
        let { code } = await child.stop()
        assert.strictEqual(code, 0)
        assert.ok(!child.output.includes('hunter2pw'), 'credential must not be printed')
    })

    it('啟動失敗(port被占用)維持以回傳之Promise reject, 且不留下已綁定之port', async function() {
        //spec: 啟動失敗(埠被占用等)維持以回傳之Promise reject
        let [p1, p2] = await getFreePorts(2)

        //占用portWeb, 使第二個port綁定失敗
        //(以不指定位址監聽: Windows上以特定位址監聽之埠仍可被萬用位址同時綁定, 無法形成占用)
        let blocker = net.createServer()
        await new Promise(function(resolve) {
            blocker.listen(p2, resolve)
        })
        let res = null
        try {
            res = await new WComorMqttServer({ port: p1, portWeb: p2 }).then(function(srv) {
                return { srv }
            }, function(err) {
                return { err }
            })
            if (res.srv) {
                await res.srv.close()
            }
        }
        finally {
            await new Promise(function(resolve) {
                blocker.close(resolve)
            })
        }
        assert.ok(res.err, 'must reject when the port is in use')
        assert.strictEqual(res.err.code, 'EADDRINUSE')

        //第一個port已被釋放(失敗時關閉已綁定者); 不帶主機位址綁定, 與伺服器同為全部位址: 綁127.0.0.1者可與仍佔用之全部位址監聽並存, 無鑑別力
        let probe = net.createServer()
        await new Promise(function(resolve, reject) {
            probe.once('error', reject)
            probe.listen(p1, resolve)
        })
        await new Promise(function(resolve) {
            probe.close(resolve)
        })
    })

})
