/* ============================================================
 * 汽水音乐 下载插件 (SodaMusic Download Plugin)
 * 仅依赖：lamejs（MP3）、libflac wasm（FLAC）、浏览器 WebCrypto / WebAudio
 * 运行上下文：渲染进程页面（无 Node）
 * ============================================================ */

var SODL_VERSION = '1.0.0'

/* ---------------- 常量 ---------------- */
var SODL_QUALITY_TEXT = {
  medium: '标准',
  higher: '较高',
  highest: '极高',
  lossless: '无损',
  hi_res: 'Hi-Res',
  spatial: '全景声',
  dolby: '杜比全景声',
  unknown: '未知',
}
var SODL_QUALITY_ORDER = ['lossless', 'hi_res', 'spatial', 'highest', 'higher', 'medium']
var SODL_FORMATS = [
  { id: 'm4a', name: 'M4A', desc: '原始音频，不转码' },
  { id: 'mp3', name: 'MP3', desc: '兼容性最好' },
  { id: 'flac', name: 'FLAC', desc: '无损压缩' },
  { id: 'wav', name: 'WAV', desc: '未压缩 PCM' },
]
var SODL_MP3_RATES = [320, 256, 192, 128]

/* ---------------- 小工具 ---------------- */
function sodlSleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms) })
}
function sodlConcat(parts) {
  var n = 0, i
  for (i = 0; i < parts.length; i++) n += parts[i].length
  var out = new Uint8Array(n)
  var off = 0
  for (i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length }
  return out
}
function sodlClamp16(f) {
  var s = f < -1 ? -1 : f > 1 ? 1 : f
  return s < 0 ? Math.round(s * 32768) : Math.round(s * 32767)
}
function sodlSanitizeName(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || '未命名'
}
function sodlFormatSize(n) {
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB'
  return n + ' B'
}

/* ---------------- 与主进程 Service 的 RPC（复用 app 的 transportPort） ---------------- */
var sodlRpcSeq = 0
var sodlRpcPending = new Map()
var sodlRpcHooked = false

function sodlHookTransport() {
  if (sodlRpcHooked) return true
  var tp = window.transportPort
  if (!tp || typeof tp.receiveTransport !== 'function') return false
  var orig = tp.receiveTransport
  tp.receiveTransport = function (appCallback) {
    orig.call(tp, function (data) {
      try { sodlConsumeReturn(data) } catch (_) {}
      return appCallback(data)
    })
  }
  sodlRpcHooked = true
  return true
}

function sodlConsumeReturn(data) {
  if (!data || data.type !== 'method.return') return
  var p = sodlRpcPending.get(data.requestId)
  if (!p) return
  sodlRpcPending.delete(data.requestId)
  var ret = data.return || {}
  if (ret.type === 'error') p.reject(new Error(ret.error || '服务调用失败'))
  else p.resolve(ret.result)
}

function sodlRpc(serviceId, methodName) {
  var args = Array.prototype.slice.call(arguments, 2)
  return new Promise(function (resolve, reject) {
    if (!sodlHookTransport()) { reject(new Error('内部服务通道不可用')); return }
    var requestId = 'soda-dl-' + (++sodlRpcSeq) + '-' + Date.now().toString(36)
    var timer = setTimeout(function () {
      if (sodlRpcPending.delete(requestId)) reject(new Error('服务调用超时：' + serviceId + '.' + methodName))
    }, 30000)
    sodlRpcPending.set(requestId, {
      resolve: function (v) { clearTimeout(timer); resolve(v) },
      reject: function (e) { clearTimeout(timer); reject(e) },
    })
    try {
      window.transportPort.sendTransport(JSON.parse(JSON.stringify({
        type: 'method.invoke',
        fromWorkerId: 'rendererMain',
        toServiceId: serviceId,
        methodName: methodName,
        requestId: requestId,
        arguments: args,
        callbacks: {},
      })))
    } catch (e) {
      sodlRpcPending.delete(requestId)
      clearTimeout(timer)
      reject(e)
    }
  })
}

/* ---------------- PlayAuth(spade_a) → AES-128 密钥 ---------------- */
function sodlBitCount(v) {
  var x = v >>> 0
  x -= (x >>> 1) & 0x55555555
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}
function sodlBase36(v) {
  if (v >= 48 && v <= 57) return v - 48
  if (v >= 97 && v <= 122) return v - 97 + 10
  return 0xff
}
function sodlDecodeSpadePure(playAuth) {
  var raw = atob(String(playAuth).trim())
  var bytes = new Uint8Array(raw.length)
  for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  if (bytes.length < 3) throw new Error('playAuth 长度不足')
  var paddingLength = (bytes[0] ^ bytes[1] ^ bytes[2]) - 48
  if (bytes.length < paddingLength + 2) throw new Error('playAuth 填充无效')
  var inner = bytes.subarray(1, bytes.length - paddingLength)
  var tmp = new Uint8Array(inner.length)
  for (var j = 0; j < inner.length; j++) {
    var prefix = j === 0 ? 0xfa : j === 1 ? 0x55 : inner[j - 2]
    var v = (inner[j] ^ prefix) - sodlBitCount(j) - 21
    tmp[j] = v >= 0 ? v : ((v % 255) + 255) % 255
  }
  var endIndex = 1 + (bytes.length - paddingLength - 2) - sodlBase36(tmp[0])
  if (endIndex <= 1 || endIndex > tmp.length) throw new Error('密钥长度异常')
  var keyStr = new TextDecoder().decode(tmp.subarray(1, endIndex))
  if (!/^[0-9a-fA-F]{32}$/.test(keyStr)) throw new Error('无法解析音频密钥')
  return keyStr.toLowerCase()
}
async function sodlResolveKey(spade) {
  try { return sodlDecodeSpadePure(spade) } catch (_) {}
  var k = await sodlRpc('utils', 'decodeSpade', spade)
  if (typeof k === 'string' && /^[0-9a-fA-F]{32}$/.test(k)) return k.toLowerCase()
  throw new Error('无法解析音频密钥')
}

