'use strict';

/*
 * WPS 表单抢提交助手 —— 零依赖 Node.js 服务端
 * 功能与 wps-form-prefill-helper.user.js v1.0.4 对齐：
 *  - 支持 input / telphone 文本题（telphone + isCheckPhone 视为不支持）
 *  - 支持 select 单选 / 多选
 *  - 服务端按北京时间定时提交一次，失败不重试
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8000;
const HOST = '0.0.0.0';
const TMP_ROOT = process.env.TMPDIR || '/tmp';
const DATA_DIR = path.join(TMP_ROOT, 'wps-form-grabber');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const PUBLIC_ROOT = path.resolve(PUBLIC_DIR);

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BJ_OFFSET = 8 * 3600 * 1000;
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const MAX_EVENTS = 200;
const LOGIN_WINDOW = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;

// 固定账号（已移除注册功能）。盐值与哈希预先计算，密码不落明文。
const FIXED_ACCOUNTS = [
  {
    username: 'xtq',
    salt: 'e2b0070574a3508019716a9104eee65d',
    hash: 'f11323951968366f0b7c6b3c4297d671f8895c52a67f438b84ee470c9c1d848faa8582f5a55f0e42727506224bef0c605ec47c1ac793a4ce86e9127d6a9c1b14',
  },
  {
    username: 'ljx',
    salt: '8c200d01a5326a4cd4080f8eca7d01e4',
    hash: 'f80fce47c01ad09278d15ee6c43665950b8fd5831ac19928212ba5f526a929bf9c8b89202a1dcda4504fd31c750a09adf3fa81427ba205fdd269598a3abefc95',
  },
  {
    username: 'flb',
    salt: 'dea5a85de1c7919c41038a3cd2822869',
    hash: 'e6ba4a0a577a0e97205101a7d97b81e52b9801d3821552149b2687972683cefbb730c7a45c5563b575737e9c3e1b6cc2fcecb3e9ec9916b26d5f00200c3011f1',
  },
  {
    username: 'pkz',
    salt: '7c7418cb4b9f75dcbe603f1940d07d08',
    hash: '29d8b4011806769104174f4b9eef6d2ca5df42ae22c9c96718b0bf3a3af07517a251928ac79c2dc871579aac8f5fa7381564ad73cd41493a774071798f7804c7',
  },
  {
    username: 'chen.',
    salt: '6031d00c276f69eb9dadbbe6522cfb61',
    hash: 'a36cffb5537f5ae82d0720bbc7eb413ee3733dc30a0e73d7b82fad398d3e40753904f2c5199d303b2256f7e0dac85be460fe76004763e4f5f79b5ca9737d19b1',
  },
  {
    username: 'Jaison',
    salt: '2355e1fb33342bad1ed4b99cb4392caa',
    hash: 'a582ec8fcdda6115a43b2806dc14454388f8a9026b3db38535460abd37ebffb9341103ee54a3a244ad77c2a77e431ab91d4eaca7fae4175f3b37b5a7d9f3c521',
  },
  {
    username: 'kwz',
    salt: '2e999bcc796f0da60e37eeddcf6d7798',
    hash: 'a283af3c085d90111924f206edb01f5ff5627ace3464c9b3322ce71f2892c694a991bb0bdc3eb89d1372ae0cc08bdd469c7eb8f143ef02d878c5c630fbf8677a',
  },
];

// 登录时大小写不敏感，但返回规范用户名。
const FIXED_BY_LOWER = new Map(FIXED_ACCOUNTS.map((account) => [account.username.toLowerCase(), account]));

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function bjText(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '未设置';
  return new Date(n + BJ_OFFSET).toISOString().slice(0, 19).replace('T', ' ');
}

function clampSkew(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-5000, Math.min(5000, Math.round(n)));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key.toString('hex'));
    });
  });
}

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a), 'hex');
  const right = Buffer.from(String(b), 'hex');
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

// ---------------------------------------------------------------------------
// 数据存储（只保存账号 / 会话 / 预填；WPS Cookie 仅存内存）
// ---------------------------------------------------------------------------

let data = emptyStore();

function emptyStore() {
  return {
    users: Object.create(null),
    sessions: Object.create(null),
    profiles: Object.create(null),
    wpsSessions: Object.create(null),
    tasks: Object.create(null),
  };
}

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const next = emptyStore();
    if (raw && typeof raw.users === 'object') {
      for (const [name, user] of Object.entries(raw.users || {})) next.users[name] = user;
    }
    if (raw && typeof raw.sessions === 'object') {
      for (const [id, session] of Object.entries(raw.sessions || {})) next.sessions[id] = session;
    }
    if (raw && typeof raw.profiles === 'object') {
      for (const [name, forms] of Object.entries(raw.profiles || {})) {
        const store = Object.create(null);
        if (forms && typeof forms === 'object') for (const [key, value] of Object.entries(forms)) store[key] = value;
        next.profiles[name] = store;
      }
    }
    if (raw && typeof raw.wpsSessions === 'object') {
      for (const [name, session] of Object.entries(raw.wpsSessions || {})) next.wpsSessions[name] = session;
    }
    if (raw && typeof raw.tasks === 'object') {
      for (const [name, task] of Object.entries(raw.tasks || {})) next.tasks[name] = task;
    }
    data = next;
  } catch (_) {
    data = emptyStore();
  }
}

let saveTimer = null;
let saveDirty = false;

function scheduleSave() {
  saveDirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSave().catch((err) => console.error('[save]', err && err.message ? err.message : err));
  }, 150);
  if (saveTimer.unref) saveTimer.unref();
}

// 串行写盘，避免多个请求同时 rename 同一个临时文件。
let saveChain = Promise.resolve();

function flushSave(force = false) {
  saveChain = saveChain
    .then(() => doFlush(force))
    .catch((err) => console.error('[save] 写入数据失败：', err && err.message ? err.message : err));
  return saveChain;
}

async function doFlush(force) {
  if (!saveDirty && !force) return;
  saveDirty = false;
  const payload = JSON.stringify({
    users: data.users,
    sessions: data.sessions,
    profiles: data.profiles,
    wpsSessions: data.wpsSessions,
    tasks: data.tasks,
  });
  try {
    await fsp.mkdir(DATA_DIR, { recursive: true });
    const tmp = `${DATA_FILE}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, payload);
    await fsp.rename(tmp, DATA_FILE);
  } catch (err) {
    saveDirty = true;
    throw err;
  }
}

function pruneSessions() {
  const now = Date.now();
  for (const [id, session] of Object.entries(data.sessions)) {
    if (!session || typeof session !== 'object' || !session.expiresAt || session.expiresAt <= now || !data.users[session.username]) {
      delete data.sessions[id];
    }
  }
}

// ---------------------------------------------------------------------------
// 账号与会话
// ---------------------------------------------------------------------------

// 只保留固定账号：重置用户表、清理非固定账号的会话/预填/会话/任务。
function seedFixedAccounts() {
  const users = Object.create(null);
  for (const account of FIXED_ACCOUNTS) {
    const existing = data.users[account.username];
    users[account.username] = {
      salt: account.salt,
      hash: account.hash,
      createdAt: (existing && existing.createdAt) || Date.now(),
      deviceId: (existing && existing.deviceId) || crypto.randomBytes(18).toString('base64url'),
    };
  }
  data.users = users;

  const isFixed = (name) => {
    const account = FIXED_BY_LOWER.get(String(name || '').toLowerCase());
    return !!account && account.username === name;
  };
  for (const id of Object.keys(data.sessions)) {
    const session = data.sessions[id];
    if (!session || !isFixed(session.username)) delete data.sessions[id];
  }
  for (const name of Object.keys(data.profiles)) {
    if (!isFixed(name)) delete data.profiles[name];
  }
  for (const name of Object.keys(data.wpsSessions)) {
    if (!isFixed(name)) delete data.wpsSessions[name];
  }
  for (const name of Object.keys(data.tasks)) {
    if (!isFixed(name)) delete data.tasks[name];
  }
  scheduleSave();
}

function createSession(username) {
  pruneSessions();
  const sid = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  data.sessions[sha256(sid)] = { username, createdAt: now, expiresAt: now + SESSION_TTL };
  scheduleSave();
  return sid;
}

function readCookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return '';
}

function currentUser(req) {
  const sid = readCookieValue(req.headers.cookie, 'sid');
  if (!sid) return null;
  const key = sha256(sid);
  const session = data.sessions[key];
  if (!session) return null;
  if (!session.expiresAt || session.expiresAt <= Date.now() || !data.users[session.username]) {
    delete data.sessions[key];
    scheduleSave();
    return null;
  }
  const user = data.users[session.username];
  return {
    username: session.username,
    createdAt: user.createdAt || 0,
    deviceId: user.deviceId || '',
  };
}

function setSessionCookie(res, req, sid) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = proto === 'https' || !!req.socket.encrypted;
  res.setHeader(
    'Set-Cookie',
    `sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL / 1000)}${secure ? '; Secure' : ''}`,
  );
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

function ensureDeviceId(username) {
  const user = data.users[username];
  if (!user) throw new HttpError(401, '请先登录');
  if (!user.deviceId || typeof user.deviceId !== 'string') {
    user.deviceId = crypto.randomBytes(18).toString('base64url');
    scheduleSave();
  }
  return user.deviceId;
}

// 登录失败限流
const loginFails = new Map();

function loginKey(req, username) {
  return `${req.socket.remoteAddress || 'unknown'}|${String(username).toLowerCase()}`;
}

function assertLoginAllowed(key) {
  const record = loginFails.get(key);
  if (!record) return;
  if (record.resetAt <= Date.now()) {
    loginFails.delete(key);
    return;
  }
  if (record.count >= LOGIN_MAX_FAILS) {
    throw new HttpError(429, '登录尝试过多，请 10 分钟后再试');
  }
}

function recordLoginFailure(key) {
  const now = Date.now();
  let record = loginFails.get(key);
  if (!record || record.resetAt <= now) record = { count: 0, resetAt: now + LOGIN_WINDOW };
  record.count += 1;
  loginFails.set(key, record);
}

// ---------------------------------------------------------------------------
// Cookie 输入解析（纯 Cookie / cURL / JSON / 原始头 / Application 表格）
// ---------------------------------------------------------------------------

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function parseCookieInput(raw) {
  let text = String(raw == null ? '' : raw).trim();
  if (!text) return { cookie: '', names: [] };

  if (/^(?:curl|wget)\b/i.test(text) || /(?:^|\s)(?:-H|--header|-b|--cookie)\s/.test(text)) {
    const found = [];
    let match;
    const headerRe = /(?:-H|--header)\s+(['"])([\s\S]*?)\1/g;
    while ((match = headerRe.exec(text))) {
      const header = match[2];
      const idx = header.indexOf(':');
      if (idx > 0 && /^cookie$/i.test(header.slice(0, idx).trim())) found.push(header.slice(idx + 1).trim());
    }
    const cookieRe = /(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/g;
    while ((match = cookieRe.exec(text))) found.push(match[2]);
    if (found.length) {
      text = found.join('; ');
    } else {
      const bare = text.match(/(?:-b|--cookie)\s+([^\s'"]+)/);
      if (bare) text = bare[1];
    }
  }

  text = text.replace(/^\s*cookie\s*:\s*/i, '');

  if (/^[[{]/.test(text)) {
    try {
      const strings = [];
      const walk = (value, depth) => {
        if (depth > 6 || value == null) return;
        if (typeof value === 'string') {
          strings.push(value);
        } else if (Array.isArray(value)) {
          for (const item of value) walk(item, depth + 1);
        } else if (typeof value === 'object') {
          for (const item of Object.values(value)) walk(item, depth + 1);
        }
      };
      walk(JSON.parse(text), 0);
      const candidate = strings.find((item) => /(?:^|;\s*)[A-Za-z0-9_.\-]+=/.test(item));
      if (candidate) text = candidate;
    } catch (_) {
      /* 不是 JSON，保留原文 */
    }
  }

  text = text.replace(/^\s*cookie\s*:\s*/i, '');

  let pairs = [];
  if (text.includes('\t')) {
    for (const line of text.split(/\r?\n/)) {
      const cells = line.split('\t');
      if (cells.length < 2) continue;
      const name = cells[0].trim();
      const value = cells[1].trim();
      if (!name || !COOKIE_NAME_RE.test(name)) continue;
      if (name.toLowerCase() === 'name' && value.toLowerCase() === 'value') continue;
      pairs.push(`${name}=${value}`);
    }
  }
  if (!pairs.length) {
    pairs = text
      .split(/[\n\r;]+/)
      .map((item) => item.trim())
      .filter((item) => item && item.includes('='));
  }

  const seen = new Set();
  const normalized = [];
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (!COOKIE_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    normalized.push(`${name}=${value}`);
  }
  return { cookie: normalized.join('; '), names: Array.from(seen) };
}

function cookieValue(cookie, name) {
  for (const part of String(cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return '';
}

function buildCookiePreview(names) {
  const shown = names.slice(0, 12);
  return `已识别 ${names.length} 个 Cookie 字段：${shown.join('、')}${names.length > shown.length ? ' 等' : ''}`;
}

// WPS 会话只保存在内存中：username -> { cookie, csrf, savedAt, preview, warning }
const wpsSessions = new Map();

function sessionInfo(username) {
  const session = wpsSessions.get(username);
  if (!session) return { connected: false, savedAt: 0, preview: '' };
  return { connected: true, savedAt: session.savedAt, preview: session.preview };
}

// ---------------------------------------------------------------------------
// WPS 表单解析与提交
// ---------------------------------------------------------------------------

function parseFormUrl(raw) {
  let text = String(raw == null ? '' : raw).trim();
  if (!text) throw new HttpError(400, '请填写 WPS 表单链接');
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch (_) {
    throw new HttpError(400, '表单链接格式不正确');
  }
  if (url.hostname !== 'f.wps.cn' && url.hostname !== 'f.kdocs.cn') {
    throw new HttpError(400, '只支持 f.wps.cn 或 f.kdocs.cn 的 WPS 表单链接');
  }
  const match = url.pathname.match(/^\/ksform\/w\/write\/([A-Za-z0-9_-]+)\/?$/);
  if (!match) throw new HttpError(400, '链接格式不正确，应包含 /ksform/w/write/');
  const urlId = match[1];
  const hostname = url.hostname;
  return {
    hostname,
    urlId,
    api: hostname === 'f.kdocs.cn' ? 'https://f-api.kdocs.cn' : 'https://f-api.wps.cn',
    origin: `https://${hostname}`,
    url: `https://${hostname}/ksform/w/write/${urlId}/`,
    key: `${hostname}/${urlId}`,
  };
}

function mapQuestionType(question) {
  const type = String(question.type || '');
  if (type === 'input') return 'text';
  if (type === 'telphone') return question.inputInfo && question.inputInfo.isCheckPhone ? 'unsupported' : 'text';
  if (type === 'select') {
    const multi = question.selectInfo && question.selectInfo.multiType;
    if (multi === 'checkbox') return 'checkbox';
    if (multi === 'radio') return 'radio';
    return 'unsupported';
  }
  return 'unsupported';
}

function publicQuestion(question) {
  return {
    id: question.id,
    type: question.type,
    wpsType: question.wpsType,
    title: question.title,
    required: question.required,
    options: question.options.map((option) => ({ id: option.id, title: option.title, val: option.val })),
  };
}

function normalizeForm(meta, raw) {
  const form = raw && raw.data ? raw.data : raw;
  if (!form || !form.questionMap || !Array.isArray(form.questionLayouts)) {
    throw new HttpError(502, '未取得正式题目，请检查表单链接、登录状态或表单权限。');
  }

  const layoutIds = form.questionLayouts.filter((item) => item && item.type === 'question').map((item) => String(item.id));
  const order = new Map(layoutIds.map((id, index) => [id, index]));

  const questions = [];
  for (const [key, question] of Object.entries(form.questionMap)) {
    if (!question || (question.baseInfo && question.baseInfo.delete) || (question.baseInfo && question.baseInfo.isHidden)) continue;
    const selects = question.selectInfo && Array.isArray(question.selectInfo.selects) ? question.selectInfo.selects : [];
    const options = selects
      .map((option) => ({
        id: String(option.selectId),
        title: cleanText(option.val),
        val: option.val,
      }))
      .filter((option) => option.id && option.id !== 'undefined');
    const id = String(question.qid || key);
    questions.push({
      id,
      key,
      type: mapQuestionType(question),
      wpsType: String(question.type || ''),
      title: cleanText(question.title || '') || '未命名题目',
      required: !!(question.baseInfo && question.baseInfo.need),
      options,
      least: Number((question.selectInfo && question.selectInfo.doubleSelectLeastRange) || 0) || 0,
      most: Number((question.selectInfo && question.selectInfo.doubleSelectMostRange) || 0) || 0,
      raw: question,
    });
  }
  questions.sort((a, b) => {
    const left = Math.min(order.has(a.id) ? order.get(a.id) : 1e5, order.has(a.key) ? order.get(a.key) : 1e5);
    const right = Math.min(order.has(b.id) ? order.get(b.id) : 1e5, order.has(b.key) ? order.get(b.key) : 1e5);
    return left - right;
  });

  const base = (form.setting && form.setting.baseSetting) || {};
  const startTime = Number(base.startTime || 0) || 0;
  const commitOptions = Array.isArray(base.commitConfig && base.commitConfig.options) ? base.commitConfig.options : [];
  const hasCommit =
    commitOptions.length === 1 &&
    !!commitOptions[0] &&
    commitOptions[0].id != null &&
    String(commitOptions[0].id) !== '';

  const warnings = [];
  if (form.kind && form.kind !== 'ksform') warnings.push('该表单不是普通 ksform，可能包含特殊流程。');
  if (form.questionLogicMap && Object.keys(form.questionLogicMap).length) warnings.push('该表单包含条件逻辑（跳题），暂不支持自动提交。');
  if (base.checkLogin) warnings.push('该表单要求登录后提交，请确保保存的 WPS 会话仍然有效。');
  if (base.checkPhone) warnings.push('该表单要求手机验证，暂不支持自动提交。');
  if (base.commitConfig && base.commitConfig.isOnlyPhone) warnings.push('该表单仅允许手机客户端提交，暂不支持。');
  if (base.commitConfig && base.commitConfig.isOnlyWOA) warnings.push('该表单仅允许企业微信客户端提交，暂不支持。');
  if (!hasCommit) warnings.push('未识别到唯一有效的提交按钮，无法自动提交。');
  for (const question of questions) {
    if (question.type !== 'unsupported') continue;
    if (question.wpsType === 'telphone') warnings.push(`“${question.title}”需要手机号验证，暂不支持自动提交。`);
    else warnings.push(`“${question.title}”的题型（${question.wpsType || '未知'}）暂不支持自动提交。`);
  }

  const view = {
    key: meta.key,
    url: meta.url,
    title: cleanText(form.name || '') || 'WPS 表单',
    startTime,
    startTimeText: startTime > 0 ? bjText(startTime) : '未设置',
    hasCommit,
    questions: questions.map(publicQuestion),
    warnings,
    editVersion: Number(form.editVersion || 0) || 0,
  };

  return {
    view,
    internal: {
      form,
      questions,
      startTime,
      commitOptions,
      hasCommit,
      token: form.token == null ? '' : String(form.token),
      editVersion: Number(form.editVersion || 0) || 0,
    },
  };
}

async function wpsFetch(meta, auth, options = {}) {
  const headers = {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'client-type': 'pc',
    deviceid: auth.deviceId,
    channel: '',
    origin: meta.origin,
    referer: meta.url,
    'user-agent': USER_AGENT,
    cookie: auth.cookie,
  };
  let body;
  if (options.body) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(`${meta.api}/ksform/api/v3/campaign/${encodeURIComponent(meta.urlId)}`, {
      method: options.method || 'GET',
      headers,
      body,
      signal: controller.signal,
      redirect: 'follow',
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (_) {
      json = null;
    }
    return { res, text, json };
  } catch (err) {
    if (err && err.name === 'AbortError') throw new HttpError(504, '连接 WPS 超时，请稍后重试');
    throw new HttpError(502, `无法连接 WPS 服务：${(err && err.message) || '网络错误'}`);
  } finally {
    clearTimeout(timer);
  }
}

function parseDateHeader(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

async function fetchForm(username, meta) {
  const session = wpsSessions.get(username);
  if (!session) throw new HttpError(400, '请先在第 1 步连接你的 WPS 会话');
  const auth = { cookie: session.cookie, csrf: session.csrf, deviceId: ensureDeviceId(username) };
  const { res, json } = await wpsFetch(meta, auth);
  const wpsDate = parseDateHeader(res.headers.get('date'));
  if (res.status === 401 || res.status === 403) {
    throw new HttpError(502, `WPS 拒绝了读取请求（HTTP ${res.status}），请检查会话是否过期后重新粘贴 Cookie`);
  }
  if (!res.ok) throw new HttpError(502, `读取表单失败：WPS 返回 HTTP ${res.status}`);
  if (!json || typeof json !== 'object') {
    throw new HttpError(502, 'WPS 返回的内容不是有效 JSON，可能是会话已过期，请重新粘贴 Cookie');
  }
  if (json.code !== undefined && json.code !== 0) {
    throw new HttpError(
      502,
      `读取表单失败（${json.code}）：${cleanText(json.msg || json.message || json.result || '请检查登录状态或表单权限')}`,
    );
  }
  const normalized = normalizeForm(meta, json);
  const authSnapshot = { cookie: auth.cookie, csrf: auth.csrf, deviceId: auth.deviceId };
  return { ...normalized, wpsDate, auth: authSnapshot };
}

function assertSubmittable(internal) {
  const form = internal.form;
  const base = (form.setting && form.setting.baseSetting) || {};
  if (form.kind && form.kind !== 'ksform') {
    throw new HttpError(400, '该表单不是普通 ksform，可能包含特殊流程，请回 WPS 原网页提交。');
  }
  if (form.questionLogicMap && Object.keys(form.questionLogicMap).length) {
    throw new HttpError(400, '该表单包含条件逻辑（跳题），暂不支持自动提交。');
  }
  if (
    (base.solitaireConfig && base.solitaireConfig.open) ||
    (base.periodConfig && base.periodConfig.checkPeriod) ||
    (base.presetkeyConfig && base.presetkeyConfig.presetkeyGroupId) ||
    (base.commitCheckConfig && base.commitCheckConfig.isOpen) ||
    base.checkPhone ||
    (base.channel && base.channel.isOnlyChannelAccess)
  ) {
    throw new HttpError(400, '该表单包含接龙、周期、名单、验证码或渠道限制等特殊流程，请回 WPS 原网页提交。');
  }
  const options = (base.commitConfig && base.commitConfig.options) || [];
  if (!Array.isArray(options) || options.length !== 1 || !options[0] || options[0].id == null || String(options[0].id) === '') {
    throw new HttpError(400, '未识别到唯一有效的提交按钮，多个提交按钮请回 WPS 原网页提交。');
  }
  if ((base.commitConfig && base.commitConfig.isOnlyPhone) || (base.commitConfig && base.commitConfig.isOnlyWOA)) {
    throw new HttpError(400, '该表单仅允许手机端或企业微信客户端提交，暂不支持。');
  }
  if (internal.questions.some((question) => question.type === 'unsupported')) {
    throw new HttpError(400, '表单包含暂不支持的题型，请回 WPS 原网页完成。');
  }
  const hasSpecial = internal.questions.some((question) => {
    const raw = question.raw || {};
    return (
      (raw.baseInfo && (raw.baseInfo.isReadonly || raw.baseInfo.isLinkHidden)) ||
      (raw.selectInfo && raw.selectInfo.multiLevel) ||
      (raw.selectInfo && raw.selectInfo.addedValType && raw.selectInfo.addedValType !== 'none') ||
      (raw.importInfo && raw.importInfo.importTableSelects && raw.importInfo.importTableSelects.fileId)
    );
  });
  if (hasSpecial) throw new HttpError(400, '表单包含只读、联动、其他项或动态导入题，请回 WPS 原网页处理。');
  if (!internal.token) throw new HttpError(400, '未取得 WPS 表单校验信息，请重新解析表单后再试。');
}

function buildAnswers(questions, values) {
  const output = {};
  for (const question of questions) {
    if (question.type === 'unsupported') {
      throw new HttpError(400, `暂不支持“${question.title}”的题型（${question.wpsType || '未知'}），请回 WPS 原网页提交。`);
    }
    let value = values ? values[question.id] : undefined;
    if (Array.isArray(value)) value = value.map((item) => String(item)).filter(Boolean);
    else if (value != null) value = String(value);

    const empty =
      value == null ||
      (typeof value === 'string' && !value.trim()) ||
      (Array.isArray(value) && value.length === 0);
    if (empty) {
      if (question.required) throw new HttpError(400, `请填写必填项：${question.title}`);
      continue;
    }

    if (question.type === 'radio' || question.type === 'checkbox') {
      const selected = Array.isArray(value) ? value : [value];
      if (question.type === 'radio' && selected.length !== 1) {
        throw new HttpError(400, `“${question.title}”只能选择一项。`);
      }
      if (new Set(selected).size !== selected.length) {
        throw new HttpError(400, `“${question.title}”存在重复选项。`);
      }
      const options = selected.map((id) => question.options.find((option) => option.id === String(id)));
      if (options.some((option) => !option)) {
        throw new HttpError(400, `“${question.title}”的选项已变化，请重新解析后选择。`);
      }
      if (question.least && options.length < question.least) {
        throw new HttpError(400, `“${question.title}”至少选择 ${question.least} 项。`);
      }
      if (question.most && options.length > question.most) {
        throw new HttpError(400, `“${question.title}”最多选择 ${question.most} 项。`);
      }
      output[question.id] = {
        type: 'select',
        selectValue: options.map((option) => ({
          val: option.val == null ? option.title : option.val,
          addedVal: '',
          selectId: option.id,
        })),
      };
    } else {
      output[question.id] = { type: 'input', strValue: String(value).trim() };
    }
  }
  if (!Object.keys(output).length) throw new HttpError(400, '没有可提交的答案，请至少填写一项。');
  return output;
}

function commitOptionId(internal) {
  if (!internal.hasCommit) throw new HttpError(400, '未识别到唯一有效的提交按钮选项，无法自动提交。');
  return String(internal.commitOptions[0].id);
}

function parseTargetTime(value) {
  const text = String(value == null ? '' : value).trim().replace(' ', 'T');
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return NaN;
  const [, y, mo, d, h, mi, s] = match;
  if (Number(h) > 23 || Number(mi) > 59 || Number(s || 0) > 59) return NaN;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h) - 8, Number(mi), Number(s || 0));
}

// ---------------------------------------------------------------------------
// 定时任务
// ---------------------------------------------------------------------------

// username -> task
const tasks = new Map();

function logTask(task, text, level = 'info') {
  task.events.push({ at: Date.now(), level, text: String(text) });
  if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS);
  persistTask(task);
}

// 定时器不能序列化，其余字段（含 WPS 会话快照）全部落盘，供进程重启后恢复。
function serializeTaskForDisk(task) {
  const { timer, ...rest } = task;
  return rest;
}

function persistTask(task) {
  if (!task || !task.username) return;
  data.tasks[task.username] = serializeTaskForDisk(task);
  scheduleSave();
}

function publicTask(task) {
  return {
    id: task.id,
    formKey: task.formKey,
    title: task.title,
    target: task.target,
    targetText: task.targetText,
    state: task.state,
    message: task.message,
    createdAt: task.createdAt,
    sentAt: task.sentAt || 0,
    resultAt: task.resultAt || 0,
    timing: task.timing || {},
    events: task.events.slice(-MAX_EVENTS),
  };
}

function nextDelay(remaining) {
  if (remaining <= 0) return 0;
  if (remaining > 60000) return Math.min(30000, remaining - 60000);
  if (remaining > 5000) return Math.min(1000, remaining - 5000);
  if (remaining > 1000) return 100;
  if (remaining > 100) return 20;
  return Math.max(1, remaining);
}

function scheduleTask(task) {
  if (task.state !== 'armed') return;
  if (task.timer) clearTimeout(task.timer);
  const remaining = task.target + 500 - (Date.now() + task.timing.skew);
  task.timer = setTimeout(() => {
    task.timer = null;
    runTaskIfDue(task).catch((err) => console.error('[task]', err && err.message ? err.message : err));
  }, remaining <= 0 ? 0 : nextDelay(remaining));
  if (task.timer.unref) task.timer.unref();
}

async function runTaskIfDue(task) {
  if (task.state !== 'armed') return;
  if (Date.now() + task.timing.skew < task.target + 500) {
    scheduleTask(task);
    return;
  }
  await executeTask(task);
}

function finishTask(task, state, message) {
  task.state = state;
  task.message = message;
  task.resultAt = Date.now();
  logTask(task, message, state === 'success' ? 'success' : 'error');
}

async function executeTask(task) {
  if (task.state !== 'armed') return;
  task.state = 'sending';
  task.sentAt = Date.now();
  task.message = '已发出提交请求，等待 WPS 返回结果…';
  logTask(task, '已到目标时间，开始发送一次提交请求（不会重试）。');
  // 先把 sending 状态写盘，再发请求；进程中断后可据此判断“可能已发出”。
  await flushSave(true);

  const payload = {
    answerJson: {
      answers: task.answers,
      answersProperty: { commitInfo: task.commit },
      consumeTime: Math.max(0, Math.floor((Date.now() - task.createdAt) / 1000)),
    },
    phoneNumber: '',
    editVersion: task.editVersion,
    token: task.token,
    csrfmiddlewaretoken: task.auth.csrf,
  };

  const started = Date.now();
  task.timing.requestAt = started;
  try {
    const { res, json } = await wpsFetch(task.meta, task.auth, { method: 'POST', body: payload });
    task.timing.responseAt = Date.now();
    task.timing.duration = task.timing.responseAt - started;
    task.timing.httpStatus = res.status;
    const serverDate = parseDateHeader(res.headers.get('date'));
    if (serverDate) task.timing.serverDate = serverDate;

    if (!res.ok) logTask(task, `WPS 返回 HTTP ${res.status}`, 'error');

    if (json && Number(json.code) === 0 && json.data && json.data.aid != null && String(json.data.aid) !== '') {
      finishTask(task, 'success', `WPS 已确认提交成功，记录号：${String(json.data.aid)}`);
    } else if (json && typeof json.code === 'number' && json.code !== 0) {
      const reason = cleanText(json.msg || json.message || json.result || '请查看 WPS 提示');
      finishTask(task, 'rejected', `WPS 拒绝提交（${json.code}）：${reason}`);
    } else {
      finishTask(task, 'unknown', '响应没有可确认的记录号。请先核对 WPS 提交记录，不会自动重发。');
    }
  } catch (err) {
    task.timing.duration = Date.now() - started;
    finishTask(task, 'unknown', `请求结果未知：${(err && err.message) || '网络错误'}。请先核对 WPS 记录，不会自动重发。`);
  }
}

function cancelTask(username) {
  const task = tasks.get(username);
  if (!task) throw new HttpError(400, '当前没有定时任务');
  if (task.state === 'sending') throw new HttpError(409, '请求已发出，不能取消，请等待 WPS 返回结果');
  if (task.state !== 'armed') throw new HttpError(409, '当前任务不在等待状态');
  if (task.timer) {
    clearTimeout(task.timer);
    task.timer = null;
  }
  task.state = 'cancelled';
  task.message = '定时已取消。';
  task.resultAt = Date.now();
  logTask(task, '定时已取消。');
  return task;
}

// 启动时恢复磁盘上的 WPS 会话与定时任务。
function restoreRuntimeState() {
  const now = Date.now();

  for (const [username, record] of Object.entries(data.wpsSessions)) {
    if (!record || typeof record !== 'object' || typeof record.cookie !== 'string' || !record.cookie) {
      delete data.wpsSessions[username];
      continue;
    }
    wpsSessions.set(username, {
      cookie: record.cookie,
      csrf: String(record.csrf || ''),
      savedAt: Number(record.savedAt || 0) || now,
      preview: String(record.preview || ''),
      warning: String(record.warning || ''),
      lastFormUrl: String(record.lastFormUrl || ''),
    });
  }

  for (const [username, saved] of Object.entries(data.tasks)) {
    if (!saved || typeof saved !== 'object') {
      delete data.tasks[username];
      continue;
    }
    const task = {
      ...saved,
      username,
      timer: null,
      timing: saved.timing && typeof saved.timing === 'object' ? saved.timing : { skew: 0 },
      events: Array.isArray(saved.events) ? saved.events.slice(-MAX_EVENTS) : [],
    };
    tasks.set(username, task);

    if (task.state === 'sending') {
      task.state = 'unknown';
      task.message = '服务器重启时提交请求尚未确认，请先核对 WPS 记录，不会自动重发。';
      task.resultAt = now;
      logTask(task, task.message, 'error');
    } else if (task.state === 'armed') {
      if (!task.auth || !task.meta || !task.answers) {
        task.state = 'unknown';
        task.message = '服务器重启后任务数据不完整，请核对 WPS 记录后重新设置。';
        task.resultAt = now;
        logTask(task, task.message, 'error');
      } else if (now > task.target + 90000) {
        task.state = 'cancelled';
        task.message = '服务器重启期间已错过计划时间，任务已停止，请重新设置。';
        task.resultAt = now;
        logTask(task, task.message, 'error');
      } else {
        task.message = '服务器已重启，定时任务已恢复，等待提交。';
        logTask(task, '服务器重启，定时任务已恢复。');
        scheduleTask(task);
      }
    }
    data.tasks[username] = serializeTaskForDisk(task);
  }
}

// ---------------------------------------------------------------------------
// HTTP 基础设施
// ---------------------------------------------------------------------------

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readJson(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new HttpError(413, '提交内容过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (!chunks.length) return resolve({});
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch (_) {
        reject(new HttpError(400, '请求内容不是有效 JSON'));
      }
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function assertSameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, '跨站请求被拒绝');
  }
  const origin = req.headers.origin;
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch (_) {
      throw new HttpError(403, '请求来源无效');
    }
    if (originHost !== req.headers.host) throw new HttpError(403, '跨站请求被拒绝');
  }
}

