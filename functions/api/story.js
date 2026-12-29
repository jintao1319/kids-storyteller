// functions/api/story.js
import { getStore } from "@edgeone/pages-blob";

const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const DEEPSEEK_TTS_URL = 'https://api.deepseek.com/v1/tools/tts';
const DEEPSEEK_TTS_VOICE = 'stella';

const LIMITS = {
  deviceDaily: 20,
  deviceMonthly: 100,
  globalDaily: 100,
  globalMonthly: 500,
};

function todayKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
function monthKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function blobGet(store, key) {
  const v = await store.get(key, { consistency: 'strong' });
  return v === null || v === undefined ? 0 : Number(v);
}

async function checkLimits(store, deviceId, expireDate) {
  if (expireDate && new Date().toISOString().slice(0, 10) > expireDate) {
    return { ok: false, reason: '服务已到期，请联系管理员续期。' };
  }

  const disabledRaw = await store.get('disabled_devices', { consistency: 'strong' });
  if (disabledRaw) {
    try {
      const disabled = JSON.parse(disabledRaw);
      if (Array.isArray(disabled) && disabled.includes(deviceId)) {
        return { ok: false, reason: '该设备已被管理员禁用。' };
      }
    } catch (e) {}
  }

  const day = todayKey();
  const month = monthKey();

  const keys = {
    devDayKey: `dev:${deviceId}:d:${day}`,
    devMonthKey: `dev:${deviceId}:m:${month}`,
    globalDayKey: `global:d:${day}`,
    globalMonthKey: `global:m:${month}`,
  };

  const [dd, dm, gd, gm] = await Promise.all([
    blobGet(store, keys.devDayKey),
    blobGet(store, keys.devMonthKey),
    blobGet(store, keys.globalDayKey),
    blobGet(store, keys.globalMonthKey),
  ]);

  if (dd >= LIMITS.deviceDaily) return { ok: false, reason: '本设备今日额度已用完（20个）。' };
  if (dm >= LIMITS.deviceMonthly) return { ok: false, reason: '本设备本月额度已用完（100个）。' };
  if (gd >= LIMITS.globalDaily) return { ok: false, reason: '全局今日额度已用完，明天再来。' };
  if (gm >= LIMITS.globalMonthly) return { ok: false, reason: '全局本月额度已用完，请等待管理员调整。' };

  return { ok: true, keys };
}

async function recordUsage(store, keys, chars) {
  const current = await Promise.all([
    blobGet(store, keys.devDayKey),
    blobGet(store, keys.devMonthKey),
    blobGet(store, keys.globalDayKey),
    blobGet(store, keys.globalMonthKey),
  ]);
  await Promise.all([
    store.set(keys.devDayKey, String(current[0] + 1)),
    store.set(keys.devMonthKey, String(current[1] + 1)),
    store.set(keys.globalDayKey, String(current[2] + 1)),
    store.set(keys.globalMonthKey, String(current[3] + 1)),
  ]);

  if (chars > 0) {
    const day = todayKey();
    const month = monthKey();
    const ttsDayKey = `tts:global:d:${day}`;
    const ttsMonthKey = `tts:global:m:${month}`;
    const [td, tm] = await Promise.all([
      blobGet(store, ttsDayKey),
      blobGet(store, ttsMonthKey),
    ]);
    await Promise.all([
      store.set(ttsDayKey, String(td + chars)),
      store.set(ttsMonthKey, String(tm + chars)),
    ]);
  }
}

