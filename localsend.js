// localsend.js — встроенный клиент/сервер LocalSend (protocol v2.2).
// Отправка файлов на устройства LocalSend в локальной сети и приём файлов
// с подтверждением пользователя. Без внешних зависимостей (Node https/http/dgram).
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const dgram = require('dgram');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { Readable } = require('stream');

const VERSION = '2.2';
const DEFAULT_PORT = 53317;
const MCAST_ADDR = '224.0.0.167';
const ALIAS = 'ADB Wi-Fi Коннектор';
const CERT_PASS = 'localsend';

let ctx = null;
let ipcRegistered = false;
let tlsPfx = null;
function getTlsPfx() {
  if (!tlsPfx && state.certPath) {
    try { tlsPfx = fs.readFileSync(state.certPath); } catch (e) {}
  }
  return tlsPfx;
}

const state = {
  started: false,
  starting: null,
  alias: ALIAS,
  fingerprint: '',
  httpPort: DEFAULT_PORT,
  visible: true,
  devices: new Map(), // fingerprint -> device
  server: null,
  udp: null,
  announceTimer: null,
  scanTimer: null,
  scanning: false,
  lastScanAt: 0,
  pendingRequests: new Map(), // requestId -> session (ожидает решения пользователя)
  activeSession: null, // текущая сессия приёма
  downloadDir: '',
  certPath: '',
  certDerPath: '',
  autoAccept: true,
  history: [],
  historyFile: '',
  lastError: ''
};

function normalizeIp(ip) {
  ip = String(ip || '');
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

function sendEvent(obj) {
  try {
    if (ctx && typeof ctx.send === 'function') {
      ctx.send(Object.assign({ kind: 'localsend' }, obj));
    }
  } catch (e) {}
}

function logLine(msg) {
  sendEvent({ event: 'log', text: String(msg == null ? '' : msg) });
}

function loadHistory() {
  try {
    if (state.historyFile && fs.existsSync(state.historyFile)) {
      const raw = JSON.parse(fs.readFileSync(state.historyFile, 'utf8'));
      state.history = Array.isArray(raw) ? raw.filter(Boolean).slice(0, 100) : [];
    }
  } catch (e) { state.history = []; }
}
function saveHistory() {
  try {
    if (!state.historyFile) return;
    fs.mkdirSync(path.dirname(state.historyFile), { recursive: true });
    fs.writeFileSync(state.historyFile, JSON.stringify(state.history.slice(0, 100), null, 2), 'utf8');
  } catch (e) {}
}
function getHistory() { return state.history.slice(); }
function historyAdd(entries) {
  const arr = (Array.isArray(entries) ? entries : [entries]).filter(Boolean);
  if (!arr.length) return;
  const now = Date.now();
  // сохраняем хронологический порядок: новые записи сверху
  for (const e of arr.slice().reverse()) {
    state.history.unshift(Object.assign({
      id: crypto.randomBytes(6).toString('hex'),
      ts: now,
      direction: 'sent',
      peerAlias: '',
      peerIp: '',
      files: [],
      totalSize: 0,
      ok: true
    }, e));
  }
  if (state.history.length > 100) state.history.length = 100;
  saveHistory();
  sendEvent({ event: 'history', history: getHistory() });
}

function getLocalIPv4() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const [name, list] of Object.entries(ifs || {})) {
      for (const i of list || []) {
        if (i && i.family === 'IPv4' && !i.internal) {
          out.push({ iface: name, address: i.address, netmask: i.netmask });
        }
      }
    }
  } catch (e) {}
  return out;
}

function selfInfo() {
  return {
    alias: state.alias,
    version: VERSION,
    deviceModel: 'Windows',
    deviceType: 'desktop',
    fingerprint: state.fingerprint,
    port: state.httpPort,
    protocol: 'https',
    download: false
  };
}

function publicState() {
  return {
    started: state.started,
    alias: state.alias,
    fingerprint: state.fingerprint,
    port: state.httpPort,
    visible: state.visible,
    addresses: getLocalIPv4(),
    downloadDir: state.downloadDir,
    autoAccept: state.autoAccept,
    historyCount: state.history.length,
    error: state.lastError || '',
    devices: Array.from(state.devices.values()).sort((a, b) => String(a.alias).localeCompare(String(b.alias)))
  };
}

function emitState() {
  sendEvent({ event: 'state', state: publicState() });
}

function emitDevices() {
  sendEvent({ event: 'devices', devices: publicState().devices, self: publicState() });
}

function registerDevice(info, ip) {
  if (!info || typeof info !== 'object') return;
  const fp = String(info.fingerprint || '').trim();
  if (!fp || fp === state.fingerprint) return;
  ip = normalizeIp(ip);
  if (!ip) return;
  const port = Number(info.port) > 0 ? Number(info.port) : DEFAULT_PORT;
  const protocol = info.protocol === 'http' ? 'http' : 'https';
  const dev = {
    fingerprint: fp,
    alias: String(info.alias || 'Устройство LocalSend'),
    version: String(info.version || ''),
    deviceModel: String(info.deviceModel || ''),
    deviceType: String(info.deviceType || 'desktop'),
    ip,
    port,
    protocol,
    download: !!info.download,
    lastSeen: Date.now()
  };
  state.devices.set(fp, dev);
  emitDevices();
}