/* ---------------- MP4 box 解析 + CENC 解密 ---------------- */
async function sodlDecryptM4a(enc, keyHex, onProgress) {
  var dv = new DataView(enc.buffer, enc.byteOffset, enc.byteLength)
  var u32 = function (o) { return dv.getUint32(o) }
  var u64 = function (o) { return Number(dv.getBigUint64(o)) }
  var u16 = function (o) { return dv.getUint16(o) }
  var s32 = function (o) { return dv.getInt32(o) }
  var str4 = function (o) { return String.fromCharCode(enc[o], enc[o + 1], enc[o + 2], enc[o + 3]) }

  function readBoxes(start, end) {
    var boxes = [], p = start
    while (p + 8 <= end) {
      var size = u32(p)
      var type = str4(p + 4)
      var header = 8
      if (size === 1) { size = u64(p + 8); header = 16 }
      else if (size === 0) { size = end - p }
      if (size < 8 || p + size > end) break
      boxes.push({ type: type, start: p, size: size, header: header, dataStart: p + header, dataEnd: p + size })
      p += size
    }
    return boxes
  }
  function find(bs, t) { for (var i = 0; i < bs.length; i++) if (bs[i].type === t) return bs[i]; return null }
  function findAll(bs, t) { var r = []; for (var i = 0; i < bs.length; i++) if (bs[i].type === t) r.push(bs[i]); return r }

  var top = readBoxes(0, enc.length)
  var moov = find(top, 'moov')
  if (!moov) throw new Error('音频文件格式异常：缺少 moov')
  var fragmented = findAll(top, 'moof').length > 0
  var out = enc.slice()

  var kb = new Uint8Array(keyHex.match(/../g).map(function (h) { return parseInt(h, 16) }))
  var ck = await crypto.subtle.importKey('raw', kb, { name: 'AES-CTR' }, false, ['decrypt'])
  var codec = 'mp4a'
  var total = 0, done = 0
  function report() { if (onProgress && total > 0) onProgress(Math.min(1, done / total)) }

  function decryptSample(off, size, iv) {
    var counter = new Uint8Array(16)
    counter.set(iv)
    return crypto.subtle.decrypt({ name: 'AES-CTR', counter: counter, length: 128 }, ck, enc.subarray(off, off + size))
      .then(function (pt) { out.set(new Uint8Array(pt), off) })
  }

  function readIvs(senc) {
    var ivs = []
    var p = senc.dataStart
    var vf = u32(p)
    var flags = vf & 0xffffff
    var sc = u32(p + 4)
    p += 8
    var ivSize = (vf >>> 24) === 1 ? 16 : 8
    for (var i = 0; i < sc; i++) {
      ivs.push(enc.slice(p, p + ivSize))
      p += ivSize
      if (flags & 0x02) { var sub = u16(p); p += 2 + sub * 6 }
    }
    return ivs
  }

  function patchStsd(stsd) {
    var encaIdx = -1, i
    for (i = stsd.dataStart; i + 4 <= stsd.dataEnd; i++) {
      if (enc[i] === 0x65 && enc[i + 1] === 0x6e && enc[i + 2] === 0x63 && enc[i + 3] === 0x61) { encaIdx = i; break }
    }
    if (encaIdx < 0) return
    var hasDfLa = false
    for (i = encaIdx + 8; i + 4 <= stsd.dataEnd; i++) {
      if (enc[i] === 0x64 && enc[i + 1] === 0x66 && enc[i + 2] === 0x4c && enc[i + 3] === 0x61) { hasDfLa = true; break }
    }
    codec = hasDfLa ? 'fLaC' : 'mp4a'
    for (i = 0; i < 4; i++) out[encaIdx + i] = codec.charCodeAt(i)
  }

  function getStbl(trak) {
    var mdia = find(readBoxes(trak.dataStart, trak.dataEnd), 'mdia')
    if (!mdia) return null
    var minf = find(readBoxes(mdia.dataStart, mdia.dataEnd), 'minf')
    if (!minf) return null
    var stbl = find(readBoxes(minf.dataStart, minf.dataEnd), 'stbl')
    if (!stbl) return null
    return readBoxes(stbl.dataStart, stbl.dataEnd)
  }

  var traks = findAll(readBoxes(moov.dataStart, moov.dataEnd), 'trak')

  if (!fragmented) {
    var sb = null, senc = null, k
    for (k = 0; k < traks.length; k++) {
      var r = getStbl(traks[k])
      if (r && find(r, 'senc')) { sb = r; senc = find(r, 'senc'); break }
    }
    if (!sb) throw new Error('音频文件未包含加密样本信息')
    var stsz = find(sb, 'stsz'), stco = find(sb, 'stco'), stsc = find(sb, 'stsc'), stsd = find(sb, 'stsd')
    if (!stsz || !stco || !stsc) throw new Error('音频文件缺少样本表')

    var sampleCount = u32(stsz.dataStart + 8)
    var sizes = new Array(sampleCount)
    for (var i = 0, p = stsz.dataStart + 12; i < sampleCount; i++, p += 4) sizes[i] = u32(p)

    var chunkCount = u32(stco.dataStart + 4)
    var chunkOffsets = new Array(chunkCount)
    for (var j = 0, q = stco.dataStart + 8; j < chunkCount; j++, q += 4) chunkOffsets[j] = u32(q)

    var stscCount = u32(stsc.dataStart + 4)
    var stscEntries = []
    for (var m = 0, w = stsc.dataStart + 8; m < stscCount; m++, w += 12) stscEntries.push({ first: u32(w), spc: u32(w + 4) })

    function spcFor(c) {
      var spc = stscEntries.length ? stscEntries[0].spc : 0
      for (var t = 0; t < stscEntries.length; t++) if (c >= stscEntries[t].first) spc = stscEntries[t].spc
      return spc
    }

    var samples = []
    var si = 0
    for (var c = 0; c < chunkOffsets.length; c++) {
      var spc = spcFor(c + 1)
      var off = chunkOffsets[c]
      for (var s = 0; s < spc && si < sampleCount; s++) {
        samples.push({ off: off, size: sizes[si] })
        off += sizes[si]
        si++
      }
    }
    if (si !== sampleCount) throw new Error('音频样本数量不匹配')

    var ivs = readIvs(senc)
    if (ivs.length < samples.length) throw new Error('音频 IV 数量不匹配')

    total = 0
    for (var a = 0; a < samples.length; a++) total += samples[a].size
    for (var b = 0; b < samples.length; b++) {
      await decryptSample(samples[b].off, samples[b].size, ivs[b])
      done += samples[b].size
      if ((b & 31) === 0) { report(); await sodlSleep(0) }
    }
    // 取带 enca 的 stsd 打补丁
    for (var z = 0; z < traks.length; z++) {
      var sb2 = getStbl(traks[z])
      if (!sb2) continue
      var stsd2 = find(sb2, 'stsd')
      if (stsd2) { patchStsd(stsd2); if (sb2 === sb) break }
    }
    if (stsd) patchStsd(stsd)
  } else {
    /* 分片（moof/mdat）—— 尽力支持 */
    for (var bi = 0; bi < top.length; bi++) {
      var bx = top[bi]
      if (bx.type !== 'moof') continue
      var mdatRegions = []
      for (var bj = bi + 1; bj < top.length; bj++) {
        if (top[bj].type === 'moof') break
        if (top[bj].type === 'mdat') mdatRegions.push(top[bj])
      }
      var traf = find(readBoxes(bx.dataStart, bx.dataEnd), 'traf')
      if (!traf) continue
      var tb = readBoxes(traf.dataStart, traf.dataEnd)
      var tfhd = find(tb, 'tfhd'), trun = find(tb, 'trun'), sencF = find(tb, 'senc')
      if (!tfhd || !trun) throw new Error('分片音频缺少 tfhd/trun')
      var tp = tfhd.dataStart
      var tfFlags = u32(tp) & 0xffffff
      tp += 8
      var base
      if (tfFlags & 0x1) { base = u64(tp); tp += 8 }
      else if (tfFlags & 0x10) { base = u64(tp); tp += 8 }
      else if (tfFlags & 0x20) base = bx.dataEnd
      else base = bx.dataEnd

      var tq = trun.dataStart
      var trFlags = u32(tq) & 0xffffff
      var fCount = u32(tq + 4)
      tq += 8
      var dataOffset = 0
      if (trFlags & 0x1) { dataOffset = s32(tq); tq += 4 }
      var fOff = base + dataOffset
      var fSizes = []
      for (var fi = 0; fi < fCount; fi++) {
        if (trFlags & 0x100) { fSizes.push(u32(tq)); tq += 4 } else fSizes.push(0)
        if (trFlags & 0x200) tq += 4
        if (trFlags & 0x800) tq += 4
        if (trFlags & 0x1000) tq += 4
      }
      var fIvs = sencF ? readIvs(sencF) : []
      var mdat = mdatRegions.length ? mdatRegions[0] : null
      var dataStart = mdat ? mdat.dataStart : 0
      if (fOff < dataStart) fOff = dataStart
      for (var fs = 0; fs < fCount; fs++) {
        var sizeF = fSizes[fs]
        if (!fIvs[fs]) throw new Error('分片音频缺少 IV')
        if (fOff + sizeF <= enc.length) { await decryptSample(fOff, sizeF, fIvs[fs]); done += sizeF }
        fOff += sizeF
      }
    }
    total = enc.length
    for (var t2 = 0; t2 < traks.length; t2++) {
      var sb3 = getStbl(traks[t2])
      if (!sb3) continue
      var stsd3 = find(sb3, 'stsd')
      if (stsd3) patchStsd(stsd3)
    }
  }

  report()
  return { data: out, codec: codec }
}

