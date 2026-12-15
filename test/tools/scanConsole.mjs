/**
 * 原始碼掃描工具: 找出程式碼中(去除註解後)之console站點, 供守門測試釘住各檔之允許站點數
 *
 * 作法: 先以字元狀態機去除註解(行註解, 區塊註解; 字串, 樣板字串與其內之${}運算式照原樣保留, 故字串內之'//'不被當作註解), 再以識別字比對(\bconsole\b)
 * 本專案無直接相依之JS解析器, 故不用AST, 改採「去除註解後以識別字比對」(skill: 測試規範§11第1點之替代條件)
 *
 * 已知盲點與偏向:
 *   1. 偏向多報: 字串或樣板字串之文字內若含'console'一詞亦會計入(站點數增加, 守門測試因此失敗而被注意, 不會漏報)
 *   2. 以字串拼接組出之屬性名(如window['con' + 'sole'])無法辨識, 本專案無此寫法
 *   3. 正規式字面量之內容視為程式碼(其內之'//'會被當作註解起點而截斷該行其後之文字); 本專案之掃描對象無此情形
 * 以識別字比對, 故別名(const c = console), 括號存取(console['log']), 解構(const { log } = console)皆各計一個站點
 */


/**
 * 去除原始碼之註解, 保留行結構(被去除之註解以空白取代, 換行保留), 字串與樣板字串原樣保留
 *
 * @param {String} src 原始碼
 * @returns {String} 去除註解後之原始碼
 */
export function stripComments(src) {
    let out = ''
    let i = 0
    let n = src.length

    //stack, 樣板字串之${運算式}以堆疊追蹤: 'tpl'為樣板字串內文, 'expr'為其中之運算式(以花括號深度判斷結束)
    let stack = []
    let depth = []
    let mode = 'code'

    while (i < n) {
        let c = src[i]
        let d = src[i + 1]

        if (mode === 'code') {
            if (c === '/' && d === '/') {
                while (i < n && src[i] !== '\n' && src[i] !== '\r') {
                    out += ' '
                    i++
                }
                continue
            }
            if (c === '/' && d === '*') {
                out += '  '
                i += 2
                while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
                    out += (src[i] === '\n' || src[i] === '\r') ? src[i] : ' '
                    i++
                }
                out += '  '
                i += 2
                continue
            }
            if (c === '\'' || c === '"') {
                let q = c
                out += c
                i++
                while (i < n && src[i] !== q && src[i] !== '\n') {
                    if (src[i] === '\\') {
                        out += src[i]
                        i++
                    }
                    out += src[i]
                    i++
                }
                if (i < n) {
                    out += src[i]
                    i++
                }
                continue
            }
            if (c === '`') {
                out += c
                i++
                stack.push(mode)
                mode = 'tpl'
                continue
            }
            if (c === '{') {
                if (depth.length > 0) {
                    depth[depth.length - 1]++
                }
            }
            else if (c === '}') {
                if (depth.length > 0) {
                    depth[depth.length - 1]--
                    if (depth[depth.length - 1] === 0) {
                        depth.pop()
                        out += c
                        i++
                        mode = 'tpl'
                        continue
                    }
                }
            }
            out += c
            i++
            continue
        }

        //tpl, 樣板字串內文
        if (c === '\\') {
            out += c + (d === undefined ? '' : d)
            i += 2
            continue
        }
        if (c === '$' && d === '{') {
            out += '${'
            i += 2
            depth.push(1)
            mode = 'code'
            continue
        }
        if (c === '`') {
            out += c
            i++
            mode = stack.pop()
            continue
        }
        out += c
        i++
    }
    return out
}


/**
 * 掃描原始碼中之console站點(去除註解後以識別字比對)
 *
 * @param {String} src 原始碼
 * @returns {Array} 站點陣列, 每項為{ line, text }(line為1起算之行號, text為該行去除註解後之文字)
 */
export function scanConsole(src) {
    let lines = stripComments(src).split(/\r?\n/)
    let sites = []
    for (let i = 0; i < lines.length; i++) {
        let re = /\bconsole\b/g
        while (re.exec(lines[i]) !== null) {
            sites.push({ line: i + 1, text: lines[i].trim() })
        }
    }
    return sites
}