function mimeFor(file) {
  const ext = path.extname(file || '').toLowerCase();
  const map = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
    '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.heic': 'image/heic',
    '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
    '.pdf': 'application/pdf', '.zip': 'application/zip', '.rar': 'application/vnd.rar',
    '.7z': 'application/x-7z-compressed', '.apk': 'application/vnd.android.package-archive',
    '.txt': 'text/plain', '.json': 'application/json', '.html': 'text/html', '.htm': 'text/html',
    '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.exe': 'application/vnd.microsoft.portable-executable'
  };
  return map[ext] || 'application/octet-stream';
}

function statusError(status, text) {
  const t = String(text || '').trim().slice(0, 200);
  if (status === 401) return 'Получатель требует PIN-код (LocalSend PIN). Укажите PIN в настройках LocalSend на телефоне или отключите его.';
  if (status === 403) return 'Получатель отклонил передачу';
  if (status === 409) return 'У получателя уже идёт другая сессия передачи';
  if (status === 422) return 'Контрольная сумма не совпала (данные повреждены)';
  if (status === 429) return 'Слишком много запросов — повторите позже';
  return 'HTTP ' + status + (t ? ': ' + t : '');
}

// Универсальный JSON-запрос к устройству LocalSend (HTTPS с самоподписанным сертификатом).
function requestJson(dev, method, pathName, bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    const body = bodyObj === undefined || bodyObj === null ? null : Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const headers = { 'Accept': 'application/json' };
    if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(body.length); }
    const mod = dev.protocol === 'http' ? http : https;
    const options = {
      host: dev.ip, port: Number(dev.port) || DEFAULT_PORT, path: pathName, method,
      headers, timeout: timeoutMs || 3000, rejectUnauthorized: false
    };
    // LocalSend 1.16+ использует mutual TLS: без клиентского сертификата телефон
    // отвечает TLS alert certificate_required. Предъявляем свой self-signed PFX.
    if (mod === https) {
      const pfx = getTlsPfx();
      if (pfx) { options.pfx = pfx; options.passphrase = CERT_PASS; }
    }
    let done = false;
    const finish = (fn, val) => { if (!done) { done = true; fn(val); } };
    let req;
    try {
      req = mod.request(options, (res) => {
        const chunks = []; let total = 0;
        res.on('data', (c) => { if (total < 2 * 1024 * 1024) { chunks.push(c); total += c.length; } });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch (e) {}
          finish(resolve, { status: res.statusCode || 0, json, text });
        });
        res.on('error', (e) => finish(reject, e));
      });
    } catch (e) { return reject(e); }
    req.on('timeout', () => { try { req.destroy(new Error('тайм-аут')); } catch (e) {} });
    req.on('error', (e) => finish(reject, e));
    if (body) req.write(body);
    req.end();
  });
}

// Регистрация «нас» на устройстве (POST /register) с fallback http, если https не ответил.
async function registerWithPeer(dev) {
  let lastErr = null;
  for (const proto of [dev.protocol, dev.protocol === 'https' ? 'http' : 'https']) {
    try {
      const r = await requestJson(Object.assign({}, dev, { protocol: proto }), 'POST', '/api/localsend/v2/register', selfInfo(), 2500);
      if (r.status === 200 && r.json) {
        const info = Object.assign({}, r.json);
        if (!(Number(info.port) > 0)) info.port = Number(dev.port) || DEFAULT_PORT;
        if (!info.protocol) info.protocol = proto;
        registerDevice(info, dev.ip);
        return true;
      }
    } catch (e) { lastErr = e; }
  }
  if (lastErr) logLine('Не удалось ответить на объявление ' + dev.ip + ': ' + lastErr.message);
  return false;
}

function announce() {
  if (!state.started || !state.udp || !state.visible) return;
  try {
    const msg = Buffer.from(JSON.stringify(Object.assign(selfInfo(), { announce: true })), 'utf8');
    state.udp.send(msg, 0, msg.length, DEFAULT_PORT, MCAST_ADDR, () => {});
  } catch (e) {}
}

function handleUdp(msg, rinfo) {
  let info;
  try { info = JSON.parse(msg.toString('utf8')); } catch (e) { return; }
  if (!info || typeof info !== 'object') return;
  if (info.fingerprint === state.fingerprint) return; // своё объявление
  if (!info.alias && !info.fingerprint) return;
  const ip = normalizeIp(rinfo.address);
  const dev = {
    fingerprint: String(info.fingerprint || ''),
    alias: info.alias,
    version: info.version,
    deviceModel: info.deviceModel,
    deviceType: info.deviceType,
    port: Number(info.port) > 0 ? Number(info.port) : DEFAULT_PORT,
    protocol: info.protocol === 'http' ? 'http' : 'https',
    download: !!info.download
  };
  registerDevice(dev, ip);

  if (info.announce === true && state.visible) {
    // Основной ответ по спецификации — HTTP POST /register на адрес отправителя.
    registerWithPeer(dev).catch(() => {});
    // Резервный ответ по UDP (unicast, announce:false).
    try {
      const reply = Buffer.from(JSON.stringify(Object.assign(selfInfo(), { announce: false })), 'utf8');
      if (state.udp) state.udp.send(reply, 0, reply.length, rinfo.port, rinfo.address, () => {});
    } catch (e) {}
  }
}