/* ---------------- 采样率 / 解码 / 编码 ---------------- */
function sodlReadSampleRate(mp4) {
  var dv = new DataView(mp4.buffer, mp4.byteOffset, mp4.byteLength)
  var p = -1
  for (var i = 0; i + 4 <= mp4.length; i++) {
    if (mp4[i] === 0x73 && mp4[i + 1] === 0x74 && mp4[i + 2] === 0x73 && mp4[i + 3] === 0x64) { p = i; break }
  }
  if (p < 0) return 0
  var entryStart = p + 12
  if (entryStart + 36 > mp4.length) return 0
  var sr = dv.getUint32(entryStart + 32) >>> 16
  return sr > 0 && sr < 400000 ? sr : 0
}

async function sodlDecodeAudio(data) {
  var OC = window.OfflineAudioContext || window.webkitOfflineAudioContext
  var sr = sodlReadSampleRate(data) || 44100
  var ctx = new OC(2, 1, sr)
  var ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.length)
  return await ctx.decodeAudioData(ab)
}

function sodlEncodeWav(audio) {
  var chs = Math.min(2, audio.numberOfChannels)
  var len = audio.length
  var sr = audio.sampleRate
  var out = new Uint8Array(44 + len * chs * 2)
  var dv = new DataView(out.buffer)
  function wstr(o, s) { for (var i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i) }
  wstr(0, 'RIFF')
  dv.setUint32(4, 36 + len * chs * 2, true)
  wstr(8, 'WAVE')
  wstr(12, 'fmt ')
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true)
  dv.setUint16(22, chs, true)
  dv.setUint32(24, sr, true)
  dv.setUint32(28, sr * chs * 2, true)
  dv.setUint16(32, chs * 2, true)
  dv.setUint16(34, 16, true)
  wstr(36, 'data')
  dv.setUint32(40, len * chs * 2, true)
  var chans = []
  for (var c = 0; c < chs; c++) chans.push(audio.getChannelData(c))
  var off = 44
  for (var i = 0; i < len; i++) {
    for (var k = 0; k < chs; k++) {
      dv.setInt16(off, sodlClamp16(chans[k][i]), true)
      off += 2
    }
  }
  return out
}

async function sodlEncodeMp3(audio, kbps, onProgress) {
  var chs = Math.min(2, audio.numberOfChannels)
  var sr = audio.sampleRate
  var enc = new lamejs.Mp3Encoder(chs, sr, kbps)
  var left = audio.getChannelData(0)
  var right = chs > 1 ? audio.getChannelData(1) : null
  var block = 1152
  var parts = []
  var total = audio.length
  var pos = 0
  var l16 = new Int16Array(block)
  var r16 = chs > 1 ? new Int16Array(block) : null
  var iter = 0
  while (pos < total) {
    var n = Math.min(block, total - pos)
    var i
    for (i = 0; i < n; i++) l16[i] = sodlClamp16(left[pos + i])
    if (r16) for (i = 0; i < n; i++) r16[i] = sodlClamp16(right[pos + i])
    var buf = chs > 1
      ? enc.encodeBuffer(l16.subarray(0, n), r16.subarray(0, n))
      : enc.encodeBuffer(l16.subarray(0, n))
    if (buf.length) parts.push(new Uint8Array(buf))
    pos += n
    iter++
    if ((iter & 63) === 0) {
      if (onProgress) onProgress(pos / total)
      await sodlSleep(0)
    }
  }
  var tail = enc.flush()
  if (tail.length) parts.push(new Uint8Array(tail))
  if (onProgress) onProgress(1)
  return sodlConcat(parts)
}

