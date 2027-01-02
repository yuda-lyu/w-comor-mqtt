# w-comor-mqtt
A websocket communicator in nodejs and browser. Mapping functions from nodejs to other end points, like a simple RPC.

![language](https://img.shields.io/badge/language-JavaScript-orange.svg) 
[![npm version](http://img.shields.io/npm/v/w-comor-mqtt.svg?style=flat)](https://npmjs.org/package/w-comor-mqtt) 
[![license](https://img.shields.io/npm/l/w-comor-mqtt.svg?style=flat)](https://npmjs.org/package/w-comor-mqtt) 
[![npm download](https://img.shields.io/npm/dt/w-comor-mqtt.svg)](https://npmjs.org/package/w-comor-mqtt) 
[![npm download](https://img.shields.io/npm/dm/w-comor-mqtt.svg)](https://npmjs.org/package/w-comor-mqtt) 
[![jsdelivr download](https://img.shields.io/jsdelivr/npm/hm/w-comor-mqtt.svg)](https://www.jsdelivr.com/package/npm/w-comor-mqtt)

## 定位
以MQTT溝通前後端並映射函數之RPC套件

## 何時用 / 不適用
- 適用:要以MQTT讓使用端像呼叫本地函數一樣呼叫Node.js伺服端函數(輸入為單一物件);伺服端內建broker(aedes),Node.js使用端連`port`,瀏覽器連`portWeb`(MQTT over WebSocket)
- 適用:呼叫失敗須依`err.code`分辨原因:伺服端未正常完成者(函數拒絕或拋錯、驗證不通過、無此函數或該token不可用、結果無法序列化)為`W_COMOR_REMOTE_ERROR`,再以`err.message`分辨;另有斷線、已關閉、輸入無法傳輸.四者皆為reject
- 適用:要由程式停止伺服端(`close()`)與使用端(`client.close()`)
- 不適用:同一伺服端上之使用端彼此不互信(例如不同權限之使用者共用):使用端只能訂閱與發布自己之通道,但通道之保密性取決於其隨機id,且通過`authenticate`之使用端皆可呼叫其可用之函數(見〈Breaking changes〉)
- 適用:函數須得知呼叫者是誰:給`opt.getUserIdByToken`,函數之第2引數即為`{ userId }`.本項只回答「是誰」,能動哪些資料仍由各函數自行判定
- 不適用:由本套件代為限制「能動哪些資料」.`opt.filterFuncs`限制的是「能呼叫哪些函數」;`input`內自報之身分不可當成授權依據,未給`opt.getUserIdByToken`者函數只收到`input`,不知道呼叫者是誰
- 不適用:接既有之外部MQTT broker,或做一般之MQTT發佈與訂閱(本套件只做函數呼叫)
- 不適用:大檔切片上傳與串流下載,請用`w-conver-hapi`
- 不適用:使用端要接收伺服端廣播,請用`w-conver-ws`或`w-conver-socketio`
- 不適用:使用端須以MQTT 5.0連線(只接受MQTT 3.1與3.1.1)

## API 一覽
<!-- wpt:api:start -->

| 名稱 | 參數 | 說明 |
| --- | --- | --- |
| WComorMqttClient | opt, [opt.url], [opt.token], [opt.open], [opt.close], [opt.error], [opt.reconn], [opt.debug], [opt.funLog] | 建立MQTT使用者(Node.js與Browser)端物件 |
| WComorMqttServer | [opt], [opt.port], [opt.portWeb], [opt.host], [opt.authenticate], [opt.filterFuncs], [opt.checkTimeoutMs], [opt.getUserIdByToken], [opt.funcs], [opt.maxMessageBytes], [opt.maxNodes], [opt.maxSubscriptions], [opt.stallTimeoutMs], [opt.onClientChange], [opt.debug], [opt.funLog], [opt.logDetail] | 建立MQTT伺服器 |

<!-- wpt:api:end -->

## Parts
`w-comor-mqtt` includes 2 parts: 
* `w-comor-mqtt-server`: for nodejs server
* `w-comor-mqtt-client`: for nodejs and browser client

## Installation

### Using npm(ES6 module):
```alias
npm i w-comor-mqtt
```

#### Example for `w-comor-mqtt-server`:
> **Link:** [[dev source code](https://github.com/yuda-lyu/w-comor-mqtt/blob/master/srv.mjs)]
```alias
import WComorMqttServer from 'w-comor-mqtt/dist/w-comor-mqtt-server.umd.js'

function random(min, max) {
    return Math.floor(Math.random() * max) + min
}

let opt = {
    port: 8080, //for mqtt nodejs server
    portWeb: 8090, //for mqtt web server
    authenticate: async (token) => {
        //only true passes; anything else is refused
        return ['token-of-user', 'token-of-admin'].includes(token)
    },
    filterFuncs: async (token, funcs) => {
        //list the functions each user may call; anything not listed stays closed, including functions added later
        let allow = ['group.plus', 'group.div', 'add', 'minu']
        if (token === 'token-of-admin') {
            allow = [...allow, 'reset']
        }
        return funcs.filter((v) => allow.includes(v))
    },
    onClientChange: function(clients, opt) {
        console.log(`Server[port:${opt.port}][port for web:${opt.portWeb}] now clients: ${clients.length}`)
    },
    funcs: {
        'group.plus': function({ p1, p2 }) {
            return new Promise(function(resolve, reject) {
                setTimeout(function() {
                    resolve(p1 * p2)
                }, random(100, 3000))
            })
        },
        'group.div': function({ p1, p2 }) {
            return new Promise(function(resolve, reject) {
                setTimeout(function() {
                    resolve(p1 / p2)
                }, random(100, 3000))
            })
        },
        'add': function({ p1, p2 }) {
            return new Promise(function(resolve, reject) {
                setTimeout(function() {
                    resolve(p1 + p2)
                }, random(100, 3000))
            })
        },
        'reset': function({ p1, p2 }) {
            return new Promise(function(resolve, reject) {
                setTimeout(function() {
                    resolve(p1 + p2)
                }, random(100, 3000))
            })
        },
        'minu': function({ p1, p2 }) {
            return new Promise(function(resolve, reject) {
                setTimeout(function() {
                    resolve(p1 - p2)
                }, random(100, 3000))
            })
        },
    },
}

new WComorMqttServer(opt)
    .catch(function(err) {
        console.log('server: can not start', err)
    })
```

#### Example for `w-comor-mqtt-client`:
> **Link:** [[dev source code](https://github.com/yuda-lyu/w-comor-mqtt/blob/master/scla.mjs)]
```alias
import WComorMqttClient from 'w-comor-mqtt/dist/w-comor-mqtt-client.umd.js'

//opt
let opt = {
    url: 'mqtt://localhost:8080', //for mqtt nodejs server
    token: 'token-of-user',
    open: function() {
        console.log('client nodejs: open')
    },
    close: function() {
        console.log('client nodejs: close')
    },
    error: function(err) {
        console.log('client nodejs: error:', err)
    },
    reconn: function() {
        console.log('client nodejs: reconn')
    },
}

//WComorMqttClient
new WComorMqttClient(opt)
    .then(function(wo) {
        console.log('client nodejs: funcs: ', wo)
        
        function core(ps) {
            wo.group.plus(ps)
                .then(function(r) {
                    console.log('client nodejs: plus(' + JSON.stringify(ps) + ')=' + r)
                })
                .catch(function(err) {
                    console.log('client nodejs: plus: catch: ', err)
                })
            wo.group.div(ps)
                .then(function(r) {
                    console.log('client nodejs: div(' + JSON.stringify(ps) + ')=' + r)
                })
                .catch(function(err) {
                    console.log('client nodejs: div: catch: ', err)
                })
            wo.add(ps)
                .then(function(r) {
                    console.log('client nodejs: add(' + JSON.stringify(ps) + ')=' + r)
                })
                .catch(function(err) {
                    console.log('client nodejs: add: catch: ', err)
                })
            wo.minu(ps)
                .then(function(r) {
                    console.log('client nodejs: minu(' + JSON.stringify(ps) + ')=' + r)
                })
                .catch(function(err) {
                    console.log('client nodejs: minu: catch: ', err)
                })
        }

        let i = 100
        setInterval(function() {
            i += 1
            core({
                p1: i,
                p2: 10,
            })
        }, 1000)

    })
    .catch(function(err) {
        console.log('client nodejs: catch', err)
    })
```

### In a browser(UMD module):

Add script for mqtt.
```alias
<script src="https://cdn.jsdelivr.net/npm/mqtt@5.18.0/dist/mqtt.min.js"></script>
```

Add script for w-comor-mqtt-client.
```alias
<script src="https://yuda-lyu.github.io/w-comor-mqtt/dist/w-comor-mqtt-client.umd.js"></script>
```

#### Example for `w-comor-mqtt-client`:
> **Link:** [[dev source code](https://github.com/yuda-lyu/w-comor-mqtt/blob/master/web.html)]
```alias
//opt
let opt = {
    url: 'mqtt://localhost:8090', //for mqtt web server
    token: 'token-of-user',
    open: function() {
        console.log('client web: open')
    },
    close: function() {
        console.log('client web: close')
    },
    error: function(err) {
        console.log('client web: error:', err)
    },
    reconn: function() {
        console.log('client web: reconn')
    },
}

//WComorMqttClient
let WComorMqttClient = window['w-comor-mqtt-client']
new WComorMqttClient(opt)
    .then(function(wo) {
        console.log('client web: funcs: ', wo)
        
        function core(ps) {
            wo.group.plus(ps)
                .then(function(r) {
                    console.log('client web: plus(' + JSON.stringify(ps) + ')=' + r)
                })
                .catch(function(err) {
                    console.log('client web: plus: catch: ', err)
                })
            wo.group.div(ps)
                .then(function(r) {
                    console.log('client web: div(' + JSON.stringify(ps) + ')=' + r)
                })
                .catch(function(err) {
                    console.log('client web: div: catch: ', err)
                })
            wo.add(ps)
                .then(function(r) {
                    console.log('client web: add('+JSON.stringify(ps)+')='+r)
                })
                .catch(function(err) {
                    console.log('client web: add: catch: ', err)
                })
            wo.minu(ps)
                .then(function(r) {
                    console.log('client web: minu('+JSON.stringify(ps)+')='+r)
                })
                .catch(function(err) {
                    console.log('client web: minu: catch: ', err)
                })
        }

        let i = 100
        setInterval(function() {
            i += 1
            core({
                p1: i,
                p2: 10,
            })
        }, 1000)

    })
    .catch(function(err) {
        console.log('client web: catch', err)
    })
```

## 用法

伺服端與Node.js使用端寫在同一支程式(由`srv.mjs`與`scla.mjs`精簡而成),存成`.mjs`執行:

```alias
import WComorMqttServer from 'w-comor-mqtt/dist/w-comor-mqtt-server.umd.js'
import WComorMqttClient from 'w-comor-mqtt/dist/w-comor-mqtt-client.umd.js'

//伺服端: port供Node.js使用端, portWeb供瀏覽器使用端; 只供本機使用故設host
let srv = await new WComorMqttServer({
    port: 8080,
    portWeb: 8090,
    host: '127.0.0.1',
    authenticate: async (token) => token === 'token-of-user', //只有true才通過
    funcs: {
        add: async ({ p1, p2 }) => p1 + p2,
    },
})

//使用端, 保留client之參考才可關閉
let client = new WComorMqttClient({ url: 'mqtt://127.0.0.1:8080', token: 'token-of-user' })
let wo = await client
console.log(await wo.add({ p1: 1, p2: 2 }))
// => 3

//關閉
await client.close()
await srv.close()
```

- 要表達驗證不通過請回`false`;`opt.authenticate`拋錯與reject代表檢查本身失敗,同樣不通過並會留紀錄(交`opt.funLog`,未給則`console.warn`)
- 函數要得知呼叫者者給`opt.getUserIdByToken`(傳入token,回傳非空字串之userId或Promise),函數即以`(input, { userId })`執行,例如`getUserIdByToken: async (token) => userIds.get(token)`配`funcs: { myOrders: async (input, { userId }) => listOrders(userId) }`.每次呼叫於通過`opt.authenticate`與`opt.filterFuncs`之後各執行一次,結果不保留;取不到(其他值、拋錯、reject、逾`opt.checkTimeoutMs`)者函數不執行,該次呼叫以`can not identify user`失敗.本項只回答「是誰」,能動哪些資料仍由各函數自行判定
- 使用端送來之單則訊息另有元素數上限`opt.maxNodes`(預設5000000;訊息文字中字串以外之`{`、`[`、`,`之個數):超過者函數不執行,該次呼叫以`too many elements in message`失敗,連線不中斷
- 待送給使用端之資料連續`opt.stallTimeoutMs`毫秒(預設20000)沒有進度之連線會被伺服端中斷;有進度者不論送多久皆不中斷.使用端於5秒後重連,等待中之呼叫以`W_COMOR_DISCONNECTED`失敗.使用端之連線速度低於約每秒32 KB者,請加大此值
- `new WComorMqttServer(opt)`回傳之Promise須`await`或`.catch`:選項無效或啟動失敗(如埠被占用)時reject,未接住者成為未處理之rejection而使行程結束
- 使用端之`opt.url`內之使用者名稱與密碼不使用,身分請用`opt.token`,兩者內之`/`、`\`、`?`、`#`須以百分比編碼(未編碼者即為主機段之結束);頭尾空白會先去除,其餘任何一處不可含空白、控制字元或格式字元(如零寬空格)
- 使用端於`opt.open`內即可呼叫先前取得之函數,重連後亦同:連線後至本套件之通道訂閱完成前之呼叫先留置,完成後依序送出.重連後取得函數名單失敗者,先前取得之函數仍可呼叫,能否執行由伺服端依該次之token判定
- 使用端接收單則訊息之上限:於Node.js以`ws://`、`wss://`連線者為100 MiB(下層`ws`之預設,本套件不提供設定),超過者該連線中斷;以其他協定連線者與瀏覽器內,本套件不設上限
- 輸入與結果之傳輸見〈輸入與結果之傳輸〉
- 函數名單與各函數於建立伺服端時取一次,其後增加、刪除或改寫`opt.funcs`之成員者,不影響已建立之伺服端;要更換請關閉後重新建立
- 自寫伺服端者:回覆須帶與請求相同之`_id`,正常完成者帶`output`,沒有完成者另帶`reject: true`,兩者皆無者該次呼叫以`invalid reply`失敗;對函數名稱`getFuncs`之回覆,其`output`須為`{ sys: 'sys', funcs: 名稱陣列 }`,其他形狀視為取得名單失敗
- `opt.debug: true`時,給了而無效因而改用預設之選項,每個行程對同一選項各警告一次;`debug`、`funLog`、`logDetail`三者本身無效者除外
- 使用端之連線被拒絕而不再重連(伺服端不接受該連線,如驗證不通過;或`opt.token`逾65535位元組)且尚未取得函數名單者,建構之Promise以`err.code`為`W_COMOR_DISCONNECTED`失敗,故須接住reject;要再連線者請另行建立.其餘之中斷每5秒重連一次,Promise待取得名單才完成
- 取得函數名單失敗(連上後驗證不通過、`opt.filterFuncs`失敗、回覆不是名單)而連線仍在者,建構之Promise不落定;失敗之原因只經`opt.error`通知.沒有可用之`opt.error`(未給或非函數)者,於`opt.debug: true`時警告一次(每個行程一次,不含原因);未給`opt.error`又未開`opt.debug`者看不出原因.連線失敗之原因同樣只經`opt.error`通知:尚未取得函數名單者依前述警告,已取得者之重連失敗不警告
- 未獲接受即中斷之連線(WebSocket握手被反向代理拒絕、對端接受連線後隨即關閉、伺服端未回應即中斷〔如驗證逾時〕)於每一段連不上之期間,`opt.error`收到一次`err.code`為`W_COMOR_DISCONNECTED`、訊息為`connection is closed before it is accepted, will reconnect`之錯誤,其後照常每5秒重連;連上後重新起算
- 部署:本套件不限制單一來源之連線數,請於伺服端之前(反向代理、防火牆)限制

### 輸入與結果之傳輸
- 輸入與結果皆依`JSON.stringify`之規則以JSON傳輸,下列之值於收到時與給出時不同:

| 給出之值 | 收到之值 |
| --- | --- |
| 物件內為`undefined`、函數、類別或`Symbol`之成員 | 沒有該鍵 |
| 陣列內之`undefined`、函數、類別或`Symbol` | `null` |
| `NaN`、`Infinity`、`-Infinity` | `null` |
| `-0` | `0` |
| `Date` | ISO 8601格式之字串;無效之日期為`null` |
| `Map`、`Set`、`RegExp`、`Error` | `{}`(內容與錯誤訊息皆不傳,請先轉為一般物件、陣列或字串) |
| 有`toJSON`之物件 | 其`toJSON`之回傳值 |

- 只有整個值無法表示者該次呼叫才失敗:值本身為函數、類別、`Symbol`或其`toJSON`回傳`undefined`,或任何一層有`BigInt`、循環參照、拋錯之`toJSON`
- 整個值為`undefined`(含未給輸入者)以`null`傳輸
- 輸入無法傳輸者不送出,該次呼叫以`W_COMOR_INVALID_INPUT`失敗;結果無法傳輸者以`W_COMOR_REMOTE_ERROR`失敗,訊息為`can not serialize output`

## 已知限制
- `getFuncs`為保留名稱(使用端以此取得函數名單):`opt.funcs`內有此名稱之函數時不列入名單,啟動時提示一次,其餘函數照常
- 函數名稱勿取為`then`或`toJSON`(含`["then"]`等同一路徑之寫法),使用端略過這兩個名稱而無法呼叫:使用端之操作物件由Promise交出,含名為`then`之函數者會被當成Promise;含名為`toJSON`之函數者,以`JSON.stringify`處理該物件即送出一次呼叫.`then.x`、`a.then`、`a.toJSON`可用
- 自寫之MQTT用戶端:收到CONNACK之前所送之封包由伺服端先留置,驗證通過後依序處理,至多42則,超過者該連線中斷而不回CONNACK;以`clean: false`連線者,未完成之QoS 2訊息於重連後仍計入上限(1000則),達上限後之下一則使該連線中斷,請完成其交握或以`clean: true`連線.本套件之使用端不受此二者影響
- 函數名稱以路徑解讀(同`lodash`之`toPath`):`a.b`與`a["b"]`指同一處,使用端只提供其一;各層皆為一般物件,`a.0`之`a`亦不是陣列
- 一個函數名稱可為另一名稱之前段(如`user`與`user.group`),使用端兩者皆可呼叫,與`opt.funcs`內之次序無關.下列名稱略過而無法呼叫,其餘照常可用:下層名稱與函數本身之屬性同名者(如有`user`時之`user.name`、`user.length`),以及任一段為`constructor`、`prototype`或`__proto__`者

## Upgrade notes: stalled connections, message elements, caller id (after 1.1.81)

### Breaking changes

| Item | Now | What to do |
| --- | --- | --- |
| A connection that has data waiting to be sent to the client, and no progress for `opt.stallTimeoutMs` milliseconds in a row (server) | The connection is closed. The default is 20000. A connection with progress is not closed, however long the sending takes. The client reconnects after 5 seconds, and its waiting calls reject with `W_COMOR_DISCONNECTED` | If clients use links slower than about 32 KB per second, set a larger `opt.stallTimeoutMs` (1 to 2147483647) |
| A message from a client with more than `opt.maxNodes` elements, counted as the `{`, `[` and `,` outside strings (server) | The function is not run, and the call rejects with `W_COMOR_REMOTE_ERROR` and the message `too many elements in message`. The connection stays open. The default is 5000000 | Split the input, or set a larger `opt.maxNodes` |
| A connection that is closed before it is accepted: a proxy refuses the WebSocket handshake, the other side closes right after accepting, or the server closes without an answer, for example because `opt.authenticate` timed out (client) | `opt.error` is called once for each period without a connection, with an `Error` whose `code` is `W_COMOR_DISCONNECTED` and whose message is `connection is closed before it is accepted, will reconnect`. The client keeps reconnecting every 5 seconds | If `opt.error` ends the program or creates a new client, let this message pass |

### New

* `opt.getUserIdByToken` (server): `(token) => userId`, may be async. When it is given, the functions of `opt.funcs` are called with `(input, { userId })`. When it does not give a non-empty string, the function is not run and the call rejects with `can not identify user`. It only tells who the caller is; each function still decides which data the caller may use. Without it nothing changes: the functions receive only `input`.

### Fixes

* A call that already failed while it was waiting for the channel to be subscribed is not sent afterwards (client).

## Upgrade notes: aedes 2.2, calls after a reconnect, names and addresses (after 1.1.80)

### Breaking changes

| Item | Now | What to do |
| --- | --- | --- |
| Members of `opt.funcs` that are added, removed or replaced after the server was created (server) | They have no effect on that server: the list and the functions are taken once | Close the server and create a new one |
| A function named `toJSON` (client) | The name is skipped, like `then`, and the other functions can be used. `a.toJSON` can be used | Give the function another name |
| `opt.url` with a format character inside it, such as a zero width space (client) | The Promise rejects with `Error('invalid opt.url: can not create a connection')` and nothing is connected | Remove it, or percent-encode it |
| Functions that were received before a reconnect, when the list can not be obtained after it (client) | They can still be called. The server decides for each call whether the token may use the function | Read the reason from `opt.error` and from the rejection of the call |
| A CONNECT with a protocol level other than MQTT 3.1 or 3.1.1, for example MQTT 5.0 (server) | CONNACK return code `1` (unacceptable protocol version), then the connection is closed. `authenticate` is not called | Hand-written MQTT clients: connect with MQTT 3.1.1 |
| A connection with `clean: false` that has 1000 unfinished QoS 2 messages (server) | They still count after a reconnect, and the next QoS 2 message closes the connection | Hand-written MQTT clients: finish the QoS 2 handshake, or connect with `clean: true`, as the client of this package does |

### New

* The functions can be called inside `opt.open`, also after a reconnect. A call made before the channel is subscribed waits for it and is then sent, in order.

### Fixes

* The server keeps working when an upgrade request to `opt.portWeb` is dropped half way. `aedes` (2.2.1 or later) and `ws` (7.5.16 or later) are dependencies of this package, so updating it also updates them. After the update, check with `npm ls aedes ws` that no older version is used by this package, and restart the service.

## Upgrade notes: a refused connection rejects (after 1.1.78)

### Breaking changes

| Item | Before | Now | What to do |
| --- | --- | --- | --- |
| The Promise returned by `new WComorMqttClient(opt)`, when the connection is refused before the function list was received: the server does not accept it (for example the token is refused by `opt.authenticate`), or `opt.token` is longer than 65535 bytes. The client does not reconnect in these cases | `opt.error` was called once, and the Promise stayed pending forever | `opt.error` is called once as before, and the Promise rejects with an `Error` whose `code` is `W_COMOR_DISCONNECTED`. The message is a fixed text without the url and the token. Nothing changes when the function list was already received, after `client.close()`, or for any other disconnect: the client reconnects every 5 seconds and the Promise stays pending until the list is received | Handle the rejection (`await` in `try/catch`, or `.catch`): an unhandled one ends a Node.js process by default. To connect again, create a new client |

### New

* A warning when the function list can not be obtained, also because the connection fails or is refused before the list was received, and there is no usable `opt.error` (client): with `opt.debug: true` one fixed line is printed (`opt.funLog` or `console.warn`), once for each process. It does not contain the reason; give `opt.error` to get it. Without `opt.error` and without `opt.debug` nothing shows the reason, as before.

## Upgrade notes: access checks, limits and fixed replies (after 1.1.77)

**The server and the client must be upgraded together.** What a refused call does is decided by the server: as soon as the server is upgraded, a client that is not upgraded yet rejects too, and an upgraded client still gets a resolved `{ err }` from an older server.

### Breaking changes

| Item | Before | Now | What to do |
| --- | --- | --- | --- |
| A refused call (the token is not accepted, or the function does not exist or is not allowed for the token) | The call **resolved** `{ err: 'can not authenticate token' }` or `{ err: 'can not find function' }` | The call **rejects** with an `Error`: `err.code === 'W_COMOR_REMOTE_ERROR'` and `err.message` is the same text. The server decides this, so clients that are not upgraded reject as well. A function that itself resolves `{ err }` is unchanged: the call still resolves that data | Replace `let r = await wo.f(input); if (r.err) { ... }` with `try { ... } catch (err) { ... }` or `.catch`. A call without either becomes an unhandled rejection |
| Result of `opt.authenticate` (server) | Any truthy value passed, for example a user object, `1` or a string | Only `true` passes, returned directly or by a Promise. Everything else is refused, so a function that returns a user object, `1` or a string refuses **everyone** after the upgrade | Return `true` to accept and `false` to refuse. A throw, a rejection or a result that is not a boolean means that the check itself failed; it is refused and reported to `opt.funLog` |
| Time limit of `opt.authenticate` and `opt.filterFuncs` (server) | None: a check that never finished left the connection and the call waiting | `opt.checkTimeoutMs`, 10000 ms by default, for each run of each function. A check that takes longer counts as not passed. When this happens while connecting, the connection is closed without a CONNACK, so the client tries again after 5 seconds. The limit has no effect on a synchronous function: it can not be interrupted, and its result is used however long it took. An asynchronous one still runs to its end, but its result is dropped | Set `opt.checkTimeoutMs` if your check needs more than 10 seconds |
| `opt.filterFuncs` throws, rejects, or its result is not an array (server) | The text of the error was sent to the client (`err.remoteName` and `err.remoteCode` too) | The call rejects with the fixed message `can not filter functions`, no function runs, and the reason is reported to `opt.funLog` on the server only | Do not read the reason on the client |
| Size of one message from a client (server) | No limit | `opt.maxMessageBytes`, 104857600 (100 MiB) by default, for one whole MQTT packet. A larger one closes that connection: the call rejects with `W_COMOR_DISCONNECTED`, the function does not run, and the client reconnects after 5 seconds. Replies are not limited. The limit also applies to the packet that carries the token, so it must be larger than the token plus the client id. `opt.portWeb` can not receive more than 100 MiB in one message even with a larger value | Set `opt.maxMessageBytes` if an input can be larger, or split the input |
| Data received before the token is accepted (server) | No limit | At most 524288 bytes, read in at most 4096 pieces, for each connection; more closes the connection. The largest CONNECT packet that MQTT allows (327699 bytes) fits, unless it arrives in too many pieces or is split into very small WebSocket messages | Nothing |
| `opt.funcs` is a class instance or an object made by `Object.create(proto)` (server) | Its own functions were used | Treated as not given: every call gets `can not find function`. A plain object, `Object.create(null)` and a module namespace (`import * as funcs`, new) are used. When `opt.funcs` or a member of it can not be read (a getter that throws, a revoked `Proxy`), the Promise rejects with `invalid opt.funcs: must be a readable object` | Pass a plain object, for example `{ ...instance }` for its own functions |
| A function named `getFuncs` in `opt.funcs` (server) | It was in the function list, but a call to it got the function list and the function never ran | It is not in the list, and one line is printed when the server starts (`opt.funLog` or `console.warn`, `reason` is `'reservedName'`). The other functions can be used | Rename the function |
| Fields of a reply (server) | The fields of the request (`token`, `func` and any extra field) plus `output` | Only `_id`, `output` and, for a call that did not finish normally, `reject: true`. The request itself still carries the token on the same channel | Hand-written MQTT clients: read only these fields |
| A message that is not JSON (server) | Answered with `can not find function` | Not answered, like JSON that is not an object | Send a JSON object |
| `opt.funLog` for runtime failures (server) | `(msg, { fn, reason })`, and `msg` ended with the error class and code, for example `server error failed (Error ECONNRESET)` | `(msg, { fn, reason, errType, errCode }, err)`: `msg` is a fixed text without the class, `errCode` is there only for a known code (a system code, or `TIMEOUT` for a check that took too long), and `err` is the error with credentials masked, so it **contains the error message**. Without `funLog`, `console.warn` gets the first two; with `opt.logDetail: true` (new) it gets `msg` and the masked error. New values of `reason`: `'authenticate'` for a failed check, `'filterFuncs'`, `'noAuthenticate'`, `'reservedName'` | Match `reason` and `errType`, not the text. Do not send `err` to a public place |
| `opt.port` and `opt.portWeb` (server) | `0` was refused | `0` lets the system choose a free port. The texts now say `must be an integer from 0 to 65535` | Match the new text if your code compared it |
| `opt.url` given but invalid (client): an empty string, a number, a boolean, an object, an array, a function, a getter that throws | The default `mqtt://localhost:8080` was used, so the token was sent there | The Promise rejects with `Error('invalid opt.url: must be a non-empty string')` and nothing is connected. `undefined` and `null` still mean the default | Pass a non-empty string or leave it out, and handle the rejection |
| `opt.url` that can not be used (client): it is not of the form `protocol://host`, it can not be parsed, or creating the connection throws, for example `'not a url'`, `'localhost:8080'` (the protocol is missing), `'mqtt://'` (no host), or `'ws:/myhost:8090'` and `'ws:///myhost:8090'` (one or three slashes) | Only an address that could not be parsed, or for which creating the connection threw, was retried every 5 seconds without any report. The others connected to a place you did not write and sent the token there: without a protocol the text before the `:` was taken as the protocol, so the client connected to another host; without a host, or with one or three slashes after `ws:` or `wss:`, it connected to `localhost`. `opt.error` and `opt.close` showed an ordinary connection error only when that connection failed | The Promise rejects with `Error('invalid opt.url: can not create a connection')`, nothing is connected and nothing is retried. An address that has no host by design is refused too: a Unix socket (`mqtt+unix:///path`) and, in a browser, an address relative to the page (`/mqtt`) | Write the protocol and the host, for example `mqtt://localhost:8080` or `ws://localhost:8090`; in a browser build it from `location.host` |
| `opt.url` with a protocol other than `mqtt:`, `mqtts:`, `tcp:`, `ssl:`, `tls:`, `ws:` and `wss:` (client), for example `http://myhost:8080` | Connected anyway, in Node.js mostly as if it were `mqtt://` and in a browser by a WebSocket: the underlying package guessed how to connect. `mqtt+unix://` used a local socket | The Promise rejects with the same `Error('invalid opt.url: can not create a connection')` and nothing is connected. Upper and lower case are the same | Write one of the seven protocols, for example `mqtt://myhost:8080` for `opt.port` or `ws://myhost:8090` for `opt.portWeb` of the server |
| `opt.url` whose host has anything but letters, digits, `-`, `_` and `.` (client), for example `'mqtt://${host}:8080'` or `'mqtt://$host:8080'` when the variable was not filled in, or several hosts joined by commas; a host longer than 253 characters or with a part longer than 63; port `0` | Accepted | The Promise rejects with the same error and nothing is connected, because the underlying package cuts or drops such a host, and takes port `0` as no port. An IPv6 address in brackets is fine, and a name in another script is changed to its `xn--` form first. The user name and the password are not used, so they may hold other characters, but percent-encode `/`, `\`, `?` and `#` in them, because each of these ends the host | Write one host without percent-encoding, and the real port |
| `opt.url` with white space or a control character inside it, such as a tab or a line break (client) | Accepted, with the tabs and line breaks removed | The Promise rejects with the same error and nothing is connected. White space at both ends is still removed | Percent-encode them (`%20`), and check that the address is read from your settings in one piece |
| `opt.url` with a user name or a password, such as `mqtt://name:password@myhost:8080` (client) | The user name in the address replaced `opt.token` when connecting, so `opt.authenticate` got that name for the connection and `opt.token` for each call | Never used: `opt.authenticate` gets `opt.token` both times | Put the identity into `opt.token` and leave the name and the password out of the address |
| Order of `opt.close` and `opt.error` when one disconnect calls both (client) | `opt.close` first when the other end sent something that is not MQTT (also an HTTP reply on the MQTT port), or when no CONNACK arrived in time | `opt.error` first in these cases. The order of the two is not guaranteed. A subscription that fails because of the same disconnect is reported to `opt.error` separately | Do not depend on the order, for example do not clear in `opt.close` what `opt.error` has just recorded |
| `err.message` of a failed call when the other end sent no usable text (client) | `''`, `'null'` or `'[object Object]'`; some replies left the call pending | `'unknown error'`, or the JSON of the value. A server of this version always sends a text | Nothing |
| An input that JSON can not carry at all (client): a function, a class, a `Symbol`, or an object whose `toJSON` returns `undefined` | The request was sent without the input, so the function ran and got `undefined` | The call rejects with `W_COMOR_INVALID_INPUT` and `can not serialize input`, and nothing is sent. `undefined` and a call without an input are still sent as `null` | Pass a value that JSON can carry |
| A reply that has the `_id` of a waiting call but neither `output` nor `reject: true` (client) | Ignored, and the call stayed pending until the connection was closed | The call rejects with `W_COMOR_REMOTE_ERROR` and `invalid reply`. A server of this package never sends such a reply | Hand-written servers: always send `output` |
| A call whose input runs `client.close()` while it is serialized, in its `toJSON` or in a getter (client) | Rejected with `W_COMOR_DISCONNECTED`, or with `W_COMOR_INVALID_INPUT` when the input could not be serialized | Rejects with `W_COMOR_CLOSED`, like every other call that `client.close()` ends | Nothing |
| Getting the function list is refused (client), because the token is no longer accepted or `opt.filterFuncs` failed | Nothing was reported when the token was refused, and the Promise stayed pending | `opt.error` is called once for that connection with an `Error` whose `code` is `W_COMOR_REMOTE_ERROR`. The Promise still stays pending and the connection is kept | Handle it in `opt.error` |
| A function name with a number as one part, such as `a.0` (client) | `a` was an array, unless another name below it was added first | `a` is a plain object. The call `wo.a[0](input)` stays the same, and `a.length` can be a name too | Use `Object.keys(wo.a)` instead of the length or the methods of an array |
| A function name with brackets, such as `a["b"]` (client) | Read as a path only when the brackets were a pair. Of two names for one place, such as `a.b` and `a["b"]`, the later one in the list was used | Always read as a path, by the rules of `toPath` of `lodash`: a bracket that is not part of a pair only separates the parts, so `a[` is offered as `a`. Of two names for one place the shorter one is used, in any order of the list | Do not use brackets in a name |
| A plain HTTP request to `opt.portWeb` (server) | Never answered | `426 Upgrade Required` for any path and method, and the connection is closed. `CONNECT` gets no answer; the connection is just closed | Do not use this port as a health check that expects 200 |
| A key of `opt` that this package does not know, with `opt.debug: true` (server and client) | Ignored silently | Still ignored, with a warning such as `[w-comor-mqtt WComorMqttServer] invalid opt.hosts: unknown option, ignored` | Fix the name of the key, or remove it |
| The examples of this package | `authenticate` accepted everyone, and `filterFuncs` hid the functions whose name contains `Hide` | `authenticate` compares the token, and `filterFuncs` lists the names each user may call. The clients use the token `'token-of-user'` | If you copied the old example, list the allowed names: with the old one a function added later is open to everyone |

### New

* `opt.host` (server): the address both ports listen on. Set `'127.0.0.1'` when only this computer uses the service. Without it both ports listen on all network interfaces, as before. A value that is given but is not a non-empty string rejects the Promise.
* Port `0` (server): read the real ports from `port` and `portWeb` of the resolved object. The `opt` passed to `onClientChange` still holds the `0` you gave.
* A notice when `opt.authenticate` is not given (server): the service still accepts everyone, and one line is printed when it starts (`opt.funLog` or `console.warn`, `reason` is `'noAuthenticate'`). It does not depend on `opt.debug`.
* `srv.close()` no longer waits for connections that have not finished connecting, nor (on the WebSocket port) for an other end that does not take part in closing; it closes them at once. A WebSocket connection that the server ends because no CONNECT arrived in time, the keep-alive expired, the same client id connected again, or `opt.authenticate` did not accept the token or did not finish in time, does not wait for the other end either. When the other end sends a frame that breaks the WebSocket rules and does not close, the connection is kept for at most 30 seconds, unless the server ends it earlier for one of these reasons.
* An error thrown by `opt.open`, `opt.close`, `opt.error` or `opt.reconn` (client) does not stop the client: it still reconnects, gets the function list and settles every call. The error is not hidden: the same error is thrown again right after the callback, so by default it still ends a Node.js process. Catch it inside the callback if you do not want that. Before, where the error does not end the process (a browser, or a process that handles `uncaughtException`), the client could stop reconnecting or never get the function list.
* Deployment: connections per source are not limited by this package, limit them in front of the server.

### Fixes

* A client that went offline connected once more by itself about 1 second later, besides the reconnect after 5 seconds. When the server was back within that second, `opt.open` was called once too often, `opt.error` got `subscribe error: no connect`, and one connection stayed open even after `client.close()`. Now only the reconnect after 5 seconds is made.
* An IPv6 address can be used with `ws://` and `wss://` too, for example `ws://[::1]:8090`, and in a browser with every protocol that `opt.url` accepts. Before, `ws://` and `wss://` could not be used with one.
* `opt.error` is no longer called after `client.close()`.
* When the function list holds a name and names below it (for example `user` and `user.group`), all of them can be used, in whatever order the list holds them. A name that the function itself already has (for example `user.name` when there is `user`) is skipped, and the other functions can be used. Before, the order decided: `user` listed after `user.group` replaced it, and `user.name` listed after `user` left no function usable. A name with `constructor`, `prototype` or `__proto__` as one of its parts leaves no empty object.
* An input and a result are serialized once, so their `toJSON` runs once, and what is checked is what is sent.
* The result of `opt.filterFuncs` is read by its elements only: a `filter` method that the array itself has is not called, and an array without one can be used (server).
* A server function named `then`, or another spelling of it such as `["then"]`, is skipped by the client; `then.x` and `a.then` can be used. Before, the Promise of `new WComorMqttClient` never settled and the server ran that function without being called.

## Upgrade notes: error replies and client token (after 1.1.76)

`mqtt` is now `^5.18.0`. A server function that rejects or throws is converted to the reply by wsemi `cvErr` (before: by the package's own code). The reply keeps its shape (`{ err, name, code }` with the reject flag; on the client `err.message`, `err.remoteName` and `err.remoteCode`), and credential masking is unchanged (`mongodb://***@host`, the value of a key named `password` is `'***'`). `stack` is not sent, and the `cause` of an error is not sent.

### Breaking changes

| Item | Before | Now | What to do |
| --- | --- | --- | --- |
| A function or a class is thrown or rejected (also as the `message` of a thrown object that is not an error) | `err` was the source code of the function | `'[Function]'` | Do not parse the source out of `err` |
| A thrown object that is not an error but has a non-empty string `message` (for example `{ message: 'm', code: 'E1' }`) | `err` was the JSON of the whole object | `err` is the message only | Put what the caller needs into `message`, or throw an `Error` |
| The `code` of an error is an empty string, `NaN` or `Infinity` | `err.remoteCode` was `''` or `null` | No `err.remoteCode` | Test for `undefined` |
| `''`, `NaN`, `Infinity`, `-Infinity` is thrown | `''`, `'null'`, `'null'`, `'null'` | `'unknown error'`, `'NaN'`, `'Infinity'`, `'-Infinity'` | Match the new text if your code compared it |
| A thrown object that is not an error and has no `message`, but has a `cause` | The JSON of the whole object (an `Error` as `cause` showed as `{}`) | The JSON of the object without its `cause`, for example `{"a":1}` for `{ a: 1, cause: 'why' }` | Put the text the caller needs into `message` |
| A thrown object that is not an error and has an empty or non-string `message` | The JSON of the whole object | `'unknown error'` for an empty string; otherwise the text of that value (`123`, `null`, the JSON of an object) | Same as above |
| A thrown object that JSON can not carry as it is | A circular object or a `BigInt` inside gave `[object Object]` | The JSON with `'[Circular]'`, and the `BigInt` as a string. An object that appears twice (not circular) is also `'[Circular]'` the second time, and nesting deeper than 6 levels is `'[Deep]'` | Do not rely on the full JSON of a thrown object |
| `Date`, `Map`, `Set`, `RegExp`, a `String` object, an object with `toJSON` or only a custom `toString` | A `Date`, a `String` object or a string from `toJSON` kept the JSON quotes; `Map`, `Set`, `RegExp` and the object with only `toString` gave `{}`; `toJSON` returning `undefined` or throwing gave `[object Object]` | No quotes; `'[object Map]'`, `'[object Set]'`, the pattern (`/ab/g`), the result of `toString`; `'unknown error'` | Throw an `Error` with a message instead |
| An `Error` whose `message` or `name` is not a string | `message` and `name` were turned into text; `''` when both were empty; `unknown error` when turning them into text threw | A non-string `message` is replaced by the name; a non-string or empty `name` is left out (no `err.remoteName`); `'unknown error'` when neither gives text | Use strings for `message` and `name` |
| `opt.token` given but invalid (client): an empty string, a number, a boolean, an object, a function, a string with a lone surrogate, or a getter that throws | A value that was not a non-empty string took the default `'*'`, so the client connected as another identity | The Promise returned by the constructor rejects with `Error('invalid opt.token: must be a non-empty well-formed string')` (fixed text, the value is not echoed); nothing is connected and no timer is started. `undefined` and `null` still mean `'*'` | Pass a non-empty string or leave it out, and handle the rejection with `.catch` |
| `opt` given to the client is not a plain object (an array, a number, a string, a `Map`, a class instance) | All defaults | The Promise rejects with `Error('invalid opt: must be a readable object')`. `undefined` and `null` still mean not given | Pass a plain object |
| `opt.token` longer than 65535 bytes in UTF-8 (client, over the MQTT limit) | The client kept retrying at a fixed interval and never settled | `opt.error` is called once with `Connect refused: username must not exceed 65535 bytes`, nothing is retried, and the Promise rejects with `W_COMOR_DISCONNECTED` (up to 1.1.78 it stayed pending) | Use a shorter token |

Unchanged: errors with a string `message` and `name` and a finite number or non-empty string `code` (also errors from another realm such as `vm`), strings, plain objects without `message` and `cause`, finite numbers, booleans, `BigInt`, symbols, `undefined`, `null` and `Buffer`.

## Fixes (server, versions after 1.1.76)

* On Node.js 26 a Node.js client could not connect through `ws://` (`connack timeout`); browsers and `mqtt://` connections were not affected. Since Node.js 26 `stream.read()` returns only the first buffered chunk, while `aedes` 2.1 reads once per `readable` event, so a packet that arrives as several WebSocket messages was never completed. The server now reads everything that is buffered. No change is needed in your code.

## Fixes (server, versions after 1.1.73)

* A failed read of retained messages while a client subscribes no longer ends the process. `aedes` does not listen for errors on that read; the server now does, reports it through `opt.funLog` (or `console.warn`) with `reason` `'broker'`, and the subscription itself stays in effect. This server keeps the broker in memory and refuses retained messages, so there is normally nothing to read: the handler is a precaution.
* A failed removal of an old will message no longer ends the process. On every connection `aedes` removes the stored will of that `clientId` and does not handle a failure of that step; the server now does, reports it through `opt.funLog` (or `console.warn`) with `reason` `'broker'`, and the connection goes on as usual. A failure at a normal disconnect, which used to be silent, is reported the same way. With the in-memory broker of this server the step does not fail, so this is a precaution too.

## Upgrade notes: aedes 2.1

The broker is built on `aedes` 2.x (2.2.1 or later in versions after 1.1.80). `aedes` 2.1 fixes the advisories GHSA-7rcr-g932-x8pv (a single connection could register any number of subscription filters), GHSA-mc7q-4fqm-xcc7 (a refused subscription could still receive QoS 1 messages), GHSA-c2x5-2w4r-hm72 (UNSUBSCRIBE amplification of `$SYS` messages) and GHSA-pxv9-wgpm-p888 (CPU exhaustion by fragmented packets, fixed by `mqtt-packet` 10).

* **Node.js >= 24** is required (`wsemi`); `package.json` declares `"node": ">=24"`.
* **Subscriptions per connection are limited** (`opt.maxSubscriptions`, default `10`). `w-comor-mqtt-client` subscribes to one channel per connection, so the default does not affect it; the limit matters only for hand-written MQTT clients of this server. When a connection is at the limit, each further filter gets the failure code `128` in the SUBACK: the connection stays open, the filter is not granted, and publishing to that channel is refused. Subscribing again to a filter that is already subscribed takes no extra slot, `UNSUBSCRIBE` frees a slot, and filters refused by authorization do not count. Inside one packet the limit is applied before authorization, in packet order, so a filter that authorization then refuses still takes one of the free slots while that packet is counted and can push a later filter of the same packet over the limit (that one gets `128` as well); the refused filter is not kept as a subscription, so it takes no slot in later packets. A value that is not a positive integer (strings of digits are accepted, `0` is not) is replaced by the default; it does **not** mean unlimited.
* **Protocol versions**: only MQTT 3.1 and 3.1.1 are accepted. `aedes` 2.x also speaks MQTT 5.0, where a refused publish keeps the connection open and sessions have expiry and will delay; the channel authorization of this server is defined for 3.1.x, so a CONNECT with any other protocol level gets CONNACK return code `1` and is closed, and `authenticate` is not called (versions up to 1.1.80 closed it without a CONNACK).
* **Other limits**: the size of one message from a client is limited by `opt.maxMessageBytes` (versions after 1.1.77, see 〈Upgrade notes: access checks, limits and fixed replies (after 1.1.77)〉). Connections per source are not limited by this package, limit them in front of the server.
* **`ws`**: the WebSocket port is served through `aedes-server-factory`, which depends on `ws` `^7.5.0`. `ws` 7.x up to 7.5.13 has the advisory GHSA-37g9-w4hg-h9qr (memory exhaustion through automatic pong replies). `7.5.14` and later fix it. Versions after 1.1.80 of this package list `ws` `^7.5.16` themselves; with an older version of this package make sure your lockfile has one of them (`npm update ws`).

## Upgrade notes: aedes 1.x and mqtt 5.16

`aedes` 1.x fixes the remote DoS and resource exhaustion advisories GHSA-xxqp-5qx8-gj5q, GHSA-52qw-whmv-87c5, GHSA-5jvp-3p2v-5qgf and GHSA-p8r9-qf8w-p73r, which 0.x never received, and the client is on `mqtt` 5.x.

* **Node.js**: the UMD files in `dist` load the ESM-only `aedes` with `require` (verified on Node.js 24), which relies on `require(esm)` support (enabled by default since Node.js 20.19 and 22.12, so every Node.js version allowed by `engines` has it) when using `w-comor-mqtt/dist/w-comor-mqtt-server.umd.js`.
* **`new WComorMqttServer(opt)` now returns a Promise** (aedes 1.x must be started asynchronously). It resolves to `{ port, portWeb, close }` once both ports are listening, and rejects if a port can not be listened (for example `EADDRINUSE`). Use `await` or `.catch`: when nothing handles the rejection, a failed start ends the process as an unhandled rejection. To wait until the server is ready, close it, or handle a listening error:

```alias
let srv = await new WComorMqttServer(opt)
//...
await srv.close() //disconnect all clients and release both ports, safe to call more than once
```

* **`close()` is new**: before, there was no way to stop the server. After `close()` the same ports can be used by a new `WComorMqttServer`; connected clients reconnect by themselves.
* **`onClientChange` now also fires when a client disconnects**: the previous version listened to a misspelled event name (`clientDisconnected`, the real one is `clientDisconnect`), so it was only called when a client connected and `clients` never shrank.
* **`mqtt` 5.16**: `w-comor-mqtt-client` never read the CONNACK back into its options, so the `mqtt` 5.16 changes (CONNACK no longer rewrites the caller's options, a refused CONNACK always closes the socket) need no change in your code. A client whose token is refused by `authenticate` receives `opt.error` with `Connection refused: Not authorized` (code 5), and its Promise rejects with `W_COMOR_DISCONNECTED` (up to 1.1.78 it stayed pending). In a browser, load `mqtt` 5.x (the example above uses 5.18.0) instead of 3.x.

### Behavior changes of `w-comor-mqtt-server` and `w-comor-mqtt-client` calls

There is no compatibility layer; adjust the code that calls the mapped functions as listed.

| Situation | Before | Now | What to change |
|---|---|---|---|
| A server function (`opt.funcs`) rejects or throws | The server only logged it; the client call never settled | The client call **rejects** with an `Error`: `err.code === 'W_COMOR_REMOTE_ERROR'`, `err.message` is the message of the server error (a string or an object rejection is converted to text), plus `err.remoteName` (error class name) and `err.remoteCode` (the `code` of the server error) when present. The server stack is never sent | Add `.catch` to calls. Do not put secrets in error messages: the message is sent to the client (credential-like text such as `Bearer ...`, `password=...` or `https://user:pw@host` is masked before it is sent, other text is sent as it is) |
| A server function resolves `{ err: '...' }` | Resolved | Still resolves with the same data (only a rejection is an error) | Nothing |
| Call to a function that is unknown or not allowed for the token (including names that are not strings, empty strings, or not a function) | Resolved `{ err: 'can not find: <name>' }` (or `<name> is not a function`) | The client call **rejects** with `err.code === 'W_COMOR_REMOTE_ERROR'` and `err.message === 'can not find function'` (fixed text, the requested name is not echoed). Versions up to 1.1.77 resolved `{ err: 'can not find function' }` | Add `.catch` to calls, and do not parse the old text |
| A client calls while it is disconnected | The request was dropped and the call never settled | The call **rejects at once** (not queued, not sent after reconnecting) with `err.code === 'W_COMOR_DISCONNECTED'` | Retry in your code after the `open` callback if you need to |
| The connection drops while a call is waiting for its reply | Never settled | Rejects with `err.code === 'W_COMOR_DISCONNECTED'` | Same as above |
| Server function returns `0`, `false`, `''`, `null` or `undefined` | The client call never settled | Resolves with that value (`undefined` becomes `null`) | Nothing |
| Request input contains the text `"output"` | The request was silently ignored | Handled normally | Nothing |
| Server function result can not be serialized (for example `BigInt`) | The client call never settled | Rejects with `W_COMOR_REMOTE_ERROR` (`can not serialize output`, fixed text) | Return JSON-compatible values |
| Input of a call can not be serialized | Thrown inside the call | Rejects with `err.code === 'W_COMOR_INVALID_INPUT'` | Pass JSON-compatible input |
| `opt.filterFuncs(token, funcs)` | The result of the first client replaced the function list of every later client, and calls of other tokens could fail with `can not find` | The result is used for that token only; `funcs` passed to `filterFuncs` is a copy; the allow list is evaluated per request, so a token can not call a function that `filterFuncs` removed for it, even without asking for the list first | Nothing, unless you relied on the shared effect |

The last row narrows what a token may call (a function hidden by `filterFuncs` is now refused even when called directly). Before upgrading, check whether any client relied on the old behavior: make your `filterFuncs` log the names it removes for each token, then compare them with the function names your clients call (for example with `grep`).

### Closing the client

`new WComorMqttClient(opt)` returns a Promise that now also has a `close()` function. Keep a reference to that Promise (`.then()` returns a new Promise without `close`):

```alias
let client = new WComorMqttClient(opt)
let wo = await client
//...
await client.close() //stop reconnecting, end the connection, reject waiting calls with code 'W_COMOR_CLOSED'
```

* `close()` is safe to call more than once (it returns the same Promise), clears the reconnect timer, ends every connection, and rejects the calls that are waiting for a reply with `err.code === 'W_COMOR_CLOSED'`. Calls made after it reject with the same code.
* After `close()` the `open`, `close`, `error` and `reconn` callbacks are not called again, so closing on purpose does not trigger `opt.close`.
* Without `close()`, the client reconnects every 5 seconds after a disconnect until the process ends (unchanged).
* If `close()` is called before the function list was received, the Promise stays pending; it is not rejected. A Promise that has already rejected (for example the token was refused, versions after 1.1.78) does not change.

## Breaking changes

**Node.js, subscriptions and protocol versions** (`aedes` 2.1, see 〈Upgrade notes: aedes 2.1〉):

| Situation | Before | Now |
|---|---|---|
| Node.js version | `^20.19.0 \|\| >=22.12.0` | `>=24` |
| A connection subscribes to more than `opt.maxSubscriptions` filters (default 10) | All granted | The extra filters get `128` in the SUBACK and are not granted; the connection stays open |
| A CONNECT with a protocol level other than MQTT 3.1 or 3.1.1 (for example MQTT 5.0) | CONNACK return code `1` | The connection is closed without a CONNACK (versions after 1.1.80: CONNACK return code `1` first) |

Each client talks to the server through its own channel (`topic|<random id>`, created by `w-comor-mqtt-client`). The broker now enforces that, and the server no longer trusts what a connection sends or what your injected functions return. The channel names and the `W_COMOR_*` codes are unchanged. In versions after 1.1.77 a reply holds only `_id`, `output` and, for a call that did not finish normally, `reject`: a client of the previous version can still call the new server and the new client can still call the previous server, but what a refused call does is decided by the server (see 〈Upgrade notes: access checks, limits and fixed replies (after 1.1.77)〉), so upgrade both together.

**Channel authorization** (the broker is not a general MQTT broker, see 〈何時用 / 不適用〉):

| Situation | Now |
|---|---|
| A connection subscribes to a literal channel (`topic|` plus a non-empty text, no `+` or `#`) | Granted for that connection only |
| A connection subscribes to anything else (`#`, `+`, `$SYS/#`, `topic|+`, `topic|a/#`, a bare `topic|`, topics without the `topic|` prefix) | That topic gets the failure code `128` in the SUBACK; the connection stays open and its other topics in the same packet are not affected |
| A connection publishes (including a will message) to a channel it did not subscribe to itself, or publishes a retained message (even to its own channel) | Refused; the broker closes that connection (requests and replies are never retained) |
| The will message of a connection | **Never published for a clean session** (the MQTT default, and what `w-comor-mqtt-client` uses): when the connection drops, its subscriptions are removed, which revokes the channel grant, before the will is published, so the will is refused, even one addressed to its own channel. With `clean: false` the grant is not revoked at disconnect, so a will addressed to a channel that connection had subscribed to is published. Whatever the session type, a will is only published when the connection ends without a `DISCONNECT` packet (the socket drops, the keep-alive expires, a protocol error); a connection that ends with a normal MQTT `DISCONNECT` never has its will published (`aedes` discards it when the `DISCONNECT` arrives). Do not rely on will messages with this server |
| A message is delivered | Checked again against the channels that connection was granted, so a mixed subscription packet or the stored subscriptions of a `clean: false` session never deliver other connections' messages |
| A reconnect with the same client id | Nothing is inherited: a stored subscription is not granted again, the client has to subscribe again (`w-comor-mqtt-client` always does) |
| A connection unsubscribes from a channel | The grant for that channel is removed; publishing to it is refused afterwards |

Plain MQTT tools that subscribe to wildcards, or publish to topics other than their own channel, no longer work against this server. A channel name is only as private as its random id: do not expose it.

**Options and messages**

* `opt` itself: anything that is given but is not a plain object (an array, a number, a string, a function, a class instance, a revoked proxy) now rejects the returned Promise with `invalid opt: must be a readable object`. `undefined` and `null` still mean not given: `new WComorMqttServer()` starts on the default ports 8080 and 8090, the same as `{}`.
* `opt.port` and `opt.portWeb`: a value that is given but is not an integer from 0 to 65535 now **rejects** the returned Promise (before it silently used another port). `0` (versions after 1.1.77) lets the system choose a free port; the real ports are `port` and `portWeb` of the resolved object. When `opt.portWeb` is not given it is `opt.port + 10` (a free port when `opt.port` is `0`), and the Promise rejects when that is above 65535. Strings of digits are accepted.
* `opt.authenticate` and `opt.filterFuncs`: given but not a function now rejects the Promise (`undefined` and `null` still mean not given). Only a result of exactly `true` from `authenticate` passes, both at connect time and for every request; every other value, a throw, a rejection and no result within `opt.checkTimeoutMs` count as a failed authentication, and none of them ends the process.
* `opt.funcs` that is not a plain object (a class instance included) is treated as no functions; one whose members can not be read (a getter or a proxy that throws) rejects the Promise. Only own keys whose value is a function are offered and callable. When `filterFuncs` throws, rejects, gives no result within `opt.checkTimeoutMs`, or its result is not an array, that request is answered with `can not filter functions` and the reject flag, and no function runs.
* `opt.onClientChange(clients, opt)` receives a copy of the clients list; a throw or a rejection is reported and does not affect the connection.
* New `opt.funLog(msg, { fn, reason, errType, errCode }, err)` on the server (the client reads the same option for its option warnings): it receives the runtime failures (a check of `authenticate` or `filterFuncs` that failed, a throw or rejection of `onClientChange`, server or broker errors, a failed publish, an unexpected failure while handling a request). Without it `console.warn` is used, with the first two arguments. `msg` is a fixed text, and the second argument holds the error class and code only, never the error message; `err` is the error with credentials masked, so it does contain the message.
* After start, a socket error, a broker error or malformed bytes on either port do not end the process. A failure to start still rejects the Promise.
* Replies use fixed texts: `can not authenticate token`, `can not filter functions`, `can not find function`, `can not serialize output`, all four with the reject flag. They do not contain the token, the function name or the text of a native error, and a reply holds no other field of the request than `_id`. A function result that JSON can not carry (a function, a Symbol, an object whose `toJSON` returns `undefined`, BigInt, a circular structure) is answered with `can not serialize output`.
* `w-comor-mqtt-client`: `opt` is read once and never written back; a call whose input can not be serialized rejects with `W_COMOR_INVALID_INPUT` (`can not serialize input`); `W_COMOR_DISCONNECTED` and `W_COMOR_INVALID_INPUT` for a failed send carry `can not send: <function name>` without the native text; a function list from the server is adopted only when it is an array and only from the reply to the client's own function-list request (a call result that merely looks like a list changes nothing); anything else is reported to `opt.error` once for that connection. Entries that are not non-empty strings are skipped, and so are names that can not be added: the name `then` by itself, a name that a function already has by itself (`user.name` when there is `user`), and a name with `constructor`, `prototype` or `__proto__` as one of its parts. The result does not depend on the order of the list.

## Documentation
To view documentation or get support, visit [docs](https://yuda-lyu.github.io/w-comor-mqtt/global.html).