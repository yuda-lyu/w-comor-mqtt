import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { scanConsole, stripComments } from './tools/scanConsole.mjs'


//spec(src/WComorMqttServer.mjs jsdoc〈執行期失敗之回報〉, sgud/rule/rulebook.md R15):
//  原本之console.log('execFunction catch', err)與console.log('publish: error:', err)改交funLog回報, 不輸出原生錯誤; 啟動成功之兩行console.log維持
//  守門: 各原始檔之console站點(去除註解後)以檔數釘住, 新增或消失皆使測試失敗
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

//D, 樣板字串之運算式起首符號; 測試資料為原始碼文字, 以串接寫出(避免被lint誤認為一般字串內之樣板語法)
const D = '$' + '{'


describe('unit-consolesites: 原始碼之console站點守門', function() {

    describe('掃描器自測(盲點寫法各有正例, 含CRLF)', function() {

        let cases = [
            ['直接呼叫', 'console.log(1)', 1],
            ['別名', 'const c = console\nc.log(1)', 1],
            ['括號存取', 'console[\'log\'](1)', 1],
            ['解構', 'const { log } = console\nlog(1)', 1],
            ['整行註解不計', '// console.log(1)', 0],
            ['行尾註解不計', 'x() // console.log(1)', 0],
            ['區塊註解不計', '/* console.log(1) */', 0],
            ['多行區塊註解(JSDoc)不計', '/**\n * console.log(1)\n */\nx()', 0],
            ['字串內之//不被當作註解', 'const u = \'http://x\'; console.log(u)', 1],
            ['雙引號字串內之//', 'const u = "http://x"; console.log(u)', 1],
            ['樣板字串內之運算式', 'const s = `a ' + D + 'console.log(1)} b`', 1],
            ['樣板字串內文之//與其後之站點', 'const s = `x://y ' + D + ' ({ a: 1 }).a } // z`; console.log(2)', 1],
            ['巢狀樣板字串', 'const s = `a ' + D + ' `b ' + D + 'console.log(1)}` } c`', 1],
            ['註解起點後之站點不被誤算', 'x() /* a */ console.log(1) // console.log(2)', 1],
        ]
        for (let [name, src, n] of cases) {
            it(`${name}: ${n}個站點`, function() {
                assert.strictEqual(scanConsole(src).length, n)
            })
        }

        it('CRLF之檔: 以/\\r?\\n/切行, 行號正確且站點不漏', function() {
            let sites = scanConsole('a()\r\n// console.log(1)\r\nconsole.log(2)\r\n/* x\r\n console.log(3) */\r\nconsole.warn(4)\r\n')
            assert.deepStrictEqual(sites.map(function(v) {
                return v.line
            }), [3, 6])
        })

        it('去除註解保留行結構(行數不變)', function() {
            let src = 'a\n// b\n/* c\nd */\ne\n'
            assert.strictEqual(stripComments(src).split(/\r?\n/).length, src.split(/\r?\n/).length)
        })

    })

    describe('各原始檔之站點數', function() {

        function sitesOf(name) {
            let src = fs.readFileSync(path.join(DIR, name), 'utf8')

            //先驗掃得到: 讀入之檔須非空
            assert.ok(src.length > 1000, `${name} must be read`)
            return scanConsole(src).map(function(v) {
                return v.text
            })
        }

        it('WComorMqttServer.mjs: 共3處(回報之console.warn一處, 啟動成功之console.log兩處), 無其他', function() {
            //spec: 原console.log('execFunction catch', err)與console.log('publish: error:', err)不再存在, 錯誤改交funLog
            let texts = sitesOf('WComorMqttServer.mjs')
            assert.deepStrictEqual(texts, [
                'console.warn(msg)',
                'console.log(`Server running for node at: mqtt://localhost:' + D + 'port}`)',
                'console.log(`Server running for browser at: mqtt://localhost:' + D + 'portWeb}`)',
            ])
        })

        it('WComorMqttClient.mjs: 0處', function() {
            assert.deepStrictEqual(sitesOf('WComorMqttClient.mjs'), [])
        })

    })

})
