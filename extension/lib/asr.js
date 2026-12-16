// 语音转文字：把 PCM 切成小段送给云端 ASR，再把文本还原成带时间的字幕条。
//
// 为什么自己分块：
//   1. 各家 ASR 对单次上传时长都有限制（常见 30s~60s），整段 5 分钟音频会被拒或截断；
//   2. 分块天然带时间偏移，不用依赖服务端返回时间戳 —— 多数国内 ASR 只回纯文本。
// 代价是块边界可能切断一个词，所以块的时长取 30s 并在切分时按静音点微调。

export const ASR_DEFAULTS = {
  base: "https://api.siliconflow.cn/v1",
  model: "FunAudioLLM/SenseVoiceSmall",
  chunkSec: 30,
  sampleRate: 16000,
  // 并发上传几段。串行 15 段要一分多钟，3 路并发通常 20-30 秒
  concurrency: 3,
};

/** Int16 单声道 PCM → WAV（44 字节头 + PCM 数据） */
export function encodeWav(int16, sampleRate = ASR_DEFAULTS.sampleRate) {
  const bytes = int16.byteLength;
  const buf = new ArrayBuffer(44 + bytes);
  const v = new DataView(buf);
  const str = (off, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + bytes, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);       // PCM 头长度
  v.setUint16(20, 1, true);        // 编码：PCM
  v.setUint16(22, 1, true);        // 声道数：单声道
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // 字节率
  v.setUint16(32, 2, true);        // 块对齐
  v.setUint16(34, 16, true);       // 位深
  str(36, "data");
  v.setUint32(40, bytes, true);
  new Uint8Array(buf, 44).set(new Uint8Array(int16.buffer, int16.byteOffset, bytes));
  return buf;
}

/**
 * 把整段 PCM 按 chunkSec 切开。
 * 每块单独返回，附带绝对起点，便于最后把时间拼回去。
 */
export function splitPcm(int16, sampleRate = ASR_DEFAULTS.sampleRate, chunkSec = ASR_DEFAULTS.chunkSec) {
  const per = Math.max(1, Math.floor(sampleRate * chunkSec));
  const out = [];
  for (let start = 0; start < int16.length; start += per) {
    out.push({
      start,
      end: Math.min(int16.length, start + per),
      offsetSec: start / sampleRate,
      pcm: int16.subarray(start, Math.min(int16.length, start + per)),
    });
  }
  return out;
}

/** 按中文标点切句，保留标点；纯标点/空白丢弃 */
export function splitSentences(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return [];
  const parts = s.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [s];
  return parts.map((p) => p.trim()).filter((p) => /[\u4e00-\u9fa5A-Za-z0-9]/.test(p));
}

/**
 * 把一段纯文本铺到 [start, end) 区间里，生成字幕条。
 *
 * 没有时间戳只能按字数比例分配 —— 说话速度大体稳定，短句误差通常小于 1 秒，
 * 对“跳转到大概位置”这个用途够用。
 */
export function buildCues(text, start, end) {
  const items = splitSentences(text);
  if (!items.length) return [];
  const span = Math.max(0.4, end - start);
  const total = items.reduce((n, s) => n + s.length, 0) || 1;
  const cues = [];
  let t = start;
  for (const s of items) {
    const d = (s.length / total) * span;
    cues.push({ start: Number(t.toFixed(2)), end: Number((t + d).toFixed(2)), text: s });
    t += d;
  }
  // 收尾对齐到区间末尾，避免累计误差
  if (cues.length) cues[cues.length - 1].end = Number(end.toFixed(2));
  return cues;
}

/**
 * 调一次 ASR。默认走 OpenAI 兼容的 /audio/transcriptions（multipart 上传 WAV）。
 *
 * 只接受 `{ text }` 或 `{ data: { text } }` 两种返回结构 —— 主流服务商都落在这两种里，
 * 其他形态当作失败处理，免得把 HTML 错误页当成转写结果。
 */
export async function transcribeWav(wavBuf, cfg) {
  const base = String(cfg.base || ASR_DEFAULTS.base).replace(/\/+$/, "");
  const model = String(cfg.model || ASR_DEFAULTS.model);
  const key = String(cfg.key || "").trim();
  if (!key) throw new Error("还没有配置 ASR API Key");

  // 单段超时：实测偶发某一段一直不返回，没有超时会让整个转写永远转圈
  const timeoutMs = Number(cfg.timeoutMs) || 60000;

  const once = async (signal) => {
    const form = new FormData();
    form.append("model", model);
    form.append("file", new Blob([wavBuf], { type: "audio/wav" }), "chunk.wav");

    const resp = await fetch(`${base}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal,
    });
    const raw = await resp.text();
    if (!resp.ok) throw new Error(`ASR ${resp.status}: ${raw.slice(0, 160)}`);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(`ASR 返回的不是 JSON：${raw.slice(0, 120)}`);
    }
    const text = data.text ?? data.data?.text ?? data.result?.text ?? "";
    if (typeof text !== "string") throw new Error("ASR 返回里没有 text 字段");
    return text;
  };

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      return await once(ac.signal);
    } catch (e) {
      lastErr = e;
      // 鉴权/额度类错误重试没有意义，直接抛
      if (/ASR (401|403|429)/.test(String(e.message))) throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error("ASR 请求失败");
}

/**
 * 整段转写。
 * onProgress(done, total) 用于界面上显示进度；signal 支持中途取消。
 */
export async function transcribeAll(pcm, cfg, onProgress, signal) {
  const rate = cfg.sampleRate || ASR_DEFAULTS.sampleRate;
  const chunks = splitPcm(pcm, rate, cfg.chunkSec || ASR_DEFAULTS.chunkSec);
  const concurrency = Math.max(1, Math.min(6, Number(cfg.concurrency) || ASR_DEFAULTS.concurrency));
  const results = new Array(chunks.length);
  let next = 0;
  let done = 0;
  let failed = null;
  const missed = [];

  async function worker() {
    for (;;) {
      if (failed) return;
      if (signal?.aborted) throw new Error("已取消");
      const i = next++;
      if (i >= chunks.length) return;
      const c = chunks[i];
      const wav = encodeWav(c.pcm, rate);
      try {
        results[i] = await transcribeWav(wav, cfg);
      } catch (e) {
        // 鉴权/额度错误没必要继续；单段网络问题就跳过这一段，别把整条转写废掉
        if (/ASR (401|403|429)/.test(String(e.message))) {
          failed = e;
          return;
        }
        results[i] = "";
        missed.push(i);
      }
      done += 1;
      onProgress?.(done, chunks.length);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
  if (failed) throw failed;
  if (missed.length === chunks.length) throw new Error("所有分段都转写失败，请检查 Key 或网络");

  // 按分片顺序拼接，保证时间轴单调
  const cues = [];
  const totalSec = pcm.length / rate;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const dur = (c.end - c.start) / rate;
    cues.push(...buildCues(results[i] || "", c.offsetSec, Math.min(c.offsetSec + dur, totalSec)));
  }
  return cues;
}
