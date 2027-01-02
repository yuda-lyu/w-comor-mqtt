import fsp from 'fs/promises'


//stallClock, 供送出進度檢查(src之genStallGuard)之測試控制時間: 取代performance.now與setInterval, 由測試推進, 不等待真實時間


//origs, 載入時取得真實者, 供還原
const origSetInterval = globalThis.setInterval
const origClearInterval = globalThis.clearInterval
const origReadFile = fsp.readFile


/**
 * 取代performance.now與setInterval並執行fn(clock), 結束時必還原
 * isMine(delay)為是否接管該次setInterval, 未給者全部接管, 不接管者照常以真實計時器執行
 * clock: advance(ms)推進時間並執行到期之計時器, 各次執行後等待其排入之檢查完成; jump(ms)只推進時間而略過其間之執行; run()只執行各計時器一次, 不推進時間亦不等待; timers()為尚未清除之計時器, 各為{ delay, unref }
 */
export async function withStallClock(fn, isMine = () => true) {
    let origNow = performance.now
    let base = Math.floor(origNow.call(performance)) //取整數, 使兩時刻相減無浮點誤差
    let offset = 0
    let live = new Map()

    performance.now = () => base + offset
    globalThis.setInterval = function(f, delay, ...args) {
        if (!isMine(delay)) {
            return origSetInterval(f, delay, ...args)
        }
        let t = { f, delay, at: offset + delay, unref: false }
        let handle = {
            unref: function() {
                t.unref = true
                return handle
            },
        }
        live.set(handle, t)
        return handle
    }
    globalThis.clearInterval = function(handle) {
        if (!live.delete(handle)) {
            origClearInterval(handle)
        }
    }

    //settle, 等待檢查完成: 檢查以setImmediate延後; 於Linux另依序讀兩個檔, 故隨後亦依序讀之, 各讀兩次, 使檢查之讀取先完成
    async function settle() {
        let turns = async () => {
            for (let i = 0; i < 20; i++) {
                await new Promise((resolve) => setImmediate(resolve))
            }
        }
        await turns()
        if (process.platform === 'linux') {
            for (let fp of ['/proc/net/tcp', '/proc/net/tcp6', '/proc/net/tcp', '/proc/net/tcp6']) {
                await origReadFile(fp).catch(() => {})
            }
            await turns()
        }
    }

    let clock = {
        timers: () => Array.from(live.values()),
        run: () => clock.timers().forEach((t) => t.f()),
        jump: function(ms) {
            offset += ms
            clock.timers().forEach(function(t) {
                t.at = Math.max(t.at, offset)
            })
        },
        advance: async function(ms) {
            let end = offset + ms
            for (;;) {
                let t = clock.timers().filter((v) => v.at <= end).sort((a, b) => a.at - b.at)[0]
                if (t === undefined) {
                    break
                }
                offset = t.at
                t.at += t.delay
                t.f()
                await settle()
            }
            offset = end
        },
    }
    try {
        return await fn(clock)
    }
    finally {
        performance.now = origNow
        globalThis.setInterval = origSetInterval
        globalThis.clearInterval = origClearInterval
    }
}
