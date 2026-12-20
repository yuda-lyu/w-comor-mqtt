import assert from 'assert'
import { waitUntil } from './tools/helper.mjs'


//spec(test/tools/helper.mjs waitUntil之jsdoc): 條件成立才resolve, 逾時reject; fn可為async函數, 以結算之值判定, 拒絕即向外拋出
describe('unit-helper: waitUntil', function() {

    it('async判定式之結算值為false時不放行: 逾時reject', async function() {
        //spec: 以結算之值判定(回傳之Promise物件本身恆為真, 不得作為判定值)
        await assert.rejects(waitUntil(async function() {
            return false
        }, 'never', 100), { message: 'timeout waiting until: never' })
    })

    it('async判定式之結算值轉為真時才resolve', async function() {
        //spec: 條件成立才resolve
        let n = 0
        await waitUntil(async function() {
            n++
            return n >= 3
        }, 'third poll', 10000)
        assert.strictEqual(n, 3)
    })

    it('async判定式拒絕時waitUntil以該錯誤reject', async function() {
        //spec: 拒絕即向外拋出
        await assert.rejects(waitUntil(async function() {
            throw new Error('predicate failed')
        }, 'throwing', 100), { message: 'predicate failed' })
    })

    it('同步判定式: 條件成立才resolve, 始終不成立則逾時reject', async function() {
        //spec: 條件成立才resolve, 逾時reject
        let n = 0
        await waitUntil(function() {
            n++
            return n >= 3
        }, 'third poll', 10000)
        assert.strictEqual(n, 3)
        await assert.rejects(waitUntil(function() {
            return false
        }, 'never', 100), { message: 'timeout waiting until: never' })
    })

})
