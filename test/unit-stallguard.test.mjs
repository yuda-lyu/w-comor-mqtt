import assert from 'assert/strict'
import fsp from 'fs/promises'
import { syncBuiltinESMExports } from 'module'
import { Writable } from 'stream'
import genStallGuard from '../src/util/genStallGuard.mjs'
import { withStallClock } from './tools/stallClock.mjs'


//spec(src/util/genStallGuard.mjs jsdoc):
//  待送之資料連續ms毫秒沒有任何進度之連線, 呼叫其onStall一次; 有進度者不論送多久皆不呼叫
//  進度: 一次只交一塊(至多65535位元組, 且小於socket之緩衝上限), 送完一塊即為有進度; Linux另以對端尚未確認之位元組數是否改變判定
//  寫入者之等待: 尚未送完者不逾一塊時, 其後一次交來之資料不論多少皆先收下(write之回呼與drain於此時發出), 否則待不逾一塊才收下
//  檢查用之計時器全部連線共用一個, 只在有資料等待送出時存在, 不使行程無法結束; stop()後為0個
//時間由測試推進(見stallClock), 各塊何時送完由測試決定(見genSocket)


//genSocket, 假連線: 收到之各塊記於blocks, 各塊由done()逐塊標為送完
function genSocket(props = {}, highWaterMark = 65536) {
    let cbs = []
    let blocks = []
    let socket = new Writable({
        highWaterMark,
        write: function(chunk, encoding, cb) {
            blocks.push(chunk)
            cbs.push(cb)
        },
        writev: function(items, cb) {
            blocks.push(Buffer.concat(items.map((v) => v.chunk)))
            cbs.push(cb)
        },
    })
    Object.assign(socket, props)
    return {
        socket,
        blocks,
        flying: () => cbs.length,
        done: async function(err) {
            cbs.shift()(err)
            await new Promise((resolve) => setImmediate(resolve))
        },
    }
}


//genBytes, 各位元組依位置相異之內容
function genBytes(n, seed = 0) {
    return Buffer.from(Uint8Array.from({ length: n }, (v, i) => (i * 7 + seed + (i >> 8)) & 255))
}


//withPlatform, 以platform與/proc之內容files執行fn
async function withPlatform(platform, files, fn) {
    let orig = Object.getOwnPropertyDescriptor(process, 'platform')
    let origRead = fsp.readFile
    let reads = []
    Object.defineProperty(process, 'platform', { ...orig, value: platform })
    fsp.readFile = async function(fp, ...args) {
        if (!String(fp).startsWith('/proc/')) {
            return origRead(fp, ...args)
        }
        reads.push(fp)
        if (files[fp] === undefined) {
            throw new Error('ENOENT')
        }
        let c = await files[fp]
        return args[0] === 'utf8' ? c : Buffer.from(c)
    }
    syncBuiltinESMExports()
    try {
        return await fn(reads)
    }
    finally {
        Object.defineProperty(process, 'platform', orig)
        fsp.readFile = origRead
        syncBuiltinESMExports()
    }
}


//turns, 讓事件迴圈執行數輪
async function turns() {
    for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve))
    }
}