var sodlFlacInstance = null
async function sodlGetFlac() {
  if (sodlFlacInstance) return sodlFlacInstance
  var F = FlacModule
  if (!F) throw new Error('FLAC 编码器未加载')
  if (!F.isReady()) await new Promise(function (res) { F.on('ready', res) })
  sodlFlacInstance = F
  return F
}

async function sodlEncodeFlac(audio, onProgress) {
  var F = await sodlGetFlac()
  var chs = Math.min(2, audio.numberOfChannels)
  var sr = audio.sampleRate
  var total = audio.length
  var bitDepth = 16
  var maxV = 32767, minV = -32768
  var enc = F.create_libflac_encoder(sr, chs, bitDepth, 5, total, false, 0)
  if (!enc) throw new Error('FLAC 编码器初始化失败')
  var chunks = []
  var infoObj = null
  var status = F.init_encoder_stream(enc, function (data) { chunks.push(new Uint8Array(data)) }, function (si) { infoObj = si })
  if (status !== 0) throw new Error('FLAC 编码器初始化失败 (' + status + ')')
  var chans = []
  for (var c = 0; c < chs; c++) chans.push(audio.getChannelData(c))
  var block = 32768
  var inter = new Int32Array(block * chs)
  var pos = 0
  while (pos < total) {
    var n = Math.min(block, total - pos)
    for (var cc = 0; cc < chs; cc++) {
      var x = chans[cc]
      for (var ii = 0, oo = cc; ii < n; ii++, oo += chs) {
        var s = Math.floor(x[pos + ii] * (maxV + 1) + 0.5)
        inter[oo] = s < minV ? minV : s > maxV ? maxV : s
      }
    }
    if (!F.FLAC__stream_encoder_process_interleaved(enc, inter, n)) {
      F.FLAC__stream_encoder_delete(enc)
      throw new Error('FLAC 编码失败')
    }
    pos += n
    if (onProgress) onProgress(pos / total)
    await sodlSleep(0)
  }
  F.FLAC__stream_encoder_finish(enc)
  F.FLAC__stream_encoder_delete(enc)
  var out = sodlConcat(chunks)
  if (infoObj && infoObj.md5sum && out.length >= 42) {
    try {
      var h = out.slice(0, 42)
      var dv = new DataView(h.buffer, 8)
      dv.setUint16(0, infoObj.min_blocksize)
      dv.setUint16(2, infoObj.max_blocksize)
      dv.setUint16(4, infoObj.min_framesize >>> 8)
      dv.setUint8(6, infoObj.min_framesize & 0xff)
      dv.setUint16(7, infoObj.max_framesize >>> 8)
      dv.setUint8(9, infoObj.max_framesize & 0xff)
      dv.setUint8(13, (dv.getUint8(13) & 0xf0) | (Math.floor(total / 0x100000000) & 0x0f))
      dv.setUint32(14, total >>> 0)
      for (var mi = 0; mi < 16; mi++) dv.setUint8(18 + mi, parseInt(infoObj.md5sum.slice(2 * mi, 2 * mi + 2), 16) || 0)
      out.set(h, 0)
    } catch (_) {}
  }
  return out
}

/* ---------------- 下载（fetch + 进度） ---------------- */
async function sodlFetchWithProgress(url, onProgress) {
  var resp = await fetch(url)
  if (!resp.ok) throw new Error('音频下载失败 (HTTP ' + resp.status + ')')
  var cl = Number(resp.headers.get('content-length')) || 0
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    return new Uint8Array(await resp.arrayBuffer())
  }
  var reader = resp.body.getReader()
  var parts = []
  var received = 0
  for (;;) {
    var r = await reader.read()
    if (r.done) break
    parts.push(r.value)
    received += r.value.length
    if (onProgress) onProgress(cl ? Math.min(1, received / cl) : 0.5)
  }
  return sodlConcat(parts)
}

/* ---------------- 获取歌曲媒体信息 ---------------- */
async function sodlGetMediaInfo(playable) {
  var et = {}
  try {
    var qs = await sodlRpc('sharedState', 'get', 'queue')
    et = (qs && qs.queue && qs.queue.etParams) || {}
  } catch (_) {}

  var mediaType = playable.media_type || 'track'
  var resp
  if (mediaType === 'video') {
    resp = await sodlRpc('request', 'request', 'GetVideoV2', {
      video_id: playable.id,
      type: mediaType,
      queue_type: et.queue_type || '',
      scene_name: et.scene_name,
    })
    var infos = (resp && resp.player_infos) || []
    var info = infos.find(function (x) { return x.video_model_type === 1 }) || infos[0]
    if (!info) throw new Error('未获取到视频播放信息')
    return await sodlParsePlayerInfo(info, resp.track)
  }

  resp = await sodlRpc('request', 'request', 'GetTrackV2', {
    media_type: mediaType,
    track_id: playable.id,
    queue_type: et.queue_type || '',
    scene_name: et.scene_name,
  })
  if (resp && resp.status_code === 1000005) {
    var msg = (resp.status_info && resp.status_info.status_msg) || '该歌曲当前不可播放'
    throw new Error(msg)
  }
  if (!resp || !resp.track_player) throw new Error('未获取到歌曲播放信息')
  return await sodlParsePlayerInfo(resp.track_player, resp.track)
}