/* ================= HTTP-сервер приёма ================= */

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limit) { reject(new Error('Слишком большой запрос')); try { req.destroy(); } catch (e) {} return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sanitizeFileName(name) {
  let n = String(name || '').replace(/\\/g, '/');
  n = n.substring(n.lastIndexOf('/') + 1);
  n = n.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!n || n === '.' || n === '..') n = 'file';
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(n)) n = '_' + n;
  return n.slice(0, 180);
}
// Безопасный относительный путь: папки из LocalSend сохраняются структурой,
// но никакие '..' и абсолютные пути не допускаются.
function sanitizeRelPath(name) {
  const parts = String(name || '').replace(/\\/g, '/').split('/').map(seg => sanitizeFileName(seg));
  return parts.filter(Boolean).join('/') || 'file';
}

function uniquePath(dir, fileName) {
  const ext = path.extname(fileName);
  const base = fileName.slice(0, fileName.length - ext.length);
  let candidate = path.join(dir, fileName);
  let i = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, base + ' (' + i + ')' + ext);
    i++;
  }
  return candidate;
}

function finishSession(s, reason) {
  if (!s) return;
  try { clearTimeout(s.decisionTimer); } catch (e) {}
  try { clearTimeout(s.sessionTimer); } catch (e) {}
  for (const [k, v] of Array.from(state.pendingRequests.entries())) {
    if (v === s) state.pendingRequests.delete(k);
  }
  if (state.activeSession === s) state.activeSession = null;
  if (reason === 'canceled') sendEvent({ event: 'incoming-canceled', requestId: s.requestId });
}

function respondIncoming(payload) {
  payload = payload || {};
  const s = state.pendingRequests.get(String(payload.requestId || ''));
  if (!s) return { ok: false, error: 'Запрос уже неактуален' };
  try { clearTimeout(s.decisionTimer); } catch (e) {}
  if (!payload.accept) {
    try { if (!s.res.writableEnded) { s.res.writeHead(403, { 'Content-Length': '0' }); s.res.end(); } } catch (e) {}
    finishSession(s, 'rejected');
    sendEvent({ event: 'incoming-closed', requestId: s.requestId, accepted: false });
    return { ok: true };
  }
  // Принято: выдаём токены на каждый файл и отвечаем 200.
  const tokens = {};
  for (const f of s.files.values()) tokens[f.id] = crypto.randomBytes(16).toString('hex');
  s.tokens = tokens;
  s.completed = new Set();
  s.received = [];
  try {
    if (!s.res.writableEnded) {
      const body = Buffer.from(JSON.stringify({ sessionId: s.sessionId, files: tokens }), 'utf8');
      s.res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
      s.res.end(body);
    }
  } catch (e) {
    finishSession(s);
    return { ok: false, error: e.message };
  }
  s.sessionTimer = setTimeout(() => {
    if (state.activeSession === s) {
      logLine('Сессия приёма от ' + s.fromInfo.alias + ' истекла по тайм-ауту');
      finishSession(s, 'timeout');
    }
  }, 10 * 60 * 1000);
  sendEvent({ event: 'incoming-accepted', requestId: s.requestId });
  return { ok: true };
}

