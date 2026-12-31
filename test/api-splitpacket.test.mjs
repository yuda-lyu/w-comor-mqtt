import assert from 'assert'
import { startServerFree, makeFuncs } from './tools/helper.mjs'
import { encConnect, encSubscribe, encPublish, openRaw } from './tools/rawMqtt.mjs'


//spec(sgud/rule/rulebook_server.md R25): 一個封包分成多段而同時到達時, 伺服器須讀完全部再處理, 不得只處理第一段後即停住(Node 26起read()每次只回緩衝中第一個區塊)
//port皆由listen(0)取得


//split, 把位元組依段長切段
function split(b, size) {
    let parts = []
    for (let i = 0; i < b.length; i += size) {
        parts.push(b.subarray(i, i + size))
    }
    return parts
}


describe('api-splitpacket: 封包分段同時到達', function() {

    let srv = null
    let ports = null

    before(async function() {
        let r = await startServerFree({ funcs: makeFuncs() })
        srv = r.srv
        ports = { port: r.port, portWeb: r.portWeb }
    })

    after(async function() {
        await srv.close()
    })

    for (let ws of [true, false]) {
        for (let size of [1, 7, 20]) {
            it(`${ws ? 'WebSocket' : 'TCP'}, 每段${size}位元組: CONNECT、SUBSCRIBE與PUBLISH皆獲回覆`, async function() {
                let s = await openRaw({ ...ports, ws })
                let ch = `topic|split-${ws ? 'ws' : 'tcp'}-${size}`

                let pmConn = s.waitFor(p => p.type === 'connack', 5000)
                let bConn = encConnect({ clientId: `split-${ws}-${size}`, username: 'ok' })
                assert.ok(bConn.length > size, '封包須分成多段才有鑑別力')
                s.sendParts(split(bConn, size))
                let connack = await pmConn
                assert.strictEqual(connack.returnCode, 0)

                //兩個封包連在一起再切段: 段界與封包界不重合
                let pmSub = s.waitFor(p => p.type === 'suback' && p.id === 1, 5000)
                let pmPub = s.waitFor(p => p.type === 'type4', 5000) //PUBACK
                s.sendParts(split(Buffer.concat([encSubscribe(1, [[ch, 1]]), encPublish(ch, 'x'.repeat(300), { qos: 1, id: 2 })]), size))
                assert.deepStrictEqual((await pmSub).granted, [1])
                assert.ok(await pmPub)

                s.end()
            })
        }
    }

})
