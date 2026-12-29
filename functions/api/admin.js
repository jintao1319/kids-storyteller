// functions/api/admin.js
import { getStore } from "@edgeone/pages-blob";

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

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function checkAuth(request, env) {
  const password = env.ADMIN_PASSWORD || '';
  const provided = request.headers.get('x-admin-password') || '';
  if (!password || provided !== password) {
    return false;
  }
  return true;
}

export async function onRequest(context) {
  const { request, env } = context;

  if (!checkAuth(request, env)) {
    return jsonResponse({ error: '未授权' }, 401);
  }

  const store = getStore('story-store');

  if (request.method === 'GET') {
    const day = todayKey();
    const month = monthKey();

    const [globalDay, globalMonth, ttsDay, ttsMonth] = await Promise.all([
      blobGet(store, `global:d:${day}`),
      blobGet(store, `global:m:${month}`),
      blobGet(store, `tts:global:d:${day}`),
      blobGet(store, `tts:global:m:${month}`),
    ]);

    const disabledRaw = await store.get('disabled_devices', { consistency: 'strong' });
    let disabled = [];
    if (disabledRaw) {
      try {
        disabled = JSON.parse(disabledRaw);
        if (!Array.isArray(disabled)) disabled = [];
      } catch (e) {
        disabled = [];
      }
    }

    const expireDate = env.EXPIRE_DATE || '';
    const today = new Date().toISOString().slice(0, 10);
    const remainingDays = expireDate
      ? Math.max(0, Math.ceil((new Date(expireDate) - new Date(today)) / 86400000))
      : null;

    return jsonResponse({
      globalDay,
      globalMonth,
      ttsDay,
      ttsMonth,
      expireDate,
      remainingDays,
      disabled,
    });
  }

  if (request.method === 'POST') {
    let body = {};
    try {
      body = await request.json();
    } catch (e) {}

    const { action, deviceId } = body || {};
    if (!deviceId) return jsonResponse({ error: '缺少设备ID' }, 400);

    const disabledRaw = await store.get('disabled_devices', { consistency: 'strong' });
    let disabled = [];
    if (disabledRaw) {
      try {
        disabled = JSON.parse(disabledRaw);
        if (!Array.isArray(disabled)) disabled = [];
      } catch (e) {
        disabled = [];
      }
    }

    if (action === 'disable') {
      if (!disabled.includes(deviceId)) disabled.push(deviceId);
    } else if (action === 'enable') {
      disabled = disabled.filter((id) => id !== deviceId);
    } else {
      return jsonResponse({ error: '未知操作' }, 400);
    }

    await store.set('disabled_devices', JSON.stringify(disabled));
    return jsonResponse({ ok: true, disabled });
  }

  return jsonResponse({ error: 'Method not allowed' }, 405);
}