function handlePrepareUpload(req, res, bodyBuf) {
  let body;
  try { body = JSON.parse(bodyBuf.toString('utf8') || '{}'); } catch (e) {
    res.writeHead(400, { 'Content-Length': '0' }); res.end(); return;
  }
  const fromIp = normalizeIp(req.socket.remoteAddress);
  const fromInfo = body.info && typeof body.info === 'object' ? body.info : { fingerprint: '', alias: 'Устройство' };
  try {
    registerDevice(Object.assign({ port: DEFAULT_PORT }, fromInfo), fromIp);
  } catch (e) {}
  if (!state.visible) {
    // Если пользователь отключил видимость — не принимаем новые сессии.
    res.writeHead(403, { 'Content-Length': '0' }); res.end(); return;
  }
  const rawFiles = body.files && typeof body.files === 'object' ? body.files : {};
  const ids = Object.keys(rawFiles);
  if (!ids.length) { res.writeHead(204); res.end(); return; }
  if (state.activeSession) { res.writeHead(409, { 'Content-Length': '0' }); res.end(); return; }

  const files = new Map();
  let totalSize = 0;
  for (const id of ids) {
    const f = rawFiles[id] || {};
    const meta = {
      id: String(id),
      fileName: sanitizeRelPath(f.fileName || id || 'file'),
      size: Math.max(0, Number(f.size) || 0),
      fileType: String(f.fileType || 'application/octet-stream'),
      sha256: typeof f.sha256 === 'string' ? f.sha256.toLowerCase() : '',
      preview: typeof f.preview === 'string' ? f.preview.slice(0, 16 * 1024) : ''
    };
    totalSize += meta.size;
    files.set(meta.id, meta);
  }
  const requestId = crypto.randomBytes(8).toString('hex');
  const session = {
    requestId,
    sessionId: crypto.randomBytes(16).toString('hex'),
    fromInfo: { alias: String(fromInfo.alias || 'Устройство'), deviceModel: String(fromInfo.deviceModel || ''), fingerprint: String(fromInfo.fingerprint || '') },
    fromIp,
    files, tokens: null, completed: new Set(), received: [],
    res, createdAt: Date.now()
  };
  // Автоприём (как «Быстрое сохранение» в LocalSend): сразу выдаём токены,
  // файлы пойдут в папку загрузок пользователя без подтверждения.
  if (state.autoAccept) {
    const tokens = {};
    for (const f of files.values()) tokens[f.id] = crypto.randomBytes(16).toString('hex');
    session.tokens = tokens;
    state.activeSession = session;
    try {
      const body = Buffer.from(JSON.stringify({ sessionId: session.sessionId, files: tokens }), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
      res.end(body);
    } catch (e) { finishSession(session); return; }
    session.sessionTimer = setTimeout(() => {
      if (state.activeSession === session) {
        logLine('Сессия приёма от ' + session.fromInfo.alias + ' истекла по тайм-ауту');
        finishSession(session, 'timeout');
      }
    }, 10 * 60 * 1000);
    sendEvent({
      event: 'incoming-auto-accepted',
      requestId,
      from: { alias: session.fromInfo.alias, deviceModel: session.fromInfo.deviceModel, ip: fromIp },
      files: Array.from(files.values()).map(f => ({ id: f.id, fileName: f.fileName, size: f.size, fileType: f.fileType, preview: f.preview || '' })),
      totalSize,
      dir: state.downloadDir
    });
    logLine('Автоприём от ' + session.fromInfo.alias + ': ' + files.size + ' файл(ов), ' + totalSize + ' байт → ' + state.downloadDir);
    return;
  }

  state.activeSession = session;
  state.pendingRequests.set(requestId, session);

  session.decisionTimer = setTimeout(() => {
    if (state.pendingRequests.get(requestId) === session) {
      try { if (!res.writableEnded) { res.writeHead(403, { 'Content-Length': '0' }); res.end(); } } catch (e) {}
      finishSession(session, 'timeout');
      sendEvent({ event: 'incoming-timeout', requestId });
    }
  }, 60000);

  sendEvent({
    event: 'incoming',
    requestId,
    from: { alias: session.fromInfo.alias, deviceModel: session.fromInfo.deviceModel, ip: fromIp },
    files: Array.from(files.values()).map(f => ({ id: f.id, fileName: f.fileName, size: f.size, fileType: f.fileType, preview: f.preview || '' })),
    totalSize,
    timeoutSec: 60
  });
  logLine('Входящий запрос от ' + session.fromInfo.alias + ': ' + files.size + ' файл(ов), ' + totalSize + ' байт');
}

function handleUpload(req, res, url) {
  const q = url.searchParams;
  const sessionId = q.get('sessionId') || '';
  const fileId = q.get('fileId') || '';
  const token = q.get('token') || '';
  const s = state.activeSession;
  if (!s || s.sessionId !== sessionId || !s.tokens) { res.writeHead(403, { 'Content-Length': '0' }); res.end(); req.resume(); return; }
  const meta = s.files.get(fileId);
  if (!meta || s.tokens[fileId] !== token || normalizeIp(req.socket.remoteAddress) !== s.fromIp) {
    res.writeHead(403, { 'Content-Length': '0' }); res.end(); req.resume(); return;
  }
  if (s.completed.has(fileId)) { res.writeHead(200, { 'Content-Length': '0' }); res.end(); req.resume(); return; }

  let target;
  try {
    fs.mkdirSync(state.downloadDir, { recursive: true });
    target = uniquePath(state.downloadDir, meta.fileName);
    fs.mkdirSync(path.dirname(target), { recursive: true });
  } catch (e) {
    res.writeHead(500, { 'Content-Length': '0' }); res.end(); req.resume(); return;
  }
  const tmp = target + '.part-' + Date.now();
  const out = fs.createWriteStream(tmp);
  const hash = crypto.createHash('sha256');
  let received = 0;
  let aborted = false;

  const cleanup = () => { try { out.destroy(); } catch (e) {} try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) {} };
  req.on('aborted', () => { aborted = true; cleanup(); });
  req.on('error', () => { aborted = true; cleanup(); });
  req.on('data', (chunk) => { received += chunk.length; hash.update(chunk); });
  out.on('error', () => {
    if (!aborted) { aborted = true; cleanup(); try { res.writeHead(500, { 'Content-Length': '0' }); res.end(); } catch (e) {} }
  });
  out.on('finish', () => {
    if (aborted) return;
    const sizeOk = meta.size > 0 ? received === meta.size : true;
    const shaOk = meta.sha256 ? hash.digest('hex') === meta.sha256 : true;
    if (!sizeOk || !shaOk) {
      try { fs.unlinkSync(tmp); } catch (e) {}
      try { res.writeHead(422, { 'Content-Length': '0' }); res.end(); } catch (e) {}
      return;
    }
    try { fs.renameSync(tmp, target); } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) {}
      try { res.writeHead(500, { 'Content-Length': '0' }); res.end(); } catch (e3) {}
      return;
    }
    s.completed.add(fileId);
    let relName = meta.fileName;
    try { relName = path.relative(state.downloadDir, target).replace(/\\/g, '/'); } catch (e) {}
    s.received.push({ fileName: relName || path.basename(target), size: received, path: target, preview: meta.preview || '' });
    try { res.writeHead(200, { 'Content-Length': '0' }); res.end(); } catch (e) {}
    if (s.completed.size >= s.files.size) {
      const recvTotal = s.received.reduce((a, f) => a + (Number(f.size) || 0), 0);
      historyAdd({
        direction: 'received',
        peerAlias: s.fromInfo.alias || 'Устройство',
        peerIp: s.fromIp,
        files: s.received.map(f => ({ name: f.fileName, size: f.size, preview: f.preview || '' })),
        totalSize: recvTotal,
        ok: true
      });
      sendEvent({
        event: 'received',
        requestId: s.requestId,
        from: { alias: s.fromInfo.alias, deviceModel: s.fromInfo.deviceModel, ip: s.fromIp },
        files: s.received.slice(),
        totalSize: recvTotal,
        dir: state.downloadDir
      });
      logLine('Принято файлов: ' + s.received.length + ' от ' + s.fromInfo.alias);
      finishSession(s);
    }
  });
  req.pipe(out);
}

