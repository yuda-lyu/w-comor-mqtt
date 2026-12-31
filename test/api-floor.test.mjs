//下層套件之最低版本, 與升級請求中途斷線時服務照常(以子行程起伺服器)
//spec: 規則帳本sgud/rule/rulebook_server.md R38〈下層套件之最低版本〉
import assert from 'assert/strict'
import fs from 'fs'
import { createRequire } from 'module'
import { runChild } from './tools/kit.mjs'


describe('api-floor', function() {

    //atLeast, 版本或^起首之範圍是否同主版且不低於min
    function atLeast(v, min) {
        let r = /^\^?(\d+)\.(\d+)\.(\d+)$/.exec(v).slice(1).map(Number)
        return r[0] === min[0] && (r[1] > min[1] || (r[1] === min[1] && r[2] >= min[2]))
    }

    it('〈R38〉升級請求中途斷線(共9次), 兩個埠之連線與呼叫照常', async function() {
        assert.deepEqual(await runChild('upgradeAbortChild.mjs', []), { n: 9, outputs: ['tcp', 'ws'] })
    })

    it('〈R38〉package.json宣告aedes 2.2.1以上、ws 7.5.16以上, 使用端更新本套件時一併取得; 瀏覽器所用之埠即以該ws服務', function() {
        let { dependencies } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
        assert.ok(atLeast(dependencies.aedes, [2, 2, 1]), dependencies.aedes)
        assert.ok(atLeast(dependencies.ws, [7, 5, 16]), dependencies.ws)

        let load = createRequire(createRequire(import.meta.url).resolve('aedes-server-factory'))
        let { version } = load('ws/package.json')
        assert.ok(atLeast(version, [7, 5, 16]), version)
    })

})
