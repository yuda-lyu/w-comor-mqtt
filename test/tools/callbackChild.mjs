import net from 'net'
import WComorMqttClient from '../../src/WComorMqttClient.mjs'
import { createEventLog, getFreePorts, startServerFree, waitUntil, withTimeout } from './helper.mjs'


//子行程之進入檔(由kit.mjs之runChild執行): 使用者端之各回呼拋錯、於其內呼叫close()者之後續; 拋出之例外由本行程之uncaughtException收下, 故須於子行程
//引數為情形清單之JSON, 每個情形為[site, act]: site為回呼之站點, act為該回呼每次被呼叫時之動作('throw'拋錯、'close'呼叫close()、'closeThrow'呼叫close()後拋錯)
//回報為{ rows, others }: rows為各情形之結果, 不符預期而未走完者為{ failed: 原因 }; others為不是由回呼所拋出之未處理例外之訊息
//重連以真實時間驗, 各情形同時進行


//throwns, 各回呼所拋出之例外, 值為拋出該例外之回呼是否已隨其呼叫端結束(拋出前排入之nextTick已執行)
let throwns = new Map()


//caught, 本行程收到之未處理例外: origin為'uncaughtException'或'unhandledRejection', deferred為收到時拋出該例外之回呼是否已隨其呼叫端結束
let caught = []
process.on('uncaughtException', function(err, origin) {
    caught.push({ err, origin, deferred: throwns.get(err) })
})


//quiet, 否定式之斷言需時間窗: 本套件之重連間隔為5秒, 觀察逾一期
function quiet() {
    return new Promise((resolve) => setTimeout(resolve, 6500))
}


//makeFront, 於伺服器(port)之前之TCP轉送者, 供計數連線與由伺服器端結束連線; listen(p)開始監聽p(0為由系統配發)並回傳實際之埠, 之前連往p者被拒
function makeFront(port) {
    let conns = []
    let server = net.createServer(function(sock) {
        conns.push(sock)
        sock.on('error', function() {})
        let up = net.connect(port, '127.0.0.1')
        up.on('error', () => sock.destroy())
        sock.on('close', () => up.destroy())
        sock.pipe(up).pipe(sock)
    })
    return {
        conns,
        listen: (p) => new Promise(function(resolve, reject) {
            server.once('error', reject)
            server.listen(p, '127.0.0.1', () => resolve(server.address().port))
        }),
        drop: () => conns.forEach((sock) => sock.end()),
        close: async function() {
            conns.forEach((sock) => sock.destroy())
            await new Promise((resolve) => server.close(resolve))
        },
    }
}


//runCase, 執行一個情形, 回傳其結果
async function runCase([site, act]) {
    let on = site.split(' ')[0]
    let log = createEventLog()
    let thrown = []
    let closing = null
    let lists = 0

    let s = await startServerFree({
        funLog: function() {},

        //取得名單失敗之情形: 只有第一次失敗
        filterFuncs: (token, funcs) => site === 'error 取得名單' && ++lists === 1 ? null : funcs,
    })
    let front = makeFront(s.port)

    //refused, 連線被拒之情形: 先取得一個無人監聽之埠, 收到該錯誤後才開始監聽
    let refused = site === 'error 連線被拒'
    let port = refused ? (await getFreePorts(1))[0] : await front.listen(0)

    //cb, 記錄該回呼, 為本情形之站點者執行其動作; 由伺服器端結束連線時底層可能先發出ECONNRESET, 有無取決於當時是否有未讀之資料, 不計
    let cb = (name) => function(err) {
        if (name === 'error' && err && err.code === 'ECONNRESET') {
            return
        }
        log.push(name)
        if (name !== on) {
            return
        }
        if (act !== 'throw') {
            closing = pm.close()
        }
        if (act !== 'close') {
            let e = new Error(`callback ${site} ${act}`)
            thrown.push(e)
            throwns.set(e, false)
            process.nextTick(() => throwns.set(e, true))
            throw e
        }
    }
    let opt = { url: `mqtt://127.0.0.1:${port}`, token: 'ok' }
    for (let name of ['open', 'close', 'error', 'reconn']) {
        opt[name] = cb(name)
    }
    let pm = new WComorMqttClient(opt)

    //add, 呼叫伺服器端函數
    let add = async (label) => (await withTimeout(pm, 20000, `funcs ${label}`)).add({ p1: 1, p2: 2 })

    try {
        let values = []

        //連上後呼叫一次, 再由伺服器端結束連線, 使close與reconn發生; 於open內關閉者取不到名單而無從呼叫, error之情形另見下
        if (on !== 'error' && !(on === 'open' && act !== 'throw')) {
            values.push(await withTimeout(add('first'), 20000, 'add first'))
            let wo = await pm
            let old = wo.add
            front.drop()
            if (act === 'throw') {
                await waitUntil(() => wo.add !== old, 'rebound', 20000)
                values.push(await withTimeout(add('again'), 20000, 'add again'))
            }
        }
        if (on === 'error') {
            await log.wait('error', 1, 20000)
            if (refused) {
                await front.listen(port)
            }
            if (act === 'throw') {

                //取得名單失敗者連線不中斷, 由伺服器端結束之, 使其重連後取得
                if (!refused) {
                    front.drop()
                }
                values.push(await withTimeout(add('again'), 20000, 'add again'))
            }
        }
        if (act !== 'throw') {
            await log.wait(on, 1, 20000)
            await withTimeout(closing, 20000, 'client close')
            await quiet()
        }

        //surfaced, 各次所拋之例外被收下之情形, 以同一個物件比對
        await waitUntil(() => thrown.every((e) => caught.some((c) => c.err === e)), 'surfaced', 5000)
        return {
            events: log.list.map((v) => v.type),
            conns: front.conns.length,
            values,
            surfaced: thrown.map((e) => caught.filter((c) => c.err === e).map(({ origin, deferred }) => ({ origin, deferred }))),
        }
    }
    catch (err) {
        return { failed: err.message, events: log.list.map((v) => v.type), conns: front.conns.length }
    }
    finally {
        await pm.close()
        await front.close()
        await s.srv.close()
    }
}


Promise.all(JSON.parse(process.argv[2]).map(runCase)).then(function(rows) {
    process.send({ rows, others: caught.filter((c) => !throwns.has(c.err)).map((c) => String(c.err && c.err.message)) })
})