describe('unit-stallguard', function() {

    describe('時限', function() {

        //檢查之間隔為時限之五分之一而至多1000毫秒, 各時限皆為其間隔之整數倍, 故滿時限時即檢查
        for (let [ms, tick] of [[1, 1], [1000, 200], [5000, 1000], [20000, 1000]]) {
            it(`T-STALL-U01 時限${ms}毫秒: 每${tick}毫秒檢查一次; 沒有進度者未滿時限不呼叫, 滿時限即呼叫恰一次; 沒有待送資料者不呼叫`, async function() {
                await withPlatform('win32', {}, () => withStallClock(async function(clock) {
                    let guard = genStallGuard(ms)
                    let calls = []
                    let a = genSocket()
                    let b = genSocket()
                    guard.watch(a.socket, () => calls.push('a'))
                    guard.watch(b.socket, () => calls.push('b'))
                    b.socket.write('sent')
                    await b.done()
                    a.socket.write('wait')
                    assert.deepEqual(clock.timers().map((t) => t.delay), [tick])

                    await clock.advance(ms - 1)
                    assert.deepEqual(calls, [])
                    await clock.advance(1)
                    assert.deepEqual(calls, ['a'])
                    await clock.advance(ms * 5)
                    assert.deepEqual(calls, ['a'])
                }))
            })
        }

        it('T-STALL-U02 每塊皆於未滿時限時送完: 總時長為時限之9倍仍不呼叫; 其後停住者自最後一次進度起計滿時限才呼叫', async function() {
            await withPlatform('win32', {}, () => withStallClock(async function(clock) {
                let guard = genStallGuard(10000)
                let calls = []
                let a = genSocket()
                guard.watch(a.socket, () => calls.push('a'))
                a.socket.write(genBytes(65535 * 12))
                for (let i = 0; i < 10; i++) {
                    await clock.advance(9000)
                    assert.equal(a.flying(), 1)
                    await a.done()
                }
                assert.deepEqual(calls, [])
                await clock.advance(9000)
                assert.deepEqual(calls, [])
                await clock.advance(2000)
                assert.deepEqual(calls, ['a'])
            }))
        })

        it('T-STALL-U03 事件迴圈被占用後, 計時器先於「已送完」之通知執行: 該塊已送完者不呼叫', async function() {
            await withPlatform('win32', {}, () => withStallClock(async function(clock) {
                let guard = genStallGuard(1000)
                let calls = []
                let a = genSocket()
                guard.watch(a.socket, () => calls.push('a'))
                a.socket.write('x')
                await clock.advance(900)

                //run之後、檢查執行之前送完
                clock.jump(5000)
                clock.run()
                await a.done()
                await clock.advance(0)
                assert.deepEqual(calls, [])
            }))
        })

        it('T-STALL-U04 已中斷之連線不呼叫; 中斷後再寫入者之回呼得到錯誤而不拋錯', async function() {
            await withPlatform('win32', {}, () => withStallClock(async function(clock) {
                let guard = genStallGuard(1000)
                let calls = []
                let a = genSocket()
                a.socket.on('error', () => {})
                guard.watch(a.socket, () => calls.push('a'))
                let errs = []
                a.socket.write('x')
                a.socket.destroy(new Error('cut'))
                await clock.advance(5000)
                a.socket.write(genBytes(65535 * 2), (err) => errs.push(err instanceof Error))
                a.socket.write('y', (err) => errs.push(err instanceof Error))
                await turns()
                assert.deepEqual(errs, [true, true])
                await clock.advance(5000)
                assert.deepEqual(calls, [])
            }))
        })

    })

    describe('計時器', function() {

        it('T-STALL-U05 沒有待送資料時0個; 多條連線共用1個且不使行程無法結束; 全部送完後於下一次檢查清除, 再有資料時重新建立', async function() {
            await withPlatform('win32', {}, () => withStallClock(async function(clock) {
                let guard = genStallGuard(20000)
                let list = [genSocket(), genSocket(), genSocket()]
                list.forEach((v) => guard.watch(v.socket, () => assert.fail('must not be called')))
                assert.equal(clock.timers().length, 0)
                list.forEach((v) => v.socket.write('x'))
                assert.deepEqual(clock.timers().map((t) => [t.delay, t.unref]), [[1000, true]])
                for (let v of list) {
                    await v.done()
                }
                await clock.advance(1000)
                assert.equal(clock.timers().length, 0)
                list[0].socket.write('x')
                assert.equal(clock.timers().length, 1)
                await list[0].done()
            }))
        })

        it('T-STALL-U06 stop(): 計時器為0個, 其後不呼叫, 亦不再建立計時器, 資料照常送出', async function() {
            await withPlatform('win32', {}, () => withStallClock(async function(clock) {
                let guard = genStallGuard(1000)
                let a = genSocket()
                guard.watch(a.socket, () => assert.fail('must not be called'))
                a.socket.write(genBytes(65535 * 2))
                assert.equal(clock.timers().length, 1)
                clock.run()
                guard.stop()
                assert.equal(clock.timers().length, 0)
                await clock.advance(5000)
                await a.done()
                assert.equal(clock.timers().length, 0)
                assert.equal(a.blocks.length, 2)
                guard.stop()
            }))
        })

    })

    describe('送出', function() {

        for (let [hwm, size] of [[65536, 65535], [16384, 16383], [1048576, 65535], [1, 1]]) {
            it(`T-STALL-U07 緩衝上限${hwm}: 一次只交一塊, 每塊至多${size}位元組, 小段併為一塊; 內容與次序不變`, async function() {
                let guard = genStallGuard(1000)
                let a = genSocket({}, hwm)
                guard.watch(a.socket, () => {})
                let parts = hwm === 1 ? [3, 0, 2] : [3, 0, size, 10, 20, size * 2 + 5, 0, 7]
                let bufs = parts.map((n, i) => genBytes(n, i))
                bufs.forEach((b) => a.socket.write(b))
                let calls = []
                a.socket.write('尾', 'utf8', () => calls.push('sent'))
                while (a.flying() > 0) {
                    assert.equal(a.flying(), 1)
                    await a.done()
                }
                let all = Buffer.concat([...bufs, Buffer.from('尾', 'utf8')])
                assert.ok(Buffer.concat(a.blocks).equals(all), 'bytes must be the same')
                assert.ok(a.blocks.every((b) => b.length <= size), 'block size')

                //第1段先單獨送出, 其餘於其後一併送出而填滿各塊
                assert.equal(a.blocks.length, 1 + Math.ceil((all.length - a.blocks[0].length) / size))
                assert.deepEqual(calls, ['sent'])
                guard.stop()
            })
        }

        it('T-STALL-U08 write()之回傳值、回呼與drain: 尚未送完者不逾一塊即收下其後之全部資料, 逾者待不逾一塊才收下; 等待收下者達緩衝上限回false, 收下時發出drain, 各塊送完不發出', async function() {
            let guard = genStallGuard(1000)
            let size = 16383
            let a = genSocket({}, size + 1)
            guard.watch(a.socket, () => {})
            let evs = []
            a.socket.on('drain', () => evs.push('drain'))

            //尚未送完者為0與恰為一塊; 立即收下而達緩衝上限者之回傳值依Node.js之版本而異, 回false者必有drain
            assert.equal(a.socket.write(genBytes(size), () => evs.push('a')), true)
            let ret = a.socket.write(genBytes(size * 3), () => evs.push('b'))
            await new Promise((resolve) => setImmediate(resolve))
            assert.deepEqual([evs, a.blocks.length], [ret ? ['a', 'b'] : ['a', 'drain', 'b'], 1])

            //尚未送完者為4塊, 每次送完一塊; 剩一塊又1位元組者仍不收下
            evs = []
            assert.equal(a.socket.write(genBytes(1), () => evs.push('c')), true)
            assert.equal(a.socket.write(genBytes(size * 2), () => evs.push('d')), false)
            for (let i = 0; i < 2; i++) {
                await a.done()
                assert.deepEqual(evs, [])
            }
            await a.done()
            assert.deepEqual(evs, ['c'])

            //c收下後尚未送完者為一塊又1位元組, 故d再等一塊
            await a.done()
            assert.deepEqual(evs, ['c', 'drain', 'd'])
            while (a.flying() > 0) {
                await a.done()
            }
            assert.deepEqual(evs, ['c', 'drain', 'd'])
            assert.equal(Buffer.concat(a.blocks).length, size * 6 + 1)
            guard.stop()
        })

        it('T-STALL-U08 等待收下者未達該連線之緩衝上限回true, 達上限回false', async function() {
            let guard = genStallGuard(1000)
            let a = genSocket({}, 1048576)
            guard.watch(a.socket, () => {})
            a.socket.write(genBytes(65535 * 2))
            assert.equal(a.socket.write(genBytes(500000)), true)
            assert.equal(a.socket.write(genBytes(600000)), false)
            guard.stop()
        })

        it('T-STALL-U08 空內容: 回呼照常執行, 不送出亦不檢查', async function() {
            await withStallClock(async function(clock) {
                let guard = genStallGuard(1000)
                let a = genSocket()
                guard.watch(a.socket, () => {})
                let evs = []
                a.socket.write(Buffer.alloc(0), (err) => evs.push(err ?? 'ok'))
                await turns()
                assert.deepEqual([evs, a.blocks.length, clock.timers().length], [['ok'], 0, 0])
            })
        })

        it('T-STALL-U09 cork期間之各段併為一次送出; end()之內容於先前資料之後送出, 全部送完才發出finish並執行其回呼', async function() {
            let guard = genStallGuard(1000)
            let a = genSocket()
            guard.watch(a.socket, () => {})
            let finished = false
            let ended = []
            a.socket.on('finish', () => {
                finished = true
            })
            a.socket.cork()
            a.socket.write('a')
            a.socket.write('b')
            assert.equal(a.blocks.length, 0)
            a.socket.uncork()
            assert.deepEqual(a.blocks.map(String), ['ab'])
            assert.equal(a.socket.end('c', (err) => ended.push(err ?? 'ok')), a.socket)
            assert.equal(finished, false)
            await a.done()
            assert.deepEqual(a.blocks.map(String), ['ab', 'c'])
            assert.deepEqual([finished, ended], [false, []])
            await a.done()
            await turns()
            assert.deepEqual([finished, ended], [true, ['ok']])
            guard.stop()
        })

        it('T-STALL-U10 送出失敗: 其後不再送出, 錯誤交尚未收下者之回呼, 由連線自己發出error一次, 不成為未處理之例外', async function() {
            let guard = genStallGuard(1000)
            let a = genSocket()
            guard.watch(a.socket, () => assert.fail('must not be called'))
            let errs = []
            let cbs = []
            a.socket.on('error', (err) => errs.push(err.message))
            a.socket.write(genBytes(65535 * 2), (err) => cbs.push(['a', err?.message]))
            a.socket.write('b', (err) => cbs.push(['b', err?.message]))
            await new Promise((resolve) => setImmediate(resolve))
            await a.done(new Error('EPIPE'))
            assert.deepEqual([errs, cbs], [['EPIPE'], [['a', undefined], ['b', 'EPIPE']]])
            a.socket.write('c', (err) => cbs.push(['c', err !== undefined && err !== null]))
            await new Promise((resolve) => setImmediate(resolve))
            assert.deepEqual([errs.length, cbs[2], a.blocks.length], [1, ['c', true], 1])
            guard.stop()
        })

        it('T-STALL-U10 送出失敗而全部資料皆已收下: 其後之end()不再結束連線之送出, 其回呼得到該錯誤', async function() {
            let guard = genStallGuard(1000)
            let a = genSocket({}, 65536)
            guard.watch(a.socket, () => assert.fail('must not be called'))
            let evs = []
            a.socket.on('error', (err) => evs.push(err.message))
            a.socket.on('finish', () => evs.push('finish'))
            a.socket.write(genBytes(65535 * 2))
            let ended = []
            a.socket.end((err) => ended.push(err?.message))
            await a.done(new Error('EPIPE'))
            await turns()
            assert.deepEqual([evs, ended, a.blocks.length], [['EPIPE'], ['EPIPE'], 1])
            guard.stop()
        })

    })

    describe('Linux之未確認位元組數', function() {

        //各位址於/proc/net/tcp(6)內之形式(位址每4個位元組為一組, 小端序)
        let cases = [
            ['IPv4', '127.0.0.1', '/proc/net/tcp', '0100007F'],
            ['IPv4(非對稱位址)', '10.2.3.4', '/proc/net/tcp', '0403020A'],
            ['IPv4轉IPv6', '::ffff:127.0.0.1', '/proc/net/tcp6', '0000000000000000FFFF00000100007F'],
            ['IPv6 ::1', '::1', '/proc/net/tcp6', '00000000000000000000000001000000'],
            ['IPv6 首段為0以外', '2001:db8::1:2', '/proc/net/tcp6', 'B80D0120000000000000000002000100'],
            ['IPv6 無縮寫', '2001:db8:1:2:3:4:5:6', '/proc/net/tcp6', 'B80D0120020001000400030006000500'],
            ['IPv6 含介面名', 'fe80::1%eth0', '/proc/net/tcp6', '000080FE000000000000000001000000'],
            ['IPv4 埠號之十六進位不足4位', '127.0.0.1', '/proc/net/tcp', '0100007F', 80, '0050'],
        ]

        //line, 一列連線, 對端埠50000(C350); queue為尚未確認者, rx為對端送來而尚未讀取者
        function line(hex, queue, port = '1F90', rx = '00000000') {
            return `   0: ${hex}:${port} ${hex}:C350 01 ${queue}:${rx} 00:00000000 00000000  1000        0 1 1 0000000000000000 20 4 30 10 -1\n`
        }

        for (let [name, addr, fp, hex, port = 8080, hexPort = '1F90'] of cases) {
            it(`T-STALL-U11 ${name}: 一塊未送完而未確認位元組數改變者為有進度, 不變者滿時限即呼叫`, async function() {
                let files = { '/proc/net/tcp': 'sl local rem st\n', '/proc/net/tcp6': 'sl local rem st\n' }
                await withPlatform('linux', files, () => withStallClock(async function(clock) {
                    let guard = genStallGuard(5000)
                    let calls = []
                    let a = genSocket({ localAddress: addr, localPort: port, remoteAddress: addr, remotePort: 50000 })
                    guard.watch(a.socket, () => calls.push('a'))
                    a.socket.write('x')
                    let head = files[fp]
                    for (let i = 0; i < 20; i++) {
                        files[fp] = head + line(hex, (1000 - i).toString(16).toUpperCase().padStart(8, '0'), hexPort)
                        await clock.advance(1000)
                    }
                    assert.deepEqual(calls, [])
                    await clock.advance(3000)
                    assert.deepEqual(calls, [])
                    await clock.advance(3000)
                    assert.deepEqual(calls, ['a'])
                }))
            })
        }

        it('T-STALL-U11 對端送來而尚未讀取之位元組數(同欄之後半)改變者不算有進度', async function() {
            let fp = '/proc/net/tcp'
            let files = {}
            await withPlatform('linux', files, () => withStallClock(async function(clock) {
                let guard = genStallGuard(5000)
                let calls = []
                let a = genSocket({ localAddress: '127.0.0.1', localPort: 8080, remoteAddress: '127.0.0.1', remotePort: 50000 })
                guard.watch(a.socket, () => calls.push('a'))
                a.socket.write('x')
                for (let i = 1; i <= 5; i++) {
                    assert.deepEqual(calls, [])
                    files[fp] = line('0100007F', '000003E8', '1F90', `0000000${i}`)
                    await clock.advance(1000)
                }
                assert.deepEqual(calls, ['a'])
            }))
        })

        it('T-STALL-U12 讀不到該檔或其中沒有該連線: 只以是否送完一塊判定; 位址不明(已中斷)或只知一端者照常送出', async function() {
            for (let props of [{ localAddress: '127.0.0.1', localPort: 8080 }, { remoteAddress: '127.0.0.1', remotePort: 50000 }]) {
                let guard = genStallGuard(5000)
                let a = genSocket(props)
                guard.watch(a.socket, () => {})
                a.socket.write('x')
                assert.equal(a.flying(), 1)
                guard.stop()
            }

            for (let files of [{}, { '/proc/net/tcp': `sl\n${line('0200007F', '00000001')}` }]) {
                await withPlatform('linux', files, () => withStallClock(async function(clock) {
                    let guard = genStallGuard(5000)
                    let calls = []
                    let a = genSocket({ localAddress: '127.0.0.1', localPort: 8080, remoteAddress: '127.0.0.1', remotePort: 50000 })
                    let b = genSocket()
                    guard.watch(a.socket, () => calls.push('a'))
                    guard.watch(b.socket, () => calls.push('b'))
                    a.socket.write('x')
                    b.socket.write('y')
                    await clock.advance(4000)
                    assert.deepEqual([calls, b.flying()], [[], 1])
                    await b.done()
                    await clock.advance(2000)
                    assert.deepEqual(calls, ['a'])
                }))
            }
        })

        it('T-STALL-U13 其他平台不讀取該檔', async function() {
            for (let [platform, n] of [['win32', 0], ['darwin', 0], ['linux', 2]]) {
                await withPlatform(platform, {}, (reads) => withStallClock(async function(clock) {
                    let guard = genStallGuard(5000)
                    let a = genSocket()
                    guard.watch(a.socket, () => {})
                    a.socket.write('x')

                    //送出後未滿一個檢查間隔者不必查
                    clock.run()
                    await turns()
                    assert.equal(reads.length, 0, platform)
                    await clock.advance(1000)
                    assert.equal(reads.length, n, platform)
                    guard.stop()
                }))
            }
        })

        it('T-STALL-U14 讀取該檔之期間已送完或已stop()者不呼叫', async function() {
            for (let [act, want] of [['none', ['a']], ['done', []], ['stop', []]]) {
                let release = null
                let files = {
                    '/proc/net/tcp': new Promise((resolve) => {
                        release = resolve
                    }),
                }
                await withPlatform('linux', files, () => withStallClock(async function(clock) {
                    let guard = genStallGuard(1000)
                    let calls = []
                    let a = genSocket()
                    guard.watch(a.socket, () => calls.push('a'))
                    a.socket.write('x')
                    await clock.advance(1000)
                    assert.deepEqual(calls, [])
                    if (act === 'done') {
                        await a.done()
                    }
                    if (act === 'stop') {
                        guard.stop()
                    }
                    release('sl\n')
                    await turns()
                    assert.deepEqual(calls, want, act)
                }))
            }
        })

    })

})
