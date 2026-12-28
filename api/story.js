import { kv } from '@vercel/kv';

const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const DOUBAO_TTS_URL = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
const DOUBAO_APP_ID = process.env.DOUBAO_APP_ID || '';
const DOUBAO_ACCESS_TOKEN = process.env.DOUBAO_API_KEY || '';
const DOUBAO_VOICE = 'multi_female_shaoergushi_v3_uranus_bigtts';
const DOUBAO_CLUSTER = 'volcano_tts';

// 额度配置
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

async function checkLimits(deviceId) {
  const expireDate = process.env.EXPIRE_DATE;
  if (expireDate && new Date().toISOString().slice(0, 10) > expireDate) {
    return { ok: false, reason: '服务已到期，请联系管理员续期。' };
  }

  const day = todayKey();
  const month = monthKey();

  const devDayKey = `dev:${deviceId}:d:${day}`;
  const devMonthKey = `dev:${deviceId}:m:${month}`;
  const globalDayKey = `global:d:${day}`;
  const globalMonthKey = `global:m:${month}`;

  const [dd, dm, gd, gm] = await Promise.all([
    kv.get(devDayKey), kv.get(devMonthKey), kv.get(globalDayKey), kv.get(globalMonthKey),
  ]);

  if ((dd || 0) >= LIMITS.deviceDaily) return { ok: false, reason: '本设备今日额度已用完（20个）。' };
  if ((dm || 0) >= LIMITS.deviceMonthly) return { ok: false, reason: '本设备本月额度已用完（100个）。' };
  if ((gd || 0) >= LIMITS.globalDaily) return { ok: false, reason: '全局今日额度已用完，明天再来。' };
  if ((gm || 0) >= LIMITS.globalMonthly) return { ok: false, reason: '全局本月额度已用完，请等待管理员调整。' };

  return { ok: true, keys: { devDayKey, devMonthKey, globalDayKey, globalMonthKey } };
}

async function recordUsage(keys, chars) {
  await Promise.all([
    kv.incr(keys.devDayKey),
    kv.incr(keys.devMonthKey),
    kv.incr(keys.globalDayKey),
    kv.incr(keys.globalMonthKey),
  ]);
  if (chars > 0) {
    const day = todayKey();
    const month = monthKey();
    await Promise.all([
      kv.incrby(`tts:global:d:${day}`, chars),
      kv.incrby(`tts:global:m:${month}`, chars),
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

async function generateStory(prompt) {
  const res = await fetch(DEEPSEEK_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
    },
    body: JSON.stringify({
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.9,
    }),
  });
  if (!res.ok) throw new Error('DeepSeek error: ' + (await res.text()));
  const data = await res.json();
  return data.choices?.[0]?.message?.content?.trim() || '';
}

async function synthesizeSpeech(text) {
  // 豆包语音合成 3.0 接口（需 DOUBAO_APP_ID + DOUBAO_API_KEY）
  const body = {
    user: { uid: 'storyteller' },
    req_params: {
      text,
      speaker: DOUBAO_VOICE,
      audio_params: { format: 'mp3', sample_rate: 24000 },
      additions: JSON.stringify({ disable_markdown_filter: true }),
    },
  };

  const res = await fetch(DOUBAO_TTS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer;${DOUBAO_ACCESS_TOKEN}`,
      'X-Api-App-Id': DOUBAO_APP_ID,
      'X-Api-Access-Key': DOUBAO_ACCESS_TOKEN,
      'X-Api-Cluster': DOUBAO_CLUSTER,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) throw new Error('Doubao TTS error: ' + (await res.text()));
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.toString('base64');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const body = req.body || {};
  const deviceId = (body.deviceId || '').slice(0, 64) || 'unknown';

  try {
    const limit = await checkLimits(deviceId);
    if (!limit.ok) return res.status(429).json({ error: limit.reason });

    const prompt = buildPrompt(body);
    const story = await generateStory(prompt);
    const chars = story.length;

    // 先记账（防止中途失败重复刷）
    await recordUsage(limit.keys, chars);

    const audioBase64 = await synthesizeSpeech(story);

    return res.status(200).json({
      story,
      audio: audioBase64,
      chars,
      estimatedCost: (chars * 2 / 10000 * 1.5 + 0.007).toFixed(4),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || '生成失败' });
  }
}