async function sodlParsePlayerInfo(tp, track) {
  var videoModel = null
  if (tp.video_model) {
    try { videoModel = JSON.parse(tp.video_model) } catch (e) { throw new Error('播放信息解析失败') }
  } else if (tp.url_player_info) {
    var r = await sodlRpc('request', 'requestHttp', { method: 'GET', url: tp.url_player_info, responseType: 'json' })
    var list = r && r.data && r.data.Result && r.data.Result.Data && r.data.Result.Data.PlayInfoList
    if (Array.isArray(list) && list.length) {
      videoModel = {
        video_list: list.filter(function (it) { return it && it.MainPlayUrl }).map(function (it) {
          return {
            main_url: it.MainPlayUrl,
            backup_url: it.BackupPlayUrl,
            video_meta: { quality: it.Quality || 'unknown', bitrate: it.Bitrate || 0 },
            encrypt_info: it.PlayAuth ? { spade_a: it.PlayAuth } : undefined,
          }
        }),
      }
    }
  }
  if (!videoModel || !Array.isArray(videoModel.video_list) || !videoModel.video_list.length) {
    throw new Error('没有可用的播放地址')
  }
  return { videoList: videoModel.video_list, isPreview: tp.video_model_type === 2, track: track || null }
}

/* ---------------- Playable 归一化 ---------------- */
function sodlIsPlayableLike(x) {
  return !!x && typeof x === 'object' && x.id != null && String(x.id).length > 1 &&
    (typeof x.name === 'string' || x.media_type || x.artists || x.key)
}
function sodlNormalizePlayable(p) {
  if (!p || typeof p !== 'object') return null
  var t = (p.track && typeof p.track === 'object') ? p.track : p
  var id = String(t.id != null ? t.id : (p.id != null ? p.id : ''))
  if (!id) return null
  var artistsRaw = t.artists || p.artists || []
  var artists = []
  for (var i = 0; i < artistsRaw.length; i++) {
    var a = artistsRaw[i]
    if (typeof a === 'string') artists.push(a)
    else if (a && (a.name || a.artist_name)) artists.push(a.name || a.artist_name)
  }
  return {
    id: id,
    media_type: t.media_type || p.media_type || 'track',
    name: String(t.name || p.name || '未知歌曲'),
    artistsText: artists.length ? artists.join(' / ') : '未知歌手',
    album: (t.album && t.album.name) || (p.album && p.album.name) || '',
  }
}

/* ---------------- 从 Vue vnode 树提取 playable ---------------- */
function sodlUnwrapPlayable(x, depth) {
  if (!x || typeof x !== 'object' || (depth || 0) > 2) return null
  if (sodlIsPlayableLike(x)) return x
  var keys = ['playable', 'currentPlayable', 'track', 'song', 'item', 'data', 'media', 'entity', 'resource', 'currentTrack']
  for (var i = 0; i < keys.length; i++) {
    try {
      var r = sodlUnwrapPlayable(x[keys[i]], (depth || 0) + 1)
      if (r) return r
    } catch (_) {}
  }
  return null
}
function sodlPlayableFromInstance(inst) {
  if (!inst) return null
  var props = inst.props
  if (props) {
    var cands = [props.playable, props.currentPlayable, props.item, props.track, props.data]
    for (var i = 0; i < cands.length; i++) {
      var p = sodlUnwrapPlayable(cands[i], 0)
      if (p) return p
    }
  }
  var ss = inst.setupState
  if (ss) {
    try {
      var c2 = [ss.playable, ss.currentPlayable, ss.currentTrack]
      for (var j = 0; j < c2.length; j++) {
        var p2 = sodlUnwrapPlayable(c2[j], 0)
        if (p2) return p2
      }
    } catch (_) {}
  }
  return null
}
function sodlFindPlayableForElement(target) {
  if (!target) return null
  var appEl = document.querySelector('#app')
  var root = appEl && appEl._vnode
  if (!root) return null
  var map = new Map()
  var seen = new Set()
  var stack = [root]
  while (stack.length) {
    var v = stack.pop()
    if (!v || typeof v !== 'object' || seen.has(v)) continue
    seen.add(v)
    if (v.component) {
      var p = sodlPlayableFromInstance(v.component)
      if (p && v.el && v.el.nodeType === 1) map.set(v.el, p)
      if (v.component.subTree) stack.push(v.component.subTree)
    }
    if (Array.isArray(v.children)) {
      for (var i = 0; i < v.children.length; i++) {
        var c = v.children[i]
        if (c && typeof c === 'object') stack.push(c)
      }
    }
    if (Array.isArray(v.dynamicChildren)) {
      for (var j = 0; j < v.dynamicChildren.length; j++) {
        var d = v.dynamicChildren[j]
        if (d && typeof d === 'object') stack.push(d)
      }
    }
  }
  var cur = target
  while (cur && cur.nodeType === 1) {
    var hit = map.get(cur)
    if (hit) return hit
    cur = cur.parentElement
  }
  return null
}

