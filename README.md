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
- 適用:呼叫失敗須依`err.code`分辨原因(伺服端函數拒絕、斷線、已關閉、輸入無法序列化;無此函數或驗證不通過則為resolve `{ err }`)
- 適用:要由程式停止伺服端(`close()`)與使用端(`client.close()`)
- 不適用:同一伺服端上之使用端彼此不互信(例如不同權限之使用者共用):使用端只能訂閱與發布自己之通道,但通道之保密性取決於其隨機id,且通過`authenticate`之使用端皆可呼叫其可用之函數(見〈Breaking changes〉)
- 不適用:接既有之外部MQTT broker,或做一般之MQTT發佈與訂閱(本套件只做函數呼叫)
- 不適用:大檔切片上傳與串流下載,請用`w-conver-hapi`
- 不適用:使用端要接收伺服端廣播,請用`w-conver-ws`或`w-conver-socketio`
- 不適用:使用端須以MQTT 5.0連線(只接受MQTT 3.1與3.1.1)

## API 一覽
<!-- wpt:api:start -->

| 名稱 | 參數 | 說明 |
| --- | --- | --- |
| WComorMqttClient | opt, [opt.url], [opt.token], opt.open, opt.close, opt.error, opt.reconn, [opt.debug], [opt.funLog] | 建立MQTT使用者(Node.js與Browser)端物件 |
| WComorMqttServer | [opt], [opt.port], [opt.portWeb], [opt.authenticate], [opt.filterFuncs], [opt.funcs], [opt.maxSubscriptions], [opt.onClientChange], [opt.debug], [opt.funLog] | 建立MQTT伺服器 |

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
    authenticate: function(token) { 
        //authenticate user by token
        return new Promise(function(resolve, reject) {
            setTimeout(function() {
                resolve(true)
            }, 1000)
        })
    },
    filterFuncs: function(token, funcs) {
        //resolve funcs by authenticating user
        return new Promise(function(resolve, reject) {
            funcs = funcs.filter(function(v) {
                return v.indexOf('Hide') < 0
            })
            resolve(funcs)
        })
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
        'addHide': function({ p1, p2 }) {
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
```

#### Example for `w-comor-mqtt-client`:
> **Link:** [[dev source code](https://github.com/yuda-lyu/w-comor-mqtt/blob/master/scla.mjs)]
```alias
import WComorMqttClient from 'w-comor-mqtt/dist/w-comor-mqtt-client.umd.js'

//opt
let opt = {
    url: 'mqtt://localhost:8080', //for mqtt nodejs server
    token: '*',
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
    token: '*',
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

//伺服端: port供Node.js使用端, portWeb供瀏覽器使用端
let srv = await new WComorMqttServer({
    port: 8080,
    portWeb: 8090,
    funcs: {
        add: async ({ p1, p2 }) => p1 + p2,
    },
})

//使用端, 保留client之參考才可關閉
let client = new WComorMqttClient({ url: 'mqtt://localhost:8080' })
let wo = await client
console.log(await wo.add({ p1: 1, p2: 2 }))
// => 3

//關閉
await client.close()
await srv.close()
```

## Upgrade notes: error replies and client token (after 1.1.76)

`mqtt` is now `^5.18.0`. A server function that rejects or throws is converted to the reply by wsemi `cvErr` (before: by the package's own code). The reply keeps its shape (`{ err, name, code }` with the reject flag; on the client `err.message`, `err.remoteName` and `err.remoteCode`), and credential masking is unchanged (`mongodb://***@host`, the value of a key named `password` is `'***'`). `stack` is not sent, and the `cause` of an error is not sent.

### Breaking changes

| Item | Before | Now | What to do |
| --- | --- | --- | --- |
| A function or a class is thrown or rejected (also as the `message` or `cause` of a thrown object that is not an error) | `err` was the source code of the function | `'[Function]'` | Do not parse the source out of `err` |
| A thrown object that is not an error but has a non-empty string `message` (for example `{ message: 'm', code: 'E1' }`) | `err` was the JSON of the whole object | `err` is the message only | Put what the caller needs into `message`, or throw an `Error` |
| The `code` of an error is an empty string, `NaN` or `Infinity` | `err.remoteCode` was `''` or `null` | No `err.remoteCode` | Test for `undefined` |
| `''`, `NaN`, `Infinity`, `-Infinity` is thrown | `''`, `'null'`, `'null'`, `'null'` | `'unknown error'`, `'NaN'`, `'Infinity'`, `'-Infinity'` | Match the new text if your code compared it |
| A thrown object that is not an error and has no `message`, but has a `cause` | The JSON of the whole object (an `Error` as `cause` showed as `{}`) | The text of the `cause` (the message of an `Error` cause is now sent) | Do not put internal text into `cause` of a thrown plain object |
| A thrown object that is not an error and has an empty or non-string `message` | The JSON of the whole object | `'unknown error'` for an empty string; otherwise the text of that value (`123`, `null`, the JSON of an object) | Same as above |
| A thrown object that JSON can not carry as it is | A circular object or a `BigInt` inside gave `[object Object]` | The JSON with `'[Circular]'`, and the `BigInt` as a string. An object that appears twice (not circular) is also `'[Circular]'` the second time, and nesting deeper than 6 levels is `'[Deep]'` | Do not rely on the full JSON of a thrown object |
| `Date`, `Map`, `Set`, `RegExp`, a `String` object, an object with `toJSON` or only a custom `toString` | A `Date`, a `String` object or a string from `toJSON` kept the JSON quotes; `Map`, `Set`, `RegExp` and the object with only `toString` gave `{}`; `toJSON` returning `undefined` or throwing gave `[object Object]` | No quotes; `'[object Map]'`, `'[object Set]'`, the pattern (`/ab/g`), the result of `toString`; `'unknown error'` | Throw an `Error` with a message instead |
| An `Error` whose `message` or `name` is not a string | `message` and `name` were turned into text; `''` when both were empty; `unknown error` when turning them into text threw | A non-string `message` is replaced by the name; a non-string or empty `name` is left out (no `err.remoteName`); `'unknown error'` when neither gives text | Use strings for `message` and `name` |
| `opt.token` given but invalid (client): an empty string, a number, a boolean, an object, a function, a string with a lone surrogate, or a getter that throws | A value that was not a non-empty string took the default `'*'`, so the client connected as another identity | The Promise returned by the constructor rejects with `Error('invalid opt.token: must be a non-empty well-formed string')` (fixed text, the value is not echoed); nothing is connected and no timer is started. `undefined` and `null` still mean `'*'` | Pass a non-empty string or leave it out, and handle the rejection with `.catch` |
| `opt` given to the client is not a plain object (an array, a number, a string, a `Map`, a class instance) | All defaults | The Promise rejects with `Error('invalid opt: must be a readable object')`. `undefined` and `null` still mean not given | Pass a plain object |
| `opt.token` longer than 65535 bytes in UTF-8 (client, over the MQTT limit) | The client kept retrying at a fixed interval and never settled | `opt.error` is called once with `Connect refused: username must not exceed 65535 bytes`, nothing is retried, and the Promise stays pending | Use a shorter token |

Unchanged: errors with a string `message` and `name` and a finite number or non-empty string `code` (also errors from another realm such as `vm`), strings, plain objects without `message` and `cause`, finite numbers, booleans, `BigInt`, symbols, `undefined`, `null` and `Buffer`.

## Fixes (server, versions after 1.1.76)

* On Node.js 26 a Node.js client could not connect through `ws://` (`connack timeout`); browsers and `mqtt://` connections were not affected. Since Node.js 26 `stream.read()` returns only the first buffered chunk, while `aedes` 2.1 reads once per `readable` event, so a packet that arrives as several WebSocket messages was never completed. The server now reads everything that is buffered. No change is needed in your code.

## Fixes (server, versions after 1.1.73)

* A failed read of retained messages while a client subscribes no longer ends the process. `aedes` does not listen for errors on that read; the server now does, reports it through `opt.funLog` (or `console.warn`) with `reason` `'broker'`, and the subscription itself stays in effect. This server keeps the broker in memory and refuses retained messages, so there is normally nothing to read: the handler is a precaution.
* A failed removal of an old will message no longer ends the process. On every connection `aedes` removes the stored will of that `clientId` and does not handle a failure of that step; the server now does, reports it through `opt.funLog` (or `console.warn`) with `reason` `'broker'`, and the connection goes on as usual. A failure at a normal disconnect, which used to be silent, is reported the same way. With the in-memory broker of this server the step does not fail, so this is a precaution too.

## Upgrade notes: aedes 2.1

The broker is built on `aedes` 2.1.x. It fixes the advisories GHSA-7rcr-g932-x8pv (a single connection could register any number of subscription filters), GHSA-mc7q-4fqm-xcc7 (a refused subscription could still receive QoS 1 messages), GHSA-c2x5-2w4r-hm72 (UNSUBSCRIBE amplification of `$SYS` messages) and GHSA-pxv9-wgpm-p888 (CPU exhaustion by fragmented packets, fixed by `mqtt-packet` 10).

* **Node.js >= 22.19.0** is required (`aedes` 2.x); `package.json` declares `"node": ">=22.19.0"`.
* **Subscriptions per connection are limited** (`opt.maxSubscriptions`, default `10`). `w-comor-mqtt-client` subscribes to one channel per connection, so the default does not affect it; the limit matters only for hand-written MQTT clients of this server. When a connection is at the limit, each further filter gets the failure code `128` in the SUBACK: the connection stays open, the filter is not granted, and publishing to that channel is refused. Subscribing again to a filter that is already subscribed takes no extra slot, `UNSUBSCRIBE` frees a slot, and filters refused by authorization do not count. Inside one packet the limit is applied before authorization, in packet order, so a filter that authorization then refuses still takes one of the free slots while that packet is counted and can push a later filter of the same packet over the limit (that one gets `128` as well); the refused filter is not kept as a subscription, so it takes no slot in later packets. A value that is not a positive integer (strings of digits are accepted, `0` is not) is replaced by the default; it does **not** mean unlimited.
* **Protocol versions**: only MQTT 3.1 and 3.1.1 are accepted. `aedes` 2.x also speaks MQTT 5.0, where a refused publish keeps the connection open and sessions have expiry and will delay; the channel authorization of this server is defined for 3.1.x, so a CONNECT with any other protocol level is closed without a CONNACK and `authenticate` is not called (before, such a client got CONNACK return code `1`).
* **Other limits**: the server does not set a packet size limit (`maximumPacketSize`), so large inputs keep working as before, and it does not limit the number of connections. Put that limit in front of the server if it is reachable by untrusted clients.
* **`ws`**: the WebSocket port is served through `aedes-server-factory`, which depends on `ws` `^7.5.0`. `ws` 7.x up to 7.5.13 has the advisory GHSA-37g9-w4hg-h9qr (memory exhaustion through automatic pong replies). `7.5.14` and later fix it and are inside that range, so make sure your lockfile has one of them (`npm update ws`).

## Upgrade notes: aedes 1.x and mqtt 5.16

`aedes` 1.x fixes the remote DoS and resource exhaustion advisories GHSA-xxqp-5qx8-gj5q, GHSA-52qw-whmv-87c5, GHSA-5jvp-3p2v-5qgf and GHSA-p8r9-qf8w-p73r, which 0.x never received, and the client is on `mqtt` 5.x.

* **Node.js**: the UMD files in `dist` load the ESM-only `aedes` with `require` (verified on Node.js 24), which relies on `require(esm)` support (enabled by default since Node.js 20.19 and 22.12, so every Node.js version allowed by `engines` has it) when using `w-comor-mqtt/dist/w-comor-mqtt-server.umd.js`.
* **`new WComorMqttServer(opt)` now returns a Promise** (aedes 1.x must be started asynchronously). It resolves to `{ port, portWeb, close }` once both ports are listening, and rejects if a port can not be listened (for example `EADDRINUSE`). Code that ignores the return value, like the example above, keeps working. To wait until the server is ready, close it, or handle a listening error:

```alias
let srv = await new WComorMqttServer(opt)
//...
await srv.close() //disconnect all clients and release both ports, safe to call more than once
```

* **`close()` is new**: before, there was no way to stop the server. After `close()` the same ports can be used by a new `WComorMqttServer`; connected clients reconnect by themselves.
* **`onClientChange` now also fires when a client disconnects**: the previous version listened to a misspelled event name (`clientDisconnected`, the real one is `clientDisconnect`), so it was only called when a client connected and `clients` never shrank.
* **Slow clients are dropped**: `aedes` 1.x sets `drainTimeout` to 60000 ms by default (0 before), so a client whose socket stays blocked for 60 seconds is disconnected, then reconnects automatically.
* **`mqtt` 5.16**: `w-comor-mqtt-client` never read the CONNACK back into its options, so the `mqtt` 5.16 changes (CONNACK no longer rewrites the caller's options, a refused CONNACK always closes the socket) need no change in your code. A client whose token is refused by `authenticate` receives `opt.error` with `Connection refused: Not authorized` (code 5) and stays unresolved. In a browser, load `mqtt` 5.x (the example above uses 5.18.0) instead of 3.x.

### Behavior changes of `w-comor-mqtt-server` and `w-comor-mqtt-client` calls

There is no compatibility layer; adjust the code that calls the mapped functions as listed.

| Situation | Before | Now | What to change |
|---|---|---|---|
| A server function (`opt.funcs`) rejects or throws | The server only logged it; the client call never settled | The client call **rejects** with an `Error`: `err.code === 'W_COMOR_REMOTE_ERROR'`, `err.message` is the message of the server error (a string or an object rejection is converted to text), plus `err.remoteName` (error class name) and `err.remoteCode` (the `code` of the server error) when present. The server stack is never sent | Add `.catch` to calls. Do not put secrets in error messages: the message is sent to the client (credential-like text such as `Bearer ...`, `password=...` or `https://user:pw@host` is masked before it is sent, other text is sent as it is) |
| A server function resolves `{ err: '...' }` | Resolved | Still resolves with the same data (only a rejection is an error) | Nothing |
| Call to a function that is unknown or not allowed for the token (including names that are not strings, empty strings, or not a function) | Resolved `{ err: 'can not find: <name>' }` (or `<name> is not a function`) | Resolved `{ err: 'can not find function' }` (fixed text, the requested name is no longer echoed) | Do not parse the old text |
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
* If the client has not connected yet (for example the token was refused), the Promise stays pending after `close()`; it is not rejected.

## Breaking changes

**Node.js, subscriptions and protocol versions** (`aedes` 2.1, see 〈Upgrade notes: aedes 2.1〉):

| Situation | Before | Now |
|---|---|---|
| Node.js version | `^20.19.0 \|\| >=22.12.0` | `>=22.19.0` |
| A connection subscribes to more than `opt.maxSubscriptions` filters (default 10) | All granted | The extra filters get `128` in the SUBACK and are not granted; the connection stays open |
| A CONNECT with a protocol level other than MQTT 3.1 or 3.1.1 (for example MQTT 5.0) | CONNACK return code `1` | The connection is closed without a CONNACK |

Each client talks to the server through its own channel (`topic|<random id>`, created by `w-comor-mqtt-client`). The broker now enforces that, and the server no longer trusts what a connection sends or what your injected functions return. The wire format (channel names, message fields, `W_COMOR_*` codes) is unchanged, so a client built with the previous version keeps working with the new server, and the new client with the previous server.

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
* `opt.port` and `opt.portWeb`: a value that is given but is not an integer from 1 to 65535 now **rejects** the returned Promise (before it silently used another port). When `opt.portWeb` is not given it is `opt.port + 10`, and the Promise rejects when that is above 65535. Strings of digits are accepted.
* `opt.authenticate` and `opt.filterFuncs`: given but not a function now rejects the Promise (`undefined` and `null` still mean not given). A throw or a rejection inside `authenticate` counts as a failed authentication, both at connect time and for every request; it never ends the process.
* `opt.funcs` that is not an object is treated as no functions; one whose members can not be read (a getter or a proxy that throws) rejects the Promise. Only own keys whose value is a function are offered and callable. A `filterFuncs` result that is not an array rejects that request.
* `opt.onClientChange(clients, opt)` receives a copy of the clients list; a throw or a rejection is reported and does not affect the connection.
* New `opt.funLog(msg, { fn, reason })` on the server (the client reads the same option for its option warnings): it receives the runtime failures that can not be answered to a client (a throw or rejection of `onClientChange`, server or broker errors, a failed publish, an unexpected failure while handling a request). Without it `console.warn` is used. The text contains fixed words and the error class and code only, never the error message.
* After start, a socket error, a broker error or malformed bytes on either port do not end the process. A failure to start still rejects the Promise.
* Replies use fixed texts: `can not authenticate token`, `can not find function`, `can not serialize output`. They no longer contain the token, the function name or the text of a native error. A function result that JSON can not carry (a function, a Symbol, an object whose `toJSON` returns `undefined`, BigInt, a circular structure) is answered with `can not serialize output` and the reject flag.
* `w-comor-mqtt-client`: `opt` is read once and never written back; a call whose input can not be serialized rejects with `W_COMOR_INVALID_INPUT` (`can not serialize input`); `W_COMOR_DISCONNECTED` and `W_COMOR_INVALID_INPUT` for a failed send carry `can not send: <function name>` without the native text; a function list from the server is adopted only when it is an array and only from the reply to the client's own function-list request (a call result that merely looks like a list changes nothing), and entries that are not non-empty strings are skipped.

## Documentation
To view documentation or get support, visit [docs](https://yuda-lyu.github.io/w-comor-mqtt/global.html).