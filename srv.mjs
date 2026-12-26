import WComorMqttServer from './src/WComorMqttServer.mjs'
//import WComorMqttServer from './dist/w-comor-mqtt-server.umd.js'

function random(min, max) {
    return Math.floor(Math.random() * max) + min
}

let opt = {
    port: 8080, //for mqtt nodejs server
    portWeb: 8090, //for mqtt web server
    authenticate: async (token) => {
        //只有true才通過, 其餘一律拒絕
        return ['token-of-user', 'token-of-admin'].includes(token)
    },
    filterFuncs: async (token, funcs) => {
        //逐一列出各使用者可呼叫之函數, 未列者(含日後新增之函數)維持不開放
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
        console.log('server[port:8080]: can not start', err)
    })

opt.port = 8081
opt.portWeb = 8091
new WComorMqttServer(opt)
    .catch(function(err) {
        console.log('server[port:8081]: can not start', err)
    })

//node srv.mjs
