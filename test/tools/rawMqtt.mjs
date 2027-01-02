import net from 'net'
import crypto from 'crypto'


/**
 * 最小之MQTT 3.1.1原始封包編解碼與連線(TCP與WebSocket兩種傳輸), 供測試送出mqtt.js不會送出之封包(如不合文法之訂閱、混合訂閱封包、不合規之位元組)
 * 只連127.0.0.1; 不依賴mqtt.js與ws, 故可精確控制每個位元組
 */


//opened, 經openRaw開啟之連線; 案例失敗(斷言於s.end()之前拋出)時中斷該案例內所開啟者, 全部測試結束時再中斷剩餘者:
//否則殘留之連線使伺服器之close()等不到連線結束, after掛鉤與測試行程皆無法結束(失敗被放大為逾時而非明確之失敗訊息)
//只動失敗案例所開啟之連線, 通過之案例不受影響; 於非mocha環境(無全域掛鉤)則不註冊
let opened = []
let mark = 0
if (typeof beforeEach === 'function' && typeof afterEach === 'function' && typeof after === 'function') {
    beforeEach(function() {
        opened = opened.filter(function(sock) {
            return !sock.destroyed
        })
        mark = opened.length
    })
    afterEach(function() {
        if (this.currentTest && this.currentTest.state === 'failed') {
            for (let i = mark; i < opened.length; i++) {
                opened[i].destroy()
            }
        }
    })
    after(function() {
        for (let sock of opened) {
            sock.destroy()
        }
        opened = []
    })
}


function encLen(n) {
    let out = []
    do {
        let b = n % 128
        n = Math.floor(n / 128)
        if (n > 0) {
            b |= 0x80
        }
        out.push(b)
    } while (n > 0)
    return Buffer.from(out)
}


function u16(n) {
    let b = Buffer.alloc(2)
    b.writeUInt16BE(n)
    return b
}


function encStr(s) {
    let b = Buffer.from(s, 'utf8')
    return Buffer.concat([u16(b.length), b])
}


function pkt(first, body) {
    return Buffer.concat([Buffer.from([first]), encLen(body.length), body])
}


/**
 * CONNECT封包, version為協定等級(3為MQTT 3.1, 4為3.1.1(預設), 5為5.0), 版本5另帶空之屬性區段; username與password給了才設其旗標與欄位(password排在username之後)
 */
export function encConnect({ clientId = '', username, password, clean = true, keepalive = 60, will, version = 4 } = {}) {
    let flags = 0
    if (clean) {
        flags |= 0x02
    }
    if (will) {
        flags |= 0x04
        flags |= ((will.qos || 0) << 3)
        if (will.retain) {
            flags |= 0x20
        }
    }
    if (username !== undefined) {
        flags |= 0x80
    }
    if (password !== undefined) {
        flags |= 0x40
    }
    let props = version === 5 ? [Buffer.from([0])] : []
    let parts = [encStr(version === 3 ? 'MQIsdp' : 'MQTT'), Buffer.from([version, flags]), u16(keepalive), ...props, encStr(clientId)]
    if (will) {
        let wp = Buffer.from(will.payload || '', 'utf8')
        parts.push(...props, encStr(will.topic), u16(wp.length), wp)
    }
    if (username !== undefined) {
        parts.push(encStr(username))
    }
    if (password !== undefined) {
        parts.push(encStr(password))
    }
    return pkt(0x10, Buffer.concat(parts))
}


/**
 * SUBSCRIBE封包, list為[[主題, qos], ...], 一個封包可含多個主題(混合封包)
 */
export function encSubscribe(id, list) {
    let parts = [u16(id)]
    for (let [t, q] of list) {
        parts.push(encStr(t), Buffer.from([q]))
    }
    return pkt(0x82, Buffer.concat(parts))
}


/**
 * UNSUBSCRIBE封包, topics為主題陣列
 */
export function encUnsubscribe(id, topics) {
    let parts = [u16(id)]
    for (let t of topics) {
        parts.push(encStr(t))
    }
    return pkt(0xa2, Buffer.concat(parts))
}


/**
 * PUBLISH封包
 */
