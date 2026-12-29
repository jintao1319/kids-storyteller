const DEFAULT_THEMES = ['友谊', '勇敢', '分享', '诚实', '好奇心', '克服害怕', '睡前安抚', '日常好习惯'];
const DEFAULT_AGE = '3~4', DEFAULT_DURATION = '3', DEFAULT_ENGLISH = 'off';
const LIBRARY_KEY = 'story_library';
const LIBRARY_LIMIT = 50;
const AUDIO_DB_NAME = 'kids-storyteller-audio';
const AUDIO_STORE_NAME = 'audio';

let deviceId = localStorage.getItem('story_device_id');
if (!deviceId) {
  deviceId = 'dev-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  localStorage.setItem('story_device_id', deviceId);
}

let themes = [...DEFAULT_THEMES];
try {
  const savedThemes = JSON.parse(localStorage.getItem('story_themes') || 'null');
  if (Array.isArray(savedThemes) && savedThemes.length) themes = savedThemes;
} catch (e) {}
let audioPlayer = null;
let audioObjectUrl = null;
let audioDbPromise = null;
let currentStoryId = null;
let isGenerating = false;

function setTheme(t) {
  document.body.classList.toggle('theme-girl', t === 'girl');
  document.getElementById('themeBoy').classList.toggle('active', t === 'boy');
  document.getElementById('themeGirl').classList.toggle('active', t === 'girl');
  localStorage.setItem('story_theme', t);
}
setTheme(localStorage.getItem('story_theme') || 'boy');

function initChips(containerId, onChange) {
  const el = document.getElementById(containerId);
  el.addEventListener('click', e => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    el.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    if (onChange) onChange(chip.dataset.v);
  });
}
initChips('ageChips');
initChips('durationChips');
initChips('englishChips');

function renderThemes() {
  const el = document.getElementById('themeChips');
  el.innerHTML = '';
  themes.forEach((t, i) => {
    const chip = document.createElement('div');
    chip.className = 'chip' + (i === 0 ? ' active' : '');
    chip.dataset.v = t;
    chip.textContent = t;
    el.appendChild(chip);
  });
}
renderThemes();
initChips('themeChips');

function getChipValue(id) {
  const el = document.querySelector(`#${id} .chip.active`);
  return el ? el.dataset.v : null;
}

function showHome() {
  document.getElementById('homeView').classList.remove('hidden');
  document.getElementById('storyView').classList.add('hidden');
  document.getElementById('libraryView').classList.add('hidden');
}
function showStory() {
  document.getElementById('homeView').classList.add('hidden');
  document.getElementById('storyView').classList.remove('hidden');
  document.getElementById('libraryView').classList.add('hidden');
}
function showLibrary() {
  document.getElementById('homeView').classList.add('hidden');
  document.getElementById('storyView').classList.add('hidden');
  document.getElementById('libraryView').classList.remove('hidden');
  renderLibrary();
}

function showBanner(message) {
  const el = document.getElementById('msgBanner');
  el.textContent = message;
  el.classList.remove('hidden');
}
function hideBanner() {
  document.getElementById('msgBanner').classList.add('hidden');
}

// ---------- 本机语音：IndexedDB 存 Blob，localStorage 只存故事文字和小体积索引 ----------

function getAudioDb() {
  if (!('indexedDB' in window)) return Promise.reject(new Error('当前浏览器不支持本地音频存储'));
  if (audioDbPromise) return audioDbPromise;
  audioDbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(AUDIO_DB_NAME, 1);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(AUDIO_STORE_NAME)) {
        db.createObjectStore(AUDIO_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); audioDbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error('无法打开本地音频库'));
    req.onblocked = () => reject(new Error('本地音频库被其他页面占用'));
  });
  return audioDbPromise.catch(err => { audioDbPromise = null; throw err; });
}

async function saveAudioBlob(record) {
  const db = await getAudioDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(AUDIO_STORE_NAME, 'readwrite');
    tx.objectStore(AUDIO_STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('保存语音失败'));
    tx.onabort = () => reject(tx.error || new Error('保存语音被中止'));
  });
}

async function readAudioBlob(id) {
  const db = await getAudioDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(AUDIO_STORE_NAME, 'readonly');
    const req = tx.objectStore(AUDIO_STORE_NAME).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error || new Error('读取语音失败'));
  });
}

async function removeAudioBlob(id) {
  const db = await getAudioDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(AUDIO_STORE_NAME, 'readwrite');
    tx.objectStore(AUDIO_STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('删除语音失败'));
    tx.onabort = () => reject(tx.error || new Error('删除语音被中止'));
  });
}

// ---------- 播放器 ----------

