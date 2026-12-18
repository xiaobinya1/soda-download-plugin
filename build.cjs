/* 构建：把 lamejs + libflac wasm + core.js 合成单个 classic script */
const fs = require('fs')
const path = require('path')

const root = __dirname
const vendor = path.join(root, 'vendor')
const gh = path.resolve(root, '../gh')
const pick = (a, b) => (fs.existsSync(a) ? a : b)
const lamePath = pick(path.join(vendor, 'lamejs.iife.js'), path.join(gh, 'lamejs/package/dist/lamejs.iife.js'))
const flacPath = pick(path.join(vendor, 'libflac.wasm.js'), path.join(gh, 'encode-flac/package/src/libflac.wasm.js'))
const corePath = path.join(root, 'src/core.js')
const outDir = path.join(root, 'dist')
const outFile = path.join(outDir, 'soda-download-plugin.js')
const outCss = path.join(outDir, 'soda-download-plugin.css')

const lame = fs.readFileSync(lamePath, 'utf8')
let flac = fs.readFileSync(flacPath, 'utf8')
const core = fs.readFileSync(corePath, 'utf8')

// 去掉 libflac.wasm.js 末尾的 ESM 导出，包进 IIFE
flac = flac.replace(/\nexport\s+default\s+module\.exports\s*;?\s*$/, '\n')
if (/\bexport\s+default\b/.test(flac)) throw new Error('libflac: export default 未能去除')

const banner = `/*! 汽水音乐下载插件 v1.0.0
 * 功能：在汽水音乐 PC 客户端内为歌曲添加下载功能（M4A / MP3 / FLAC / WAV，可选音质）
 * 依赖：lamejs (LGPL-3.0) + libFLAC (BSD-3-Clause / libflac.js MIT)
 * 注意：本文件注入到渲染页面（无 Node 环境），通过 window.transportPort 复用应用内部服务
 */`

const glue = `
/* ===== 内嵌依赖：lamejs (MP3 编码) ===== */
${lame}
/* ===== 内嵌依赖：libFLAC (FLAC 编码，内联 wasm) ===== */
var FlacModule = (function () {
${flac}
  return module.exports
})();
/* ===== 插件主体 ===== */
${core}
`

const out = banner + '\n(function () {\n  \'use strict\';\n  if (window.__sodaDlPluginLoaded__) return;\n  window.__sodaDlPluginLoaded__ = true;\n' + glue + '\n})();\n'

fs.mkdirSync(outDir, { recursive: true })
fs.writeFileSync(outFile, out, 'utf8')

// 同时产出一个空 css（插件样式在 JS 内注入），让安装器结构统一
if (!fs.existsSync(outCss)) fs.writeFileSync(outCss, '/* 样式由 soda-download-plugin.js 内联注入 */\n', 'utf8')

console.log('OK ->', outFile, (Buffer.byteLength(out) / 1024).toFixed(1) + ' KB')