function makeRequestHandler() {
  return (req, res) => {
    let url;
    try { url = new URL(req.url, 'https://localhost'); } catch (e) { res.writeHead(400); res.end(); return; }
    const p = url.pathname;
    const method = req.method || 'GET';
    const jsonHead = (code, obj) => {
      const b = Buffer.from(JSON.stringify(obj), 'utf8');
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': String(b.length), 'Cache-Control': 'no-store' });
      res.end(b);
    };
    try {
      if (method === 'GET' && p === '/api/localsend/v2/info') return jsonHead(200, selfInfo());
      if (method === 'POST' && p === '/api/localsend/v2/register') {
        return readBody(req, 256 * 1024).then((buf) => {
          try {
            const info = JSON.parse(buf.toString('utf8') || '{}');
            registerDevice(Object.assign({ port: DEFAULT_PORT }, info), normalizeIp(req.socket.remoteAddress));
          } catch (e) {}
          jsonHead(200, selfInfo());
        }).catch(() => { try { res.writeHead(400); res.end(); } catch (e) {} });
      }
      if (method === 'POST' && p === '/api/localsend/v2/prepare-upload') {
        return readBody(req, 4 * 1024 * 1024).then((buf) => handlePrepareUpload(req, res, buf))
          .catch(() => { try { res.writeHead(400); res.end(); } catch (e) {} });
      }
      if (method === 'POST' && p === '/api/localsend/v2/upload') {
        return handleUpload(req, res, url);
      }
      if (method === 'POST' && p === '/api/localsend/v2/cancel') {
        const sid = url.searchParams.get('sessionId') || '';
        const s = state.activeSession;
        if (s && s.sessionId === sid) finishSession(s, 'canceled');
        res.writeHead(200, { 'Content-Length': '0' }); res.end(); return;
      }
      res.writeHead(404, { 'Content-Length': '0' }); res.end();
    } catch (e) {
      try { if (!res.headersSent) res.writeHead(500); res.end(); } catch (e2) {}
    }
  };
}

function startServer() {
  return new Promise(async (resolve, reject) => {
    let pfx;
    try { pfx = fs.readFileSync(state.certPath); } catch (e) { return reject(new Error('Не найден сертификат LocalSend: ' + state.certPath)); }
    const handler = makeRequestHandler();
    const ports = [DEFAULT_PORT, 53318, 53319, 53320];
    let lastErr = null;
    for (const port of ports) {
      try {
        await new Promise((res2, rej2) => {
          const srv = https.createServer({ pfx, passphrase: CERT_PASS, minVersion: 'TLSv1.2' }, handler);
          const onErr = (e) => { try { srv.close(); } catch (x) {} rej2(e); };
          srv.once('error', onErr);
          srv.listen(port, '0.0.0.0', () => {
            srv.removeListener('error', onErr);
            srv.on('error', (e) => logLine('Сервер LocalSend: ' + e.message));
            state.server = srv;
            state.httpPort = port;
            res2();
          });
        });
        return resolve();
      } catch (e) { lastErr = e; }
    }
    reject(new Error('Не удалось открыть порт LocalSend (53317–53320): ' + (lastErr && lastErr.message)));
  });
}

function startUdp() {
  return new Promise((resolve) => {
    let sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); }
    catch (e) { logLine('UDP: ' + e.message); return resolve(false); }
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    sock.on('error', (e) => {
      logLine('UDP-обнаружение недоступно: ' + e.message + ' (поиск по локальной сети всё равно работает)');
      if (!state.started) { try { sock.close(); } catch (x) {} }
      done(false);
    });
    sock.on('message', (msg, rinfo) => handleUdp(msg, rinfo));
    sock.bind(DEFAULT_PORT, '0.0.0.0', () => {
      state.udp = sock;
      let joined = false;
      for (const i of getLocalIPv4()) {
        try { sock.addMembership(MCAST_ADDR, i.address); joined = true; } catch (e) {}
      }
      if (!joined) { try { sock.addMembership(MCAST_ADDR); joined = true; } catch (e) {} }
      try { sock.setMulticastTTL(4); } catch (e) {}
      try { sock.setMulticastLoopback(true); } catch (e) {}
      logLine(joined ? 'UDP-обнаружение запущено на ' + MCAST_ADDR + ':' + DEFAULT_PORT : 'UDP-обнаружение: не удалось присоединиться к группе');
      announce();
      done(true);
    });
  });
}

/* ================= Поиск устройств по подсети (legacy discovery) ================= */

function subnetPrefixes() {
  const out = new Set();
  for (const i of getLocalIPv4()) {
    // виртуальные адаптеры (Hyper-V, WSL, VirtualBox, VMware) не сканируем — там нет телефонов
    if (/vEthernet|Hyper-V|WSL|VirtualBox|VMware|Docker|Loopback|Tailscale|ZeroTier/i.test(String(i.iface || ''))) continue;
    const a = i.address.split('.').map(Number);
    if (a.length !== 4 || a.some(n => !(n >= 0 && n <= 255))) continue;
    if (a[0] === 169 && a[1] === 254) continue; // link-local
    // Сканируем только частные сети /24
    const priv = a[0] === 10 || (a[0] === 192 && a[1] === 168) || (a[0] === 172 && a[1] >= 16 && a[1] <= 31);
    if (!priv) continue;
    out.add(a[0] + '.' + a[1] + '.' + a[2] + '.');
  }
  return Array.from(out);
}

