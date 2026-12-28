import { kv } from '@vercel/kv';

function auth(req, res) {
  const password = process.env.ADMIN_PASSWORD || '';
  const provided = req.headers['x-admin-password'] || '';
  if (!password || provided !== password) {
    res.status(401).json({ error: '未授权' });
    return false;
  }
  return true;
}

function todayKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
function monthKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export default async function handler(req, res) {
  if (!auth(req, res)) return;

  if (req.method === 'GET') {
    const day = todayKey();
    const month = monthKey();

    const [globalDay, globalMonth, ttsDay, ttsMonth, expireDate] = await Promise.all([
      kv.get(`global:d:${day}`),
      kv.get(`global:m:${month}`),
      kv.get(`tts:global:d:${day}`),
      kv.get(`tts:global:m:${month}`),
      Promise.resolve(process.env.EXPIRE_DATE || ''),
    ]);

    // 扫描最近设备（简化：用 scan 或已知 key；这里返回全局汇总 + 禁用列表）
    const disabled = (await kv.get('disabled_devices')) || [];

    const today = new Date().toISOString().slice(0, 10);
    const remainingDays = expireDate
      ? Math.max(0, Math.ceil((new Date(expireDate) - new Date(today)) / 86400000))
      : null;

    return res.status(200).json({
      globalDay: globalDay || 0,
      globalMonth: globalMonth || 0,
      ttsDay: ttsDay || 0,
      ttsMonth: ttsMonth || 0,
      expireDate,
      remainingDays,
      disabled,
    });
  }

  if (req.method === 'POST') {
    const { action, deviceId } = req.body || {};
    if (!deviceId) return res.status(400).json({ error: '缺少设备ID' });

    let disabled = (await kv.get('disabled_devices')) || [];
    if (action === 'disable') {
      if (!disabled.includes(deviceId)) disabled.push(deviceId);
    } else if (action === 'enable') {
      disabled = disabled.filter(id => id !== deviceId);
    } else {
      return res.status(400).json({ error: '未知操作' });
    }
    await kv.set('disabled_devices', disabled);
    return res.status(200).json({ ok: true, disabled });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
