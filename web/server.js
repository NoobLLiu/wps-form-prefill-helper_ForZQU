'use strict';

/* WPS 表单抢提交助手 —— 服务端（零依赖，Node 20）
 * 重建自线上 V6 契约，并新增 WPS 扫码登录。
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
const TMP_FILE = `${DATA_FILE}.${PID}.tmp`;
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const WPS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BJ = 8 * 3600 * 1000;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

// ---------------------------------------------------------------------------
// 固定账号（管理员分配）
// ---------------------------------------------------------------------------
const FIXED_ACCOUNTS = [
  { username: 'xtq', password: '114514' },
  { username: 'ljx', password: '114514' },
  { username: 'flb', password: '114514' },
  { username: 'pkz', password: '114514' },
  { username: 'chen.', password: '114514' },
  { username: 'Jaison', password: '114514' },
  { username: 'kwz', password: '12138' },
];
const FIXED_BY_LOWER = new Map(FIXED_ACCOUNTS.map((a) => [a.username.toLowerCase(), a]));

// ---------------------------------------------------------------------------
// 内存状态
// ---------------------------------------------------------------------------
/** @type {{users:any,sessions:any,profiles:any,wpsSessions:any,tasks:any}} */
let data = newData();
const runtimeWps = new Map(); // username -> wps session object
const runtimeTasks = new Map(); // username -> { task, timer }
const qrSessions = new Map(); // sid -> qr login session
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
const genId = (len = 24) => crypto.randomBytes(len).toString('hex');
function genSid() {
  return crypto.randomBytes(24).toString('hex');
}
function jsonParse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return fallback;
  }
}
function hex(buf) {
  return Buffer.from(buf).toString('hex');
}
function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ''), 'hex');
  const y = Buffer.from(String(b || ''), 'hex');
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}
function hashPassword(password, saltHex) {
  return hex(crypto.scryptSync(String(password), saltHex, SCRYPT.keylen, SCRYPT));
}
function makeSalt() {
  return crypto.randomBytes(16).toString('hex');
}
function verifyPassword(password, salt, hash) {
  return safeEqualHex(hashPassword(password, salt), hash);
}
function bjText(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '未设置';
  return new Date(n + BJ).toISOString().slice(0, 19).replace('T', ' ');
}
// 解析北京时间 datetime-local -> 时间戳
function parseBJLocal(s) {
  if (!s) return NaN;
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return NaN;
  return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}+08:00`);
}
function clean(s) {
  return String(s ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// 持久化
// ---------------------------------------------------------------------------
function ensureDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (_) {
    /* ignore */
  }
}
function loadData() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf-8');
    const obj = jsonParse(raw, null);
    if (obj && typeof obj === 'object') {
      const d = newData();
      for (const k of Object.keys(d)) {
        d[k] = obj[k] && typeof obj[k] === 'object' ? obj[k] : Object.create(null);
      }
      return d;
    }
  } catch (_) {
    /* 首次启动无文件 */
  }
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
function flushSave(force = false) {
  const run = () =>
    new Promise((resolve) => {
      try {
        persistSync();
      } catch (e) {
        console.error('[save] write failed:', e.message);
      }
      resolve();
    });
  saveChain = saveChain.then(run, run);
  return saveChain;
}

// ---------------------------------------------------------------------------
// 账号与会话
// ---------------------------------------------------------------------------
function seedFixedAccounts() {
  const wanted = new Set(FIXED_ACCOUNTS.map((a) => a.username.toLowerCase()));
  // 清除非固定账号的 user
  for (const name of Object.keys(data.users)) {
    if (!wanted.has(name.toLowerCase())) delete data.users[name];
  }
  // 确保固定账号存在
  for (const acc of FIXED_ACCOUNTS) {
    const existing = data.users[acc.username];
    if (!existing || !existing.salt || !existing.passwordHash) {
      const salt = makeSalt();
      data.users[acc.username] = {
        username: acc.username,
        salt,
        passwordHash: hashPassword(acc.password, salt),
        createdAt: existing?.createdAt || now(),
      };
    }
  }
  // 清理非固定账号关联的数据。sessions 的键是 sid，需按其 username 判断；其余键即用户名。
  for (const sid of Object.keys(data.sessions)) {
    const s = data.sessions[sid];
    if (!s || !wanted.has(String(s.username || '').toLowerCase())) delete data.sessions[sid];
  }
  for (const key of ['profiles', 'wpsSessions', 'tasks']) {
    for (const name of Object.keys(data[key])) {
      if (!wanted.has(name.toLowerCase())) delete data[key][name];
    }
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
  const key = String(username || '').trim().toLowerCase();
  return FIXED_BY_LOWER.get(key)?.username || null;
}

// ---------------------------------------------------------------------------
// WPS 会话运行时
// ---------------------------------------------------------------------------
function restoreRuntimeState() {
  for (const name of Object.keys(data.wpsSessions)) {
    runtimeWps.set(name, data.wpsSessions[name]);
  }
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
    return;
  }
  if (task.state === 'armed') {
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
      // 临近目标，直接尝试执行
      executeTask(name).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// WPS 请求与表单解析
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
function apiBaseFor(hostname) {
  return /kdocs\.cn$/i.test(hostname) ? 'https://f-api.kdocs.cn' : 'https://f-api.wps.cn';
}
function cookieDomain(hostname) {
  return /kdocs\.cn$/i.test(hostname) ? '.kdocs.cn' : '.wps.cn';
}
function deviceId() {
  return crypto.randomBytes(16).toString('base64').replace(/\//g, '_').replace(/\+/g, '-');
}
function ensureCsrf(wps) {
  if (!wps.csrf) {
    wps.csrf = crypto.randomBytes(16).toString('hex');
  }
  return wps.csrf;
}
function buildWpsHeaders(wps, referer, extra = {}) {
  const csrf = ensureCsrf(wps);
  let cookie = wps.cookie || '';
  if (!/csrf=/.test(cookie)) cookie = cookie ? `${cookie}; csrf=${csrf}` : `csrf=${csrf}`;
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
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), opts.timeout || 25000);
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    const text = await res.text();
    return { res, text };
  } finally {
    clearTimeout(t);
  }
}

function normalizeForm(raw, info) {
  const form = raw?.data || raw;
  if (!form?.questionMap || !Array.isArray(form.questionLayouts)) {
    throw new Error('未取得正式题目，请检查表单是否有效、是否已登录。');
  }
  const ids = form.questionLayouts.filter((l) => l.type === 'question').map((l) => l.id);
  const order = new Map(ids.map((id, i) => [id, i]));
  const questions = Object.entries(form.questionMap)
    .filter(([, q]) => q && !q.baseInfo?.delete && !q.baseInfo?.isHidden)
    .map(([id, q]) => {
      let type = 'unsupported';
      if (q.type === 'input' || q.type === 'telphone') type = 'text';
      else if (q.type === 'select' && q.selectInfo?.multiType === 'checkbox') type = 'checkbox';
      else if (q.type === 'select' && q.selectInfo?.multiType === 'radio') type = 'radio';
      return {
        id: String(q.qid || id),
        title: clean(q.title || '未命名题目'),
        type,
        wpsType: q.type,
        required: !!q.baseInfo?.need,
        options: (q.selectInfo?.selects || []).map((o) => ({
          id: String(o.selectId),
          title: clean(o.val),
        })),
      };
    })
    .sort((a, b) => (order.get(a.id) ?? 100000) - (order.get(b.id) ?? 100000));

  const warnings = [];
  if (form.kind && form.kind !== 'ksform') warnings.push(`表单类型为 ${form.kind}，可能不是普通表单，提交有风险。`);
  const setting = form.setting?.baseSetting || {};
  if (form.questionLogicMap && Object.keys(form.questionLogicMap).length) warnings.push('此表包含条件/跳题逻辑，自动提交可能不适用。');
  if (setting.checkLogin) warnings.push('此表要求登录，确保会话有效。');
  if (setting.checkPhone) warnings.push('此表开启手机校验，电话题可能无法自动通过。');
  if (setting.isOnlyPhone) warnings.push('此表限制仅手机端提交，自动提交可能被拒。');
  if (setting.isOnlyWOA) warnings.push('此表限制仅 WOA 客户端提交。');
  if (setting.solitaireConfig?.open) warnings.push('此表为接龙，暂不支持自动提交。');
  if (setting.periodConfig?.checkPeriod) warnings.push('此表开启周期校验，暂不支持。');
  if (setting.commitCheckConfig?.isOpen) warnings.push('此表开启提交校验，暂不支持。');
  const commitOpts = setting.commitConfig?.options || [];
  if (commitOpts.length === 0) warnings.push('未识别到提交按钮配置，提交可能失败。');
  if (commitOpts.length > 1) warnings.push('存在多个提交按钮，仅使用第一个。');
  for (const q of questions) {
    if (q.type === 'unsupported') warnings.push(`题目「${q.title}」题型（${q.wpsType}）暂不支持自动提交。`);
  }
  questions.forEach((q) => {
    if (q.wpsType === 'telphone' && q.required) warnings.push(`「${q.title}」是电话必填题，若开启校验可能无法自动通过。`);
  });

  return {
    form,
    formId: String(form.tableId || ''),
    questions,
    title: clean(form.name || 'WPS表单'),
    startTime: Number(form.setting?.baseSetting?.startTime || 0),
    warnings,
  };
}

function commitInfoFor(schema) {
  const options = schema.form.setting?.baseSetting?.commitConfig?.options;
  if (!Array.isArray(options) || !options.length) {
    return { optionId: '', optionText: '' };
  }
  return { optionId: String(options[0].id || ''), optionText: '' };
}

function buildPayload(schema, answers, wps) {
  const ans = {};
  for (const q of schema.questions) {
    const v = answers[q.id];
    if (v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length)) continue;
    if (q.type === 'checkbox') {
      const selected = Array.isArray(v) ? v : [v];
      const opts = selected.map((id) => q.options.find((o) => o.id === String(id)));
      if (opts.some((o) => !o)) throw new Error(`「${q.title}」选项已变化，请重新解析表单。`);
      ans[q.id] = { type: 'select', selectValue: opts.map((o) => ({ val: o.title, addedVal: '', selectId: o.id })) };
    } else if (q.type === 'radio') {
      const id = Array.isArray(v) ? v[0] : v;
      const opt = q.options.find((o) => o.id === String(id));
      if (!opt) throw new Error(`「${q.title}」选项已变化，请重新解析表单。`);
      ans[q.id] = { type: 'select', selectValue: [{ val: opt.title, addedVal: '', selectId: opt.id }] };
    } else {
      ans[q.id] = { type: 'input', strValue: String(v) };
    }
  }
  if (!Object.keys(ans).length) throw new Error('没有可提交的答案。');
  const csrf = ensureCsrf(wps);
  return {
    answerJson: {
      answers: ans,
      answersProperty: { commitInfo: commitInfoFor(schema) },
      consumeTime: 1,
    },
    phoneNumber: '',
    editVersion: Number(schema.form.editVersion || 0),
    token: schema.form.token || '',
    csrfmiddlewaretoken: csrf,
  };
}

// ---------------------------------------------------------------------------
// 会话有效性检测
// ---------------------------------------------------------------------------
async function checkWpsSession(wps, url) {
  const target = url || wps.lastFormUrl;
  const info = target ? extractUrlId(target) : null;
  if (!info) {
    return { connected: true, valid: null, message: '尚未解析过表单，无法检测。', checkedAt: now() };
  }
  const api = apiBaseFor(info.hostname);
  const { res, text } = await wpsFetch(`${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`, {
    headers: buildWpsHeaders(wps, `${info.origin}/`),
  });
  const result = { connected: true, checkedAt: now(), valid: null, message: '', serverNow: 0 };
  const srvDate = res.headers.get('Date');
  if (srvDate) {
    const t = Date.parse(srvDate);
    if (Number.isFinite(t)) result.serverNow = t;
  }
  if (res.status === 401 || res.status === 403) {
    result.valid = false;
    result.message = `会话可能已失效（HTTP ${res.status}），请重新登录。`;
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
// 解析用户粘贴的 cookie / cURL
// ---------------------------------------------------------------------------
function parseCookieInput(text) {
  if (!text) return {};
  let raw = String(text);
  // 优先提取 cURL 里的 cookie 头
  let m = raw.match(/(?:^|\s)(?:-H|--header)\s+['"`](?:cookie|Cookie)\s*:\s*([^'"`]+)['"`]/i);
  if (m) raw = m[1];
  else {
    m = raw.match(/(?:^|\s)(?:-b|--cookie)\s+['"`]([^'"`]+)['"`]/i);
    if (m) raw = m[1];
  }
  const cookies = {};
  // 按 ; 或换行分割，取 name=value
  const parts = raw.split(/[;\n\r]+/);
  for (const part of parts) {
    const p = part.trim();
    if (!p || p.startsWith('-')) continue;
    const eq = p.indexOf('=');
    if (eq <= 0) continue;
    const name = p.slice(0, eq).trim();
    const value = p.slice(eq + 1).trim();
    if (!name || /^(url|data|loginid|accessid|csrfmiddlewaretoken|token)$/.test(name)) continue;
    if (!/^[A-Za-z0-9_\-]+$/.test(name)) continue;
    cookies[name] = value;
  }
  return cookies;
}
function cookieString(cookies) {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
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
  const skew = Number(task.skew) || 0;
  const fireAt = task.target + 500 - skew;
  const delay = Math.max(0, fireAt - now());
  holder.timer = setTimeout(() => {
    holder.timer = null;
    executeTask(name).catch(() => {});
  }, delay);
  if (holder.timer.unref) holder.timer.unref();
}

async function measureSkew(wps, info) {
  if (!wps || !info) return 0;
  try {
    const api = apiBaseFor(info.hostname);
    const { res } = await wpsFetch(`${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`, {
      headers: buildWpsHeaders(wps, `${info.origin}/`),
    });
    const d = res.headers.get('Date');
    if (d) {
      const t = Date.parse(d);
      if (Number.isFinite(t)) {
        const skew = t - now();
        return Math.max(-5000, Math.min(5000, skew));
      }
    }
  } catch (_) {
    /* ignore */
  }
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
  await flushSave(true);

  const wps = runtimeWps.get(name);
  try {
    if (!wps || !wps.cookie) throw new Error('没有可用的 WPS 会话。');
    const info = extractUrlId(task.url);
    if (!info) throw new Error('表单链接无效。');
    const api = apiBaseFor(info.hostname);
    // 重新拉取最新 schema（editVersion / token 可能变化）
    const { res: getRes, text: getText } = await wpsFetch(
      `${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`,
      { headers: buildWpsHeaders(wps, `${info.origin}/`) }
    );
    const raw = jsonParse(getText, null);
    if (!raw || Number(raw.code) !== 0) throw new Error(`提交前读取表单失败（${raw?.code || getRes.status}）。`);
    const fresh = normalizeForm(raw, info);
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
    } else if (json && typeof Number(json.code) === 'number' && Number(json.code) !== 0) {
      task.state = 'rejected';
      task.message = `WPS 拒绝提交（${json.code}）：${clean(json.msg || json.message || '')}`;
      pushEvent(task, 'error', task.message);
    } else {
      task.state = 'unknown';
      task.message = '响应没有可确认的记录号，请回 WPS 核对，不会自动重发。';
      pushEvent(task, 'warn', task.message);
    }
  } catch (e) {
    task.state = 'unknown';
    task.message = `请求结果未知：${e.message}。请先核对 WPS 记录，不会自动重发。`;
    pushEvent(task, 'error', task.message);
  }
  await flushSave(true);
}

// ---------------------------------------------------------------------------
// WPS 扫码登录（qr.wps.cn 纯 HTTP 接口）
// ---------------------------------------------------------------------------
const QR_ORIGIN = 'https://account.wps.cn';
const QR_API = 'https://qr.wps.cn';

function dejsonp(text) {
  const m = String(text).match(/^[^(]+\(([\s\S]*)\)\s*;?\s*$/);
  if (!m) return text;
  try {
    return JSON.parse(m[1]);
  } catch (_) {
    return jsonParse(m[1], null);
  }
}

async function qrFetch(url, opts = {}) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), opts.timeout || 30000);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: controller.signal,
      headers: { 'User-Agent': WPS_UA, Referer: QR_ORIGIN + '/', ...(opts.headers || {}) },
    });
    const text = await res.text();
    return { res, text };
  } finally {
    clearTimeout(t);
  }
}

async function startQrLogin() {
  const sid = genSid();
  // 1. 拿 loginid
  const { res, text } = await qrFetch(`${QR_API}/api/v3/login_qrcode?_jsonp=cb`);
  if (!res.ok) throw new Error(`获取二维码失败（HTTP ${res.status}）。`);
  const obj = dejsonp(text);
  const loginid = obj && obj.loginid;
  if (!loginid) throw new Error('WPS 未返回登录会话。');
  // 2. 拿二维码图片 URL
  const qrData = JSON.stringify({});
  const { res: r2, text: t2 } = await qrFetch(
    `${QR_API}/api/v3/login_qrcode/url?data=${encodeURIComponent(qrData)}&loginid=${encodeURIComponent(loginid)}`
  );
  const info = jsonParse(t2, null);
  const qrUrl = info && info.url;
  if (!r2.ok || !qrUrl) throw new Error('获取二维码图片失败。');
  const qs = {
    sid,
    loginid,
    qrUrl,
    createdAt: now(),
    state: 'pending',
    avatar: '',
    nickname: '',
  };
  qrSessions.set(sid, qs);
  // 清理过期
  for (const [k, v] of qrSessions) {
    if (now() - v.createdAt > 5 * 60 * 1000) qrSessions.delete(k);
  }
  return qs;
}

// 把 Set-Cookie 头收集成 {name: value}（仅取 name=value，丢弃属性）
function collectSetCookies(setCookieArr) {
  const out = {};
  if (!Array.isArray(setCookieArr)) return out;
  for (const sc of setCookieArr) {
    const first = String(sc).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (name) out[name] = value;
    }
  }
  return out;
}

// 用 authcode 兑换登录 cookie（account.wps.cn）
async function exchangeQrAuth(qrInfo) {
  const cookies = {};
  const merge = (arr) => Object.assign(cookies, collectSetCookies(arr));

  // 路径 A：session/exchange/login（普通 H5，authcode）
  if (qrInfo.authcode) {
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
        body: JSON.stringify({ authcode: qrInfo.authcode }),
        redirect: 'manual',
      });
      merge(Array.from(res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean)));
      const loc = res.headers.get('location');
      if (loc) {
        // 跟随跳转，继续收集 cookie
        let next = loc.startsWith('http') ? loc : QR_ORIGIN + loc;
        for (let i = 0; i < 4; i++) {
          const r2 = await fetch(next, {
            headers: { 'User-Agent': WPS_UA, Referer: QR_ORIGIN + '/', Cookie: cookieString(cookies) },
            redirect: 'manual',
          });
          merge(Array.from(r2.headers.getSetCookie ? r2.headers.getSetCookie() : [r2.headers.get('set-cookie')].filter(Boolean)));
          const l2 = r2.headers.get('location');
          if (!l2) break;
          next = l2.startsWith('http') ? l2 : new URL(l2, next).href;
        }
      }
    } catch (e) {
      console.error('[qr] exchange/login failed:', e.message);
    }
  }

  // 若没有 wps_sid，尝试用 kso_authcode 走 grant_token（需要签名，先尝试最简形式）
  if (!cookies.wps_sid && qrInfo.kso_authcode) {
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
          code: qrInfo.kso_authcode,
          code_verifier: qrInfo.codeVerifier || '',
          login_scenario: 'qr',
        }),
        redirect: 'manual',
      });
      merge(Array.from(res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean)));
    } catch (e) {
      console.error('[qr] grant_token failed:', e.message);
    }
  }

  // 确保 .kdocs.cn 域也有登录态：用现有 cookie 触发一次 SSO 跳转
  if (cookies.wps_sid) {
    try {
      const res = await fetch('https://www.kdocs.cn/', {
        headers: { 'User-Agent': WPS_UA, Referer: QR_ORIGIN + '/', Cookie: cookieString(cookies) },
        redirect: 'manual',
      });
      merge(Array.from(res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean)));
    } catch (_) {
      /* ignore */
    }
  }

  return cookies;
}

async function pollQrLogin(sid) {
  const qs = qrSessions.get(sid);
  if (!qs) return { state: 'error', message: '扫码会话不存在或已过期，请重新获取。' };
  if (now() - qs.createdAt > 5 * 60 * 1000) {
    qrSessions.delete(sid);
    return { state: 'expired', message: '二维码已过期，请重新获取。' };
  }
  const stateParam = qs.state === 'scan' ? 'confirm' : 'scan';
  try {
    const { res, text } = await qrFetch(
      `${QR_API}/api/v3/login_qrcode/login?loginid=${encodeURIComponent(qs.loginid)}&state=${stateParam}&_jsonp=cb`,
      { timeout: 14000 }
    );
    if (!res.ok) {
      return { state: 'pending', message: `等待扫码（HTTP ${res.status}）。` };
    }
    const obj = dejsonp(text);
    if (!obj || typeof obj !== 'object') {
      return { state: 'pending', message: '等待扫码……' };
    }
    const result = obj.result;
    if (result && result !== 'ok') {
      if (result === 'QRCodeExpired' || result === 'InvalidQRLoginId') {
        qrSessions.delete(sid);
        return { state: 'expired', message: '二维码已过期，请重新获取。' };
      }
      return { state: 'error', message: `登录失败：${result}` };
    }
    const st = obj.state;
    if (st === 'pending') {
      return { state: 'pending', message: '请使用手机 WPS 或微信扫码。' };
    }
    if (st === 'scan') {
      qs.state = 'scan';
      qs.avatar = obj.avatar || '';
      qs.nickname = obj.nickname || '';
      return { state: 'scan', nickname: qs.nickname, avatar: qs.avatar, message: '扫码成功，请在手机上确认登录。' };
    }
    if (st === 'logined') {
      qs.state = 'logined';
      qs.authcode = obj.authcode || '';
      qs.kso_authcode = obj.kso_authcode || '';
      qs.keeponline = obj.keeponline || '';
      const cookies = await exchangeQrAuth(qs);
      const cookieStr = cookieString(cookies);
      qrSessions.delete(sid);
      if (!cookies.wps_sid) {
        return {
          state: 'error',
          message: '扫码完成但未能取得登录 Cookie（authcode 兑换未成功）。请改用手动粘贴 cURL。',
        };
      }
      return { state: 'logined', cookie: cookieStr, message: '登录成功，已取得 WPS 会话。' };
    }
    return { state: 'pending', message: '等待扫码……' };
  } catch (e) {
    // 长轮询超时属于正常 pending
    if (e.name === 'AbortError') return { state: 'pending', message: '等待扫码……' };
    return { state: 'error', message: `查询失败：${e.message}` };
  }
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
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}
function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}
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
function setSessionCookie(res, sid, maxAge) {
  const proto = (process.env.HTTPS === 'true') || 'https';
  const secure = proto === 'https' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `sid=${sid}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=${maxAge}`
  );
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}
const loginFails = new Map(); // ip|user -> [{t}]
function rateLimited(ip, user) {
  const key = `${ip}|${user}`;
  const arr = loginFails.get(key) || [];
  const cutoff = now() - 10 * 60 * 1000;
  const recent = arr.filter((t) => t > cutoff);
  loginFails.set(key, recent);
  return recent.length >= 10;
}
function recordFail(ip, user) {
  const key = `${ip}|${user}`;
  const arr = loginFails.get(key) || [];
  arr.push(now());
  loginFails.set(key, arr);
}

// ---- 路由处理 ----
async function handleApi(req, res, pathname) {
  const user = currentUser(req);

  // 不需要登录
  if (pathname === '/api/login' && req.method === 'POST') {
    const body = jsonParse(await readBody(req), {});
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || !password) return sendError(res, 400, '请填写用户名和密码');
    const ip = clientIp(req);
    if (rateLimited(ip, username.toLowerCase())) return sendError(res, 429, '尝试过于频繁，请稍后再试。');
    const canonical = lookupUser(username);
    const record = canonical ? data.users[canonical] : null;
    const ok = record && verifyPassword(password, record.salt, record.passwordHash);
    if (!ok) {
      recordFail(ip, username.toLowerCase());
      return sendError(res, 401, '用户名或密码错误');
    }
    const sid = genSid();
    data.sessions[sid] = { username: canonical, createdAt: now(), expiresAt: now() + SESSION_TTL };
    scheduleSave();
    setSessionCookie(res, sid, Math.floor(SESSION_TTL / 1000));
    return sendJson(res, 200, { user: { username: canonical } });
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    const sid = parseCookies(req.headers.cookie).sid;
    if (sid) delete data.sessions[sid];
    scheduleSave();
    clearSessionCookie(res);
    return sendJson(res, 200, {});
  }
  if (pathname === '/api/me' && req.method === 'GET') {
    return sendJson(res, 200, { user: user ? { username: user } : null });
  }

  // 以下需要登录
  if (!user) return sendError(res, 401, '请先登录');

  if (pathname === '/api/wps/session') {
    if (req.method === 'GET') {
      const wps = runtimeWps.get(user) || data.wpsSessions[user];
      return sendJson(res, 200, { connected: !!wps?.cookie, savedAt: wps?.savedAt || 0 });
    }
    if (req.method === 'POST') {
      const body = jsonParse(await readBody(req), {});
      const parsed = parseCookieInput(body.cookie);
      const cookieStr = cookieString(parsed);
      if (!cookieStr) return sendError(res, 400, '未能从输入中提取到 Cookie。');
      const wps = { cookie: cookieStr, csrf: parsed.csrf || '', savedAt: now(), preview: previewCookie(parsed), warning: '', lastFormUrl: data.wpsSessions[user]?.lastFormUrl || '' };
      if (!parsed.wps_sid) wps.warning = '未检测到 wps_sid，会话可能不完整，建议用 cURL 方式重新复制。';
      data.wpsSessions[user] = wps;
      runtimeWps.set(user, wps);
      scheduleSave();
      return sendJson(res, 200, { savedAt: wps.savedAt, warning: wps.warning });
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

  // 扫码登录
  if (pathname === '/api/wps/qr/start' && req.method === 'POST') {
    try {
      const qs = await startQrLogin();
      return sendJson(res, 200, { sid: qs.sid, qrImageUrl: qs.qrUrl, expiresIn: 300 });
    } catch (e) {
      return sendError(res, 502, e.message);
    }
  }
  if (pathname === '/api/wps/qr/poll' && req.method === 'GET') {
    const sid = new URL(req.url, 'http://x').searchParams.get('sid');
    const result = await pollQrLogin(sid);
    if (result.state === 'logined' && result.cookie) {
      const parsed = parseCookieInput(result.cookie);
      const cookieStr = cookieString(parsed);
      const wps = { cookie: cookieStr, csrf: parsed.csrf || '', savedAt: now(), preview: previewCookie(parsed), warning: parsed.wps_sid ? '' : '未检测到 wps_sid，会话可能不完整。', lastFormUrl: data.wpsSessions[user]?.lastFormUrl || '' };
      data.wpsSessions[user] = wps;
      runtimeWps.set(user, wps);
      scheduleSave();
      // 自动检测一次有效性
      let valid = null, message = '登录成功，请解析表单验证。';
      if (wps.lastFormUrl) {
        const chk = await checkWpsSession(wps, null);
        valid = chk.valid; message = chk.message;
      }
      return sendJson(res, 200, { state: 'logined', valid, message, savedAt: wps.savedAt });
    }
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/form/inspect' && req.method === 'POST') {
    const body = jsonParse(await readBody(req), {});
    const formUrl = String(body.url || '').trim();
    const info = extractUrlId(formUrl);
    if (!info) return sendError(res, 400, '请输入有效的 WPS 表单填写页链接（含 /ksform/w/write/）。');
    const wps = runtimeWps.get(user) || data.wpsSessions[user];
    if (!wps?.cookie) return sendError(res, 400, '请先保存 WPS 会话（粘贴 Cookie 或扫码登录）。');
    const api = apiBaseFor(info.hostname);
    const { res: wpsRes, text } = await wpsFetch(`${api}/ksform/api/v3/campaign/${encodeURIComponent(info.urlId)}`, {
      headers: buildWpsHeaders(wps, `${info.origin}/`),
    });
    const raw = jsonParse(text, null);
    if (!wpsRes.ok) {
      if (wpsRes.status === 401 || wpsRes.status === 403) return sendError(res, 403, `读取表单失败（HTTP ${wpsRes.status}），会话可能已失效，请重新获取。`);
      return sendError(res, 502, `读取表单失败（HTTP ${wpsRes.status}）。`);
    }
    if (!raw || Number(raw.code) !== 0) {
      return sendError(res, 400, `读取表单失败（${raw?.code || '未知'}）：${clean(raw?.msg || raw?.message || '请检查登录和权限')}`);
    }
    const schema = normalizeForm(raw, info);
    wps.lastFormUrl = info.href;
    scheduleSave();
    const formKey = `${info.hostname}:${info.urlId}`;
    const saved = data.profiles[user]?.[formKey]?.answers || {};
    const form = {
      key: formKey,
      url: info.href,
      title: schema.title,
      startTime: schema.startTime,
      startTimeText: bjText(schema.startTime),
      questions: schema.questions,
      warnings: schema.warnings,
    };
    return sendJson(res, 200, { form, savedAnswers: saved });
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
      const schema = normalizeForm(raw, info);
      const answers = body.answers && typeof body.answers === 'object' ? body.answers : {};
      // 校验答案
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
      // 取消已有任务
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
      // 测量时钟偏差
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

function previewCookie(parsed) {
  const names = Object.keys(parsed);
  return `已提取 ${names.length} 项：${names.slice(0, 6).join(', ')}${names.length > 6 ? '…' : ''}`;
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  // 防穿越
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

  // 安全头
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: https://qr.wps.cn https://*.wps.cn https://*.kdocs.cn; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"
  );

  // 写操作同源校验
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin) {
      try {
        const oh = new URL(origin).host;
        if (oh !== host) {
          return sendError(res, 403, '跨站请求被拒绝');
        }
      } catch (_) {
        return sendError(res, 403, '非法 Origin');
      }
    }
  }

  try {
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }
    serveStatic(req, res, pathname);
  } catch (e) {
    console.error('[server] error:', e);
    if (!res.headersSent) sendError(res, 500, '服务器内部错误');
  }
});

// ---------------------------------------------------------------------------
// 启动与优雅关闭
// ---------------------------------------------------------------------------
function boot() {
  data = loadData();
  seedFixedAccounts();
  pruneSessions();
  restoreRuntimeState();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`WPS 表单助手已启动，端口 ${PORT}，数据目录 ${DATA_DIR}`);
  });
}
function shutdown() {
  try {
    for (const holder of runtimeTasks.values()) if (holder.timer) clearTimeout(holder.timer);
    persistSync();
  } catch (_) {
    /* ignore */
  }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
boot();