/* ---------------- 样式注入 ---------------- */
var SODL_CSS = [
  '.sodl-mask{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center}',
  '.sodl-dialog{width:470px;max-width:calc(100vw - 48px);max-height:calc(100vh - 48px);overflow:auto;background:#262626;color:#f0f0f0;border-radius:14px;box-shadow:0 20px 70px rgba(0,0,0,.6);padding:18px 22px 16px;box-sizing:border-box;font-size:14px;line-height:1.5;user-select:none;text-align:left}',
  '.sodl-dialog *{box-sizing:border-box}',
  '.sodl-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}',
  '.sodl-title{font-size:16px;font-weight:600;color:#fff}',
  '.sodl-close{width:28px;height:28px;border-radius:6px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:rgba(255,255,255,.65);font-size:14px}',
  '.sodl-close:hover{background:rgba(255,255,255,.08);color:#fff}',
  '.sodl-song{margin-bottom:14px}',
  '.sodl-song-name{font-size:15px;font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.sodl-song-artist{font-size:13px;color:rgba(255,255,255,.55);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}',
  '.sodl-sec{margin-bottom:12px}',
  '.sodl-sec-title{font-size:12px;color:rgba(255,255,255,.5);margin-bottom:6px}',
  '.sodl-chips{display:flex;flex-wrap:wrap;gap:8px}',
  '.sodl-chip{display:flex;flex-direction:column;align-items:flex-start;gap:1px;padding:7px 12px;border-radius:8px;background:rgba(255,255,255,.06);border:1px solid transparent;cursor:pointer;font-size:13px;color:#e6e6e6;white-space:nowrap;transition:background .15s,border-color .15s}',
  '.sodl-chip:hover{background:rgba(255,255,255,.1)}',
  '.sodl-chip.is-active{background:rgba(255,255,255,.12);border-color:#1ed760;color:#fff}',
  '.sodl-chip-sub{font-size:11px;color:rgba(255,255,255,.45)}',
  '.sodl-dim{opacity:.45;cursor:not-allowed}',
  '.sodl-mp3-sec{display:none}',
  '.sodl-progress{margin-top:16px;margin-bottom:12px}',
  '.sodl-bar{height:5px;border-radius:3px;background:rgba(255,255,255,.1);overflow:hidden}',
  '.sodl-bar-in{height:100%;width:0;background:#1ed760;border-radius:3px;transition:width .15s linear}',
  '.sodl-status{margin-top:8px;font-size:12px;color:rgba(255,255,255,.65);min-height:18px;word-break:break-all}',
  '.sodl-foot{display:flex;justify-content:flex-end;gap:10px;margin-top:6px}',
  '.sodl-btn{padding:8px 18px;border-radius:8px;background:rgba(255,255,255,.1);color:#fff;font-size:13px;cursor:pointer;transition:background .15s}',
  '.sodl-btn:hover{background:rgba(255,255,255,.16)}',
  '.sodl-btn-primary{background:#1ed760;color:#000;font-weight:600}',
  '.sodl-btn-primary:hover{background:#24e26a}',
  '.sodl-btn.is-disabled{opacity:.45;cursor:not-allowed;pointer-events:none}',
  '.sodl-toast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:2147483001;background:rgba(30,30,30,.95);color:#fff;font-size:13px;padding:8px 16px;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.4)}',
  '.soda-dl-bottom-btn{width:32px;height:32px;border-radius:8px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:rgba(255,255,255,.6);flex-shrink:0}',
  '.soda-dl-bottom-btn:hover{color:rgba(255,255,255,.9)}',
  '.soda-dl-menu-item{display:flex;align-items:center;gap:8px}',
].join('\n')

function sodlEnsureStyle() {
  if (document.getElementById('soda-dl-plugin-style')) return
  var host = document.head || document.documentElement
  if (!host) return
  var s = document.createElement('style')
  s.id = 'soda-dl-plugin-style'
  s.textContent = SODL_CSS
  host.appendChild(s)
}

function sodlToast(msg) {
  try {
    sodlEnsureStyle()
    var t = document.createElement('div')
    t.className = 'sodl-toast'
    t.textContent = msg
    document.body.appendChild(t)
    setTimeout(function () { t.remove() }, 3000)
  } catch (_) {}
}

/* ---------------- 下载弹窗 ---------------- */
var sodlCurrentDialog = null

function sodlOpenDialog(rawPlayable) {
  var p = sodlNormalizePlayable(rawPlayable)
  if (!p || !p.id) { sodlToast('无法识别歌曲信息'); return }

  if (sodlCurrentDialog) { try { sodlCurrentDialog.destroy() } catch (_) {} }
  sodlEnsureStyle()

  var state = {
    playable: p,
    items: [],
    quality: null,
    format: 'mp3',
    mp3Kbps: 320,
    isPreview: false,
    ready: false,
    busy: false,
  }

  var mask = document.createElement('div')
  mask.className = 'sodl-mask'
  var dlg = document.createElement('div')
  dlg.className = 'sodl-dialog'
  dlg.innerHTML =
    '<div class="sodl-head"><div class="sodl-title">下载音乐</div><div class="sodl-close" title="关闭">✕</div></div>' +
    '<div class="sodl-song"><div class="sodl-song-name"></div><div class="sodl-song-artist"></div></div>' +
    '<div class="sodl-sec"><div class="sodl-sec-title">音质</div><div class="sodl-quality sodl-chips"></div></div>' +
    '<div class="sodl-sec"><div class="sodl-sec-title">格式</div><div class="sodl-format sodl-chips"></div></div>' +
    '<div class="sodl-sec sodl-mp3-sec"><div class="sodl-sec-title">MP3 码率</div><div class="sodl-mp3 sodl-chips"></div></div>' +
    '<div class="sodl-progress"><div class="sodl-bar"><div class="sodl-bar-in"></div></div><div class="sodl-status">正在准备…</div></div>' +
    '<div class="sodl-foot"><div class="sodl-btn sodl-btn-cancel">关闭</div><div class="sodl-btn sodl-btn-primary is-disabled">开始下载</div></div>'
  mask.appendChild(dlg)

  var $name = dlg.querySelector('.sodl-song-name')
  var $artist = dlg.querySelector('.sodl-song-artist')
  var $quality = dlg.querySelector('.sodl-quality')
  var $format = dlg.querySelector('.sodl-format')
  var $mp3sec = dlg.querySelector('.sodl-mp3-sec')
  var $mp3 = dlg.querySelector('.sodl-mp3')
  var $barIn = dlg.querySelector('.sodl-bar-in')
  var $status = dlg.querySelector('.sodl-status')
  var $start = dlg.querySelector('.sodl-btn-primary')
  var $close2 = dlg.querySelector('.sodl-btn-cancel')
  var $close = dlg.querySelector('.sodl-close')

  $name.textContent = p.name
  $artist.textContent = p.artistsText + (p.album ? ' · ' + p.album : '')

  function setStatus(text, frac) {
    if (text != null) $status.textContent = text
    if (typeof frac === 'number') $barIn.style.width = Math.max(0, Math.min(1, frac)) * 100 + '%'
  }
  function setBusy(b) {
    state.busy = b
    $start.classList.toggle('is-disabled', b || !state.ready)
    $close.classList.toggle('sodl-dim', b)
  }

  function renderQualities() {
    $quality.innerHTML = ''
    if (!state.items.length) {
      var ph = document.createElement('div')
      ph.style.cssText = 'font-size:12px;color:rgba(255,255,255,.45)'
      ph.textContent = state.ready ? '无可用音质' : '加载中…'
      $quality.appendChild(ph)
      return
    }
    state.items.forEach(function (it) {
      var chip = document.createElement('div')
      chip.className = 'sodl-chip' + (state.quality === it.key ? ' is-active' : '')
      var a = document.createElement('span')
      a.textContent = it.label
      chip.appendChild(a)
      if (it.sub) {
        var b = document.createElement('span')
        b.className = 'sodl-chip-sub'
        b.textContent = it.sub
        chip.appendChild(b)
      }
      chip.addEventListener('click', function () {
        if (state.busy) return
        state.quality = it.key
        renderQualities()
      })
      $quality.appendChild(chip)
    })
  }
  function renderFormats() {
    $format.innerHTML = ''
    SODL_FORMATS.forEach(function (f) {
      var chip = document.createElement('div')
      chip.className = 'sodl-chip' + (state.format === f.id ? ' is-active' : '')
      var a = document.createElement('span')
      a.textContent = f.name
      chip.appendChild(a)
      var b = document.createElement('span')
      b.className = 'sodl-chip-sub'
      b.textContent = f.desc
      chip.appendChild(b)
      chip.addEventListener('click', function () {
        if (state.busy) return
        state.format = f.id
        renderFormats()
        $mp3sec.style.display = state.format === 'mp3' ? 'block' : 'none'
      })
      $format.appendChild(chip)
    })
    $mp3sec.style.display = state.format === 'mp3' ? 'block' : 'none'
    renderMp3()
  }
  function renderMp3() {
    $mp3.innerHTML = ''
    SODL_MP3_RATES.forEach(function (r) {
      var chip = document.createElement('div')
      chip.className = 'sodl-chip' + (state.mp3Kbps === r ? ' is-active' : '')
      var a = document.createElement('span')
      a.textContent = r + ' kbps'
      chip.appendChild(a)
      chip.addEventListener('click', function () {
        if (state.busy) return
        state.mp3Kbps = r
        renderMp3()
      })
      $mp3.appendChild(chip)
    })
  }

  function destroy() {
    mask.remove()
    if (sodlCurrentDialog === obj) sodlCurrentDialog = null
  }
  var obj = { destroy: destroy, state: state }

  $close.addEventListener('click', function () { if (!state.busy) destroy() })
  $close2.addEventListener('click', function () { if (!state.busy) destroy() })
  mask.addEventListener('click', function (e) { if (e.target === mask && !state.busy) destroy() })
  $start.addEventListener('click', function () {
    if (state.busy || !state.ready) return
    sodlStartDownload(state, setStatus, setBusy)
  })

  document.body.appendChild(mask)
  sodlCurrentDialog = obj
  renderQualities()
  renderFormats()

  /* 加载音质列表 */
  ;(async function () {
    try {
      var info = await sodlGetMediaInfo(p)
      var list = buildQualityItems(info.videoList)
      if (!list.length) throw new Error('没有可用的音质')
      state.items = list
      state.quality = list[0].key
      state.isPreview = !!info.isPreview
      state.ready = true
      renderQualities()
      setBusy(false)
      if (state.isPreview) setStatus('提示：当前仅能获取到试听片段', 0)
      else setStatus('请选择音质与格式，然后点击「开始下载」', 0)
    } catch (e) {
      state.ready = false
      renderQualities()
      setStatus('获取音质信息失败：' + (e && e.message ? e.message : e), 0)
    }
  })()
}

