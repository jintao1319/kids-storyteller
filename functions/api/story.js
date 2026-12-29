// functions/api/story.js
import { getStore } from "@edgeone/pages-blob";

const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const DEEPSEEK_TTS_VOICE = 'stella';
const SPEECH_TTL_MS = 15 * 60 * 1000;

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

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function blobGet(store, key) {
  const v = await store.get(key, { consistency: 'strong' });
  return v === null || v === undefined ? 0 : Number(v) || 0;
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

// 额度按“成功生成的故事”计数；TTS 字符数单独按实际开始合成的文本记账。
async function recordStoryUsage(store, keys) {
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

// DeepSeek TTS 计费：汉字 2 个计费字符，其余字符 1 个。
function countBilledChars(text) {
  let billed = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    const isHan = (cp >= 0x3400 && cp <= 0x4DBF)
      || (cp >= 0x4E00 && cp <= 0x9FFF)
      || (cp >= 0xF900 && cp <= 0xFAFF)
      || (cp >= 0x20000 && cp <= 0x2FA1F);
    billed += isHan ? 2 : 1;
  }
  return billed;
}

function makeSpeechToken() {
  if (globalThis.crypto && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function buildPrompt(body) {
  const age = typeof body.age === 'string' ? body.age : '3~4';
  const duration = body.duration ?? 3;
  const theme = typeof body.theme === 'string' ? body.theme : '友谊';
  const protagonists = typeof body.protagonists === 'string' ? body.protagonists : '';
  const supporting = typeof body.supporting === 'string' ? body.supporting : '';
  const englishLevel = typeof body.englishLevel === 'string' ? body.englishLevel : 'off';
  const bedtime = body.bedtime === true;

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
  if (!res.ok) throw new Error('DeepSeek error: ' + (await res.text()).slice(0, 500));
  const data = await res.json();
  const story = data.choices?.[0]?.message?.content?.trim() || '';
  if (!story) throw new Error('故事生成结果为空，请重试。');
  return story;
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

  try {
    if (!env.DEEPSEEK_API_KEY) throw new Error('服务端尚未配置 DeepSeek API Key。');
    const store = getStore('story-store');
    const limit = await checkLimits(store, deviceId, env.EXPIRE_DATE || '');
    if (!limit.ok) return jsonResponse({ error: limit.reason }, 429);

    const prompt = buildPrompt(body);
    const story = await generateStory(prompt, env.DEEPSEEK_API_KEY);
    const chars = story.length;
    const billedChars = countBilledChars(story);

    await recordStoryUsage(store, limit.keys);

    // 一次性、短期有效的语音凭证：/api/tts 只能合成服务端刚生成的故事，不能作为任意文本的免费代理。
    const token = makeSpeechToken();
    const job = { deviceId, text: story, billedChars, createdAt: Date.now() };
    await store.set(`speech:${token}`, JSON.stringify(job));

    return jsonResponse({
      story,
      chars,
      billedChars,
      estimatedCost: ((billedChars / 10000) * 1.5 + 0.007).toFixed(4),
      speech: { token, expiresIn: Math.floor(SPEECH_TTL_MS / 1000) },
    });
  } catch (err) {
    return jsonResponse({ error: err && err.message ? err.message : '生成失败' }, 500);
  }
}

export async function onRequest(context) {
  if (context.request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }
  return onRequestPost(context);
}
