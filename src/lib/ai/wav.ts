/**
 * 16 kHz 单声道 16-bit PCM WAV 编码（浏览器录音上传与服务端语音识别探测共用的纯函数）：
 * 这种格式几乎所有语音识别服务（Whisper、SenseVoice、TeleSpeech、Faster-Whisper 等）都能直接解码，无需服务端安装 ffmpeg。
 */

export const STT_SAMPLE_RATE = 16_000;

/** 多声道取平均后线性插值重采样到目标采样率 */
export function downmixAndResample(channels: readonly Float32Array[], fromRate: number, toRate = STT_SAMPLE_RATE): Float32Array<ArrayBuffer> {
  const len = channels.length ? Math.min(...channels.map((c) => c.length)) : 0;
  const mono = new Float32Array(len);
  for (const ch of channels) for (let i = 0; i < len; i++) mono[i] += ch[i] / channels.length;
  if (!len || fromRate === toRate) return mono;
  const outLen = Math.max(1, Math.round((len * toRate) / fromRate));
  const out = new Float32Array(outLen);
  const ratio = fromRate / toRate;
  if (ratio > 1) {
    // 降采样：对每个输出样本覆盖的输入区间取平均，相当于简单低通，避免高频混叠成噪声
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(len, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += mono[j];
      out[i] = sum / (end - start);
    }
    return out;
  }
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const j = Math.floor(pos);
    const frac = pos - j;
    const a = mono[Math.min(j, len - 1)];
    const b = mono[Math.min(j + 1, len - 1)];
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Float32 [-1, 1] 样本 → 标准 RIFF/WAVE（PCM 16-bit、单声道） */
export function encodeWavPcm16(samples: Float32Array, sampleRate = STT_SAMPLE_RATE): Uint8Array<ArrayBuffer> {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  ascii(0, "RIFF");
  v.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, "data");
  v.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return new Uint8Array(buf);
}

/** 合成一段极短的测试音频（带淡入淡出的低音量正弦音），用于探测语音识别接口的鉴权与转写通路 */
export function synthTestWav(durationMs = 800, sampleRate = STT_SAMPLE_RATE): Uint8Array<ArrayBuffer> {
  const n = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const samples = new Float32Array(n);
  const fade = Math.min(n / 2, sampleRate * 0.05);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / fade, (n - 1 - i) / fade);
    samples[i] = 0.2 * env * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }
  return encodeWavPcm16(samples, sampleRate);
}

/** 解析 WAV 头：返回声道数、采样率、位深与时长（毫秒）；不是合法 PCM WAV 时返回 null */
export function parseWavHeader(bytes: Uint8Array): { channels: number; sampleRate: number; bitsPerSample: number; durationMs: number } | null {
  if (bytes.length < 44) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (off: number) => String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let off = 12;
  let fmt: { channels: number; sampleRate: number; bitsPerSample: number } | null = null;
  while (off + 8 <= bytes.length) {
    const id = tag(off);
    const size = v.getUint32(off + 4, true);
    if (id === "fmt " && off + 24 <= bytes.length) {
      fmt = { channels: v.getUint16(off + 10, true), sampleRate: v.getUint32(off + 12, true), bitsPerSample: v.getUint16(off + 22, true) };
    } else if (id === "data" && fmt) {
      const bytesPerSec = fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
      const dataLen = Math.min(size, bytes.length - off - 8);
      return { ...fmt, durationMs: bytesPerSec ? Math.round((dataLen / bytesPerSec) * 1000) : 0 };
    }
    off += 8 + size + (size % 2);
  }
  return null;
}