function buildQualityItems(videoList) {
  var seen = {}
  var items = []
  for (var i = 0; i < videoList.length; i++) {
    var v = videoList[i]
    if (!v || !v.main_url) continue
    var meta = v.video_meta || {}
    var q = meta.quality || 'unknown'
    if (seen[q]) continue
    seen[q] = true
    var label = SODL_QUALITY_TEXT[q] || String(q).toUpperCase()
    var bps = Number(meta.bitrate) || 0
    var sub = bps > 0 ? Math.round(bps / 1000) + ' kbps' : ''
    if (q === 'lossless') sub = (sub ? sub + ' · ' : '') + 'FLAC'
    items.push({
      key: q,
      label: label,
      sub: sub,
      url: v.main_url,
      backupUrl: v.backup_url || '',
      spade: (v.encrypt_info && (v.encrypt_info.spade_a || v.encrypt_info.play_auth)) || '',
      bitrate: bps,
    })
  }
  items.sort(function (a, b) {
    var ia = SODL_QUALITY_ORDER.indexOf(a.key)
    var ib = SODL_QUALITY_ORDER.indexOf(b.key)
    if (ia < 0) ia = 99
    if (ib < 0) ib = 99
    if (ia !== ib) return ia - ib
    return b.bitrate - a.bitrate
  })
  return items
}

/* ---------------- 下载主流程 ---------------- */
async function sodlStartDownload(state, setStatus, setBusy) {
  var item = null
  for (var i = 0; i < state.items.length; i++) if (state.items[i].key === state.quality) item = state.items[i]
  if (!item) { setStatus('请选择音质', 0); return }

  setBusy(true)
  var p = state.playable
  try {
    /* 1. 密钥 */
    var key = null
    if (item.spade) {
      setStatus('解析音频密钥…', 0.02)
      key = await sodlResolveKey(item.spade)
    }

    /* 2. 下载加密音频（失败时尝试备用地址） */
    setStatus('下载音频数据…', 0.05)
    var enc = null
    var lastErr = null
    var urls = [item.url]
    if (item.backupUrl) urls.push(item.backupUrl)
    for (var u = 0; u < urls.length && !enc; u++) {
      try {
        enc = await sodlFetchWithProgress(urls[u], function (f) {
          setStatus('下载音频数据… ' + Math.round(f * 100) + '%', 0.05 + f * 0.45)
        })
      } catch (e) { lastErr = e }
    }
    if (!enc) throw lastErr || new Error('音频下载失败')

    /* 3. 解密 */
    var plain = enc
    var codec = 'mp4a'
    if (key) {
      setStatus('解密音频数据…', 0.52)
      var dec = await sodlDecryptM4a(enc, key, function (f) {
        setStatus('解密音频数据… ' + Math.round(f * 100) + '%', 0.52 + f * 0.08)
      })
      plain = dec.data
      codec = dec.codec
    }

    /* 4. 输出格式 */
    var fmt = state.format
    var outBytes
    var ext
    var mime
    if (fmt === 'm4a') {
      outBytes = plain
      ext = 'm4a'
      mime = 'audio/mp4'
      if (codec === 'fLaC') setStatus('已完成（FLAC-in-MP4 封装）', 0.98)
    } else {
      setStatus('解码音频…', 0.62)
      var audio = await sodlDecodeAudio(plain)
      await sodlSleep(0)
      if (fmt === 'wav') {
        setStatus('生成 WAV…', 0.75)
        await sodlSleep(0)
        outBytes = sodlEncodeWav(audio)
        ext = 'wav'
        mime = 'audio/wav'
      } else if (fmt === 'mp3') {
        var kbps = state.mp3Kbps || 320
        outBytes = await sodlEncodeMp3(audio, kbps, function (f) {
          setStatus('编码 MP3 (' + kbps + ' kbps)… ' + Math.min(100, Math.round(f * 100)) + '%', 0.65 + f * 0.31)
        })
        ext = 'mp3'
        mime = 'audio/mpeg'
      } else {
        outBytes = await sodlEncodeFlac(audio, function (f) {
          setStatus('编码 FLAC… ' + Math.min(100, Math.round(f * 100)) + '%', 0.65 + f * 0.31)
        })
        ext = 'flac'
        mime = 'audio/flac'
      }
    }

    /* 5. 保存 */
    var fname = sodlSanitizeName(p.name) + ' - ' + sodlSanitizeName(p.artistsText) + '.' + ext
    var blob = new Blob([outBytes], { type: mime })
    setStatus('已生成：' + fname + '（' + sodlFormatSize(outBytes.length) + '），请在弹出的窗口中保存…', 1)
    sodlSaveBlob(blob, fname)
    setBusy(false)
    if (sodlCurrentDialog) sodlToast('下载完成：' + fname)
  } catch (e) {
    setBusy(false)
    setStatus('下载失败：' + (e && e.message ? e.message : e), null)
  }
}

