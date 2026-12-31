import assert from 'assert'
import { startServerFree, startClient, closeClients, withTimeout, waitUntil, makeFuncs } from './tools/helper.mjs'
import { connectRaw, subscribeRaw, unsubscribeRaw, encPublish, encDisconnect } from './tools/rawMqtt.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈通道授權〉, sgud/rule/rulebook_access.md R14):
//  訂閱: 只准字面通道('topic|'開頭, 其後非空, 不含'+'與'#'); 其餘主題之SUBACK為失敗碼128, 連線不中斷, 核准者記入該連線自己之核准集合
//  發布(含遺囑): 只准到該連線核准集合內之通道, 其餘被拒(aedes中斷該連線)
//  送達: 以authorizeForward再檢查, 不在該連線核准集合內之通道不送(涵蓋混合訂閱封包與clean為false之殘留訂閱)
//  核准集合隨連線結束而清除, 不以client.id為鍵, 同id之後續連線不承接
//port皆由listen(0)取得, 各傳輸(tcp與ws)各起一個伺服器, 兩條路徑跑同一組案
for (let transport of ['tcp', 'ws']) {
    describe(`api-authorize[${transport}]: 通道授權(訂閱, 發布, 送達)`, function() {

        let srv = null
        let slog = null
        let ports = null
        let calls = { count: 0 }
        let socks = []
        let seqId = 0
        let seqBar = 0

        before(async function() {
            let funcs = makeFuncs()
            funcs['count'] = function() {
                calls.count++
                return Promise.resolve(calls.count)
            }
            let r = await startServerFree({ funcs })
            srv = r.srv
            slog = r.log
            ports = { port: r.port, portWeb: r.portWeb, ws: transport === 'ws' }
        })

        after(async function() {
            for (let s of socks) {
                s.end()
            }
            await closeClients()
            await srv.close()
        })

        //conn, 以原始MQTT封包連線(此傳輸), 回傳{ s, ack }, 連線後由after統一結束
        async function conn(connectOpt = {}) {
            seqId++
            let r = await connectRaw(ports, { clientId: `az-${transport}-${seqId}`, username: 'tok', ...connectOpt })
            socks.push(r.s)
            return r
        }

        //lastClients, 伺服器最近一次回報之使用者端連線數
        function lastClients() {
            let a = slog.datas('clients')
            return a.length === 0 ? 0 : a[a.length - 1]
        }

        //publishes, 該連線已收到之publish封包之內容
        function publishes(s) {
            return s.packets.filter(function(p) {
                return p.type === 'publish'
            }).map(function(p) {
                return p.payload
            })
        }

        //barrier, 於該連線自己已核准之通道ch發布一則標記並等待其回送: 此連線其前由伺服器送達之訊息必已先到(同一連線之寫入依序), 故回送後再斷言「沒收到」才有意義
        async function barrier(s, ch) {
            seqBar++
            let tag = `barrier-${seqBar}`
            s.send(encPublish(ch, tag))
            let p = await s.waitFor(function(v) {
                return v.type === 'publish' && v.payload === tag
            })
            assert.ok(p !== null, 'barrier echo must arrive (connection alive)')
        }

        //victim, 建立一個訂閱自己通道之正常連線(其後可對該通道發布與接收)
        async function victim(name) {
            let ch = `topic|${name}-${transport}-${seqId + 1}`
            let { s, ack } = await conn()
            assert.strictEqual(ack.returnCode, 0)
            assert.deepStrictEqual(await subscribeRaw(s, [[ch, 1]]), [1])
            return { s, ch }
        }

        it('單一非字面通道主題之訂閱: 該主題之SUBACK為失敗碼128, 連線不中斷, 之後訂閱字面通道仍成功', async function() {
            //spec: 只准訂閱字面通道; 其餘主題之SUBACK為失敗碼128, 連線不中斷
            let topics = ['#', '+', '$SYS/#', 'foo', 'a/#', 'topic', 'topic|', 'TOPIC|x', '/topic|x', '$share/g/foo']
            for (let t of topics) {
                let { s, ack } = await conn()
                assert.strictEqual(ack.returnCode, 0)
                let granted = await subscribeRaw(s, [[t, 1]])
                assert.deepStrictEqual(granted, [128], `topic[${t}] must be refused with 128`)
                assert.strictEqual(s.closed, false, `connection must stay after refusing topic[${t}]`)

                //同一連線之後訂閱字面通道仍成功
                assert.deepStrictEqual(await subscribeRaw(s, [[`topic|ok-${seqId}`, 1]]), [1])
            }
        })

        it('以萬用字元結尾之字面通道(topic|+, topic|#, topic|a/#): 不得被核准(拒絕或中斷連線), 且萬用字元不生效: 符合該萬用字元之他人通道之訊息不送達', async function() {
            //spec: 字面通道不含'+'與'#'; 不合MQTT主題過濾式文法者由aedes整包拒絕並中斷連線, 合文法而含萬用字元者由本服務拒絕
            let n = 0
            for (let t of ['topic|+', 'topic|#', 'topic|a/#', 'topic|+/x', 'topic|wc/+']) {
                n++

                //受害者之通道為符合該萬用字元之字面通道(把萬用字元換成一般文字), 萬用字元若生效則攻擊者會收到
                let vch = t.replace(/[+#]/, `vic-${transport}-${seqId}-${n}`)
                let v = await conn()
                assert.deepStrictEqual(await subscribeRaw(v.s, [[vch, 1]]), [1])
                let peer = await conn()
                assert.deepStrictEqual(await subscribeRaw(peer.s, [[vch, 1]]), [1])

                let { s, ack } = await conn()
                assert.strictEqual(ack.returnCode, 0)
                let granted = await subscribeRaw(s, [[t, 1]])

                //granted為null表示連線被中斷, 否則須為128
                assert.ok(granted === null || (granted.length === 1 && granted[0] === 128), `topic[${t}] must not be granted, got ${JSON.stringify(granted)}`)
                if (granted !== null) {
                    //連線仍在者驗證該萬用字元未生效: 受害者於自己之通道發布, 同通道之另一訂閱者(對照)收得到, 攻擊者收不到
                    let okch = `topic|wcok-${transport}-${seqId}-${n}`
                    assert.deepStrictEqual(await subscribeRaw(s, [[okch, 1]]), [1])
                    v.s.send(encPublish(vch, 'wc-msg'))
                    await barrier(v.s, vch)
                    await barrier(peer.s, vch)
                    await barrier(s, okch)
                    assert.ok(publishes(peer.s).includes('wc-msg'), `control: literal subscriber of ${vch} must receive`)
                    assert.ok(!publishes(s).includes('wc-msg'), `topic[${t}] must not receive other's message`)
                }
            }
        })

        it('混合訂閱封包: 字面通道被核准, 其餘各主題各自被拒, SUBACK依序為[1,128,0,128,128], 連線不中斷', async function() {
            //spec: 被拒者為該主題之SUBACK失敗碼128, 其餘主題不受影響
            let { s } = await conn()
            let a = `topic|mixa-${seqId}`
            let b = `topic|mixb-${seqId}`
            let granted = await subscribeRaw(s, [[a, 1], ['#', 1], [b, 0], ['$SYS/#', 0], ['+', 0]])
            assert.deepStrictEqual(granted, [1, 128, 0, 128, 128])
            assert.strictEqual(s.closed, false)

            //被核准之兩個通道可發布並收到回送(發布到自己已核准之通道被准)
            await barrier(s, a)
            await barrier(s, b)
        })

        it('混合訂閱封包之被拒萬用字元不送達他人訊息: 另一連線於其自己之通道發布, 本連線一則也收不到', async function() {
            //spec: 使用者端只收得到自己訂閱之通道
            let v = await victim('mix')
            let { s } = await conn()
            let a = `topic|mixown-${seqId}`
            assert.deepStrictEqual(await subscribeRaw(s, [[a, 1], ['#', 1], ['+/#', 1], ['$SYS/#', 0]]), [1, 128, 128, 128])

            v.s.send(encPublish(v.ch, 'victim-msg-1'))
            await barrier(v.s, v.ch)
            await barrier(s, a)
            assert.deepStrictEqual(publishes(s).filter(function(x) {
                return !x.startsWith('barrier-')
            }), [], 'no victim message may reach the other connection')
        })

        it('發布到未核准之通道被拒: 連線被中斷, 該通道之訂閱者(受害者)收不到(含偽造之回覆)', async function() {
            //spec: 只准發布到該連線核准集合內之通道
            let v = await victim('pub')
            let forged = JSON.stringify({ _id: 'x', output: 'FORGED' })
            for (let qos of [0, 1]) {
                let { s } = await conn()
                s.send(encPublish(v.ch, forged, { qos, id: 7 }))
                await withTimeout(s.closedPm, 8000, `unapproved publish qos${qos} must close the connection`)
            }

            //受害者先前之訂閱仍有效: 其標記回送後, 才斷言偽造之訊息一則也沒收到
            await barrier(v.s, v.ch)
            assert.ok(!publishes(v.s).includes(forged), 'forged reply must not reach the victim')
            assert.deepStrictEqual(publishes(v.s).filter(function(x) {
                return !x.startsWith('barrier-')
            }), [])
        })

        it('發布到核准通道(自己訂閱者)正常: 收到自己發布之訊息, 連線不中斷', async function() {
            //spec: 核准通道之發布被准(舊版使用者端之正常流程不受影響)
            let { s } = await conn()
            let ch = `topic|own-${seqId}`
            assert.deepStrictEqual(await subscribeRaw(s, [[ch, 1]]), [1])
            await barrier(s, ch)
            await barrier(s, ch)
            assert.strictEqual(s.closed, false)
        })

        it('取消訂閱後撤銷核准: 該連線不得再發布到該通道(連線被中斷), 仍訂閱該通道之他連線收不到, 其餘仍訂閱之通道不受影響', async function() {
            //spec: 核准以有效訂閱為依據, 取消訂閱後不得再發布到該通道
            let v = await victim('unsub')
            let { s } = await conn()
            let keep = `topic|unsubkeep-${seqId}`
            assert.deepStrictEqual(await subscribeRaw(s, [[v.ch, 1], [keep, 1]]), [1, 1])
            assert.strictEqual(await unsubscribeRaw(s, [v.ch]), true)

            //其餘仍訂閱之通道仍可發布
            await barrier(s, keep)
            assert.strictEqual(s.closed, false)

            //已取消訂閱之通道: 發布被拒, 連線被中斷, 受害者收不到
            s.send(encPublish(v.ch, 'AFTER-UNSUBSCRIBE', { qos: 0 }))
            await withTimeout(s.closedPm, 8000, 'publish after unsubscribe must close the connection')
            await barrier(v.s, v.ch)
            assert.ok(!publishes(v.s).includes('AFTER-UNSUBSCRIBE'), 'message after unsubscribe must not be delivered')
        })

        it('遺囑訊息(will)之主題為他人通道: 連線異常結束時不發布, 受害者收不到', async function() {
            //spec: 發布(含遺囑訊息)只准到該連線核准集合內之通道
            let v = await victim('will')
            let base = lastClients()
            let { s } = await conn({ will: { topic: v.ch, payload: 'WILL-FORGED', qos: 0 } })
            await waitUntil(function() {
                return lastClients() === base + 1
            }, 'will connection registered')

            //不送DISCONNECT, 直接中斷連線, 使伺服器發布遺囑
            s.end()
            await waitUntil(function() {
                return lastClients() === base
            }, 'will connection removed')
            await barrier(v.s, v.ch)
            assert.ok(!publishes(v.s).includes('WILL-FORGED'), 'will message to other channel must not be delivered')
        })

        it('保留訊息(retain)發布到他人通道: 連線被中斷, 其後訂閱該通道者收不到保留之偽造訊息', async function() {
            //spec: 只准發布到核准通道, retain旗標不改變此規則
            let name = `topic|ret-${transport}-${seqId + 1}`
            let { s } = await conn()
            s.send(encPublish(name, 'RETAINED-FORGED', { qos: 0, retain: true }))
            await withTimeout(s.closedPm, 8000, 'retained publish to unapproved channel must close the connection')

            //其後有人訂閱該通道, 不得收到保留訊息
            let v = await conn()
            assert.deepStrictEqual(await subscribeRaw(v.s, [[name, 1]]), [1])
            await barrier(v.s, name)
            assert.ok(!publishes(v.s).includes('RETAINED-FORGED'), 'retained forged message must not exist')
        })

        it('保留訊息(retain)發布到自己核准之通道: 連線被中斷, 其後訂閱同一通道者收不到保留之訊息', async function() {
            //spec: 本套件之請求與回覆皆不保留, 保留訊息一律被拒(不跨連線殘留)
            let name = `topic|ret2-${transport}-${seqId + 1}`
            let { s } = await conn()
            assert.deepStrictEqual(await subscribeRaw(s, [[name, 1]]), [1])
            s.send(encPublish(name, 'RETAINED-OWN', { qos: 0, retain: true }))
            await withTimeout(s.closedPm, 8000, 'retained publish to own channel must close the connection')

            let v = await conn()
            assert.deepStrictEqual(await subscribeRaw(v.s, [[name, 1]]), [1])
            await barrier(v.s, name)
            assert.ok(!publishes(v.s).includes('RETAINED-OWN'), 'retained message must not exist')
        })

        it('clean為false之重連: 前一連線之訂閱不被核准, 重連後直接發布該通道被拒(連線被中斷)', async function() {
            //spec: 核准集合隨連線結束而清除, clean為false時由持久化還原之訂閱亦不核准
            let clientId = `cf-restore-${transport}-${seqId + 1}`
            let ch = `topic|cfres-${transport}-${seqId + 1}`
            let c1 = await conn({ clientId, clean: false })
            assert.deepStrictEqual(await subscribeRaw(c1.s, [[ch, 1]]), [1])
            c1.s.send(encDisconnect())
            await withTimeout(c1.s.closedPm, 8000, 'c1 closed')

            let c2 = await conn({ clientId, clean: false })
            assert.strictEqual(c2.ack.returnCode, 0)
            c2.s.send(encPublish(ch, 'cf-direct'))
            await withTimeout(c2.s.closedPm, 8000, 'restored subscription must not be approved: publish must close the connection')
        })

        it('clean為false之離線佇列: 重連後不送達被拒之萬用字元訂閱所積之他人訊息', async function() {
            //spec: 送達時再檢查, 不在該連線核准集合內之通道不送(涵蓋持久化佇列之殘留訊息)
            let v = await victim('offq')
            let clientId = `cf-queue-${transport}-${seqId + 1}`
            let a1 = await conn({ clientId, clean: false })
            assert.deepStrictEqual(await subscribeRaw(a1.s, [[`topic|offq-a-${seqId}`, 1], ['#', 1], ['+/#', 1]]), [1, 128, 128])
            a1.s.send(encDisconnect())
            await withTimeout(a1.s.closedPm, 8000, 'a1 closed')

            //攻擊者離線期間, 受害者於自己之通道有往來
            v.s.send(encPublish(v.ch, 'offline-victim-1', { qos: 1, id: 11 }))
            v.s.send(encPublish(v.ch, 'offline-victim-2', { qos: 1, id: 12 }))
            await barrier(v.s, v.ch)

            //攻擊者同id重連(clean為false), 其後以自己之通道回送標記, 標記回送前不得先收到受害者之訊息
            let a2 = await conn({ clientId, clean: false })
            assert.strictEqual(a2.ack.returnCode, 0)
            let mine = `topic|offq-b-${seqId}`
            assert.deepStrictEqual(await subscribeRaw(a2.s, [[mine, 1]]), [1])
            await barrier(a2.s, mine)
            assert.deepStrictEqual(publishes(a2.s).filter(function(x) {
                return !x.startsWith('barrier-')
            }), [], 'queued victim messages must not be delivered to the reconnected connection')
        })

        it('CONNACK送出後, 離線佇列尚在清空期間才送達之訂閱封包(使用者端實際送出者)仍被核准, 不被誤拒', async function() {
            //spec: 使用者端實際送出之字面通道訂閱須被核准(舊版使用者端之正常流程不受影響); 還原之訂閱(CONNACK送出前)才不核准
            //aedes於CONNACK送出後即處理後續封包, 但client.connected待離線佇列清空後才為true, 其間送達之訂閱封包不得因此被誤拒
            let clientId = `cf-gap-${transport}-${seqId + 1}`
            let ch = `topic|gap-${transport}-${seqId + 1}`
            let z1 = await conn({ clientId, clean: false })
            assert.deepStrictEqual(await subscribeRaw(z1.s, [[ch, 1]]), [1])
            z1.s.send(encDisconnect())
            await withTimeout(z1.s.closedPm, 8000, 'z1 closed')

            //另一連線於該通道發布多則qos1訊息, 積於離線連線之持久化佇列(使重連後之佇列清空需時)
            let p = await conn()
            assert.deepStrictEqual(await subscribeRaw(p.s, [[ch, 0]]), [0])
            for (let i = 0; i < 3000; i++) {
                p.s.send(encPublish(ch, `gap-${i}`, { qos: 1, id: i + 1 }))
            }
            await barrier(p.s, ch)

            //離線連線同id重連, 收到CONNACK後立即訂閱新通道
            let z2 = await conn({ clientId, clean: false })
            assert.strictEqual(z2.ack.returnCode, 0)
            let ch2 = `topic|gap2-${transport}-${seqId}`
            assert.deepStrictEqual(await subscribeRaw(z2.s, [[ch2, 1]]), [1], 'real subscribe right after CONNACK must be approved')
            await barrier(z2.s, ch2)
        })

        it('同id接管: 前一連線核准之通道不由後一連線承接(後一連線直接發布該通道被拒)', async function() {
            //spec: 核准集合不以client.id為鍵, 同id之後續連線不承接
            let clientId = `tk-${transport}-${seqId + 1}`
            let ch = `topic|tk-${transport}-${seqId + 1}`
            let c1 = await conn({ clientId })
            assert.deepStrictEqual(await subscribeRaw(c1.s, [[ch, 1]]), [1])

            //c2以同id連線, c1被接管而關閉
            let c2 = await conn({ clientId })
            assert.strictEqual(c2.ack.returnCode, 0)
            await withTimeout(c1.s.closedPm, 8000, 'c1 closed by takeover')

            //c2未訂閱ch, 直接發布被拒; 對照: c2先訂閱自己之通道, 發布正常
            c2.s.send(encPublish(ch, 'takeover-direct'))
            await withTimeout(c2.s.closedPm, 8000, 'takeover connection must not inherit approval')
        })

        it('發布到主題中段含"topic|"之非通道主題(含請求內容): 被拒, 連線被中斷', async function() {
            //spec: 只准發布到核准通道; 主題中段含'topic|'者不是通道
            for (let t of ['evil/topic|x', '$SYS/topic|x', 'a topic|x', 'xtopic|x']) {
                let { s } = await conn()
                assert.deepStrictEqual(await subscribeRaw(s, [[`topic|sw-${seqId}`, 1]]), [1])
                s.send(encPublish(t, JSON.stringify({ token: 'tok', _id: 'i1', func: 'count', input: null })))
                await withTimeout(s.closedPm, 8000, `publish to topic[${t}] must close the connection`)
            }
        })

        it('發布到主題中段含"topic|"之非通道主題: 其請求內容不被當作請求執行(以字首判定, 非含有判定), 另一連線自己通道之請求照常執行一次', async function() {
            //spec: 處理請求須主題以'topic|'為字首; 主題中段含'topic|'者不是通道, 不得被當作請求執行
            //(本案只斷言函數未被執行, 不斷言連線被中斷; 發布到非通道主題先被authorizePublish擋下, 故單獨把字首判定改為含有判定在此為等價變異,
            // 須與authorizePublish成對失效才可觀察, 見sgud/rule/rulebook_access.md R14)
            let before = calls.count
            let n = 0
            for (let t of ['evil/topic|x', '$SYS/topic|x', 'a topic|x', 'xtopic|x']) {
                n++
                let { s } = await conn()
                let own = `topic|sw-own-${transport}-${seqId}-${n}`
                assert.deepStrictEqual(await subscribeRaw(s, [[own, 1]]), [1])

                //於同一連線先發布非通道主題之請求, 再發布自己通道之標記: 連線依序處理, 標記回送(或連線被中斷)時前一則必已處理完
                s.send(encPublish(t, JSON.stringify({ token: 'tok', _id: 'i1', func: 'count', input: null })))
                s.send(encPublish(own, 'sw-marker'))
                await Promise.race([s.closedPm, s.waitFor(function(p) {
                    return p.type === 'publish' && p.payload === 'sw-marker'
                })])
            }

            //對照: 另一連線發布到自己核准之通道, 函數執行一次
            let { s } = await conn()
            let ch = `topic|sw-ok-${seqId}`
            assert.deepStrictEqual(await subscribeRaw(s, [[ch, 1]]), [1])
            s.send(encPublish(ch, JSON.stringify({ token: 'tok', _id: 'i2', func: 'count', input: null })))
            let p = await s.waitFor(function(v) {
                return v.type === 'publish' && v.payload.includes('"output"')
            })
            assert.ok(p !== null)
            assert.strictEqual(calls.count, before + 1, 'only the request on the approved channel may be executed')
        })

        it('端到端: 攻擊連線嘗試全部萬用字元訂閱, 正常使用者(WComorMqttClient)之請求與回覆一則也不外洩, 其後之呼叫結果正確', async function() {
            //spec: 他人之請求, 回覆與token不得被讀取, 回覆不得被偽造
            let attacker = await conn()
            let mine = `topic|e2e-${transport}-${seqId}`
            let granted = await subscribeRaw(attacker.s, [[mine, 1], ['#', 1], ['+', 1], ['+/#', 1], ['$SYS/#', 0], ['topic|', 1]])
            assert.deepStrictEqual(granted, [1, 128, 128, 128, 128, 128])
            for (let t of ['#', '+/#', '$SYS/#', 'topic|+', 'topic|#']) {
                let a = await conn()
                let g = await subscribeRaw(a.s, [[t, 1]])
                assert.ok(g === null || g[0] === 128)
            }

            let url = transport === 'ws' ? `ws://localhost:${ports.portWeb}` : `mqtt://localhost:${ports.port}`
            let c = startClient(url, 'secret-token-e2e')
            let wo = await withTimeout(c.pm, 15000, 'victim client funcs')
            assert.strictEqual(await withTimeout(wo.add({ p1: 1, p2: 2 }), 10000, 'call 1'), 3)
            assert.strictEqual(await withTimeout(wo.add({ p1: 3, p2: 4 }), 10000, 'call 2'), 7)

            await barrier(attacker.s, mine)
            let got = publishes(attacker.s).filter(function(x) {
                return !x.startsWith('barrier-')
            })
            assert.deepStrictEqual(got, [], 'attacker must receive no topic| messages')
            assert.ok(!JSON.stringify(attacker.s.packets).includes('secret-token-e2e'), 'token must not leak')
        })

    })
}