export function encPublish(topic, payload, { qos = 0, retain = false, id = 1 } = {}) {
    let first = 0x30 | (qos << 1) | (retain ? 1 : 0)
    let parts = [encStr(topic)]
    if (qos > 0) {
        parts.push(u16(id))
    }
    parts.push(Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8'))
    return pkt(first, Buffer.concat(parts))
}


/**
 * DISCONNECT封包
 */
export function encDisconnect() {
    return Buffer.from([0xe0, 0x00])
}


//decode, 由累積之位元組解出完整封包, 回傳{ packets, rest }
function decode(buf) {
    let packets = []
    for (;;) {
        if (buf.length < 2) {
            break
        }
        let mul = 1
        let len = 0
        let i = 1
        let ok = false
        for (;;) {
            if (i >= buf.length) {
                break
            }
            let b = buf[i++]
            len += (b & 0x7f) * mul
            mul *= 128
            if ((b & 0x80) === 0) {
                ok = true
                break
            }
        }
        if (!ok || buf.length < i + len) {
            break
        }
        let first = buf[0]
        let body = buf.subarray(i, i + len)
        buf = buf.subarray(i + len)
        let type = first >> 4
        if (type === 2) {
            packets.push({ type: 'connack', sessionPresent: (body[0] & 1) === 1, returnCode: body[1] })
        }
        else if (type === 9) {
            packets.push({ type: 'suback', id: body.readUInt16BE(0), granted: Array.from(body.subarray(2)) })
        }
        else if (type === 11) {
            packets.push({ type: 'unsuback', id: body.readUInt16BE(0) })
        }
        else if (type === 3) {
            let tl = body.readUInt16BE(0)
            let topic = body.subarray(2, 2 + tl).toString('utf8')
            let off = 2 + tl
            let qos = (first >> 1) & 3
            if (qos > 0) {
                off += 2
            }
            packets.push({ type: 'publish', topic, qos, retain: (first & 1) === 1, payload: body.subarray(off).toString('utf8') })
        }
        else {
            packets.push({ type: `type${type}`, body })
        }
    }
    return { packets, rest: buf }
}


/**
 * 使用者端送出之遮罩二進位框(opcode 2), 內容長度依其大小以7、16或64位元編碼; 供把合規之框與不合規之位元組於同一次sendRaw送出
 */
export function wsFrame(payload) {
    let mask = crypto.randomBytes(4)
    let n = payload.length
    let head = null
    if (n < 126) {
        head = Buffer.from([0x82, 0x80 | n])
    }
    else if (n < 65536) {
        head = Buffer.from([0x82, 0x80 | 126, (n >> 8) & 0xff, n & 0xff])
    }
    else {
        head = Buffer.alloc(10)
        head[0] = 0x82
        head[1] = 0x80 | 127
        head.writeBigUInt64BE(BigInt(n), 2)
    }
    let masked = Buffer.alloc(n)
    for (let i = 0; i < n; i++) {
        masked[i] = payload[i] ^ mask[i % 4]
    }
    return Buffer.concat([head, mask, masked])
}


//wsUnframe, 解出伺服器端送來之未遮罩框之內容, 回傳{ chunks, rest, close }
function wsUnframe(buf) {
    let chunks = []
    let close = false
    for (;;) {
        if (buf.length < 2) {
            break
        }
        let op = buf[0] & 0x0f
        let n = buf[1] & 0x7f
        let off = 2
        if (n === 126) {
            if (buf.length < 4) {
                break
            }
            n = buf.readUInt16BE(2)
            off = 4
        }
        else if (n === 127) {
            if (buf.length < 10) {
                break
            }
            n = Number(buf.readBigUInt64BE(2))
            off = 10
        }
        if (buf.length < off + n) {
            break
        }
        let body = buf.subarray(off, off + n)
        buf = buf.subarray(off + n)
        if (op === 2 || op === 0) {
            chunks.push(body)
        }
        else if (op === 8) {
            close = true
        }
    }
    return { chunks, rest: buf, close }
}


/** 不合規之WebSocket框: 使用者端送出之框必須遮罩, 此為未遮罩者 */
export const WS_BAD_FRAME = Buffer.from([0x82, 0x01, 0x10])


/**
 * 開啟一條原始連線(不送CONNECT, 由呼叫端以send送出), ws為true時經WebSocket埠(先完成HTTP升級, 其後之send以WebSocket框包裝)
 * 回傳物件: send(Buffer)、sendRaw(Buffer, 不包WebSocket框)、packets(已解出之封包)、waitFor(判斷函數, ms)、closed(連線是否已結束)、closedPm、halfClose()、end()
 * sock為底層之TCP連線, 供停止與恢復讀取(pause、resume)
 * halfClose()為本端送完已寫入之位元組後送出FIN(不中斷連線): 伺服器讀完全部位元組並處理後才會結束連線, closedPm之結算即「伺服器已處理完本端送出之位元組」之事件; end()則立即中斷連線
 * stay為true時本端不配合關閉: 收到WebSocket關閉框或FIN皆不結束本端連線(故closedPm不因伺服器端中斷而結算, 伺服器端是否已中斷須另於伺服器端觀察), 由呼叫端以end()結束; closeFramePm於收到WebSocket關閉框時結算
 */
export async function openRaw({ port, portWeb, ws = false, stay = false }) {
    //ws: false連TCP埠; true連WebSocket埠並完成升級(其後send以WebSocket框包裝); 'raw'連WebSocket埠但不升級(供送出不合HTTP之位元組)
    let toWeb = ws === true || ws === 'raw'
    let upgrade = ws === true
    let sock = net.connect({ host: '127.0.0.1', port: toWeb ? portWeb : port, allowHalfOpen: stay })
    opened.push(sock)
    let packets = []
    let waiters = []
    let closed = false
    let acc = Buffer.alloc(0)
    let wsAcc = Buffer.alloc(0)
    let upgraded = !upgrade
    let pmUp = null
    let resolveUp = null
    let resolveClosed = null
    let closedPm = new Promise(function(resolve) {
        resolveClosed = resolve
    })
    let resolveCloseFrame = null
    let closeFramePm = new Promise(function(resolve) {
        resolveCloseFrame = resolve
    })

    function flush() {
        waiters = waiters.filter(function(w) {
            let idx = packets.findIndex(function(p, i) {
                return i >= w.from && w.fn(p)
            })
            if (idx >= 0) {
                clearTimeout(w.timer)
                w.resolve(packets[idx])
                return false
            }
            return true
        })
    }

    function feed(b) {
        acc = Buffer.concat([acc, b])

        //伺服器回來之位元組若非合規之MQTT(例如對不合規輸入之HTTP錯誤回應), 解不出封包即略過, 不使測試端拋錯
        try {
            let r = decode(acc)
            acc = r.rest
            for (let p of r.packets) {
                packets.push(p)
            }
        }
        catch (err) {
            acc = Buffer.alloc(0)
        }
        flush()
    }

    sock.on('error', function() {})
    sock.on('close', function() {
        closed = true
        resolveClosed(true)
        for (let w of waiters) {
            clearTimeout(w.timer)
            w.resolve(null)
        }
        waiters = []
        if (resolveUp) {
            resolveUp()
        }
    })
    sock.on('data', function(b) {
        if (!upgraded) {
            wsAcc = Buffer.concat([wsAcc, b])
            let s = wsAcc.toString('latin1')
            let k = s.indexOf('\r\n\r\n')
            if (k >= 0) {
                upgraded = true
                let rest = wsAcc.subarray(k + 4)
                wsAcc = Buffer.alloc(0)
                if (resolveUp) {
                    resolveUp()
                }
                if (rest.length > 0) {
                    sock.emit('data', rest)
                }
            }
            return
        }
        if (!upgrade) {
            feed(b)
            return
        }
        wsAcc = Buffer.concat([wsAcc, b])
        let r = wsUnframe(wsAcc)
        wsAcc = r.rest
        for (let c of r.chunks) {
            feed(c)
        }
        if (r.close) {
            resolveCloseFrame(true)
            if (!stay) {
                sock.destroy()
            }
        }
    })

    await new Promise(function(resolve, reject) {
        sock.once('connect', resolve)
        sock.once('error', reject)
    })

    if (upgrade) {
        pmUp = new Promise(function(resolve) {
            resolveUp = resolve
        })
        let key = crypto.randomBytes(16).toString('base64')
        sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${portWeb}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: mqtt\r\n\r\n`)
        await pmUp
    }

    function send(b) {
        if (closed) {
            return
        }
        sock.write(upgrade ? wsFrame(b) : b)
    }

    //sendParts, 把各段位元組於同一次寫入送出(WebSocket者每段一則訊息), 使其同時到達伺服器
    function sendParts(parts) {
        if (closed) {
            return
        }
        sock.write(Buffer.concat(parts.map(function(b) {
            return upgrade ? wsFrame(b) : b
        })))
    }

    function sendRaw(b) {
        if (closed) {
            return
        }
        sock.write(b)
    }

    //waitFor, 等待自呼叫當下起新到之符合判斷函數之封包(呼叫前已到者不計), 連線結束則resolve為null, 逾時reject(防懸置)
    function waitFor(fn, ms = 10000) {
        return new Promise(function(resolve, reject) {
            let w = { fn, resolve, from: packets.length }
            w.timer = setTimeout(function() {
                waiters = waiters.filter(function(v) {
                    return v !== w
                })
                reject(new Error('timeout waiting packet'))
            }, ms)
            waiters.push(w)
            if (closed) {
                waiters = waiters.filter(function(v) {
                    return v !== w
                })
                clearTimeout(w.timer)
                resolve(null)
                return
            }
            flush()
        })
    }

    function halfClose() {
        sock.end()
    }

    function end() {
        sock.destroy()
    }

    return {
        sock,
        send,
        sendParts,
        sendRaw,
        packets,
        waitFor,
        halfClose,
        end,
        closedPm,
        closeFramePm,
        get closed() {
            return closed
        },
    }
}


/**
 * 開啟連線並完成CONNECT, 回傳{ s, ack }, ack為CONNACK封包(連線被拒時其returnCode不為0)
 */
export async function connectRaw(ports, connectOpt) {
    let s = await openRaw(ports)
    s.send(encConnect(connectOpt))
    let ack = await s.waitFor(function(p) {
        return p.type === 'connack'
    })
    return { s, ack }
}


//subId, 各連線自己遞增之封包編號
let subIdSeq = 100


/**
 * 送出SUBSCRIBE並等待SUBACK, list為[[主題, qos], ...], 回傳granted陣列(128為失敗), 連線於等待中結束者回傳null
 */
export async function subscribeRaw(s, list) {
    subIdSeq++
    let id = subIdSeq
    s.send(encSubscribe(id, list))
    let ack = await s.waitFor(function(p) {
        return p.type === 'suback' && p.id === id
    })
    return ack === null ? null : ack.granted
}


/**
 * 送出UNSUBSCRIBE並等待UNSUBACK, topics為主題陣列, 回傳true, 連線於等待中結束者回傳false
 */
export async function unsubscribeRaw(s, topics) {
    subIdSeq++
    let id = subIdSeq
    s.send(encUnsubscribe(id, topics))
    let ack = await s.waitFor(function(p) {
        return p.type === 'unsuback' && p.id === id
    })
    return ack !== null
}


let seqChan = 0
let seqCall = 0


/**
 * 開啟連線(TCP或WebSocket)並訂閱自己之通道, 回傳{ s, ack, ch }, ch為該連線之通道, 連線被拒(ack.returnCode不為0)時不訂閱
 * ports為{ port, portWeb }, opt.ws為true時走WebSocket埠, opt.username為token(連線時供伺服器驗證)
 */
export async function openChannel(ports, { ws = false, username = 'ok' } = {}) {
    seqChan++
    let { s, ack } = await connectRaw({ ...ports, ws }, { clientId: `ch-${seqChan}-${Math.random().toString(36).slice(2, 8)}`, username })
    let ch = `topic|ch-${seqChan}-${Math.random().toString(36).slice(2, 8)}`
    if (ack !== null && ack.returnCode === 0) {
        let granted = await subscribeRaw(s, [[ch, 1]])
        if (granted === null || granted[0] !== 1) {
            throw new Error(`subscribe own channel failed: ${JSON.stringify(granted)}`)
        }
    }
    return { s, ack, ch }
}


/**
 * 於已訂閱之通道ch送出一則請求(msg之外另加_id)並等待對應_id之回覆(含output者, 請求自己之回送不含output), 回傳解析後之回覆物件, 連線中斷或逾時(防懸置)拋錯
 */
export async function callRaw(s, ch, msg, ms = 10000) {
    seqCall++
    let _id = `call-${seqCall}`
    s.send(encPublish(ch, JSON.stringify({ _id, ...msg })))
    let p = await s.waitFor(function(v) {
        return v.type === 'publish' && v.payload.includes(`"_id":"${_id}"`) && v.payload.includes('"output"')
    }, ms)
    if (p === null) {
        throw new Error('connection closed before reply')
    }
    return JSON.parse(p.payload)
}
