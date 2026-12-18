'use strict'
/*
 * 汽水音乐下载插件 安装器
 * 用法: node install.cjs [--resources <resources目录>]
 * 不传 --resources 时自动搜索本机汽水音乐安装目录
 * （%LOCALAPPDATA%\Programs\Soda Music\<版本>\resources\main.asar 等）。
 *
 * 流程：备份 main.asar -> main.asar.qishui-backup（仅首次，永久保留原版）
 *       -> 从原版备份解包 -> 注入 assets/soda-download-plugin.js + main.html 脚本标签
 *       -> 重打包 main.asar -> 写 install-manifest.json
 * 可重复执行（幂等，始终从原版备份重新构建）。
 */
const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const { execFileSync } = require('child_process')
const lib = require('./asar-lib.cjs')

const PLUGIN_DIR = path.resolve(__dirname, '..')
const DIST_JS = path.join(PLUGIN_DIR, 'dist', 'soda-download-plugin.js')
const TAG = '<script src="./assets/soda-download-plugin.js"></script>'

function parseArgPath() {
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--resources' && args[i + 1]) return args[++i]
    if (!args[i].startsWith('--')) return args[i]
  }
  return null
}

/* 把用户传入的路径（resources 目录 / 版本目录 / 安装根目录 / main.asar）规范成 resources 目录 */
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

/* 自动搜索本机汽水音乐安装目录 */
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
        const cand = path.join(base, v, 'resources', 'main.asar')
        if (fs.existsSync(cand)) found.push(path.join(base, v, 'resources'))
      }
      const direct = path.join(base, 'resources', 'main.asar')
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

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

function main() {
  const argPath = parseArgPath()
  let resources = argPath ? normalizeResources(argPath) : findResources()
  if (!resources) {
    console.error('未能自动找到汽水音乐安装目录。请用 --resources 指定 resources 目录，')
    console.error('例如：node tools/install.cjs --resources "C:\\Users\\<你>\\AppData\\Local\\Programs\\Soda Music\\4.0.0\\resources"')
    process.exit(1)
  }
  const asarPath = path.join(resources, 'main.asar')
  const backupPath = asarPath + '.qishui-backup'

  if (!fs.existsSync(asarPath)) {
    console.error('找不到 main.asar：', asarPath)
    process.exit(1)
  }
  if (!fs.existsSync(DIST_JS)) {
    console.error('找不到插件文件：', DIST_JS)
    process.exit(1)
  }
  if (!process.env.SODA_DL_SKIP_RUNNING_CHECK && isAppRunning()) {
    console.error('检测到汽水音乐正在运行，请先完全退出汽水音乐（任务栏托盘也要退出）后再运行安装器。')
    process.exit(2)
  }

  /* 1. 备份（仅首次） */
  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(asarPath, backupPath)
    console.log('已备份原版 main.asar ->', backupPath)
  } else {
    console.log('已存在原版备份，使用备份作为源重新构建：', backupPath)
  }
  const sourceAsar = backupPath

  /* 2. 解包到临时目录 */
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soda-dl-install-'))
  try {
    lib.extractAsar(sourceAsar, workDir)

    /* 3. 写入插件 + 修改 main.html */
    const assetsDir = path.join(workDir, 'assets')
    if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true })
    fs.copyFileSync(DIST_JS, path.join(assetsDir, 'soda-download-plugin.js'))

    const htmlPath = path.join(workDir, 'main.html')
    let html = fs.readFileSync(htmlPath, 'utf8')
    if (!html.includes('soda-download-plugin.js')) {
      const idx = html.indexOf('<script type="module"')
      if (idx < 0) throw new Error('main.html 结构异常：找不到 <script type="module">')
      html = html.slice(0, idx) + TAG + '\n    ' + html.slice(idx)
      fs.writeFileSync(htmlPath, html, 'utf8')
      console.log('已在 main.html 中插入插件脚本标签')
    } else {
      console.log('main.html 已包含插件脚本标签（幂等）')
    }

    /* 4. 重打包并替换 */
    const newAsar = asarPath + '.new'
    const r = lib.packAsar(workDir, newAsar)
    fs.rmSync(asarPath, { force: true })
    fs.renameSync(newAsar, asarPath)
    console.log('已写入 main.asar：', r.bytes, 'bytes')

    /* 5. 写 manifest */
    const manifest = {
      name: 'soda-download-plugin',
      version: '1.0.0',
      installedAt: new Date().toISOString(),
      resources,
      asarPath,
      backupPath,
      pluginSource: DIST_JS,
      pluginSha256: sha256File(DIST_JS),
      asarSha256: sha256File(asarPath),
      rollback: '关闭汽水音乐后运行 卸载.bat（或 node tools/uninstall.cjs，或用备份文件覆盖 main.asar）',
    }
    fs.writeFileSync(path.join(PLUGIN_DIR, 'install-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
    console.log('安装完成。重启汽水音乐即可在播放栏右侧 / 歌曲「…」菜单看到「下载音乐」。')

    /* 6. 可选：自动启动汽水音乐 */
    if (process.argv.includes('--launch')) {
      const exe = path.join(path.dirname(resources), 'SodaMusic.exe')
      if (fs.existsSync(exe)) {
        try {
          require('child_process').spawn(exe, [], { detached: true, stdio: 'ignore' }).unref()
          console.log('已启动汽水音乐。')
        } catch (_) {}
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

main()