async function probeHost(ip) {
  for (const proto of ['https', 'http']) {
    try {
      const r = await requestJson({ ip, port: DEFAULT_PORT, protocol: proto }, 'POST', '/api/localsend/v2/register', selfInfo(), 500);
      if (r.status === 200 && r.json && r.json.fingerprint) {
        const info = Object.assign({}, r.json);
        if (!(Number(info.port) > 0)) info.port = DEFAULT_PORT;
        if (!info.protocol) info.protocol = proto;
        registerDevice(info, ip);
        return true;
      }
    } catch (e) {}
  }
  return false;
}

async function scanSubnet() {
  if (state.scanning) return;
  state.scanning = true;
  try {
    const prefixes = subnetPrefixes();
    const own = new Set(getLocalIPv4().map(i => i.address));
    const hosts = [];
    for (const pre of prefixes) {
      for (let n = 1; n <= 254; n++) {
        const ip = pre + n;
        if (!own.has(ip)) hosts.push(ip);
      }
    }
    logLine('Поиск LocalSend в локальной сети (' + hosts.length + ' адресов)…');
    const conc = 40;
    let idx = 0;
    const worker = async () => {
      while (idx < hosts.length) {
        const ip = hosts[idx++];
        if (!state.started) return;
        await probeHost(ip);
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, hosts.length) }, () => worker()));
    state.lastScanAt = Date.now();
    logLine('Поиск завершён, устройств найдено: ' + state.devices.size);
  } catch (e) {
    logLine('Ошибка поиска: ' + e.message);
  } finally {
    state.scanning = false;
    emitState();
    emitDevices();
  }
}

function refreshDiscovery() {
  announce();
  setTimeout(() => { scanSubnet(); }, 200);
  return { ok: true };
}

/* ================= Отправка файлов ================= */

async function uploadFile(dev, sessionId, file, token, onProgress) {
  return new Promise((resolve, reject) => {
    const mod = dev.protocol === 'http' ? http : https;
    const q = '/api/localsend/v2/upload?sessionId=' + encodeURIComponent(sessionId) +
      '&fileId=' + encodeURIComponent(file.id) + '&token=' + encodeURIComponent(token);
    const upOpts = {
      host: dev.ip, port: Number(dev.port) || DEFAULT_PORT, path: q, method: 'POST',
      rejectUnauthorized: false,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size), 'Accept': '*/*' }
    };
    if (mod === https) {
      const pfx = getTlsPfx();
      if (pfx) { upOpts.pfx = pfx; upOpts.passphrase = CERT_PASS; }
    }
    const req = mod.request(upOpts, (res) => {
      const chunks = []; let n = 0;
      res.on('data', c => { if (n < 4096) { chunks.push(c); n += c.length; } });
      res.on('end', () => {
        if (res.statusCode === 200 || res.statusCode === 204) return resolve();
        reject(new Error(statusError(res.statusCode, Buffer.concat(chunks).toString('utf8'))));
      });
      res.on('error', reject);
    });
    req.setTimeout(5 * 60 * 1000, () => { try { req.destroy(new Error('Тайм-аут отправки файла ' + file.fileName)); } catch (e) {} });
    req.on('error', reject);
    let sent = 0, lastPct = -1, lastEmit = 0, finished = false;
    const stream = file.buffer ? Readable.from([file.buffer]) : fs.createReadStream(file.path);
    stream.on('data', (chunk) => {
      sent += chunk.length;
      const pct = file.size ? Math.floor(sent / file.size * 100) : 100;
      const now = Date.now();
      if (pct !== lastPct || now - lastEmit > 300) {
        lastPct = pct; lastEmit = now;
        try { onProgress && onProgress(sent, file.size); } catch (e) {}
      }
    });
    stream.on('error', (e) => { try { req.destroy(); } catch (x) {} if (!finished) { finished = true; reject(e); } });
    req.on('close', () => { try { stream.destroy(); } catch (e) {} });
    stream.pipe(req);
  });
}

function prepareSendInfo() {
  return selfInfo();
}