function buildPrompt(body) {
  const {
    age = '3~4',
    duration = 3,
    theme = '友谊',
    protagonists = '',
    supporting = '',
    englishLevel = 'off',
    bedtime = false,
  } = body;

  const durationMap = { 3: '600-750字', 5: '1000-1250字', 10: '2000-2500字' };
  const englishMap = {
    off: '纯中文，不要夹杂英文。',
    rare: '每段最多自然穿插1个常见英文单词，并紧跟中文解释。',
    medium: '每段自然穿插2-3个常见英文单词。',
    phrase: '偶尔穿插一句简单英文短句（如 Let us go!）。',
    full: '整篇用简单英文写作，适合英语启蒙。',
  };

  let roleText = '';
  if (protagonists.trim()) roleText += `主角名字：${protagonists.trim()}。`;
  else roleText += '主角名字由你自由发挥。';
  if (supporting.trim()) roleText += `配角名字：${supporting.trim()}。`;

  const bedtimeText = bedtime
    ? '这是睡前故事：节奏缓慢，冲突轻微，结尾加入哄睡引导（让孩子闭眼、慢慢呼吸），不要提问。'
    : '故事结尾附1-2个开放式的“聊一聊”小问题，供家长和孩子互动。';

  return `你是一位儿童故事作家。请写一个适合${age}岁儿童听的故事。
主题：${theme}
时长约${duration}分钟，篇幅约${durationMap[duration] || '600-750字'}。
${roleText}
语言要求：${englishMap[englishLevel] || englishMap.off}
${bedtimeText}
要求：温暖、积极、不包含暴力血腥死亡等不适合儿童的内容。只输出故事正文${bedtime ? '' : '和结尾问题'}，不要输出标题和多余说明。`;
}

async function generateStory(prompt, apiKey) {
  const res = await fetch(DEEPSEEK_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.9,
    }),
  });
  if (!res.ok) throw new Error('DeepSeek error: ' + (await res.text()));
  const data = await res.json();
  return data.choices?.[0]?.message?.content?.trim() || '';
}

function arrayBufferToBase64(buffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function synthesizeSpeech(text, apiKey) {
  const res = await fetch(DEEPSEEK_TTS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      text,
      voice_id: DEEPSEEK_TTS_VOICE,
      format: 'wav',
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error('DeepSeek TTS error: ' + errText);
  }

  // DIAGNOSTIC BUILD — remove after capturing the upstream response shape.
  const reader = res.body.getReader();
  const first = await reader.read();
  const describe = (value) => ({
    tag: Object.prototype.toString.call(value),
    ctor: value && value.constructor ? value.constructor.name : null,
    type: typeof value,
    length: value && typeof value.length === 'number' ? value.length : null,
    byteLength: value && typeof value.byteLength === 'number' ? value.byteLength : null,
    keys: value && typeof value === 'object' ? Object.keys(value).slice(0, 12) : null,
  });
  const diag = {
    status: res.status,
    contentType: res.headers.get('content-type'),
    contentLength: res.headers.get('content-length'),
    transferEncoding: res.headers.get('transfer-encoding'),
    contentEncoding: res.headers.get('content-encoding'),
    body: describe(res.body),
    reader: describe(reader),
    firstDone: first.done,
    firstValue: first.done ? null : describe(first.value),
  };
  let chunkCount = first.done ? 0 : 1;
  let reportedBytes = first.done ? 0 : (first.value.byteLength ?? first.value.length ?? 0);
  let readError = null;
  if (!first.done) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunkCount += 1;
        reportedBytes += value.byteLength ?? value.length ?? 0;
      }
    } catch (e) {
      readError = e && e.message ? e.message : String(e);
    }
  }
  throw new Error('DIAG_TTS ' + JSON.stringify({ ...diag, chunkCount, reportedBytes, readError }));
}

export async function onRequestPost(context) {
  const { request, env } = context;

  let body = {};
  try {
    body = await request.json();
  } catch (e) {}

  const deviceId = (body.deviceId || '').slice(0, 64) || 'unknown';

  try {
    const store = getStore('story-store');
    const expireDate = env.EXPIRE_DATE || '';
    const limit = await checkLimits(store, deviceId, expireDate);
    if (!limit.ok) {
      return new Response(JSON.stringify({ error: limit.reason }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    }

    const prompt = buildPrompt(body);
    const story = await generateStory(prompt, env.DEEPSEEK_API_KEY);
    const chars = story.length;

    await recordUsage(store, limit.keys, chars);

    const audioBase64 = await synthesizeSpeech(story, env.DEEPSEEK_API_KEY);

    return new Response(
      JSON.stringify({
        story,
        audio: audioBase64,
        chars,
        estimatedCost: ((chars * 2 / 10000) * 1.5 + 0.007).toFixed(4),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || '生成失败' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  }
}

export async function onRequest(context) {
  if (context.request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'content-type': 'application/json' },
    });
  }
  return onRequestPost(context);
}
