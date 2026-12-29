// functions/api/tts.js
import { getStore } from "@edgeone/pages-blob";

const DEEPSEEK_TTS_URL = 'https://api.deepseek.com/v1/tools/tts';
const DEEPSEEK_TTS_VOICE = 'stella';
const SPEECH_TTL_MS = 30 * 60 * 1000;

function todayKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
function monthKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function blobGet(store, key) {
  const v = await store.get(key, { consistency: 'strong' });
  return v === null || v === undefined ? 0 : Number(v) || 0;
}

async function recordTtsUsage(store, billedChars) {
  if (!(billedChars > 0)) return;
  const day = todayKey();
  const month = monthKey();
  const ttsDayKey = `tts:global:d:${day}`;
  const ttsMonthKey = `tts:global:m:${month}`;
  const [td, tm] = await Promise.all([
    blobGet(store, ttsDayKey),
    blobGet(store, ttsMonthKey),
  ]);
  await Promise.all([
    store.set(ttsDayKey, String(td + billedChars)),
    store.set(ttsMonthKey, String(tm + billedChars)),
  ]);
}

// EdgeOne 的 ReadableStream 可能交回 ArrayBuffer，而不是 Uint8Array。
// 两种都按“字节视图”处理；不能再假设 chunk.length 存在。
function asUint8Array(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new TypeError('Unsupported audio stream chunk');
}

function isWavHeader(chunk) {
  if (!chunk || chunk.byteLength < 12) return false;
  return chunk[0] === 0x52 && chunk[1] === 0x49 && chunk[2] === 0x46 && chunk[3] === 0x46 // RIFF
    && chunk[8] === 0x57 && chunk[9] === 0x41 && chunk[10] === 0x56 && chunk[11] === 0x45; // WAVE
}

export async function onRequestPost(context) {
  const { request, env } = context;

  let body = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === 'object') body = parsed;
  } catch (e) {}

  const rawDeviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
  const deviceId = rawDeviceId.slice(0, 64) || 'unknown';
  const token = typeof body.token === 'string' ? body.token : '';
  const index = body.index;

  try {
    if (!/^[a-f0-9]{32,64}$/i.test(token)) {
      return jsonResponse({ error: '语音凭证无效，请重新生成故事。' }, 400);
    }
    if (!Number.isInteger(index) || index < 0 || index >= 64) {
      return jsonResponse({ error: '语音片段编号无效，请重新生成故事。' }, 400);
    }
    if (!env.DEEPSEEK_API_KEY) throw new Error('服务端尚未配置 DeepSeek API Key。');

    const store = getStore('story-store');
    const jobKey = `speech:${token}:${index}`;
    const rawJob = await store.get(jobKey, { consistency: 'strong' });
    if (!rawJob) return jsonResponse({ error: '语音凭证无效或该段已使用，请重新生成故事。' }, 404);

    let job = null;
    try { job = JSON.parse(rawJob); } catch (e) {}
    if (!job || typeof job.text !== 'string' || !job.text.trim()) {
      return jsonResponse({ error: '语音凭证无效，请重新生成故事。' }, 404);
    }
    if (job.deviceId !== deviceId) {
      return jsonResponse({ error: '语音凭证与本设备不匹配，请重新生成故事。' }, 403);
    }
    if (!Number.isFinite(job.createdAt) || Date.now() - job.createdAt > SPEECH_TTL_MS) {
      try { await store.delete(jobKey); } catch (e) {}
      return jsonResponse({ error: '语音凭证已过期，请重新生成故事。' }, 410);
    }

    const ttsRes = await fetch(DEEPSEEK_TTS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
      },
      body: JSON.stringify({
        text: job.text,
        voice_id: DEEPSEEK_TTS_VOICE,
        format: 'wav',
      }),
    });

    if (!ttsRes.ok) {
      const detail = await ttsRes.text().catch(() => '');
      throw new Error(`DeepSeek TTS error (${ttsRes.status}): ${detail.slice(0, 500)}`);
    }
    if (!ttsRes.body || typeof ttsRes.body.getReader !== 'function') {
      throw new Error('语音服务未返回可读取的音频流。');
    }

    // 先验证流确实有 WAV 数据，再向客户端提交 200 响应；这样上游空流/错误页不会伪装成成功音频。
    const reader = ttsRes.body.getReader();
    let first;
    try {
      first = await reader.read();
    } catch (e) {
      throw new Error('读取语音数据失败，请稍后重试。');
    }
    if (first.done) throw new Error('语音服务返回了空音频，请稍后重试。');

    const firstChunk = asUint8Array(first.value);
    if (!isWavHeader(firstChunk)) {
      try { await reader.cancel(); } catch (e) {}
      throw new Error('语音服务返回的不是有效 WAV 音频。');
    }

    const billedChars = Number.isFinite(job.billedChars) && job.billedChars > 0
      ? job.billedChars
      : job.text.length;

    // 该段使用一次后立即作废，避免同一凭证被反复拿去消耗 TTS 额度。
    try { await store.delete(jobKey); } catch (e) {}
    try { await recordTtsUsage(store, billedChars); } catch (e) {}

    // 把上游音频直接流给浏览器：不转 base64、不整段缓存在函数里。
    const audioStream = new ReadableStream({
      start(controller) {
        controller.enqueue(firstChunk);
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          const chunk = asUint8Array(value);
          if (chunk.byteLength > 0) controller.enqueue(chunk);
        } catch (e) {
          controller.error(e);
        }
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => {});
      },
    });

    return new Response(audioStream, {
      status: 200,
      headers: {
        'content-type': 'audio/wav',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (err) {
    return jsonResponse({ error: err && err.message ? err.message : '语音合成失败，请稍后重试。' }, 502);
  }
}

export async function onRequest(context) {
  if (context.request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }
  return onRequestPost(context);
}