function sodlSaveBlob(blob, filename) {
  var url = URL.createObjectURL(blob)
  var a = document.createElement('a')
  a.href = url
  a.download = filename
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  setTimeout(function () { try { a.remove() } catch (_) {} }, 1000)
  setTimeout(function () { try { URL.revokeObjectURL(url) } catch (_) {} }, 120000)
}

/* ---------------- 底部播放栏按钮 ---------------- */
function sodlEnsureBottomButton() {
  var right = document.querySelector('.bottom-player .controls.actions.actions-right')
  if (!right) return
  if (right.querySelector('.soda-dl-bottom-btn')) return
  var btn = document.createElement('div')
  btn.className = 'soda-dl-bottom-btn'
  btn.title = '下载音乐'
  btn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/></svg>'
  btn.addEventListener('click', function (e) {
    e.stopPropagation()
    sodlOpenDialogForCurrent()
  })
  right.insertBefore(btn, right.firstChild)
}

async function sodlOpenDialogForCurrent() {
  try {
    var results = await Promise.all([
      sodlRpc('sharedState', 'get', 'player').catch(function () { return null }),
      sodlRpc('sharedState', 'get', 'queue').catch(function () { return null }),
    ])
    var player = results[0]
    var qs = results[1]
    var id = player && player.mediaId
    var p = null
    if (id && qs && qs.queue && qs.queue.playables && qs.queue.playables.byKey) {
      var entry = qs.queue.playables.byKey['track-' + id] || qs.queue.playables.byKey['video-' + id]
      if (entry) p = entry.track || entry
    }
    if (!p) {
      var bp = document.querySelector('.bottom-player')
      if (bp) p = sodlFindPlayableForElement(bp)
    }
    if (!p) { sodlToast('未找到当前播放的歌曲'); return }
    sodlOpenDialog(p)
  } catch (e) {
    sodlToast('打开下载失败：' + (e && e.message ? e.message : e))
  }
}

/* ---------------- 歌曲行「…」菜单注入 ---------------- */
var sodlLastRowPlayable = null
var sodlLastRowTime = 0

function sodlSyncMenu() {
  if (!sodlLastRowPlayable || Date.now() - sodlLastRowTime > 5000) return
  var menus = document.querySelectorAll('.popper-container .menu')
  for (var i = 0; i < menus.length; i++) {
    var menu = menus[i]
    if (menu.querySelector('.soda-dl-menu-item')) continue
    var txt = menu.textContent || ''
    if (!/下一首播放|复制曲名|查看专辑/.test(txt)) continue
    ;(function (m, p) {
      var item = document.createElement('div')
      item.className = 'menu-item soda-dl-menu-item'
      var sib = m.querySelector('.menu-item')
      if (sib) {
        var attrs = sib.getAttributeNames()
        for (var k = 0; k < attrs.length; k++) {
          if (attrs[k].indexOf('data-v-') === 0) item.setAttribute(attrs[k], sib.getAttribute(attrs[k]) || '')
        }
      }
      item.textContent = '下载音乐'
      item.addEventListener('click', function (ev) {
        ev.stopPropagation()
        sodlOpenDialog(p)
      })
      m.appendChild(item)
    })(menu, sodlLastRowPlayable)
  }
}

document.addEventListener('click', function (e) {
  var t = e.target
  if (!t || t.nodeType !== 1) return
  var act = t.closest ? t.closest('.col.actions') : null
  if (!act) return
  var p = sodlFindPlayableForElement(t) || sodlFindPlayableForElement(act)
  if (p) {
    sodlLastRowPlayable = p
    sodlLastRowTime = Date.now()
  }
}, true)

/* ---------------- 启动 ---------------- */
var sodlTickScheduled = false
var sodlDomObserved = false
function sodlScheduleTick() {
  if (sodlTickScheduled) return
  sodlTickScheduled = true
  setTimeout(function () { sodlTickScheduled = false; sodlTick() }, 80)
}
function sodlObserveDom() {
  if (sodlDomObserved) return
  var root = document.documentElement
  if (!root) return
  try {
    new MutationObserver(sodlScheduleTick).observe(root, { childList: true, subtree: true })
    sodlDomObserved = true
  } catch (_) {}
}
function sodlTick() {
  try { sodlObserveDom() } catch (_) {}
  try { sodlEnsureStyle() } catch (_) {}
  try { sodlEnsureBottomButton() } catch (_) {}
  try { sodlSyncMenu() } catch (_) {}
}

sodlHookTransport()
sodlEnsureStyle()
sodlTick()
window.addEventListener('DOMContentLoaded', sodlTick)
setInterval(sodlTick, 1000)