function stopAudio() {
  if (audioPlayer) {
    try { audioPlayer.pause(); audioPlayer.currentTime = 0; } catch (e) {}
    audioPlayer = null;
  }
  if (audioObjectUrl) {
    URL.revokeObjectURL(audioObjectUrl);
    audioObjectUrl = null;
  }
}

function clearAudioArea() {
  stopAudio();
  const area = document.getElementById('audioArea');
  if (area) area.replaceChildren();
}

function appendAudioNotice(text, isError = false) {
  const area = document.getElementById('audioArea');
  if (!area) return;
  const note = document.createElement('div');
  note.className = 'audio-note';
  if (isError) note.style.color = '#b33a3a';
  note.textContent = text;
  area.appendChild(note);
}

function showAudioMessage(text, isError = false) {
  clearAudioArea();
  appendAudioNotice(text, isError);
}

function renderAudioBlob(blob, { autoplay = false } = {}) {
  clearAudioArea();
  const area = document.getElementById('audioArea');
  const url = URL.createObjectURL(blob);
  audioObjectUrl = url;
  const audio = new Audio(url);
  audio.controls = true;
  audio.preload = 'auto';
  audio.style.width = '100%';
  audio.addEventListener('error', () => {
    if (audioPlayer === audio) showAudioMessage('语音已保存，但当前浏览器无法播放；请刷新后重试。', true);
  });
  audioPlayer = audio;
  area.appendChild(audio);
  if (autoplay) {
    const attempt = audio.play();
    if (attempt && typeof attempt.catch === 'function') attempt.catch(() => {});
  }
}

function legacyBase64ToBlob(base64) {
  if (typeof base64 !== 'string' || !base64) return null;
  try {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: 'audio/wav' });
  } catch (e) {
    return null;
  }
}

// ---------- 生成：先拿故事，再调用独立的二进制 TTS 接口 ----------

function makeStoryId() {
  if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'story-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function renderQuestion(story, bedtime) {
  const qBox = document.getElementById('storyQuestion');
  const qMatch = typeof story === 'string' ? story.match(/(聊一聊|想一想|问题)[：:]\s*([\s\S]+)$/) : null;
  if (!bedtime && qMatch) {
    qBox.textContent = '💬 ' + qMatch[2].trim();
    qBox.classList.remove('hidden');
  } else {
    qBox.classList.add('hidden');
  }
}

async function fetchSpeechAudio(deviceIdForSpeech, token, index) {
  let res;
  try {
    res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: deviceIdForSpeech, token, index }),
    });
  } catch (e) {
    throw new Error('网络连接失败，请检查网络后重试。');
  }

  if (!res.ok) {
    let message = '语音合成失败（' + res.status + '），请稍后重试。';
    try {
      const data = await res.json();
      if (data && data.error) message = data.error;
    } catch (e) {}
    throw new Error(message);
  }

  const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (contentType && !['audio/wav', 'audio/x-wav', 'audio/wave'].includes(contentType)) {
    throw new Error('语音服务返回了非音频内容，请稍后重试。');
  }

  let blob;
  try {
    blob = await res.blob();
  } catch (e) {
    throw new Error('语音下载中断，请检查网络后重试。');
  }
  if (!blob || blob.size < 44) throw new Error('没有收到有效的语音数据。');
  return blob.type ? blob : new Blob([blob], { type: 'audio/wav' });
}

async function inspectWavSegment(blob) {
  if (!blob || blob.size < 44) throw new Error('语音文件为空或不完整。');
  const head = await blob.slice(0, 44).arrayBuffer();
  const bytes = new Uint8Array(head);
  const view = new DataView(head);
  const tag = (start, end) => String.fromCharCode.apply(null, bytes.subarray(start, end));
  if (tag(0, 4) !== 'RIFF' || tag(8, 12) !== 'WAVE' || tag(12, 16) !== 'fmt ') {
    throw new Error('语音文件头异常，请重试。');
  }
  if (view.getUint32(16, true) !== 16 || view.getUint16(20, true) !== 1 || tag(36, 40) !== 'data') {
    throw new Error('语音文件格式不受支持，请重试。');
  }
  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bits = view.getUint16(34, true);
  const blockAlign = channels * bits / 8;
  if (!channels || !sampleRate || !bits || bits % 8 !== 0 || blob.size - 44 < blockAlign || (blob.size - 44) % blockAlign !== 0) {
    throw new Error('语音片段不完整，请重试。');
  }
  return { channels, sampleRate, bits, blockAlign };
}

