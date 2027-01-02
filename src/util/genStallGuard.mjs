import { readFile } from 'fs/promises'
import net from 'net'
import { Writable } from 'stream'


//BLOCK, 一次交給socket之位元組數上限
let BLOCK = 65535


//addrToHex, 位址轉為/proc/net/tcp所用之形式: 每4個位元組為一組, 依本機位元組序讀為整數後以十六進位表示
function addrToHex(addr) {
    let bs = []
    if (net.isIPv4(addr)) {
        bs = addr.split('.').map(Number)
    }
    else {
        //經URL正規化後只剩以::縮寫之十六進位各段
        let [head, tail = ''] = new URL(`http://[${addr.split('%')[0]}]`).hostname.slice(1, -1).split('::')
        let hs = head === '' ? [] : head.split(':')
        let ts = tail === '' ? [] : tail.split(':')
        bs = [...hs, ...new Array(8 - hs.length - ts.length).fill('0'), ...ts]
            .map((s) => parseInt(s, 16))
            .flatMap((n) => [n >> 8, n & 255])
    }
    return Array.from(new Uint32Array(Uint8Array.from(bs).buffer), (n) => n.toString(16).toUpperCase().padStart(8, '0')).join('')
}


//getKey, 一條連線於/proc/net/tcp內之兩端位址
function getKey(socket) {
    let side = (addr, port) => `${addrToHex(addr)}:${port.toString(16).toUpperCase().padStart(4, '0')}`
    return `${side(socket.localAddress, socket.localPort)} ${side(socket.remoteAddress, socket.remotePort)}`
}


//readUnacked, 讀取本機各連線已交給系統而對端尚未確認之位元組數(鍵為getKey之形式); 只有Linux有此檔, 其他平台與讀不到者為空
async function readUnacked() {
    let kp = new Map()
    if (process.platform !== 'linux') {
        return kp
    }
    for (let fp of ['/proc/net/tcp', '/proc/net/tcp6']) {
        let c = await readFile(fp, 'utf8').catch(() => '')
        for (let line of c.split('\n')) {
            let [, local, remote, , queue = ''] = line.trim().split(/\s+/)
            kp.set(`${local} ${remote}`, queue.split(':')[0])
        }
    }
    return kp
}


/**
 * 建立連線之送出進度檢查: 待送之資料連續ms毫秒沒有任何進度之連線, 呼叫其onStall一次, 有進度者不論送多久皆不呼叫
 *
 * 進度之判定: 資料改為一次只交一塊(至多65535位元組)給socket, 前一塊送完才交下一塊, 送完一塊即為有進度.
 * socket自身會把累積之資料併為一次送出, 全部送完才通知, 期間看不出進度; 其bytesWritten含尚未送出者, 亦看不出.
 * 寫入者之等待: 尚未送完者不逾一塊時, 其後一次交來之資料不論多少皆先收下(write之回呼與drain於此時發出), 否則待不逾一塊才收下;
 * 故使用該socket者不必等到全部送完, 而尚未送完者至多為已收下之一批與等待收下之一批.
 * Linux另以對端尚未確認之位元組數是否改變判定: 系統之送出緩衝須空出約三分之一才再收資料, 緩衝大而對端慢者(如同機之反向代理)一塊可等數十秒.
 *
 * 檢查用之計時器全部連線共用一個, 只在有資料等待送出時存在, 不使行程無法結束
 *
 * @param {Integer} ms 輸入沒有進度之時限(毫秒)
 * @returns {Object} 回傳{ watch, stop }, watch(socket, onStall)為開始檢查一條連線, 須先於使用該socket者寫入資料, 逾時限時呼叫onStall()由其中斷連線; stop()為停止檢查並清除計時器
 */