function sanitizeAnswers(answers) {
  const output = {};
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return output;
  let count = 0;
  for (const [key, value] of Object.entries(answers)) {
    if (count >= 500) break;
    if (typeof key !== 'string' || !key || key.length > 200) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (typeof value === 'string') {
      output[key] = value.slice(0, 4000);
      count += 1;
    } else if (Array.isArray(value)) {
      output[key] = value.filter((item) => typeof item === 'string').map((item) => item.slice(0, 4000)).slice(0, 200);
      count += 1;
    }
  }
  return output;
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

async function handleApi(req, res, pathname) {
  const route = `${req.method} ${pathname}`;
  const user = currentUser(req);
  const requireUser = () => {
    if (!user) throw new HttpError(401, '请先登录');
    return user;
  };

  if (route === 'GET /api/me') {
    return sendJson(res, 200, {
      user: user ? { username: user.username, createdAt: user.createdAt } : null,
      serverNow: Date.now(),
    });
  }

  if (route === 'POST /api/login') {
    const body = await readJson(req);
    const name = String(body.username == null ? '' : body.username).trim();
    const password = body.password;
    if (!name || typeof password !== 'string') throw new HttpError(400, '请填写用户名和密码');
    const fixed = FIXED_BY_LOWER.get(name.toLowerCase());
    if (!fixed) {
      recordLoginFailure(loginKey(req, name));
      throw new HttpError(401, '用户名或密码不正确');
    }
    const key = loginKey(req, fixed.username);
    assertLoginAllowed(key);
    const record = data.users[fixed.username];
    let matched = false;
    if (record) {
      const computed = await scryptAsync(password, record.salt);
      matched = safeEqualHex(record.hash, computed);
    }
    if (!matched) {
      recordLoginFailure(key);
      throw new HttpError(401, '用户名或密码不正确');
    }
    loginFails.delete(key);
    const sid = createSession(fixed.username);
    setSessionCookie(res, req, sid);
    await flushSave(true);
    return sendJson(res, 200, {
      user: { username: fixed.username, createdAt: record.createdAt || 0 },
      serverNow: Date.now(),
    });
  }

  if (route === 'POST /api/logout') {
    const sid = readCookieValue(req.headers.cookie, 'sid');
    if (sid) {
      delete data.sessions[sha256(sid)];
      await flushSave(true);
    }
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true, serverNow: Date.now() });
  }

  if (route === 'GET /api/wps/session') {
    const current = requireUser();
    return sendJson(res, 200, { ...sessionInfo(current.username), serverNow: Date.now() });
  }

  if (route === 'POST /api/wps/session') {
    const current = requireUser();
    const body = await readJson(req);
    const parsed = parseCookieInput(body.cookie);
    if (!parsed.cookie || !parsed.names.length) {
      throw new HttpError(400, '没有从粘贴内容中识别到 Cookie，请重新复制');
    }
    let cookie = parsed.cookie;
    let csrf = cookieValue(cookie, 'csrf');
    if (!csrf) {
      csrf = crypto.randomBytes(16).toString('hex');
      cookie += `; csrf=${csrf}`;
      parsed.names.push('csrf');
    }
    const warning = parsed.names.includes('wps_sid')
      ? ''
      : '未找到 wps_sid，可能不是有效登录会话。请确认复制的是 f-api.wps.cn（kdocs 为 f-api.kdocs.cn）的 Cookie。';
    const preview = buildCookiePreview(parsed.names);
    const savedAt = Date.now();
    const previous = wpsSessions.get(current.username);
    const record = {
      cookie,
      csrf,
      savedAt,
      preview,
      warning,
      lastFormUrl: (previous && previous.lastFormUrl) || '',
    };
    wpsSessions.set(current.username, record);
    data.wpsSessions[current.username] = { ...record };
    await flushSave(true);
    return sendJson(res, 200, {
      connected: true,
      preview,
      savedAt,
      warning,
      serverNow: Date.now(),
    });
  }

  if (route === 'DELETE /api/wps/session') {
    const current = requireUser();
    wpsSessions.delete(current.username);
    delete data.wpsSessions[current.username];
    await flushSave(true);
    return sendJson(res, 200, { connected: false, serverNow: Date.now() });
  }

  if (route === 'POST /api/wps/session/check') {
    const current = requireUser();
    const body = await readJson(req);
    const session = wpsSessions.get(current.username);
    if (!session) {
      return sendJson(res, 200, {
        connected: false,
        valid: false,
        checkedAt: Date.now(),
        message: '尚未连接 WPS 会话，请先粘贴 Cookie。',
        serverNow: Date.now(),
      });
    }
    const rawUrl = String(body.url == null ? '' : body.url).trim() || session.lastFormUrl || '';
    if (!rawUrl) {
      return sendJson(res, 200, {
        connected: true,
        valid: null,
        checkedAt: 0,
        message: '还没有可用于检测的表单链接，请先在第 2 步解析一次表单。',
        serverNow: Date.now(),
      });
    }

    let meta;
    try {
      meta = parseFormUrl(rawUrl);
    } catch (err) {
      return sendJson(res, 200, {
        connected: true,
        valid: null,
        checkedAt: Date.now(),
        message: err.message,
        serverNow: Date.now(),
      });
    }

    const auth = {
      cookie: session.cookie,
      csrf: session.csrf,
      deviceId: ensureDeviceId(current.username),
    };
    const checkedAt = Date.now();
    let probe;
    try {
      probe = await wpsFetch(meta, auth);
    } catch (err) {
      return sendJson(res, 200, {
        connected: true,
        valid: null,
        checkedAt,
        message: (err && err.message) || '无法连接 WPS，暂时无法确认会话状态',
        serverNow: Date.now(),
      });
    }

    const { res: wpsRes, json } = probe;
    if (wpsRes.status === 401 || wpsRes.status === 403) {
      return sendJson(res, 200, {
        connected: true,
        valid: false,
        checkedAt,
        message: `WPS 会话已失效（HTTP ${wpsRes.status}），请重新获取 Cookie。`,
        serverNow: Date.now(),
      });
    }
    if (!json || typeof json !== 'object') {
      return sendJson(res, 200, {
        connected: true,
        valid: false,
        checkedAt,
        message: 'WPS 未返回表单数据，会话可能已失效，请重新获取 Cookie。',
        serverNow: Date.now(),
      });
    }
    if (Number(json.code) === 0) {
      return sendJson(res, 200, {
        connected: true,
        valid: true,
        checkedAt,
        message: 'WPS 会话有效，已成功读取表单。',
        serverNow: Date.now(),
      });
    }
    const code = Number(json.code);
    if (wpsRes.status === 404 || code === 10001 || code === 10002) {
      return sendJson(res, 200, {
        connected: true,
        valid: false,
        checkedAt,
        message: `WPS 无法读取该表单（${Number.isFinite(code) ? code : `HTTP ${wpsRes.status}`}），会话可能已失效，或表单已被关闭/删除。请重新获取 Cookie 后重试。`,
        serverNow: Date.now(),
      });
    }
    return sendJson(res, 200, {
      connected: true,
      valid: null,
      checkedAt,
      message: `WPS 返回 ${json.code}：${cleanText(json.msg || json.message || json.result || '无法确认会话状态')}`,
      serverNow: Date.now(),
    });
  }

  if (route === 'POST /api/form/inspect') {
    const current = requireUser();
    const body = await readJson(req);
    const meta = parseFormUrl(body.url);
    const result = await fetchForm(current.username, meta);
    const session = wpsSessions.get(current.username);
    if (session) {
      session.lastFormUrl = meta.url;
      data.wpsSessions[current.username] = { ...session };
      scheduleSave();
    }
    const saved = (data.profiles[current.username] && data.profiles[current.username][meta.key]) || null;
    return sendJson(res, 200, {
      form: result.view,
      savedAnswers: saved && saved.answers ? saved.answers : {},
      serverNow: Date.now(),
      wpsServerDate: result.wpsDate || 0,
    });
  }

  if (route === 'POST /api/profile') {
    const current = requireUser();
    const body = await readJson(req);
    const formKey = String(body.formKey == null ? '' : body.formKey).trim();
    if (!formKey || formKey.length > 200 || !/^[A-Za-z0-9._\-/:]+$/.test(formKey)) {
      throw new HttpError(400, '表单标识不正确，请重新解析表单');
    }
    if (!data.profiles[current.username]) data.profiles[current.username] = Object.create(null);
    const answers = sanitizeAnswers(body.answers);
    data.profiles[current.username][formKey] = { answers, updatedAt: Date.now() };
    await flushSave(true);
    return sendJson(res, 200, { ok: true, savedAt: Date.now(), serverNow: Date.now() });
  }

  if (route === 'GET /api/task') {
    const current = requireUser();
    const task = tasks.get(current.username);
    return sendJson(res, 200, { task: task ? publicTask(task) : null, serverNow: Date.now() });
  }

  if (route === 'POST /api/task') {
    const current = requireUser();
    const body = await readJson(req);
    const existing = tasks.get(current.username);
    if (existing) {
      if (existing.state === 'armed' || existing.state === 'sending') {
        throw new HttpError(409, '已有进行中的定时任务，请先取消或等待结果');
      }
      if (existing.state === 'success' || existing.state === 'unknown') {
        throw new HttpError(409, '已有提交记录，请先回 WPS 原页核对，再点击“核对后重新开始”');
      }
    }

    const meta = parseFormUrl(body.url);
    const result = await fetchForm(current.username, meta);
    assertSubmittable(result.internal);

    const answers = buildAnswers(result.internal.questions, body.answers || {});
    const commit = { optionId: commitOptionId(result.internal), optionText: '' };
    const mode = body.mode === 'custom' ? 'custom' : 'open';
    const now = Date.now();
    let target;
    let targetNote = '';

    if (mode === 'open') {
      const startTime = result.internal.startTime;
      if (!(startTime > 0)) throw new HttpError(400, '未识别到表单开放时间，请改用自定义时间');
      if (startTime <= now + 500) {
        target = now + 1500;
        targetNote = '表单已开放，将在约 1.5 秒后提交一次。';
      } else {
        target = startTime;
        targetNote = '将跟随表单开放时间提交一次。';
      }
    } else {
      target = parseTargetTime(body.targetTime);
      if (!Number.isFinite(target)) throw new HttpError(400, '自定义时间格式不正确，请重新选择');
      if (result.internal.startTime > 0 && target < result.internal.startTime) {
        throw new HttpError(400, `提交时间不能早于表单开放时间（${result.view.startTimeText}）`);
      }
      if (target <= now) throw new HttpError(400, '提交时间必须晚于当前时间，请重新选择');
      targetNote = '将按自定义时间提交一次。';
    }

    const task = {
      id: crypto.randomUUID(),
      username: current.username,
      formKey: meta.key,
      title: result.view.title,
      target,
      targetText: bjText(target),
      state: 'armed',
      message: `等待提交：${bjText(target)}（北京时间）`,
      createdAt: now,
      sentAt: 0,
      resultAt: 0,
      timing: { skew: clampSkew(result.wpsDate ? result.wpsDate - now : 0) },
      events: [],
      meta,
      auth: result.auth,
      answers,
      commit,
      token: result.internal.token,
      editVersion: result.internal.editVersion,
      timer: null,
    };
    logTask(task, `任务已创建：目标时间 ${task.targetText}（北京时间）。${targetNote}`);
    if (task.timing.skew) logTask(task, `时钟校准：WPS 服务器与本地相差 ${task.timing.skew} ms。`);
    tasks.set(current.username, task);
    await flushSave(true);
    scheduleTask(task);

    return sendJson(res, 200, { task: publicTask(task), serverNow: Date.now() });
  }

  if (route === 'POST /api/task/cancel') {
    const current = requireUser();
    const task = cancelTask(current.username);
    await flushSave(true);
    return sendJson(res, 200, { task: publicTask(task), serverNow: Date.now() });
  }

  if (route === 'POST /api/task/reset') {
    const current = requireUser();
    const task = tasks.get(current.username);
    if (task && (task.state === 'armed' || task.state === 'sending')) {
      throw new HttpError(409, '请先取消定时或等待提交结果');
    }
    tasks.delete(current.username);
    delete data.tasks[current.username];
    await flushSave(true);
    return sendJson(res, 200, { ok: true, serverNow: Date.now() });
  }

  throw new HttpError(404, '接口不存在');
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '方法不允许');
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch (_) {
    throw new HttpError(400, '路径无效');
  }
  if (!relative || relative === '/') relative = '/index.html';
  const filePath = path.resolve(PUBLIC_DIR, `.${relative}`);
  if (filePath !== PUBLIC_ROOT && !filePath.startsWith(`${PUBLIC_ROOT}${path.sep}`)) {
    throw new HttpError(404, '页面不存在');
  }
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch (_) {
    throw new HttpError(404, '页面不存在');
  }
  if (!stat.isFile()) throw new HttpError(404, '页面不存在');
  const ext = path.extname(filePath).toLowerCase();
  res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Cache-Control', ext === '.html' ? 'no-store' : 'public, max-age=300');
  if (req.method === 'HEAD') {
    res.writeHead(200);
    res.end();
    return;
  }
  res.writeHead(200);
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    try {
      res.destroy();
    } catch (_) {
      /* ignore */
    }
  });
  stream.pipe(res);
}

async function handle(req, res) {
  setSecurityHeaders(res);
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    throw new HttpError(400, '请求地址无效');
  }
  if (url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') assertSameOrigin(req);
    return handleApi(req, res, url.pathname);
  }
  return serveStatic(req, res, url.pathname);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (res.headersSent) {
      try {
        res.end();
      } catch (_) {
        /* ignore */
      }
      return;
    }
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof HttpError ? err.message : '服务器内部错误，请稍后重试';
    if (!(err instanceof HttpError)) console.error('[server]', err);
    sendJson(res, status, { error: message });
  });
});

loadData();
seedFixedAccounts();
pruneSessions();
restoreRuntimeState();
flushSave(true).catch((err) => console.error('[save] 启动时保存失败：', err && err.message ? err.message : err));

server.listen(PORT, HOST, () => {
  console.log(`WPS form assistant listening on ${HOST}:${PORT}`);
});

server.on('error', (err) => {
  console.error('[server] 启动失败：', err && err.message ? err.message : err);
  process.exit(1);
});

function shutdown(signal) {
  console.log(`[server] 收到 ${signal}，正在保存数据并退出…`);
  flushSave(true)
    .catch(() => {})
    .then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