function makeWavHeader({ channels, sampleRate, bits, blockAlign }, dataBytes) {
  if (dataBytes > 0xFFFFFFFF - 36) throw new Error('语音文件过大，无法保存。');
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const tag = (offset, text) => { for (let i = 0; i < text.length; i++) header[offset + i] = text.charCodeAt(i); };
  tag(0, 'RIFF');
  view.setUint32(4, dataBytes + 36, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  tag(36, 'data');
  view.setUint32(40, dataBytes, true);
  return header;
}

function combineWavSegments(segments) {
  if (!segments.length) throw new Error('没有收到有效的语音数据。');
  const format = segments[0].meta;
  const parts = [];
  let dataBytes = 0;
  // 句子切片来自独立 TTS 请求；中间垫 180ms 静音，让拼接处更自然。
  const gap = new Uint8Array(Math.round(format.sampleRate * format.blockAlign * 0.18));
  for (let i = 0; i < segments.length; i++) {
    const { blob, meta } = segments[i];
    if (meta.channels !== format.channels || meta.sampleRate !== format.sampleRate || meta.bits !== format.bits) {
      throw new Error('语音片段格式不一致，请重试。');
    }
    const pcmBytes = blob.size - 44;
    parts.push(blob.slice(44));
    dataBytes += pcmBytes;
    if (i < segments.length - 1 && gap.byteLength > 0) {
      parts.push(gap);
      dataBytes += gap.byteLength;
    }
  }
  const header = makeWavHeader(format, dataBytes);
  return new Blob([header, ...parts], { type: 'audio/wav' });
}

function loadLibrary() {
  try {
    const raw = JSON.parse(localStorage.getItem(LIBRARY_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter(it => it && typeof it === 'object').map(it => {
      // 旧版把 audio 塞进 localStorage；已知损坏时它是空串，顺手清掉占位字段。
      if (typeof it.audio === 'string' && it.audio.length === 0) delete it.audio;
      return it;
    });
  } catch (e) {
    return [];
  }
}

function persistLibrary(lib) {
  while (lib.length > 0) {
    try {
      localStorage.setItem(LIBRARY_KEY, JSON.stringify(lib));
      return true;
    } catch (e) {
      if (lib.length <= 1) return false;
      const dropped = lib.pop();
      if (dropped && dropped.id != null && dropped.hasAudio) removeAudioBlob(dropped.id).catch(() => {});
    }
  }
  return false;
}

function addLibraryEntry(entry) {
  const lib = loadLibrary();
  lib.unshift(entry);
  while (lib.length > LIBRARY_LIMIT) {
    const removed = lib.pop();
    if (removed && removed.id != null && removed.hasAudio) removeAudioBlob(removed.id).catch(() => {});
  }
  return persistLibrary(lib);
}

async function generateStory() {
  if (isGenerating) return;
  isGenerating = true;
  const btn = document.getElementById('generateBtn');
  const status = document.getElementById('status');
  if (btn) btn.disabled = true;
  hideBanner();
  status.textContent = '正在写故事……';
  const onStoryView = !document.getElementById('storyView').classList.contains('hidden');
  if (onStoryView) showAudioMessage('正在写新故事……');

  const payload = {
    deviceId,
    age: getChipValue('ageChips') || DEFAULT_AGE,
    duration: Number(getChipValue('durationChips') || DEFAULT_DURATION),
    theme: getChipValue('themeChips') || themes[0],
    protagonists: document.getElementById('protagonists')?.value || '',
    supporting: document.getElementById('supporting')?.value || '',
    englishLevel: getChipValue('englishChips') || DEFAULT_ENGLISH,
    bedtime: document.getElementById('bedtime')?.checked || false,
  };

  try {
    const res = await fetch('/api/story', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let data;
    try { data = await res.json(); } catch (e) { throw new Error('服务返回格式异常，请稍后重试。'); }
    if (!res.ok) throw new Error(data && data.error || '生成失败');
    if (!data.story) throw new Error('故事内容为空，请稍后重试。');
    if (!data.speech || !data.speech.token) throw new Error('服务未返回语音凭证，请刷新页面后重试。');

    const storyId = makeStoryId();
    currentStoryId = storyId;
    document.getElementById('storyTitle').textContent = `✨ ${payload.theme} · ${payload.duration}分钟`;
    document.getElementById('storyText').textContent = data.story;
    renderQuestion(data.story, payload.bedtime);
    showAudioMessage('正在合成语音……');
    status.textContent = '正在合成语音……';
    showStory();

    let blob = null;
    let audioError = null;
    let saved = false;
    try {
      const segmentCount = Number.isInteger(data.speech.segments) && data.speech.segments > 0 ? data.speech.segments : 1;
      const segments = [];
      for (let i = 0; i < segmentCount; i++) {
        if (String(currentStoryId) === String(storyId)) {
          showAudioMessage(`正在合成语音…（${i + 1}/${segmentCount}）`);
        }
        const segmentBlob = await fetchSpeechAudio(deviceId, data.speech.token, i);
        const meta = await inspectWavSegment(segmentBlob);
        segments.push({ blob: segmentBlob, meta });
      }
      blob = combineWavSegments(segments);
    } catch (err) {
      audioError = err;
      blob = null;
    }

    if (blob) {
      try {
        await saveAudioBlob({ id: storyId, blob, bytes: blob.size, type: blob.type || 'audio/wav', createdAt: Date.now() });
        saved = true;
      } catch (err) {
        console.warn('本地保存语音失败', err);
      }
      if (String(currentStoryId) === String(storyId)) {
        renderAudioBlob(blob);
        if (!saved) appendAudioNotice('语音已生成；但本机存储空间不足或不可用，本次播放后可能无法保留。');
      }
    } else if (String(currentStoryId) === String(storyId)) {
      showAudioMessage('语音合成失败：' + (audioError && audioError.message ? audioError.message : '请稍后重试。'), true);
    }

    const title = payload.theme + ' · ' + payload.duration + '分钟';
    const entry = {
      id: storyId,
      title,
      story: data.story,
      date: new Date().toLocaleString('zh-CN'),
      chars: data.chars || data.story.length,
      billedChars: data.billedChars || 0,
      hasAudio: saved,
      audioBytes: blob ? blob.size : 0,
      bedtime: !!payload.bedtime,
    };
    const metadataSaved = addLibraryEntry(entry);
    if (!metadataSaved && saved) {
      removeAudioBlob(storyId).catch(() => {});
      saved = false;
      if (String(currentStoryId) === String(storyId)) {
        appendAudioNotice('故事库写入空间不足，本条记录未保存；语音仅在本次打开期间可播放。');
      }
    }
    status.textContent = saved ? '故事和语音已保存到本机' : '故事已生成；语音未保存到本机';
  } catch (err) {
    const message = '生成失败：' + (err && err.message ? err.message : '请稍后重试');
    status.textContent = message;
    showBanner(message);
    if (!document.getElementById('storyView').classList.contains('hidden')) showAudioMessage(message, true);
  } finally {
    isGenerating = false;
    if (btn) btn.disabled = false;
  }
}

// ---------- 故事库 ----------

function renderLibrary() {
  const lib = loadLibrary();
  const list = document.getElementById('libraryList');
  list.replaceChildren();
  if (!lib.length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'color:#999;padding:20px 0;text-align:center;';
    empty.textContent = '还没有故事，先去生成一个吧';
    list.appendChild(empty);
    return;
  }

  lib.forEach(it => {
    const row = document.createElement('div');
    row.className = 'story-item';
    const meta = document.createElement('div');
    meta.className = 'meta';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = it.title || '故事';
    const date = document.createElement('div');
    date.className = 'date';
    const hasAudio = !!(it.hasAudio || it.audio);
    date.textContent = (it.date || '') + (hasAudio ? ' · 🎵 已存本机' : ' · 仅文字');
    meta.appendChild(title);
    meta.appendChild(date);

    const playBtn = document.createElement('button');
    playBtn.textContent = hasAudio ? '播放' : '查看';
    playBtn.addEventListener('click', () => openStoryFromLib(it.id));
    const delBtn = document.createElement('button');
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => deleteStory(it.id));

    row.appendChild(meta);
    row.appendChild(playBtn);
    row.appendChild(delBtn);
    list.appendChild(row);
  });
}

async function openStoryFromLib(id) {
  const it = loadLibrary().find(x => String(x.id) === String(id));
  if (!it) return;
  currentStoryId = it.id;
  document.getElementById('storyTitle').textContent = it.title || '故事';
  document.getElementById('storyText').textContent = it.story || '';
  renderQuestion(it.story || '', !!it.bedtime);
  showStory();
  showAudioMessage('正在读取本机语音……');

  let blob = null;
  if (it.hasAudio) {
    try {
      const rec = await readAudioBlob(it.id);
      if (rec && rec.blob instanceof Blob) blob = rec.blob;
    } catch (e) {}
  }
  if (!blob && it.audio) blob = legacyBase64ToBlob(it.audio);
  if (String(currentStoryId) !== String(it.id)) return;

  if (blob) {
    renderAudioBlob(blob, { autoplay: true });
  } else {
    showAudioMessage('这条故事的语音没有保存在本机，可重新生成。');
  }
}

async function deleteStory(id) {
  const lib = loadLibrary();
  const idx = lib.findIndex(x => String(x.id) === String(id));
  if (idx < 0) return;
  const removed = lib.splice(idx, 1)[0];
  persistLibrary(lib);
  try { await removeAudioBlob(removed.id); } catch (e) {}
  if (String(currentStoryId) === String(id)) {
    stopAudio();
    currentStoryId = null;
    const area = document.getElementById('audioArea');
    if (area) area.replaceChildren();
  }
  renderLibrary();
}