function genStallGuard(ms) {
    let tick = Math.min(1000, Math.ceil(ms / 5)) //檢查之間隔
    let flying = new Set() //有一塊正在送出之連線
    let timer = null
    let stopped = false

    async function check() {

        //cs, 本次間隔內沒有送完一塊者
        let now = performance.now()
        let cs = Array.from(flying).filter((c) => now - c.at >= tick)
        if (cs.length === 0) {
            return
        }

        let kp = await readUnacked()
        for (let c of cs) {

            //check, 讀取期間已送完或已停止者
            if (!flying.has(c)) {
                continue
            }

            //unacked, 該塊送出期間不再交資料給系統, 故其值改變即為對端有收
            let unacked = kp.get(c.key)
            if (c.unacked !== undefined && unacked !== c.unacked) {
                c.at = now
            }
            c.unacked = unacked

            if (now - c.at >= ms) {
                flying.delete(c)
                c.onStall()
            }
        }
    }

    //start, 延至輪詢階段之後才判定: 事件迴圈被占用後計時器先於送完之通知執行, 直接判定會把已送完者當成沒有進度
    function start() {
        if (timer !== null || stopped) {
            return
        }
        timer = setInterval(() => {
            if (flying.size === 0) {
                clearInterval(timer)
                timer = null
                return
            }
            setImmediate(check)
        }, tick)
        timer.unref()
    }

    function stop() {
        stopped = true
        flying.clear()
        clearInterval(timer)
        timer = null
    }

    function watch(socket, onStall) {
        let c = { onStall, key: '', at: 0, unacked: undefined }
        let write = socket.write.bind(socket)
        let end = socket.end.bind(socket)
        let cork = socket.cork.bind(socket)
        let uncork = socket.uncork.bind(socket)

        //size, 須小於socket之緩衝上限: 達上限者socket每送完一塊即發出drain, 等待收下者會提早得到通知
        let size = Math.max(1, Math.min(BLOCK, socket.writableHighWaterMark - 1))

        let chunks = [] //已收下而尚未交給socket之各段資料
        let total = 0 //已收下而尚未送完之位元組數, 含正在送出之一塊
        let sending = false //是否有一塊正在送出
        let error = null //送出失敗之錯誤, 其後不再送出
        let waiting = null //等待尚未送完者減少之{ max, fn }, 至多一個(Writable一次只執行一個寫入或結束)

        //when, 尚未送完者不逾max時執行fn(error), 送出失敗者立即執行
        function when(max, fn) {
            if (error === null && total > max) {
                waiting = { max, fn }
                return
            }
            waiting = null
            fn(error)
        }

        //send, 送出一塊, 小段者併為一塊
        function send() {
            if (sending || chunks.length === 0) {
                return
            }
            let us = []
            let n = 0
            while (n < size && chunks.length > 0) {
                let u = chunks[0].subarray(0, size - n)
                us.push(u)
                n += u.length
                if (u.length === chunks[0].length) {
                    chunks.shift()
                }
                else {
                    chunks[0] = chunks[0].subarray(u.length)
                }
            }
            sending = true
            c.at = performance.now()
            c.unacked = undefined
            if (!stopped) {
                flying.add(c)
                start()
            }
            let last = us.pop()
            cork()
            us.forEach((u) => write(u))
            write(last, (err) => {
                flying.delete(c)
                sending = false
                total -= n
                if (err) {
                    error = err
                    chunks = []
                }
                if (waiting !== null) {
                    when(waiting.max, waiting.fn)
                }
                send()
            })
            uncork()
        }

        //take, 收下各段資料
        function take(us, cb) {
            when(size, (err) => {
                if (err) {
                    cb(err)
                    return
                }
                for (let u of us) {
                    if (u.length > 0) {
                        chunks.push(u)
                        total += u.length
                    }
                }
                send()
                cb()
            })
        }

        //queue, 取代socket之寫入端
        let queue = new Writable({
            highWaterMark: socket.writableHighWaterMark,
            writev: (items, cb) => take(items.map((v) => v.chunk), cb), //只有一段者亦由此執行
            final: (cb) => when(0, (err) => {
                if (err) {
                    cb(err)
                    return
                }
                end(cb)
            }),
        })
        queue.on('drain', () => socket.emit('drain'))
        queue.on('error', () => {}) //送出失敗之錯誤由socket自己發出
        socket.once('close', () => {
            flying.delete(c)
            queue.destroy()
        })

        //key, 只供Linux查詢; 已中斷者沒有位址
        if (socket.remoteAddress !== undefined && socket.localAddress !== undefined) {
            c.key = getKey(socket)
        }

        socket.write = (...args) => queue.write(...args)
        socket.cork = () => queue.cork()
        socket.uncork = () => queue.uncork()
        socket.end = (...args) => {
            queue.end(...args)
            return socket
        }
    }

    return { watch, stop }
}


export default genStallGuard