async function sendFiles(payload) {
  payload = payload || {};
  const targetFps = Array.isArray(payload.targets) ? payload.targets.map(String) : [];
  const rawFiles = Array.isArray(payload.files) ? payload.files : [];
  const rawTexts = Array.isArray(payload.texts) ? payload.texts.map(x => String(x == null ? '' : x)).filter(t => t.length > 0) : [];
  if (!targetFps.length) return { ok: false, error: 'Не выбран получатель' };
  if (!rawFiles.length && !rawTexts.length) return { ok: false, error: 'Не выбраны файлы или текст для отправки' };
  const targets = targetFps.map(fp => state.devices.get(fp)).filter(Boolean);
  if (!targets.length) return { ok: false, error: 'Устройства не найдены в сети — обновите список' };

  const fileInfos = [];
  for (const item of rawFiles) {
    const p = typeof item === 'string' ? item : (item && item.path ? String(item.path) : '');
    if (!p) continue;
    let st;
    try { st = fs.statSync(p); } catch (e) { return { ok: false, error: 'Файл не найден: ' + path.basename(p) }; }
    if (!st.isFile()) continue;
    const customName = (item && typeof item === 'object' && item.name) ? String(item.name) : path.basename(p);
    fileInfos.push({
      id: crypto.randomBytes(8).toString('hex'),
      path: p,
      fileName: sanitizeRelPath(customName),
      size: st.size,
      fileType: mimeFor(customName)
    });
  }
  // Текстовые сообщения, как в оригинальном LocalSend: один .txt файл с preview.
  for (const text of rawTexts) {
    const buf = Buffer.from(text, 'utf8');
    const rnd = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    fileInfos.push({
      id: crypto.randomBytes(8).toString('hex'),
      path: null,
      buffer: buf,
      fileName: rnd + '.txt',
      size: buf.length,
      fileType: 'text/plain',
      previewText: text
    });
  }
  if (!fileInfos.length) return { ok: false, error: 'Нет файлов для отправки' };

  const filesMeta = {};
  const singleText = fileInfos.length === 1 && fileInfos[0].fileType === 'text/plain' && typeof fileInfos[0].previewText === 'string' && fileInfos[0].size <= 16 * 1024;
  for (const f of fileInfos) {
    const meta = { id: f.id, fileName: f.fileName, size: f.size, fileType: f.fileType };
    if (singleText) meta.preview = f.previewText;
    filesMeta[f.id] = meta;
  }
  const totalBytesAll = fileInfos.reduce((a, f) => a + f.size, 0);
  const results = [];
  const histEntries = [];
  const histFiles = () => fileInfos.map(f => ({ name: f.fileName, size: f.size, preview: f.previewText ? f.previewText.slice(0, 500) : '' }));

  for (let ti = 0; ti < targets.length; ti++) {
    const dev = targets[ti];
    logLine('Отправка на ' + dev.alias + ' (' + dev.ip + '): ' + fileInfos.length + ' файл(ов)');
    sendEvent({
      event: 'send-progress', phase: 'prepare', target: dev.alias, targetIndex: ti, targetCount: targets.length,
      fileIndex: 0, fileCount: fileInfos.length, fileName: '', sent: 0, total: totalBytesAll, pct: 0
    });
    try {
      const prep = await requestJson(dev, 'POST', '/api/localsend/v2/prepare-upload',
        { info: prepareSendInfo(), files: filesMeta }, 60000);
      if (prep.status === 204) {
        const note = singleText ? 'сообщение доставлено' : 'уже есть у получателя';
        results.push({ ok: true, alias: dev.alias, skipped: true, message: singleText ? 'Сообщение доставлено' : 'Получатель уже имеет эти файлы' });
        histEntries.push({ direction: 'sent', peerAlias: dev.alias, peerIp: dev.ip, files: histFiles(), totalSize: totalBytesAll, ok: true, note });
        logLine(dev.alias + ': ' + note + ' (204)');
        continue;
      }
      if (prep.status !== 200 || !prep.json || !prep.json.sessionId) {
        throw new Error(statusError(prep.status, prep.text));
      }
      const sessionId = String(prep.json.sessionId);
      const tokens = prep.json.files && typeof prep.json.files === 'object' ? prep.json.files : {};
      let targetSent = 0;
      for (let i = 0; i < fileInfos.length; i++) {
        const f = fileInfos[i];
        const token = tokens[f.id];
        if (!token) throw new Error('Получатель не принял файл: ' + f.fileName);
        sendEvent({
          event: 'send-progress', phase: 'upload', target: dev.alias, targetIndex: ti, targetCount: targets.length,
          fileIndex: i + 1, fileCount: fileInfos.length, fileName: f.fileName,
          sent: targetSent, total: totalBytesAll, pct: Math.round(targetSent / Math.max(1, totalBytesAll) * 100)
        });
        await uploadFile(dev, sessionId, f, token, (sent) => {
          const totalSent = targetSent + sent;
          sendEvent({
            event: 'send-progress', phase: 'upload', target: dev.alias, targetIndex: ti, targetCount: targets.length,
            fileIndex: i + 1, fileCount: fileInfos.length, fileName: f.fileName,
            sent: totalSent, total: totalBytesAll, pct: Math.round(totalSent / Math.max(1, totalBytesAll) * 100)
          });
        });
        targetSent += f.size;
      }
      results.push({ ok: true, alias: dev.alias, files: fileInfos.length, bytes: totalBytesAll });
      histEntries.push({ direction: 'sent', peerAlias: dev.alias, peerIp: dev.ip, files: histFiles(), totalSize: totalBytesAll, ok: true });
      logLine('✓ ' + dev.alias + ': отправлено ' + fileInfos.length + ' файл(ов), ' + totalBytesAll + ' байт');
      sendEvent({ event: 'send-progress', phase: 'done', target: dev.alias, targetIndex: ti, targetCount: targets.length, fileIndex: fileInfos.length, fileCount: fileInfos.length, fileName: '', sent: totalBytesAll, total: totalBytesAll, pct: 100 });
    } catch (e) {
      results.push({ ok: false, alias: dev.alias, error: e.message });
      histEntries.push({ direction: 'sent', peerAlias: dev.alias, peerIp: dev.ip, files: histFiles(), totalSize: totalBytesAll, ok: false, error: e.message });
      logLine('✗ ' + dev.alias + ': ' + e.message);
      sendEvent({ event: 'send-progress', phase: 'error', target: dev.alias, targetIndex: ti, targetCount: targets.length, fileName: '', sent: 0, total: totalBytesAll, pct: 0, error: e.message });
    }
  }
  if (histEntries.length) historyAdd(histEntries);
  sendEvent({ event: 'send-done', results });
  return { ok: true, results };
}

