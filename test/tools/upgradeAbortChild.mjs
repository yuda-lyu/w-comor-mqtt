//子行程: 以公開入口起伺服器(只聽127.0.0.1, 埠由系統配發), 對瀏覽器所用之埠送出升級請求後隨即重設連線, 其後兩個埠之連線與呼叫照常者以process.send回報
import net from 'net'
import WComorMqttServer from '../../src/WComorMqttServer.mjs'
import { openChannel, callRaw } from './rawMqtt.mjs'


let HOST = '127.0.0.1'
let sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let srv = await new WComorMqttServer({ port: 0, portWeb: 0, host: HOST, authenticate: () => true, funLog: () => {}, funcs: { f: (v) => v } })

//abort, 送出升級請求, 等ms毫秒後以RST中斷
let abort = (path, ms) => new Promise((resolve) => {
    let s = net.connect(srv.portWeb, HOST, () => {
        s.write(`GET ${path} HTTP/1.1\r\nHost: ${HOST}:${srv.portWeb}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: mqtt\r\n\r\n`)
        setTimeout(() => {
            s.resetAndDestroy()
            resolve()
        }, ms)
    })
    s.on('error', () => {})
})

let n = 0
for (let path of ['/x', '/', '/mqtt']) {
    for (let ms of [5, 50, 300]) {
        await abort(path, ms)
        await sleep(100)
        n++
    }
}
await sleep(1200) //等下層收尾

let outputs = []
for (let ws of [false, true]) {
    let { s, ch } = await openChannel(srv, { ws })
    outputs.push((await callRaw(s, ch, { token: 'ok', func: 'f', input: ws ? 'ws' : 'tcp' })).output)
    s.end()
}
process.send({ n, outputs })
