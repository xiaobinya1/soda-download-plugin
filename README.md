# 汽水音乐 下载插件（SodaMusic Download Plugin）

给汽水音乐 PC 客户端（v4.0.0）增加「下载歌曲」功能：**自选音质 + 自选格式（M4A / MP3 / FLAC / WAV）**。

## 功能

- 底部播放栏右侧（音量/播放队列那一排）新增一个下载按钮（↓ 图标），点击下载**当前播放歌曲**。
- 歌曲列表每行的「…」更多菜单里新增「下载音乐」菜单项，点击下载该行歌曲。
- 弹窗中可选择：
  - **音质**：无损 / Hi-Res / 全景声 / 极高 / 较高 / 标准（来自汽水返回的全部可用音质，带 kbps 标注）。
  - **格式**：M4A（原样解密，不转码）/ MP3（320 / 256 / 192 / 128 kbps）/ FLAC（无损）/ WAV（PCM 16bit）。
  - 若歌曲只拿到试听片段会提示“当前仅能获取到试听片段”。
- 下载完成后用 `a.download` 触发系统保存对话框，文件名默认 `歌名 - 歌手.扩展名`。
- 全程在渲染进程页面内完成，**不依赖外部服务、不写注册表、不常驻后台进程**。

## 安装

前提：完全退出汽水音乐（包括托盘图标）。

```powershell
node tools/install.cjs
```

- 不传参数时自动搜索本机安装目录（`%LOCALAPPDATA%\Programs\Soda Music\<版本>\resources` 等）
- 其它目录：`node tools/install.cjs --resources "<resources 目录>"`（或把 resources 目录拖到 安装.bat 上）
- 首次安装会备份原版为 `main.asar.qishui-backup`，之后重复安装始终从该备份重新构建（幂等）。
- 安装后重启汽水音乐即可生效。

## 卸载 / 回滚

```powershell
node tools/uninstall.cjs
```

用备份覆盖回 `main.asar` 并删除备份与 `install-manifest.json`，恢复原版客户端（逐字节一致）。
也可以手动把 `main.asar.qishui-backup` 改回 `main.asar`。

## 目录结构

```
soda-download-plugin/
  build.cjs                     # 构建脚本：node build.cjs → 拼接 vendor + core.js 生成 dist
  src/core.js                   # 插件源码
  vendor/lamejs.iife.js         # MP3 编码库（@breezystack/lamejs@1.2.7）
  vendor/libflac.wasm.js        # FLAC 编码库（@audio/encode-flac@1.4.4 内联 wasm）
  dist/soda-download-plugin.js  # 构建产物（注入到 main.asar 的 assets/）
  tools/asar-lib.cjs            # asar 解包/重打包（无外部依赖）
  tools/install.cjs             # 安装器
  tools/uninstall.cjs           # 卸载器
  install-manifest.json         # 安装后生成
```

## 工作原理

1. 修改 `resources/main.asar`：新增 `assets/soda-download-plugin.js`，并在 `main.html` 的 `<script type="module">` 之前插入 `<script src="./assets/soda-download-plugin.js"></script>`（classic script 先于应用 module 执行）。
2. 插件脚本（纯前端 JS，页面内无 Node）：
   - 包装 `window.transportPort.receiveTransport`，通过应用自带的跨进程 transport 调 `request('GetTrackV2'/'GetVideoV2')` 拿到歌曲的 `video_model.video_list`（各音质的 `main_url`、`bitrate`、`encrypt_info.spade_a`）。
   - 用纯 JS 还原 `decodeSpade(spade_a)` 得到 16 字节 AES-128 key（失败时回退调主进程 `utils.decodeSpade`）。
   - `fetch` 音频（带进度）→ WebCrypto 逐 sample AES-128-CTR（CENC）解密，并把 `enca` 还原为 `mp4a` / `fLaC`。
   - 需要其它格式时用 `OfflineAudioContext.decodeAudioData` 解码 PCM，再用内置 `lamejs`（MP3）/ `libflac`（FLAC wasm）/ 自写 WAV 编码器转码。
   - 生成 Blob → `<a download>` 触发系统「另存为」对话框。
3. 依赖库（已内联进产物）：`@breezystack/lamejs@1.2.7`（MP3 编码）、`@audio/encode-flac@1.4.4` 的 libflac wasm（FLAC 编码）。

## 已知限制

- 音质由汽水返回的 `video_list` 决定；无权限的音质服务端仍会返回地址（以试听或加密数据形式），插件只展示接口给出的音质列表。
- 整曲 FLAC/MP3 编码耗时较长（网页单线程）：约 251s 的歌曲 FLAC ≈ 6s、MP3 ≈ 24s，弹窗有进度条。
- 客户端升级后 `main.asar` 会被覆盖，需要重新运行 `node tools/install.cjs`（备份若还在，重装即可）。