/* ================= Управление ================= */

async function start() {
  if (state.started) return publicState();
  if (state.starting) return state.starting;
  state.starting = (async () => {
    state.lastError = '';
    try {
      if (!state.certPath || !fs.existsSync(state.certPath)) {
        throw new Error('Не найден сертификат LocalSend localsend-cert.pfx');
      }
      if (!state.downloadDir) state.downloadDir = path.join(os.homedir(), 'Downloads');
      try { fs.mkdirSync(state.downloadDir, { recursive: true }); } catch (e) {}
      try {
        // LocalSend использует SHA-256 сертификата (DER), а не PFX-контейнера:
        // телефон сверяет этот fingerprint с отпечатком TLS-сертификата сервера.
        const derPath = state.certDerPath || state.certPath.replace(/\.pfx$/i, '.der');
        const certBytes = fs.existsSync(derPath) ? fs.readFileSync(derPath) : fs.readFileSync(state.certPath);
        state.fingerprint = crypto.createHash('sha256').update(certBytes).digest('hex').toUpperCase();
      } catch (e) { state.fingerprint = crypto.randomBytes(16).toString('hex').toUpperCase(); }

      await startServer();
      state.started = true;
      await startUdp();
      announce();
      state.announceTimer = setInterval(() => announce(), 12000);
      state.scanTimer = setTimeout(() => { scanSubnet().catch(() => {}); }, 500);
      logLine('LocalSend запущен: HTTPS-порт ' + state.httpPort + ', папка приёма ' + state.downloadDir);
      emitState();
      return publicState();
    } catch (e) {
      state.started = false;
      state.lastError = e.message || String(e);
      logLine('Ошибка запуска LocalSend: ' + state.lastError);
      emitState();
      return publicState();
    } finally {
      state.starting = null;
    }
  })();
  return state.starting;
}

function stop() {
  try { if (state.announceTimer) clearInterval(state.announceTimer); } catch (e) {}
  try { if (state.scanTimer) clearTimeout(state.scanTimer); } catch (e) {}
  state.announceTimer = null; state.scanTimer = null;
  try { if (state.udp) state.udp.close(); } catch (e) {}
  state.udp = null;
  try { if (state.server) state.server.close(); } catch (e) {}
  state.server = null;
  for (const s of state.pendingRequests.values()) {
    try { if (s.res && !s.res.writableEnded) { s.res.writeHead(403); s.res.end(); } } catch (e) {}
  }
  state.pendingRequests.clear();
  state.activeSession = null;
  state.started = false;
}

function setVisible(v) {
  state.visible = !!v;
  if (state.visible) { announce(); setTimeout(() => scanSubnet().catch(() => {}), 200); }
  emitState();
  return publicState();
}

function setAutoAccept(v) {
  state.autoAccept = !!v;
  emitState();
  return publicState();
}

function setDownloadDir(dir) {
  dir = String(dir || '').trim();
  if (!dir) return publicState();
  try {
    fs.mkdirSync(dir, { recursive: true });
    state.downloadDir = dir;
    state.lastError = '';
    logLine('Папка сохранения LocalSend: ' + dir);
    emitState();
  } catch (e) {
    state.lastError = 'Не удалось использовать папку «' + dir + '»: ' + e.message;
    logLine('Ошибка папки сохранения: ' + state.lastError);
  }
  return publicState();
}

function init(ipcMain, opts) {
  ctx = opts || {};
  state.certPath = ctx.certPath || path.join(__dirname, 'localsend-cert.pfx');
  state.certDerPath = ctx.certDerPath || state.certPath.replace(/\.pfx$/i, '.der');
  state.downloadDir = ctx.downloadDir || path.join(os.homedir(), 'Downloads');
  state.historyFile = ctx.historyFile || path.join(ctx.saveDir || os.homedir(), 'LocalSend-история.json');
  state.autoAccept = ctx.autoAccept !== false;
  loadHistory();
  if (!ipcRegistered) {
    ipcRegistered = true;
    ipcMain.handle('localsend:start', async () => await start());
    ipcMain.handle('localsend:get-state', async () => publicState());
    ipcMain.handle('localsend:refresh', async () => refreshDiscovery());
    ipcMain.handle('localsend:set-visible', async (_e, v) => setVisible(v));
    ipcMain.handle('localsend:set-auto-accept', async (_e, v) => {
      const st = setAutoAccept(v);
      try { if (ctx.onAutoAcceptChange) ctx.onAutoAcceptChange(state.autoAccept); } catch (e) {}
      return st;
    });
    ipcMain.handle('localsend:get-history', async () => ({ ok: true, history: getHistory() }));
    ipcMain.handle('localsend:send', async (_e, payload) => await sendFiles(payload));
    ipcMain.handle('localsend:respond', async (_e, payload) => respondIncoming(payload));
    ipcMain.handle('localsend:open-folder', async () => {
      try { if (ctx.openPath) await ctx.openPath(state.downloadDir); return { ok: true, dir: state.downloadDir }; }
      catch (e) { return { ok: false, error: e.message }; }
    });
  }
  return { start, stop, getState: publicState, getHistory, refresh: refreshDiscovery, sendFiles, respondIncoming, setVisible, setAutoAccept, setDownloadDir };
}

module.exports = { init, start, stop, getState: publicState, getHistory, refresh: refreshDiscovery, sendFiles, respondIncoming, setVisible, setAutoAccept, setDownloadDir };
