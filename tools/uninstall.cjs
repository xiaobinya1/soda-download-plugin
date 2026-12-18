'use strict'
/*
 * 汽水音乐下载插件 卸载器
 * 用法: node uninstall.cjs [--resources <resources目录>]
 * 不传 --resources 时自动搜索本机汽水音乐安装目录。
 * 流程：关闭汽水音乐后，用 main.asar.qishui-backup 覆盖 main.asar，删除备份与 install-manifest.json
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const PLUGIN_DIR = path.resolve(__dirname, '..')

function parseArgPath() {
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--resources' && args[i + 1]) return args[++i]
    if (!args[i].startsWith('--')) return args[i]
  }
  return null
}

function normalizeResources(input) {
  let p = path.resolve(input.replace(/^"|"$/g, ''))
  if (p.toLowerCase().endsWith('main.asar')) return path.dirname(p)
  if (fs.existsSync(path.join(p, 'main.asar'))) return p
  if (fs.existsSync(path.join(p, 'resources', 'main.asar'))) return path.join(p, 'resources')
  try {
    for (const sub of fs.readdirSync(p)) {
      const cand = path.join(p, sub, 'resources', 'main.asar')
      if (fs.existsSync(cand)) return path.join(p, sub, 'resources')
    }
  } catch (_) {}
  return p
}

function findResources() {
  const roots = []
  if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'Programs'))
  if (process.env.ProgramFiles) roots.push(process.env.ProgramFiles)
  if (process.env['ProgramFiles(x86)']) roots.push(process.env['ProgramFiles(x86)'])
  const names = ['Soda Music', 'SodaMusic', '汽水音乐']
  const found = []
  for (const root of roots) {
    for (const name of names) {
      const base = path.join(root, name)
      if (!fs.existsSync(base)) continue
      const vers = []
      try {
        for (const sub of fs.readdirSync(base)) {
          const subDir = path.join(base, sub)
          try { if (!fs.statSync(subDir).isDirectory()) continue } catch (_) { continue }
          vers.push(sub)
        }
      } catch (_) {}
      vers.sort().reverse()
      for (const v of vers) {
        const cand = path.join(base, v, 'resources', 'main.asar.qishui-backup')
        if (fs.existsSync(cand)) found.push(path.join(base, v, 'resources'))
      }
      const direct = path.join(base, 'resources', 'main.asar.qishui-backup')
      if (fs.existsSync(direct)) found.push(path.join(base, 'resources'))
    }
  }
  return found.length ? found[0] : null
}

function isAppRunning() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq SodaMusic.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' })
    return /SodaMusic\.exe/i.test(out)
  } catch (_) {
    return false
  }
}

function main() {
  const argPath = parseArgPath()
  let resources = argPath ? normalizeResources(argPath) : findResources()
  if (!resources) {
    console.error('未能自动找到已安装的插件（找不到 main.asar.qishui-backup）。')
    process.exit(1)
  }
  const asarPath = path.join(resources, 'main.asar')
  const backupPath = asarPath + '.qishui-backup'

  if (!process.env.SODA_DL_SKIP_RUNNING_CHECK && isAppRunning()) {
    console.error('检测到汽水音乐正在运行，请先完全退出汽水音乐后再运行卸载器。')
    process.exit(2)
  }
  if (!fs.existsSync(backupPath)) {
    console.error('找不到原版备份：', backupPath, '（可能未安装或已卸载）')
    process.exit(1)
  }
  fs.copyFileSync(backupPath, asarPath)
  fs.rmSync(backupPath, { force: true })
  fs.rmSync(path.join(PLUGIN_DIR, 'install-manifest.json'), { force: true })
  console.log('已还原原版 main.asar 并清理备份。插件已卸载。')
}

main()
