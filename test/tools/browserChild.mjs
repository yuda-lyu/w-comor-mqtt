import { registerHooks } from 'module'


//子行程之進入檔(由kit.mjs之runChild執行): 以mqtt之瀏覽器建置檔與替身WebSocket建立使用者端, 回報各網址實際開啟之WebSocket網址
//引數為網址清單之JSON, 回報為各網址之{ url, opened, err }: err為建構之Promise所reject之訊息, 未reject者為null; 替身不連線, 不需真瀏覽器
//被測物須於掛妥下列替身之後才載入, 故不可匯入同資料夾之其他檔(皆會先行載入被測物)


//mqtt改用其瀏覽器建置檔
registerHooks({
    resolve: function(specifier, context, nextResolve) {
        if (specifier === 'mqtt') {
            return { ...nextResolve('mqtt/dist/mqtt.esm', context), format: 'module' }
        }
        return nextResolve(specifier, context)
    },
})


//mqtt以window與document判斷為瀏覽器; 頁面之主機與各網址者皆不同, 使改連頁面主機者看得出
globalThis.window = globalThis
globalThis.document = { URL: 'http://page.example/' }


//WebSocket之替身, 只記錄所開啟之網址; 無法解析之網址同瀏覽器於建立時拋錯
let opened = []
globalThis.WebSocket = class extends EventTarget {
    constructor(url) {
        super()
        this.url = new URL(url).href
        this.readyState = 0
        this.OPEN = 1
        opened.push(url)
    }

    close() {}
    send() {}
}


async function main() {
    let WComorMqttClient = (await import('../../src/WComorMqttClient.mjs')).default
    let rows = []
    for (let url of JSON.parse(process.argv[2])) {
        opened = []
        let err = null
        let pm = new WComorMqttClient({ url, token: 'ok' })
        pm.catch(function(e) {
            err = e.message
        })
        await new Promise(function(resolve) {
            setImmediate(resolve)
        })
        await pm.close()
        rows.push({ url, opened, err })
    }
    process.send(rows)
}
main()
