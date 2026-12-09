'use strict';

/*
 * WPS 表单抢提交助手 —— 服务端（零依赖，Node.js 20）
 * 重建自线上 V7 契约；扫码登录改为「无服务端状态」实现：
 *   - qr/start 只向 WPS 申请 loginid + 二维码，sid 内编码 loginid/verifier 返回给前端；
 *   - qr/poll 由前端携带 sid 调用，服务端不保存任何扫码中间态，天然适配多实例/重启。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 8000;
const DATA_DIR = path.join(process.env.TMPDIR || '/tmp', 'wps-form-grabber');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const PID = process.pid;
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const BJ = 8 * 3600 * 1000;
const WPS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

// ---------------------------------------------------------------------------
// 固定账号（管理员分配）
// 出于安全，账号密码不硬编码在仓库中；部署时通过环境变量 FIXED_ACCOUNTS_JSON 注入：
//   FIXED_ACCOUNTS_JSON='[{"username":"alice","password":"***"}, ...]'
// 未配置时不会创建任何账号。
// ---------------------------------------------------------------------------
function loadFixedAccounts() {
  const raw = process.env.FIXED_ACCOUNTS_JSON;
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((a) => a && typeof a.username === 'string' && typeof a.password === 'string')
      .map((a) => ({ username: a.username, password: a.password }));
  } catch (_) {
    return [];
  }
}
const FIXED_ACCOUNTS = loadFixedAccounts();
const FIXED_BY_LOWER = new Map(FIXED_ACCOUNTS.map((a) => [a.username.toLowerCase(), a.username]));

// ---------------------------------------------------------------------------
// 内存状态
// ---------------------------------------------------------------------------
let data = newData();
const runtimeWps = new Map(); // username -> wps 会话对象
const runtimeTasks = new Map(); // username -> { task, timer }
let saveChain = Promise.resolve();
let saveTimer = null;

function newData() {
  return {
    users: Object.create(null),
    sessions: Object.create(null),
    profiles: Object.create(null),
    wpsSessions: Object.create(null),
    tasks: Object.create(null),
  };
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
const now = () => Date.now();
const clean = (s) =>
  String(s ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .trim();
const jsonParse = (t, f) => {
  try {
    return JSON.parse(t);
  } catch (_) {
    return f;
  }
};
const hex = (b) => Buffer.from(b).toString('hex');
function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ''), 'hex');
  const y = Buffer.from(String(b || ''), 'hex');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
function hashPassword(password, saltHex) {
  return hex(crypto.scryptSync(String(password), saltHex, SCRYPT.keylen, SCRYPT));
}
function bjText(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '未设置';
  return new Date(n + BJ).toISOString().slice(0, 19).replace('T', ' ');
}
function parseBJLocal(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return NaN;
  return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}+08:00`);
}
function log(...args) {
  console.log('[wps]', ...args);
}

// ---------------------------------------------------------------------------
// 持久化
// ---------------------------------------------------------------------------
function ensureDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (_) {}
}
function loadData() {
  try {
    const obj = jsonParse(fs.readFileSync(DATA_FILE, 'utf-8'), null);
    if (obj && typeof obj === 'object') {
      const d = newData();
      for (const k of Object.keys(d)) d[k] = obj[k] && typeof obj[k] === 'object' ? obj[k] : Object.create(null);
      return d;
    }
  } catch (_) {}
  return newData();
}
function persistSync() {
  ensureDir();
  const tmp = `${DATA_FILE}.${PID}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, DATA_FILE);
}
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSave();
  }, 150);
  if (saveTimer.unref) saveTimer.unref();
}
function flushSave() {
  const run = () =>
    new Promise((r) => {
      try {
        persistSync();
      } catch (e) {
        console.error('[save] failed:', e.message);
      }
      r();
    });
  saveChain = saveChain.then(run, run);
  return saveChain;
}

// ---------------------------------------------------------------------------
// 账号与会话
// ---------------------------------------------------------------------------
function seedFixedAccounts() {
  const wanted = new Set(FIXED_ACCOUNTS.map((a) => a.username.toLowerCase()));
  for (const name of Object.keys(data.users)) if (!wanted.has(name.toLowerCase())) delete data.users[name];
  for (const acc of FIXED_ACCOUNTS) {
    const cur = data.users[acc.username];
    if (!cur || !cur.salt || !cur.passwordHash) {
      const salt = crypto.randomBytes(16).toString('hex');
      data.users[acc.username] = {
        username: acc.username,
        salt,
        passwordHash: hashPassword(acc.password, salt),
        createdAt: cur?.createdAt || now(),
      };
    }
  }
  // sessions 的键是 sid，需要按其 username 判断是否固定账号
  for (const sid of Object.keys(data.sessions)) {
    const s = data.sessions[sid];
    if (!s || !wanted.has(String(s.username || '').toLowerCase())) delete data.sessions[sid];
  }
  for (const key of ['profiles', 'wpsSessions', 'tasks']) {
    for (const name of Object.keys(data[key])) if (!wanted.has(name.toLowerCase())) delete data[key][name];
  }
  scheduleSave();
}
function pruneSessions() {
  const t = now();
  for (const sid of Object.keys(data.sessions)) {
    const s = data.sessions[sid];
    if (!s || !s.expiresAt || s.expiresAt < t) delete data.sessions[sid];
  }
  scheduleSave();
}
function lookupUser(username) {
  return FIXED_BY_LOWER.get(String(username || '').trim().toLowerCase()) || null;
}

// ---------------------------------------------------------------------------
// 运行时恢复（WPS 会话 + 任务）
// ---------------------------------------------------------------------------
function restoreRuntimeState() {
  for (const name of Object.keys(data.wpsSessions)) runtimeWps.set(name, data.wpsSessions[name]);
  for (const name of Object.keys(data.tasks)) {
    const task = data.tasks[name];
    if (!task) continue;
    const holder = { task, timer: null };
    runtimeTasks.set(name, holder);
    reconcileTaskOnLoad(name, holder);
  }
}
function reconcileTaskOnLoad(name, holder) {
  const task = holder.task;
  const t = now();
  if (task.state === 'sending') {
    task.state = 'unknown';
    task.message = '服务重启时正在提交，结果未知，请先回 WPS 核对，不会自动重发。';
    pushEvent(task, 'warn', '服务重启：提交中断，标记为结果未知。');
    scheduleSave();
  } else if (task.state === 'armed') {
    if (task.target > t + 90000) {
      scheduleTask(name);
      pushEvent(task, 'info', '服务重启：已重新装载定时任务。');
      scheduleSave();
    } else if (task.target < t - 90000) {
      task.state = 'cancelled';
      task.message = '服务重启时已错过计划时间，已取消。';
      pushEvent(task, 'warn', '服务重启：错过计划时间，已取消。');
      scheduleSave();
    } else {
      executeTask(name).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// WPS 表单接口
// ---------------------------------------------------------------------------
function extractUrlId(formUrl) {
  try {
    const u = new URL(formUrl);
    const m = u.pathname.match(/\/ksform\/w\/write\/([A-Za-z0-9_-]+)/);
    if (!m) return null;
    return { urlId: m[1], hostname: u.hostname, origin: u.origin, href: u.href };
  } catch (_) {
    return null;
  }
}
const apiBaseFor = (h) => (/kdocs\.cn$/i.test(h) ? 'https://f-api.kdocs.cn' : 'https://f-api.wps.cn');
function deviceId() {
  return crypto.randomBytes(16).toString('base64').replace(/\//g, '_').replace(/\+/g, '-');
}
function ensureCsrf(wps) {
  if (!wps.csrf) wps.csrf = crypto.randomBytes(16).toString('hex');
  return wps.csrf;
}
function buildWpsHeaders(wps, referer, extra = {}) {
  const csrf = ensureCsrf(wps);
  let cookie = wps.cookie || '';
  if (!/(?:^|;\s*)csrf=/.test(cookie)) cookie = cookie ? `${cookie}; csrf=${csrf}` : `csrf=${csrf}`;
  return {
    'User-Agent': WPS_UA,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'Client-Type': 'pc',
    Deviceid: deviceId(),
    Channel: '',
    Referer: referer,
    Origin: referer.replace(/\/$/, ''),
    Cookie: cookie,
    ...extra,
  };
}
async function wpsFetch(url, opts = {}) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), opts.timeout || 25000);
  try {
    const res = await fetch(url, { ...opts, signal: c.signal });
    const text = await res.text();
    return { res, text };
  } finally {
    clearTimeout(t);
  }
}
function normalizeForm(raw) {
  const form = raw?.data || raw;
  if (!form?.questionMap || !Array.isArray(form.questionLayouts))
    throw new Error('未取得正式题目，请检查表单是否有效、是否已登录。');
  const ids = form.questionLayouts.filter((l) => l.type === 'question').map((l) => l.id);
  const order = new Map(ids.map((id, i) => [id, i]));
  const questions = Object.entries(form.questionMap)
    .filter(([, q]) => q && !q.baseInfo?.delete && !q.baseInfo?.isHidden)
    .map(([id, q]) => {
      let type = 'unsupported';
      if (q.type === 'input' || q.type === 'telphone') type = 'text';
      else if (q.type === 'select' && q.selectInfo?.multiType === 'checkbox') type = 'checkbox';
      else if (q.type === 'select' && q.selectInfo?.multiType === 'radio') type = 'radio';
      const opts = (q.selectInfo?.selects || []).map((o) => ({ id: String(o.selectId), title: clean(o.val), raw: o }));
      return {
        id: String(q.qid || id),
        wpsType: q.type,
        title: clean(q.title || '未命名题目'),
        type,
        required: !!q.baseInfo?.need,
        options: opts,
        _q: q,
      };
    })
    .sort((a, b) => (order.get(a.id) ?? 100000) - (order.get(b.id) ?? 100000));

  const warnings = [];
  const setting = form.setting?.baseSetting || {};
  if (form.kind && form.kind !== 'ksform') warnings.push(`表单类型为 ${form.kind}，可能不是普通表单。`);
  if (form.questionLogicMap && Object.keys(form.questionLogicMap).length) warnings.push('此表包含条件/跳题逻辑，自动提交可能不适用。');
  if (setting.solitaireConfig?.open) warnings.push('此表为接龙，暂不支持自动提交。');
  if (setting.periodConfig?.checkPeriod) warnings.push('此表开启周期校验，暂不支持。');
  if (setting.presetkeyConfig?.presetkeyGroupId) warnings.push('此表开启名单校验，暂不支持。');
  if (setting.commitCheckConfig?.isOpen) warnings.push('此表开启提交校验，暂不支持。');
  if (setting.checkPhone) warnings.push('此表开启手机校验，电话题可能无法自动通过。');
  if (setting.channel?.isOnlyChannelAccess) warnings.push('此表限制指定渠道访问。');
  const commitOpts = setting.commitConfig?.options || [];
  if (commitOpts.length === 0) warnings.push('未识别到提交按钮配置，提交可能失败。');
  if (commitOpts.length > 1) warnings.push('存在多个提交按钮，仅使用第一个。');
  if (setting.commitConfig?.isOnlyPhone) warnings.push('此表限制仅手机端提交。');
  if (setting.commitConfig?.isOnlyWOA) warnings.push('此表限制仅 WOA 客户端提交。');
  for (const q of questions) if (q.type === 'unsupported') warnings.push(`题目「${q.title}」题型（${q.wpsType}）暂不支持自动提交。`);

  return {
    form,
    formId: String(form.tableId || ''),
    questions,
    title: clean(form.name || 'WPS表单'),
    startTime: Number(setting.startTime || 0),
    token: form.token || '',
    editVersion: Number(form.editVersion || 0),
    commitOptions: commitOpts,
    warnings,
  };
}
function commitInfoFor(schema) {
  const opts = schema.commitOptions || [];
  if (!Array.isArray(opts) || !opts.length || !opts[0]?.id) {
    return { optionId: '', optionText: '' };
  }
  return { optionId: String(opts[0].id), optionText: '' };
}
function buildPayload(schema, answers, wps) {
  const ans = {};
  for (const q of schema.questions) {
    const v = answers[q.id];
    if (v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length)) {
      if (q.required) throw new Error(`必填项「${q.title}」还没填写。`);
      continue;
    }
    if (q.type === 'unsupported') throw new Error(`「${q.title}」题型暂不支持。`);
    if (q.type === 'checkbox' || q.type === 'radio') {
      const selected = Array.isArray(v) ? v : [v];
      if (q.type === 'radio' && selected.length !== 1) throw new Error(`「${q.title}」只能选一项。`);
      const opts = selected.map((id) => q.options.find((o) => o.id === String(id)));
      if (opts.some((o) => !o)) throw new Error(`「${q.title}」选项已变化，请重新解析表单。`);
      ans[q.id] = {
        type: 'select',
        selectValue: opts.map((o) => ({ val: o.raw?.val ?? o.title, addedVal: '', selectId: o.id })),
      };
    } else {
      ans[q.id] = { type: 'input', strValue: String(v) };
    }
  }
  if (!Object.keys(ans).length) throw new Error('没有可提交的答案。');
  const csrf = ensureCsrf(wps);
  return {
    answerJson: { answers: ans, answersProperty: { commitInfo: commitInfoFor(schema) }, consumeTime: 1 },
    phoneNumber: '',
    editVersion: Number(schema.editVersion || 0),
    token: schema.token || '',
    csrfmiddlewaretoken: csrf,
  };
}
function publicQuestions(schema) {
  return schema.questions.map((q) => ({
    id: q.id,
    title: q.title,
    type: q.type,
    wpsType: q.wpsType,
    required: q.required,
    options: q.options.map((o) => ({ id: o.id, title: o.title })),
  }));
}

// ---------------------------------------------------------------------------
// 会话有效性检测
// ---------------------------------------------------------------------------
async function checkWpsSession(wps, url) {
  const target = url || wps.lastFormUrl;
  const info = target ? extractUrlId(target) : null;
  if (!info) return { connected: true, valid: null, message: '尚未解析过表单，无法检测；请先解析一次表单。', checkedAt: now() };
  const api = apiBaseFor(info.hostname);
  const result = { connected: true, checkedAt: now(), valid: null, message: '', serverNow: 0 };
  let res;
  let text;
  try {
    const r = await wpsFetch(`${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`, {
      headers: buildWpsHeaders(wps, `${info.origin}/`),
    });
    res = r.res;
    text = r.text;
  } catch (e) {
    return { connected: true, valid: null, message: `检测请求失败：${e.message}`, checkedAt: now() };
  }
  const d = res.headers.get('Date');
  if (d) {
    const t = Date.parse(d);
    if (Number.isFinite(t)) result.serverNow = t;
  }
  if (res.status === 401 || res.status === 403) {
    result.valid = false;
    result.message = `会话可能已失效（HTTP ${res.status}），请重新登录或更新 Cookie。`;
    return result;
  }
  if (res.status === 404) {
    result.valid = false;
    result.message = '会话可能已失效，或表单已被关闭/删除（HTTP 404）。';
    return result;
  }
  const json = jsonParse(text, null);
  if (!json || typeof json !== 'object') {
    result.valid = false;
    result.message = 'WPS 返回非 JSON 响应，会话可能已失效。';
    return result;
  }
  const code = Number(json.code);
  if (code === 0) {
    result.valid = true;
    result.message = '会话有效，可正常读取表单。';
    if (target) wps.lastFormUrl = target;
    return result;
  }
  if (code === 10001 || code === 10002) {
    result.valid = false;
    result.message = '数据未找到：会话可能已失效，或表单已被关闭/删除。';
    return result;
  }
  result.valid = null;
  result.message = `WPS 返回业务码 ${code}：${clean(json.msg || json.message || '')}，暂无法确认。`;
  return result;
}

// ---------------------------------------------------------------------------
// Cookie 解析
// ---------------------------------------------------------------------------
function parseCookieInput(text) {
  if (!text) return {};
  let raw = String(text);
  let m = raw.match(/(?:^|\s)(?:-H|--header)\s+['"`](?:cookie|Cookie)\s*:\s*([^'"`]+)['"`]/i);
  if (m) raw = m[1];
  else {
    m = raw.match(/(?:^|\s)(?:-b|--cookie)\s+['"`]([^'"`]+)['"`]/i);
    if (m) raw = m[1];
  }
  const cookies = {};
  for (const part of raw.split(/[;\n\r]+/)) {
    const p = part.trim();
    if (!p || p.startsWith('-')) continue;
    const eq = p.indexOf('=');
    if (eq <= 0) continue;
    const name = p.slice(0, eq).trim();
    const value = p.slice(eq + 1).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
    cookies[name] = value;
  }
  return cookies;
}
const cookieString = (c) =>
  Object.entries(c)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
function previewCookie(parsed) {
  const names = Object.keys(parsed);
  return `已提取 ${names.length} 项：${names.slice(0, 6).join(', ')}${names.length > 6 ? '…' : ''}`;
}

// ---------------------------------------------------------------------------
// 定时任务
// ---------------------------------------------------------------------------
function pushEvent(task, level, text) {
  if (!Array.isArray(task.events)) task.events = [];
  task.events.push({ at: now(), level, text });
  if (task.events.length > 200) task.events = task.events.slice(-200);
}
function publicTask(task) {
  if (!task) return null;
  return {
    state: task.state,
    message: task.message,
    target: task.target,
    targetText: task.targetText || bjText(task.target),
    events: task.events || [],
  };
}
function scheduleTask(name) {
  const holder = runtimeTasks.get(name);
  if (!holder) return;
  const task = holder.task;
  if (task.state !== 'armed') return;
  if (holder.timer) clearTimeout(holder.timer);
  const fireAt = task.target + 500 - (Number(task.skew) || 0);
  holder.timer = setTimeout(() => {
    holder.timer = null;
    executeTask(name).catch(() => {});
  }, Math.max(0, fireAt - now()));
  if (holder.timer.unref) holder.timer.unref();
}
async function measureSkew(wps, info) {
  try {
    const api = apiBaseFor(info.hostname);
    const { res } = await wpsFetch(`${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`, {
      headers: buildWpsHeaders(wps, `${info.origin}/`),
    });
    const d = res.headers.get('Date');
    if (d) {
      const t = Date.parse(d);
      if (Number.isFinite(t)) return Math.max(-5000, Math.min(5000, t - now()));
    }
  } catch (_) {}
  return 0;
}
async function executeTask(name) {
  const holder = runtimeTasks.get(name);
  if (!holder) return;
  const task = holder.task;
  if (task.state !== 'armed') return;
  if (task.target > now() + 3000) {
    scheduleTask(name);
    return;
  }
  task.state = 'sending';
  task.message = '正在向 WPS 提交……';
  pushEvent(task, 'info', '已触发，正在发送一次提交请求。');
  await flushSave();

  const wps = runtimeWps.get(name);
  try {
    if (!wps || !wps.cookie) throw new Error('没有可用的 WPS 会话。');
    const info = extractUrlId(task.url);
    if (!info) throw new Error('表单链接无效。');
    const api = apiBaseFor(info.hostname);
    const { text: getText } = await wpsFetch(`${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`, {
      headers: buildWpsHeaders(wps, `${info.origin}/`),
    });
    const raw = jsonParse(getText, null);
    if (!raw || Number(raw.code) !== 0) throw new Error(`提交前读取表单失败（${raw?.code || '未知'}）。`);
    const fresh = normalizeForm(raw);
    const payload = buildPayload(fresh, task.answers, wps);
    const { res, text } = await wpsFetch(`${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`, {
      method: 'POST',
      headers: buildWpsHeaders(wps, `${info.origin}/`),
      body: JSON.stringify(payload),
    });
    const json = jsonParse(text, null);
    if (json && Number(json.code) === 0 && json.data?.aid != null && String(json.data.aid) !== '') {
      task.state = 'success';
      task.message = `WPS 已确认提交成功，记录号：${json.data.aid}`;
      pushEvent(task, 'success', task.message);
    } else if (json && typeof json.code !== 'undefined' && Number(json.code) !== 0) {
      task.state = 'rejected';
      task.message = `WPS 拒绝提交（${json.code}）：${clean(json.msg || json.message || json.result || '')}`;
      pushEvent(task, 'error', task.message);
    } else {
      task.state = 'unknown';
      task.message = `响应未提供记录号（HTTP ${res.status}），请回 WPS 核对，不会自动重发。`;
      pushEvent(task, 'warn', task.message);
    }
  } catch (e) {
    task.state = 'unknown';
    task.message = `请求结果未知：${e.message}。请先核对 WPS 记录，不会自动重发。`;
    pushEvent(task, 'error', task.message);
  }
  await flushSave();
}

// ---------------------------------------------------------------------------
// WPS 扫码登录（qr.wps.cn 纯 HTTP，服务端无状态）
// ---------------------------------------------------------------------------
const QR_ORIGIN = 'https://account.wps.cn';
const QR_API = 'https://qr.wps.cn';
const QR_TTL = 5 * 60 * 1000;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function encodeSid(obj) {
  return b64url(JSON.stringify(obj));
}
function decodeSid(sid) {
  try {
    const s = String(sid).replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(s, 'base64').toString('utf-8'));
  } catch (_) {
    return null;
  }
}
function dejsonp(text) {
  const m = String(text).match(/^[^(]*\(([\s\S]*)\)\s*;?\s*$/);
  if (!m) return jsonParse(text, null);
  return jsonParse(m[1], null);
}
async function qrFetch(url, opts = {}) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), opts.timeout || 30000);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: c.signal,
      headers: { 'User-Agent': WPS_UA, Referer: QR_ORIGIN + '/', ...(opts.headers || {}) },
    });
    const text = await res.text();
    return { res, text };
  } finally {
    clearTimeout(t);
  }
}

async function startQrLogin() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  // 1) 申请 loginid（带 PKCE challenge；若被拒则退回不带 challenge）
  let loginid = '';
  for (const withPkce of [true, false]) {
    const qs = `_jsonp=cb${withPkce ? `&code_challenge=${encodeURIComponent(challenge)}` : ''}`;
    const { res, text } = await qrFetch(`${QR_API}/api/v3/login_qrcode?${qs}`, { timeout: 12000 });
    const obj = dejsonp(text);
    if (res.ok && obj && obj.loginid) {
      loginid = obj.loginid;
      break;
    }
    log('qr start login_qrcode failed', res.status, String(text).slice(0, 120));
  }
  if (!loginid) throw new Error('获取二维码失败（WPS 未返回登录会话）。');
  // 2) 申请二维码图片地址
  const data = encodeURIComponent(JSON.stringify({}));
  const { res: r2, text: t2 } = await qrFetch(
    `${QR_API}/api/v3/login_qrcode/url?data=${data}&loginid=${encodeURIComponent(loginid)}`,
    { timeout: 12000 }
  );
  const info = jsonParse(t2, null);
  if (!r2.ok || !info || !info.url) throw new Error('获取二维码图片失败。');
  log('qr start ok loginid=', loginid);
  return { sid: encodeSid({ l: loginid, v: verifier, t: now() }), qrImageUrl: info.url };
}

function collectSetCookies(headers) {
  const out = {};
  let arr = [];
  try {
    arr = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  } catch (_) {}
  if ((!arr || !arr.length) && headers.get('set-cookie')) arr = [headers.get('set-cookie')];
  for (const sc of arr) {
    const first = String(sc).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      const name = first.slice(0, eq).trim();
      if (name) out[name] = first.slice(eq + 1).trim();
    }
  }
  return out;
}

async function exchangeQrAuth(info) {
  const cookies = {};
  const merge = (h) => Object.assign(cookies, collectSetCookies(h));

  // 路径 A：authcode -> session/exchange/login（普通 H5 兑换，最可能成功）
  if (info.authcode) {
    try {
      const res = await fetch(`${QR_ORIGIN}/api/session/exchange/login`, {
        method: 'POST',
        headers: {
          'User-Agent': WPS_UA,
          Referer: QR_ORIGIN + '/',
          Origin: QR_ORIGIN,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
        },
        body: JSON.stringify({ authcode: info.authcode }),
        redirect: 'manual',
      });
      merge(res.headers);
      log('qr exchange/login status=', res.status, 'cookies=', Object.keys(cookies).join(','));
      let loc = res.headers.get('location');
      let cur = QR_ORIGIN + '/';
      for (let i = 0; loc && i < 5; i++) {
        const next = loc.startsWith('http') ? loc : new URL(loc, cur).href;
        const r2 = await fetch(next, {
          headers: { 'User-Agent': WPS_UA, Referer: cur, Cookie: cookieString(cookies) },
          redirect: 'manual',
        });
        merge(r2.headers);
        cur = next;
        loc = r2.headers.get('location');
      }
    } catch (e) {
      log('qr exchange/login error', e.message);
    }
  }

  // 路径 B：kso_authcode -> grant_token（需要签名，可能失败，仅兜底尝试）
  if (!cookies.wps_sid && info.kso_authcode) {
    try {
      const res = await fetch(`${QR_ORIGIN}/passport/secure/api/grant_token`, {
        method: 'POST',
        headers: {
          'User-Agent': WPS_UA,
          Referer: QR_ORIGIN + '/',
          Origin: QR_ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: info.kso_authcode,
          code_verifier: info.verifier || '',
          is_append: false,
          login_scenario: 'qr',
        }),
        redirect: 'manual',
      });
      merge(res.headers);
      log('qr grant_token status=', res.status, 'cookies=', Object.keys(cookies).join(','));
    } catch (e) {
      log('qr grant_token error', e.message);
    }
  }

  // 若拿到 wps_sid，顺带拉一次 kdocs 以便跨域（表单若是 kdocs 域名）
  if (cookies.wps_sid) {
    try {
      const res = await fetch('https://www.kdocs.cn/', {
        headers: { 'User-Agent': WPS_UA, Referer: QR_ORIGIN + '/', Cookie: cookieString(cookies) },
        redirect: 'manual',
      });
      merge(res.headers);
    } catch (_) {}
  }

  log('qr exchange final cookie names=', Object.keys(cookies).join(',') || '(none)', 'hasWpsSid=', !!cookies.wps_sid);
  return cookies;
}

async function pollQrLogin(sid, stateParamIn) {
  const s = decodeSid(sid);
  if (!s || !s.l) return { state: 'error', message: '扫码会话无效，请重新获取二维码。' };
  if (now() - (Number(s.t) || 0) > QR_TTL) return { state: 'expired', message: '二维码已过期，请重新获取。' };
  const stateParam = stateParamIn === 'confirm' ? 'confirm' : 'scan';
  let res;
  let text;
  const started = now();
  try {
    const r = await qrFetch(
      `${QR_API}/api/v3/login_qrcode/login?loginid=${encodeURIComponent(s.l)}&state=${stateParam}&_jsonp=cb`,
      { timeout: 12000 }
    );
    res = r.res;
    text = r.text;
  } catch (e) {
    if (e.name === 'AbortError') {
      log('qr poll timeout loginid=', s.l, 'reqState=', stateParam, 'ms=', now() - started);
      return { state: 'pending', message: '等待扫码…' };
    }
    log('qr poll error loginid=', s.l, 'reqState=', stateParam, 'err=', e.message);
    return { state: 'error', message: `查询失败：${e.message}` };
  }
  const obj = dejsonp(text);
  log('qr poll loginid=', s.l, 'reqState=', stateParam, 'http=', res.status, 'resp=', JSON.stringify(obj).slice(0, 200));
  if (!res.ok) return { state: 'pending', message: `等待扫码（HTTP ${res.status}）…` };
  if (!obj || typeof obj !== 'object') return { state: 'pending', message: '等待扫码…' };
  const result = obj.result;
  if (result && result !== 'ok') {
    if (result === 'QRCodeExpired' || result === 'InvalidQRLoginId')
      return { state: 'expired', message: '二维码已过期，请重新获取。' };
    return { state: 'error', message: `登录失败：${result}` };
  }
  const st = obj.state;
  if (st === 'pending' || !st) return { state: 'pending', message: '等待扫码…' };
  if (st === 'scan') {
    return { state: 'scan', nickname: obj.nickname || '', avatar: obj.avatar || '', message: '扫码成功，请在手机上确认登录。' };
  }
  if (st === 'logined') {
    const cookies = await exchangeQrAuth({
      authcode: obj.authcode || '',
      kso_authcode: obj.kso_authcode || '',
      verifier: s.v || '',
    });
    if (!cookies.wps_sid) {
      return {
        state: 'error',
        message: '扫码完成，但未能兑换到 WPS 登录 Cookie。请改用下方「粘贴 Cookie/cURL」方式登录。',
      };
    }
    return {
      state: 'logined',
      cookie: cookieString(cookies),
      csrf: cookies.csrf || '',
      message: '扫码登录成功，已保存 WPS 会话。',
    };
  }
  return { state: 'pending', message: '等待扫码…' };
}

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};
function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(obj));
}
const sendError = (res, status, message) => sendJson(res, status, { error: message });
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}
function currentUser(req) {
  const sid = parseCookies(req.headers.cookie).sid;
  if (!sid) return null;
  const s = data.sessions[sid];
  if (!s || s.expiresAt < now()) {
    if (s) delete data.sessions[sid];
    return null;
  }
  return s.username;
}
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return fwd ? String(fwd).split(',')[0].trim() : req.socket?.remoteAddress || 'unknown';
}

const loginFails = new Map();
function rateLimited(ip, user) {
  const key = `${ip}|${user}`;
  const cutoff = now() - 10 * 60 * 1000;
  const recent = (loginFails.get(key) || []).filter((t) => t > cutoff);
  loginFails.set(key, recent);
  return recent.length >= 10;
}
function recordFail(ip, user) {
  const key = `${ip}|${user}`;
  const arr = loginFails.get(key) || [];
  arr.push(now());
  loginFails.set(key, arr);
}

function saveSessionFromCookies(req, res, parsedCookies, csrf) {
  const user = currentUser(req);
  if (!user) return null;
  const prev = data.wpsSessions[user] || {};
  const wps = {
    cookie: cookieString(parsedCookies),
    csrf: csrf || parsedCookies.csrf || '',
    savedAt: now(),
    preview: previewCookie(parsedCookies),
    warning: parsedCookies.wps_sid ? '' : '未检测到 wps_sid，会话可能不完整。',
    lastFormUrl: prev.lastFormUrl || '',
  };
  data.wpsSessions[user] = wps;
  runtimeWps.set(user, wps);
  scheduleSave();
  return wps;
}

async function handleApi(req, res, pathname) {
  const user = currentUser(req);

  // ---- 公开接口 ----
  if (pathname === '/api/login' && req.method === 'POST') {
    const body = jsonParse(await readBody(req), {});
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || !password) return sendError(res, 400, '请填写用户名和密码');
    const ip = clientIp(req);
    if (rateLimited(ip, username.toLowerCase())) return sendError(res, 429, '尝试过于频繁，请稍后再试。');
    const canonical = lookupUser(username);
    const record = canonical ? data.users[canonical] : null;
    const ok = record && safeEqualHex(hashPassword(password, record.salt), record.passwordHash);
    if (!ok) {
      recordFail(ip, username.toLowerCase());
      return sendError(res, 401, '用户名或密码错误');
    }
    const sid = crypto.randomBytes(24).toString('hex');
    data.sessions[sid] = { username: canonical, createdAt: now(), expiresAt: now() + SESSION_TTL };
    scheduleSave();
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=${Math.floor(SESSION_TTL / 1000)}`);
    return sendJson(res, 200, { user: { username: canonical } });
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    const sid = parseCookies(req.headers.cookie).sid;
    if (sid) delete data.sessions[sid];
    scheduleSave();
    res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return sendJson(res, 200, {});
  }
  if (pathname === '/api/me' && req.method === 'GET') {
    return sendJson(res, 200, { user: user ? { username: user } : null });
  }

  if (!user) return sendError(res, 401, '请先登录');

  // ---- WPS 会话 ----
  if (pathname === '/api/wps/session') {
    if (req.method === 'GET') {
      const wps = runtimeWps.get(user) || data.wpsSessions[user];
      return sendJson(res, 200, { connected: !!wps?.cookie, savedAt: wps?.savedAt || 0 });
    }
    if (req.method === 'POST') {
      const body = jsonParse(await readBody(req), {});
      const parsed = parseCookieInput(body.cookie);
      if (!Object.keys(parsed).length) return sendError(res, 400, '未能从输入中提取到 Cookie。');
      const wps = saveSessionFromCookies(req, res, parsed, parsed.csrf || '');
      return sendJson(res, 200, { savedAt: wps.savedAt, warning: wps.warning || undefined });
    }
    if (req.method === 'DELETE') {
      delete data.wpsSessions[user];
      runtimeWps.delete(user);
      scheduleSave();
      return sendJson(res, 200, {});
    }
  }
  if (pathname === '/api/wps/session/check' && req.method === 'POST') {
    const body = jsonParse(await readBody(req), {});
    const wps = runtimeWps.get(user) || data.wpsSessions[user];
    if (!wps?.cookie) return sendJson(res, 200, { connected: false, valid: null, message: '尚未保存会话', checkedAt: now() });
    const result = await checkWpsSession(wps, body.url);
    if (body.url && result.valid) wps.lastFormUrl = body.url;
    scheduleSave();
    return sendJson(res, 200, result);
  }

  // ---- 扫码登录（无状态）----
  if (pathname === '/api/wps/qr/start' && req.method === 'POST') {
    try {
      const r = await startQrLogin();
      return sendJson(res, 200, { sid: r.sid, qrImageUrl: r.qrImageUrl, expiresIn: 300 });
    } catch (e) {
      log('qr start error', e.message);
      return sendError(res, 502, e.message);
    }
  }
  if (pathname === '/api/wps/qr/poll' && req.method === 'GET') {
    const u = new URL(req.url, 'http://x');
    const sid = u.searchParams.get('sid');
    const stateParam = u.searchParams.get('state');
    if (!sid) return sendError(res, 400, '缺少 sid');
    const result = await pollQrLogin(sid, stateParam);
    if (result.state === 'logined' && result.cookie) {
      const parsed = parseCookieInput(result.cookie);
      const wps = saveSessionFromCookies(req, res, parsed, result.csrf);
      let valid = null;
      let message = '登录成功，请解析表单验证。';
      if (wps.lastFormUrl) {
        const chk = await checkWpsSession(wps, null);
        valid = chk.valid;
        message = chk.message;
      }
      return sendJson(res, 200, { state: 'logined', savedAt: wps.savedAt, valid, message });
    }
    return sendJson(res, 200, result);
  }

  // ---- 表单解析 ----
  if (pathname === '/api/form/inspect' && req.method === 'POST') {
    const body = jsonParse(await readBody(req), {});
    const info = extractUrlId(String(body.url || '').trim());
    if (!info) return sendError(res, 400, '请输入有效的 WPS 表单填写页链接（含 /ksform/w/write/）。');
    const wps = runtimeWps.get(user) || data.wpsSessions[user];
    if (!wps?.cookie) return sendError(res, 400, '请先保存 WPS 会话（粘贴 Cookie 或扫码登录）。');
    const api = apiBaseFor(info.hostname);
    const { res: wres, text } = await wpsFetch(`${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`, {
      headers: buildWpsHeaders(wps, `${info.origin}/`),
    });
    const raw = jsonParse(text, null);
    if (!wres.ok) {
      if (wres.status === 401 || wres.status === 403)
        return sendError(res, 403, `读取表单失败（HTTP ${wres.status}），会话可能已失效，请重新获取。`);
      return sendError(res, 502, `读取表单失败（HTTP ${wres.status}）。`);
    }
    if (!raw || Number(raw.code) !== 0)
      return sendError(res, 400, `读取表单失败（${raw?.code || '未知'}）：${clean(raw?.msg || raw?.message || '请检查登录和权限')}`);
    const schema = normalizeForm(raw);
    wps.lastFormUrl = info.href;
    scheduleSave();
    const formKey = `${info.hostname}:${info.urlId}`;
    const saved = data.profiles[user]?.[formKey]?.answers || {};
    return sendJson(res, 200, {
      form: {
        key: formKey,
        url: info.href,
        title: schema.title,
        startTime: schema.startTime,
        startTimeText: bjText(schema.startTime),
        questions: publicQuestions(schema),
        warnings: schema.warnings,
      },
      savedAnswers: saved,
    });
  }
  if (pathname === '/api/profile' && req.method === 'POST') {
    const body = jsonParse(await readBody(req), {});
    const formKey = String(body.formKey || '');
    const answers = body.answers && typeof body.answers === 'object' ? body.answers : {};
    if (!formKey) return sendError(res, 400, '缺少 formKey');
    if (!data.profiles[user]) data.profiles[user] = Object.create(null);
    data.profiles[user][formKey] = { answers, savedAt: now() };
    scheduleSave();
    return sendJson(res, 200, { savedAt: now() });
  }

  // ---- 定时任务 ----
  if (pathname === '/api/task') {
    if (req.method === 'GET') {
      const holder = runtimeTasks.get(user);
      return sendJson(res, 200, { task: publicTask(holder?.task), serverNow: now() });
    }
    if (req.method === 'POST') {
      const body = jsonParse(await readBody(req), {});
      const info = extractUrlId(String(body.url || ''));
      if (!info) return sendError(res, 400, '表单链接无效。');
      const wps = runtimeWps.get(user) || data.wpsSessions[user];
      if (!wps?.cookie) return sendError(res, 400, '请先保存 WPS 会话。');
      const api = apiBaseFor(info.hostname);
      const { text } = await wpsFetch(`${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`, {
        headers: buildWpsHeaders(wps, `${info.origin}/`),
      });
      const raw = jsonParse(text, null);
      if (!raw || Number(raw.code) !== 0) return sendError(res, 400, `读取表单失败（${raw?.code || '未知'}）。`);
      const schema = normalizeForm(raw);
      const answers = body.answers && typeof body.answers === 'object' ? body.answers : {};
      try {
        buildPayload(schema, answers, wps);
      } catch (e) {
        return sendError(res, 400, e.message);
      }
      let target;
      if (body.mode === 'custom') {
        target = parseBJLocal(body.targetTime);
        if (!Number.isFinite(target)) return sendError(res, 400, '自定义时间格式无效。');
      } else {
        target = schema.startTime;
        if (!Number.isFinite(target) || target <= 0) return sendError(res, 400, '未识别到表单开放时间，请改用自定义时间。');
      }
      if (target <= now() + 1000) return sendError(res, 400, '提交时间必须晚于当前时间。');
      if (schema.startTime > 0 && target < schema.startTime) return sendError(res, 400, '提交时间早于表单开放时间。');
      const old = runtimeTasks.get(user);
      if (old?.timer) clearTimeout(old.timer);
      const holder = { task: null, timer: null };
      const task = {
        state: 'armed',
        url: info.href,
        answers,
        target,
        targetText: bjText(target),
        skew: 0,
        message: `定时已启动，将在 ${bjText(target)} 提交一次。`,
        events: [{ at: now(), level: 'info', text: `创建定时任务，目标 ${bjText(target)}。` }],
        createdAt: now(),
      };
      holder.task = task;
      runtimeTasks.set(user, holder);
      data.tasks[user] = task;
      measureSkew(wps, info).then((skew) => {
        task.skew = skew;
        pushEvent(task, 'info', `时钟偏差校准：${Math.round(skew)} ms。`);
        scheduleSave();
      });
      scheduleTask(user);
      scheduleSave();
      return sendJson(res, 200, { task: publicTask(task), serverNow: now() });
    }
  }
  if (pathname === '/api/task/cancel' && req.method === 'POST') {
    const holder = runtimeTasks.get(user);
    if (holder?.timer) clearTimeout(holder.timer);
    if (holder?.task && holder.task.state === 'armed') {
      holder.task.state = 'cancelled';
      holder.task.message = '定时已取消，预填内容仍保留。';
      pushEvent(holder.task, 'info', '用户取消了定时任务。');
      scheduleSave();
    }
    return sendJson(res, 200, { task: publicTask(holder?.task), serverNow: now() });
  }
  if (pathname === '/api/task/reset' && req.method === 'POST') {
    const holder = runtimeTasks.get(user);
    if (holder?.timer) clearTimeout(holder.timer);
    delete data.tasks[user];
    runtimeTasks.delete(user);
    scheduleSave();
    return sendJson(res, 200, { task: null, serverNow: now() });
  }

  return sendError(res, 404, '接口不存在');
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safe);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: https://qr.wps.cn https://*.wps.cn https://*.kdocs.cn; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"
  );

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) return sendError(res, 403, '跨站请求被拒绝');
      } catch (_) {
        return sendError(res, 403, '非法 Origin');
      }
    }
  }

  try {
    if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname);
    serveStatic(req, res, pathname);
  } catch (e) {
    console.error('[server] error:', e);
    if (!res.headersSent) sendError(res, 500, '服务器内部错误');
  }
});

// ---------------------------------------------------------------------------
// 启动与关闭
// ---------------------------------------------------------------------------
function boot() {
  data = loadData();
  if (!FIXED_ACCOUNTS.length) log('警告：未配置 FIXED_ACCOUNTS_JSON 环境变量，当前没有任何可用账号。');
  seedFixedAccounts();
  pruneSessions();
  restoreRuntimeState();
  server.listen(PORT, '0.0.0.0', () => {
    log(`WPS 表单助手已启动，端口 ${PORT}，数据目录 ${DATA_DIR}`);
  });
}
function shutdown() {
  try {
    for (const h of runtimeTasks.values()) if (h.timer) clearTimeout(h.timer);
    persistSync();
  } catch (_) {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
boot();
