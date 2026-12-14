// ==UserScript==
// @name         WPS表单：预填弹窗与免刷新定时提交
// @namespace    local.wpsform.prefill
// @version      1.0.4
// @description  读取普通WPS表单题目，预填并按开放时间提交一次；可拖拽小窗，常规与日志页签。
// @match        https://f.wps.cn/ksform/w/write/*
// @match        https://f.kdocs.cn/ksform/w/write/*
// @run-at       document-end
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @license      MIT
// @homepageURL  https://github.com/NoobLLiu/wps-form-prefill-helper_ForZQU
// @supportURL   https://github.com/NoobLLiu/wps-form-prefill-helper_ForZQU/issues
// @downloadURL  https://raw.githubusercontent.com/NoobLLiu/wps-form-prefill-helper_ForZQU/main/wps-form-prefill-helper.user.js
// @updateURL    https://raw.githubusercontent.com/NoobLLiu/wps-form-prefill-helper_ForZQU/main/wps-form-prefill-helper.user.js
// @noframes
// ==/UserScript==

/*
SPDX-License-Identifier: MIT
MIT License

Copyright (c) 2026 DreamYuande

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

(() => {
  'use strict';
  // 依据当前 WPS 网页的 campaign / createAnswer、CSRF 及 answerJson 结构。
  // 不适配考试、附件、签名、验证码、名单、接龙、跳题等特殊流程。
  const TEXT = { SIMPLE: 1 }, CHOICE = { RADIO: 1, CHECKBOX: 1, SELECT: 1 }, OMIT = new Set();
  // WPS 明确表示“表单尚未开始填写”的业务码。该响应不会产生提交记录，可以安全重试。
  const NOT_STARTED_CODE = 13018;
  // 遇到“表单尚未开始填写”时的重试间隔（毫秒）。默认 10，可在此处修改，或用油猴菜单命令调整。
  const RETRY_INTERVAL_MS = 10;
  const clean = s => String(s ?? '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
  const pad = v => String(v).padStart(2, '0');
  const supported = q => q.type in TEXT || q.type in CHOICE;
  function parseTime(s) {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(s || '') ? Date.parse(`${s}+08:00`) : NaN;
  }
  function timeInput(at) { return Number.isFinite(Number(at)) && Number(at) > 0 ? new Date(Number(at) + 28800000).toISOString().slice(0,19) : ''; }
  function openingTime(s) {
    const m = String(s).match(/开始时间(?:为|[：:])?\s*(\d{4})[年/.-](\d{1,2})[月/.-](\d{1,2})日?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    return m ? `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4])}:${pad(m[5])}:${pad(m[6] || 0)}` : '';
  }
  function normalize(raw) {
    const form = raw?.data || raw;
    if (!form?.questionMap || !Array.isArray(form.questionLayouts)) throw new Error('未取得正式题目，请检查表单是否有效、是否已登录。');
    const ids = form.questionLayouts.filter(l => l.type === 'question').map(l => l.id);
    const order = new Map(ids.map((id, i) => [id, i]));
    const questions = Object.entries(form.questionMap).filter(([,q]) => q && !q.baseInfo?.delete && !q.baseInfo?.isHidden).map(([id,q]) => ({
      ...q, id: String(q.qid || id), wpsType: q.type,
      type: (q.type === 'input' || q.type === 'telphone') ? 'SIMPLE' : q.type === 'select' && q.selectInfo?.multiType === 'checkbox' ? 'CHECKBOX' : q.type === 'select' && q.selectInfo?.multiType === 'radio' ? 'SELECT' : `UNSUPPORTED:${q.type}`,
      title: clean(q.title || '未命名题目'), required: !!q.baseInfo?.need,
      options: (q.selectInfo?.selects || []).map(o => ({ id: String(o.selectId), title: clean(o.val), raw: o })),
    })).sort((a,b) => (order.get(a.id) ?? 100000) - (order.get(b.id) ?? 100000));
    return { form, formId: String(form.tableId || ''), questions, title: clean(form.name || 'WPS表单'), startTime: Number(form.setting?.baseSetting?.startTime || 0) };
  }
  function buildAnswers(questions, values, required = new Set()) {
    const answers = {};
    for (const q of questions) {
      if (!supported(q)) throw new Error(`暂不支持“${q.title}”的 ${q.wpsType || q.type} 题型。请在原网页处理。`);
      const v = values[q.id];
      if (v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length)) {
        if (q.required || required.has(q.id)) throw new Error(`请预填必填项：${q.title}`);
        continue;
      }
      if (q.type in CHOICE) {
        const selected = Array.isArray(v) ? v : [v];
        if (q.type !== 'CHECKBOX' && selected.length !== 1) throw new Error(`${q.title}只能选一项。`);
        if (new Set(selected).size !== selected.length) throw new Error(`${q.title}存在重复选项。`);
        const opts = selected.map(id => q.options.find(o => o.id === String(id)));
        if (opts.some(o => !o)) throw new Error(`${q.title}选项已变化，请重新选择。`);
        const least = Number(q.selectInfo?.doubleSelectLeastRange || 0), most = Number(q.selectInfo?.doubleSelectMostRange || 0);
        if (least && opts.length < least || most && opts.length > most) throw new Error(`${q.title}的已选数量不符合要求。`);
        answers[q.id] = { type: 'select', selectValue: opts.map(o => ({ val: o.raw?.val ?? o.title, addedVal: '', selectId: o.id })) };
      } else answers[q.id] = { type: 'input', strValue: String(v) };
    }
    if (!Object.keys(answers).length) throw new Error('没有可提交的答案。');
    return answers;
  }
  function commitInfoFor(schema) {
    const config = schema?.form?.setting?.baseSetting?.commitConfig;
    const options = config?.options;
    if (!Array.isArray(options) || options.length !== 1 || !options[0]?.id) {
      throw new Error('未识别到唯一有效的提交按钮选项，请重新识别；多提交按钮请使用原网页。');
    }
    // WPS 原网页单按钮 onClick 写入 answersProperty.commitInfo，optionText 固定为空。
    return { optionId: String(options[0].id), optionText: '' };
  }
  function payloadFor(schema, answers) {
    return { answerJson: { answers, answersProperty: { commitInfo: commitInfoFor(schema) } }, phoneNumber: '', editVersion: Number(schema.form.editVersion || 0) };
  }
  const isNotStarted = result => Number(result?.code) === NOT_STARTED_CODE;
  function notStartedError(summary) {
    const error = new Error(`表单尚未开始填写（${NOT_STARTED_CODE}）；${summary}`);
    error.notStarted = true;
    return error;
  }
  // 先持久化 sending，再发送。服务器明确返回“表单尚未开始填写”时本次不会产生记录，按间隔重试直到成功一次；
  // 其他网络异常或无法确认的响应一律视为结果未知，不自动重发。
  async function runAttempt(state, env) {
    if (state.phase !== 'armed' || env.now() < state.target) return false;
    state.phase = 'sending'; state.sentAt = env.now(); env.save(state);
    env.status('正在发送一次请求，等待WPS服务器确认……');
    const interval = Number(env.retryIntervalMs) > 0 ? Number(env.retryIntervalMs) : RETRY_INTERVAL_MS;
    const wait = env.wait || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    let attempt = 0, retrying = false;
    try {
      for (;;) {
        if (retrying) {
          await wait(interval);
          if (env.stopped?.()) { state.phase = 'cancelled'; state.message = `已手动停止重试；前 ${attempt} 次提交均未被记录。`; break; }
        }
        attempt += 1;
        state.timing = { ...(state.timing || {}), attempts: attempt };
        let r, notStarted = false;
        try { r = await env.send(state.payload, attempt); notStarted = isNotStarted(r); }
        catch (e) { if (!e?.notStarted) throw e; notStarted = true; }
        if (notStarted) {
          if (!retrying) { retrying = true; env.status(`表单尚未开始填写，正在每 ${interval} ms 重试，直到提交成功一次……`); }
          continue;
        }
        if (r?.code === 0 && r.data?.aid != null && String(r.data.aid) !== '') {
          state.phase = 'success'; state.seq = String(r.data.aid);
          state.message = `WPS已确认提交成功，记录号：${state.seq}`;
        } else if (typeof r?.code === 'number' && r.code !== 0) {
          state.phase = 'rejected';
          state.message = `WPS拒绝提交（${r.code}）：${clean(r.msg || r.message || r.result || '请查看网页提示')}`;
        } else {
          state.phase = 'unknown'; state.message = '响应没有可确认的记录号。请核对网页记录，不会自动重发。';
        }
        break;
      }
    } catch (e) {
      state.phase = 'unknown'; state.message = `请求结果未知：${e.message}。请先核对网页记录，不会自动重发。`;
    }
    env.save(state); env.status(state.message); return true;
  }
  // 独立的一次性定时器逐步逼近目标；不靠界面刷新轮询发请求，也不忙等。
  function nextDelay(remaining) {
    if (remaining <= 0) return 0;
    if (remaining > 60000) return Math.min(30000, remaining - 60000);
    if (remaining > 5000) return Math.min(1000, remaining - 5000);
    if (remaining > 1000) return 100;
    if (remaining > 100) return 20;
    return Math.max(1, remaining);
  }
  function readCookie(doc, name) {
    return (doc.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`))?.slice(name.length + 1) || '';
  }
  function ensureCsrf(doc = document, hostname = location.hostname, random = crypto) {
    // WPS 自己的 csrftoken 请求拦截器也会初始化此 Cookie，并与 API 共享父域。
    // 这不是登录凭据；已有值保持不变，校验值只放在浏览器 Cookie 和本次请求中。
    const domain = { 'f.wps.cn': '.wps.cn', 'f.kdocs.cn': '.kdocs.cn' }[hostname];
    if (!domain) throw new Error('当前域名不支持WPS页面校验。');
    const existing = readCookie(doc, 'csrf');
    const token = existing || Array.from(random.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    doc.cookie = `csrf=${token}; Domain=${domain}; Path=/; SameSite=Lax; Secure`;
    if (readCookie(doc, 'csrf') !== token) throw new Error('浏览器未能保存WPS校验Cookie，请检查本站Cookie设置后重试。');
    return token;
  }
  function fullTime(at) {
    return Number.isFinite(at) && at > 0 ? new Date(at + 28800000).toISOString().replace('T', ' ').replace('Z', '') + ' +08:00' : '未提供';
  }
  function safeDiagnostic(value, secrets = [], limit = 700) {
    let text = String(value ?? '');
    for (const secret of [...new Set(secrets.filter(s => typeof s === 'string' && s.length))].sort((a, b) => b.length - a.length)) {
      if (secret.length >= 3) text = text.split(secret).join('[已隐藏]');
      else text = text.replace(new RegExp(`(^|[^\\p{L}\\p{N}])${secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^\\p{L}\\p{N}])`, 'gu'), '$1[已隐藏]');
    }
    text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ')
      .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, ' ')
      .replace(/\b(?:https?:\/\/)[^\s<>"']+/gi, url => url.replace(/[?#][\s\S]*/, '?[已隐藏参数]'))
      .replace(/(["']?(?:csrfmiddlewaretoken|csrf|token|authorization|cookie|session(?:id)?|password|phoneNumber|strValue|addedVal)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1[已隐藏]')
      .replace(/\s+/g, ' ').trim();
    return text.length > limit ? text.slice(0, limit) + '…[已截断]' : text;
  }
  function responseDiagnostic(text, secrets = []) {
    let result;
    try { result = JSON.parse(text); } catch (_) { /* 非 JSON 错误页仍需要保留可读原因。 */ }
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const parts = [];
      for (const object of [result, result.error, result.result, result.data]) {
        if (!object || typeof object !== 'object' || Array.isArray(object)) continue;
        for (const key of ['code', 'retcode', 'error_code', 'msg', 'message', 'error', 'detail', 'description', 'reason', 'result']) {
          if (['string', 'number'].includes(typeof object[key])) {
            const value = safeDiagnostic(object[key], secrets, 400);
            const line = `${key}=${value}`;
            if (value && !parts.includes(line)) parts.push(line);
          }
        }
      }
      return { result, summary: parts.join('；').slice(0, 1000) || 'JSON响应未提供错误码或文字原因' };
    }
    return { result, summary: safeDiagnostic(text, secrets) || '响应正文为空' };
  }
  function diagnosticSecrets(payload, extra = []) {
    const secrets = [...extra];
    for (const answer of Object.values(payload?.answerJson?.answers || {})) {
      if (typeof answer.strValue === 'string') secrets.push(answer.strValue);
      for (const item of answer.selectValue || []) secrets.push(item.val, item.addedVal);
    }
    if (payload?.phoneNumber) secrets.push(payload.phoneNumber);
    return secrets;
  }
  function validateOpening(target, startTime) {
    if (Number(startTime) > 0 && target < Number(startTime)) {
      throw new Error(`计划时间 ${fullTime(target)} 早于表单开放时间 ${fullTime(Number(startTime))}，请勾选“跟随问卷开放时间”或调整时间。`);
    }
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { parseTime, openingTime, normalize, buildAnswers, runAttempt, nextDelay, timeInput, payloadFor, readCookie, ensureCsrf, fullTime, safeDiagnostic, responseDiagnostic, diagnosticSecrets, validateOpening, commitInfoFor }; return;
  }
  const match = location.pathname.match(/^\/ksform\/w\/write\/([A-Za-z0-9_-]+)\/?$/);
  if (!match || new URLSearchParams(location.search).has('aid')) return;
  if (document.getElementById('wpsform-prefill-assistant')) return;
  const urlId = match[1], KEY = `wpsform-prefill-v1:${urlId}`, TASK = `${KEY}:task`, OWNERKEY = `${KEY}:owner`;
  const API = location.hostname === 'f.kdocs.cn' ? 'https://f-api.kdocs.cn' : 'https://f-api.wps.cn';
  const bootAt = Date.now();
  const OWNER = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let schema, required = new Set(), busy = false, owned = false, knownOpening = '', submitTimer = 0, logTimer = 0, activeTab = 'normal';
  let retryStop = false, forced = false;
  const LOGKEY = `${KEY}:logs`;
  let logs = GM_getValue(LOGKEY, []);
  if (!Array.isArray(logs)) logs = [];
  const POSITION = 'wpsform-prefill-panel-position-v1';
  const RETRY_KEY = 'wpsform-prefill-retry-interval-ms-v1';
  let config = GM_getValue(KEY, { values: {}, time: '' });
  let state = GM_getValue(TASK, { phase: 'idle' });
  const host = document.createElement('div'); host.id = 'wpsform-prefill-assistant';
  const ui = host.attachShadow({ mode: 'open' }); document.body.appendChild(host);
  ui.innerHTML = `<style>
    :host{all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none;font:12px/1.45 "Microsoft YaHei",system-ui,sans-serif;color:#35475e;color-scheme:light}*{box-sizing:border-box}button,input,textarea,select{font:inherit}button{border:1px solid #e0e7f0;border-radius:7px;background:#fff;color:#5a6e88;padding:6px 10px;cursor:pointer}button:hover{background:#f2f6fd}button:disabled{opacity:.45;cursor:default}button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid #85abe9;outline-offset:2px}[hidden]{display:none!important}
    #panel{pointer-events:auto;position:absolute;right:18px;top:40px;width:330px;height:400px;max-width:calc(100vw - 16px);max-height:calc(100dvh - 16px);display:flex;flex-direction:column;overflow:hidden;background:#fff;border:1px solid #dde6f0;border-radius:14px;box-shadow:0 14px 44px #25436525}
    header{flex:none;display:flex;align-items:center;gap:8px;padding:10px 12px;background:linear-gradient(110deg,#f1f6ff,#f1faf8);cursor:grab;touch-action:none;user-select:none}header.dragging{cursor:grabbing}.brand{width:25px;height:25px;display:grid;place-items:center;flex:none;border-radius:8px;background:#376ed2;color:#fff}.brand svg{width:17px;height:17px}.heading{flex:1;min-width:0}h3{font-size:13px;margin:0;color:#2b466b}.version{font-size:9px;font-weight:400;color:#8fa0b6;margin-left:5px}.grip{color:#9aafc2;font-size:15px}#close{border:0;background:#ffffffb0;width:24px;height:24px;padding:0;font-size:17px;color:#8b9bb0}
    .tabs{flex:none;display:flex;padding:0 12px;border-bottom:1px solid #eaf0f6;gap:18px}.tabs button{border:0;border-radius:0;padding:8px 3px 7px;background:transparent;font-size:11px;color:#91a0b2;border-bottom:2px solid transparent}.tabs button[aria-selected=true]{border-bottom-color:#3972d9;color:#356dcc;font-weight:600}.tabs span{font-size:9px;margin-left:3px;color:#a5b1c0}
    .body{flex:1;min-height:0;padding:10px 12px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#dce4ee transparent}.body::-webkit-scrollbar{width:4px}.body::-webkit-scrollbar-thumb{background:#dce4ee;border-radius:4px}p{margin:0}#summary{font-size:10px;color:#93a1b2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:8px}.section-heading{display:none}#fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 10px}.row{min-width:0}.row.wide{grid-column:1/-1}.title{display:block;font-size:10px;font-weight:500;color:#6e7f95;margin-bottom:3px}
    input:not([type=checkbox]),textarea,select{display:block;width:100%;min-width:0;padding:6px 8px;border:1px solid #e0e7f0;border-radius:7px;background:#f8fafd;color:#2c4565;font-size:11px}textarea{height:31px;min-height:31px;resize:vertical;line-height:17px}textarea::placeholder{color:#b0b9c7;font-size:10px}select{height:31px}input:not([type=checkbox]):focus,textarea:focus,select:focus{outline:none;border-color:#92b0e5;background:white;box-shadow:0 0 0 2px #edf3ff}.option{display:flex;align-items:center;gap:6px;font-size:10px;padding:4px 0}input[type=checkbox]{width:13px;height:13px;margin:0;accent-color:#3972d9;flex:none}fieldset{border:0;padding:0;margin:0;min-width:0}.warn{font-size:10px;color:#b27c50}
    .schedule{margin-top:10px;padding-top:9px;border-top:1px solid #edf1f7}.follow{display:flex;align-items:center;gap:5px;font-size:10px;color:#8090a6;margin-bottom:6px;cursor:pointer}.follow span:last-child{margin-left:auto;font-size:9px;color:#a8b3c1}.time-card>.title{display:none}#time{font-variant-numeric:tabular-nums;font-size:11px;padding:6px;background:#fafcff}#timehint{display:none}
    footer{flex:none;padding:8px 12px 9px;border-top:1px solid #eaf0f7;background:#fff}.timer{display:flex;align-items:center;justify-content:space-between;gap:5px;margin-bottom:5px}.timer-label{font-size:9px;color:#8ba0bb;display:flex;align-items:center;gap:4px}.dot{width:4px;height:4px;border-radius:50%;background:#9ab2d1}#count{font-size:14px;line-height:20px;font-weight:600;color:#3d6eb9;white-space:nowrap;font-variant-numeric:tabular-nums}#status{font-size:9px;line-height:14px;color:#92a0b2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:7px}#panel[data-phase=success] #count{color:#258376}#panel[data-phase=unknown] #status,#panel[data-phase=rejected] #status{color:#b0784b}.actions{display:grid;grid-template-columns:1fr auto;gap:7px}.primary{background:#3972d9;color:white;border-color:#3972d9;font-size:11px;font-weight:600}.primary:hover{background:#2f63c2}#stop{font-size:10px;color:#91a0b4}.secondary{display:flex;justify-content:center;gap:18px;margin-top:5px}.secondary button{border:0;padding:1px 3px;font-size:9px;color:#9aa9bc;background:transparent}.footnote{display:none}
    .metrics{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:9px}.metric{padding:7px 8px;background:#f7f9fd;border:1px solid #edf1f7;border-radius:8px;min-width:0}.metric span{display:block;font-size:9px;color:#9aa8ba}.metric b{display:block;font-size:11px;font-weight:500;color:#5d7799;margin-top:2px;white-space:nowrap}.log-tools{display:flex;justify-content:space-between;align-items:center;margin-bottom:7px;gap:6px}.log-tools span{font-size:9px;color:#a0adbd}.log-tools button{font-size:9px;padding:4px 7px}#log-list{margin:0;padding:0;list-style:none}.entry{padding:7px 0;border-bottom:1px solid #f0f3f8;display:grid;grid-template-columns:76px 1fr;gap:6px;font-size:10px;color:#718198;line-height:1.55;overflow-wrap:anywhere}.entry time{font:9px/1.7 Consolas,monospace;color:#9baabf}.entry[data-level=error]{color:#b17b4b}.entry[data-level=success]{color:#368976}.empty{font-size:10px;color:#a1aec0;padding:15px 0;text-align:center}.hint{font-size:10px;color:#9ba8b8;line-height:1.7}details{border-top:1px solid #edf1f7;margin-top:12px;padding-top:8px}summary{cursor:pointer;font-size:10px;color:#9aa9bb}details p{margin-top:7px}#clear,#force-refresh{font-size:9px;color:#ae8c8c;background:#fffafb;border-color:#f1e6e9;margin-top:8px;padding:4px 6px}
    #open{pointer-events:auto;position:absolute;right:18px;bottom:22px;border:0;border-radius:22px;background:#3972d9;color:#fff;box-shadow:0 4px 18px #3972d938;padding:9px 13px;font-size:11px}@media(max-width:380px){#panel{right:8px;top:12px}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important}}
  </style><section id="panel" role="dialog" aria-label="报名预填与定时提交" data-phase="idle"><header id="drag" title="按住标题栏拖动位置"><div class="brand" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="5" y="4" width="14" height="17" rx="3"/><path d="M9 4V3h6v3H9V4M9 11h6M9 15h4"/></svg></div><div class="heading"><h3>WPS报名助手<span class="version">1.0.4</span></h3></div><span class="grip" aria-hidden="true">⠿</span><button id="close" aria-label="收起" title="收起，计时继续">−</button></header>
    <nav class="tabs" role="tablist" aria-label="面板内容"><button id="tab-normal" role="tab" aria-selected="true" aria-controls="normal-page">常规</button><button id="tab-log" role="tab" aria-selected="false" aria-controls="log-page">日志<span id="log-count">0</span></button></nav>
    <div id="normal-page" class="body" role="tabpanel" aria-labelledby="tab-normal"><p id="summary">正在识别问卷……</p><fieldset id="config"><div class="section-heading"><span id="field-count"></span></div><div id="fields"></div><div class="schedule"><div class="time-card"><label class="follow"><input id="follow" type="checkbox" checked><span>跟随问卷开放时间</span><span>北京时间</span></label><label class="title" for="time">提交时间</label><input id="time" type="datetime-local" step="1"><p id="timehint"></p></div></div></fieldset></div>
    <div id="log-page" class="body" role="tabpanel" aria-labelledby="tab-log" hidden><div class="metrics"><div class="metric"><span>计划提交</span><b id="metric-target">—</b></div><div class="metric"><span>定时触发偏差</span><b id="metric-trigger">—</b></div><div class="metric"><span>请求发起偏差</span><b id="metric-sent">—</b></div><div class="metric"><span>响应耗时</span><b id="metric-network">—</b></div></div><div class="log-tools"><span>详细诊断 · 已隐藏填写内容与凭据</span><button id="copy-log">复制日志</button></div><ul id="log-list" aria-live="polite"></ul><details><summary>说明与本地记录</summary><p class="hint">按住标题栏拖动，收起后计时继续。默认跟随开放时间，手动修改可自定义。刷新或离开会取消定时，预填保留。</p><p class="hint">后台计时节流、系统时钟、网络及服务器处理均可能影响后台记录时间。日志中的偏差按本机时钟计算，不代表服务器入库耗时；复制日志可帮助定位。</p><p class="hint">仅适配普通WPS表单的文本、电话、单选、多选和下拉题。附件、签名、考试、名单和跳题等特殊流程暂不支持。验证码需自行处理。</p><button id="reset-task">核对后重置提交状态（保留预填）</button><button id="force-refresh">强制刷新（清除本地记录）</button><button id="clear">清除本表预填及提交记录</button></details></div>
    <footer><div class="timer"><div class="timer-label"><span class="dot"></span>倒计时</div><div id="count">等待启动</div></div><div id="status" role="status">正在准备……</div><div class="actions"><button id="arm" class="primary">启动定时提交</button><button id="stop">取消</button></div><div class="secondary"><button id="save">保存预填</button><button id="scan">重新识别</button></div></footer></section><button id="open" hidden>报名助手</button>`;
  const $ = s => ui.querySelector(s);
  function clock(at) { return Number.isFinite(at) ? new Date(at + 28800000).toISOString().slice(11, 23) : '—'; }
  function addLog(message, level = 'info', at = Date.now()) {
    logs.push({ at, message: String(message), level }); logs = logs.slice(-240);
    // 日志写盘和绘制延后执行，不放在发请求之前的关键路径上。
    if (!logTimer) logTimer = setTimeout(() => { logTimer = 0; GM_setValue(LOGKEY, logs); renderLogs(); }, 50);
  }
  function renderLogs() {
    $('#log-count').textContent = String(logs.length);
    const t = state.timing || {};
    $('#metric-target').textContent = clock(state.target);
    $('#metric-trigger').textContent = Number.isFinite(t.triggerAt) ? `${t.triggerAt - state.target >= 0 ? '+' : ''}${t.triggerAt - state.target} ms` : '—';
    $('#metric-sent').textContent = Number.isFinite(t.requestAt) ? `${t.requestAt - state.target >= 0 ? '+' : ''}${t.requestAt - state.target} ms` : '—';
    $('#metric-network').textContent = Number.isFinite(t.duration) ? `${t.duration} ms` : '—';
    if (activeTab !== 'log') return;
    const list = $('#log-list'), fragment = document.createDocumentFragment();
    if (!logs.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = '暂无日志'; fragment.appendChild(li); }
    for (const entry of logs.slice().reverse()) {
      const li = document.createElement('li'); li.className = 'entry'; li.dataset.level = entry.level;
      const time = document.createElement('time'); time.textContent = clock(entry.at);
      const message = document.createElement('span'); message.textContent = entry.message; li.append(time, message); fragment.appendChild(li);
    }
    list.replaceChildren(fragment);
  }
  function switchTab(name, focus = false) {
    activeTab = name;
    for (const tab of ['normal', 'log']) {
      $(`#tab-${tab}`).setAttribute('aria-selected', String(tab === name));
      $(`#tab-${tab}`).tabIndex = tab === name ? 0 : -1;
      $(`#${tab === 'normal' ? 'normal' : 'log'}-page`).hidden = tab !== name;
    }
    if (name === 'log') renderLogs();
    if (focus) $(`#tab-${name}`).focus();
  }
  const status = s => {
    $('#status').textContent = s; $('#status').title = s; $('#panel').dataset.phase = state.phase || 'idle';
    if (logs.at(-1)?.message !== s) addLog(s, state.phase === 'success' ? 'success' : ['rejected', 'unknown'].includes(state.phase) ? 'error' : 'info');
  };
  // 强制刷新后不再写回任务状态，避免在途请求的回调把刚清除的记录重新存回去。
  function persist(s) { if (forced) return; GM_setValue(TASK, s); state = s; }
  function release() {
    clearTimeout(submitTimer); submitTimer = 0;
    if (localStorage.getItem(OWNERKEY) === OWNER) localStorage.removeItem(OWNERKEY); owned = false;
  }
  function display() {
    $('#panel').dataset.phase = state.phase || 'idle';
    const active = ['armed', 'sending'].includes(state.phase);
    $('#config').disabled = active;
    for (const id of ['save', 'scan', 'arm', 'clear']) $(`#${id}`).disabled = active;
    if (!owned && state.phase === 'sending') {
      $('#clear').disabled = false;
      status('检测到已经发出的请求，结果尚未确认。请先核对WPS网页提交记录；核对后可清除本地记录。');
    } else if (state.message) status(state.message);
  }
  function collect() {
    if (!schema) throw new Error('题目尚未识别完成。');
    const values = {};
    for (const row of $('#fields').children) {
      const q = schema.questions.find(q => q.id === row.dataset.id);
      values[q.id] = q.type === 'CHECKBOX' ? Array.from(row.querySelectorAll('input:checked')).map(e => e.value) : row.querySelector('textarea,select')?.value || '';
    }
    return { values, time: $('#time').value, timeMode: $('#follow').checked ? 'auto' : 'manual' };
  }
  function save() { config = collect(); GM_setValue(KEY, config); return config; }
  function render() {
    $('#fields').replaceChildren();
    for (const q of schema.questions) {
      if (OMIT.has(q.type)) continue;
      const row = document.createElement('div'); row.className = `row${q.title.length > 8 || q.type === 'CHECKBOX' ? ' wide' : ''}`; row.dataset.id = q.id;
      const label = document.createElement('label'); label.className = 'title';
      label.textContent = `${q.title}${required.has(q.id) || q.required ? ' *' : ''}`; row.appendChild(label);
      const v = config.values?.[q.id];
      if (!supported(q)) {
        const note = document.createElement('p'); note.className = 'warn'; note.textContent = `暂不支持 ${q.type}，请使用原网页。`; row.appendChild(note);
      } else if (q.type === 'CHECKBOX') {
        for (const o of q.options) {
          const l = document.createElement('label'); l.className = 'option';
          const input = document.createElement('input'); input.type = 'checkbox'; input.value = o.id;
          input.checked = Array.isArray(v) && v.includes(o.id); l.append(input, document.createTextNode(` ${o.title}`)); row.appendChild(l);
        }
      } else if (q.type in CHOICE) {
        const select = document.createElement('select'); select.add(new Option('请选择', ''));
        for (const o of q.options) select.add(new Option(o.title, o.id)); select.value = v || ''; row.appendChild(select);
      } else {
        const input = document.createElement('textarea'); input.value = v || ''; input.placeholder = q.wpsType === 'telphone' ? '请填写联系电话，例如 13800138000' : q.type === 'DATE' ? '按原表要求填写日期，例如 2026年10月31日' : q.type === 'TIME' ? '按原表要求填写时间，例如 20:26' : '在这里预填写'; row.appendChild(input);
      }
      $('#fields').appendChild(row);
    }
    $('#follow').checked = config.timeMode !== 'manual';
    if (!$('#follow').checked) $('#time').value = config.time || '';
    syncOpening();
    $('#field-count').textContent = `${schema.questions.filter(q => !OMIT.has(q.type)).length} 项`;
    requestAnimationFrame(keepInView);
    $('#summary').textContent = `${schema.title || document.title} · ${schema.questions.filter(q => !OMIT.has(q.type)).length} 项`;
    display();
  }
  function syncOpening() {
    const header = document.querySelector('[class*=timeError]');
    const detected = timeInput(schema?.startTime) || openingTime(header?.innerText || header?.textContent || '');
    if (detected) knownOpening = detected;
    if (['armed', 'sending'].includes(state.phase)) return;
    if ($('#follow').checked) {
      $('#time').value = knownOpening;
      $('#timehint').textContent = knownOpening ? '已同步问卷开放时间；调整时间将切换为自定义。' : '暂未识别到开放时间。可等待页面加载，或直接手动设置。';
    } else $('#timehint').textContent = '当前使用自定义时间，重新勾选可恢复问卷开放时间。';
  }
  // 标题栏拖动：使用 Pointer Events 兼容鼠标与触屏，保持面板留在视口内。
  const panel = $('#panel'), drag = $('#drag');
  let dragging = null;
  function place(x, y) {
    const rect = panel.getBoundingClientRect();
    const left = Math.max(8, Math.min(Number(x) || 8, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(Number(y) || 8, window.innerHeight - rect.height - 8));
    Object.assign(panel.style, { left: `${left}px`, top: `${top}px`, right: 'auto' });
  }
  function keepInView() {
    if (panel.hidden) return;
    const rect = panel.getBoundingClientRect(); place(rect.left, rect.top);
  }
  function showPanel() { panel.hidden = false; $('#open').hidden = true; requestAnimationFrame(keepInView); }
  drag.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const rect = panel.getBoundingClientRect();
    dragging = { id: e.pointerId, x: e.clientX - rect.left, y: e.clientY - rect.top };
    drag.setPointerCapture(e.pointerId); drag.classList.add('dragging'); e.preventDefault();
  });
  drag.addEventListener('pointermove', e => {
    if (dragging?.id === e.pointerId) place(e.clientX - dragging.x, e.clientY - dragging.y);
  });
  function finishDrag(e) {
    if (dragging?.id !== e.pointerId) return;
    dragging = null; drag.classList.remove('dragging');
    const rect = panel.getBoundingClientRect(); GM_setValue(POSITION, { x: rect.left, y: rect.top });
    if (drag.hasPointerCapture(e.pointerId)) drag.releasePointerCapture(e.pointerId);
  }
  drag.addEventListener('pointerup', finishDrag); drag.addEventListener('pointercancel', finishDrag);
  const savedPosition = GM_getValue(POSITION, null);
  if (savedPosition && Number.isFinite(savedPosition.x) && Number.isFinite(savedPosition.y)) place(savedPosition.x, savedPosition.y);
  window.addEventListener('resize', keepInView);
  $('#follow').addEventListener('change', syncOpening);
  $('#time').addEventListener('input', () => { $('#follow').checked = false; syncOpening(); });
  let openingCheck = false;
  new MutationObserver(records => {
    if (openingCheck || !$('#follow').checked || !records.some(r => {
      const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      return el?.closest('[class*=timeError]') || Array.from(r.addedNodes).some(n => n.nodeType === 1 && (n.matches('[class*=timeError]') || n.querySelector('[class*=timeError]')));
    })) return;
    openingCheck = true;
    requestAnimationFrame(() => { openingCheck = false; syncOpening(); });
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
  async function scan() {
    status('正在读取WPS正式题目与选项……');
    const response = await fetch(`${API}/ksform/api/v3/campaign/${encodeURIComponent(urlId)}`, { credentials: 'include', cache: 'no-store' });
    if (!response.ok) throw new Error(`题目读取失败 HTTP ${response.status}。请检查登录和网络后重新识别。`);
    const json = await response.json();
    if (json.code !== 0) throw new Error(`题目读取失败（${json.code}）：${clean(json.msg || json.message || json.result || '请在WPS网页检查权限')}`);
    schema = normalize(json);
    addLog(`题目接口：GET ${API}/ksform/api/v3/campaign/${urlId}；HTTP ${response.status}；业务码 ${json.code}`);
    addLog(`表单设置：开放 ${fullTime(schema.startTime)}；要求登录 ${schema.form.setting?.baseSetting?.checkLogin ? '是（不代表当前已登录）' : '否'}；人数限制 ${schema.form.setting?.baseSetting?.fillLimit || '未设置'}`);
    addLog(`页面环境：${location.hostname}；联网 ${navigator.onLine ? '是' : '否'}；Cookie开关 ${navigator.cookieEnabled ? '开启' : '关闭'}；校验Cookie ${readCookie(document, 'csrf') ? '可读取' : '未初始化'}；表单校验值 ${schema.form.token ? '已取得' : '缺失'}`);
    if (!schema.formId || !schema.questions.length) throw new Error('未识别到表单编号或题目。');
    const commitOptions = schema.form.setting?.baseSetting?.commitConfig?.options || [];
    addLog(`提交按钮配置：${commitOptions.length} 个；optionId=${commitOptions.length === 1 && commitOptions[0].id ? String(commitOptions[0].id) : '未取得唯一选项'}`);
    required = new Set(schema.questions.filter(q => q.required).map(q => q.id));
    render(); status(`已识别 ${schema.questions.length} 项，预填后启动。`); display();
  }
  function hasContent(v) {
    return v && (Array.isArray(v) ? v.length > 0 : typeof v === 'object' ? Object.keys(v).length > 0 : true);
  }
  function verify() {
    if (schema.questions.some(q => !supported(q))) throw new Error('包含暂不支持的题型，请在原网页完成。');
    const f = schema.form, setting = f.setting?.baseSetting || {};
    if (f.kind !== 'ksform' || hasContent(f.questionLogicMap) || setting.solitaireConfig?.open || setting.periodConfig?.checkPeriod || setting.presetkeyConfig?.presetkeyGroupId || setting.commitCheckConfig?.isOpen || setting.checkPhone || setting.channel?.isOnlyChannelAccess)
      throw new Error('此表带考试、接龙、周期、名单、条件、验证码或指定渠道等特殊流程，请在原网页完成。');
    if ((setting.commitConfig?.options || []).length > 1 || setting.commitConfig?.isOnlyPhone || setting.commitConfig?.isOnlyWOA) throw new Error('此表有多提交按钮或客户端限制，请在原网页完成。');
    if (schema.questions.some(q => q.baseInfo?.isReadonly || q.baseInfo?.isLinkHidden || q.selectInfo?.multiLevel || (q.selectInfo?.addedValType && q.selectInfo.addedValType !== 'none') || q.importInfo?.importTableSelects?.fileId || (q.wpsType === 'telphone' && q.inputInfo?.isCheckPhone)))
      throw new Error('含只读、条件、联动、其他项、手机验证或动态导入题，请在原网页处理。');
    if (!schema.form.token) throw new Error('未取得WPS表单校验信息，请刷新或重新识别。');
    ensureCsrf();
    commitInfoFor(schema);
    if (!navigator.locks) throw new Error('浏览器不支持防重复锁，请使用较新版本Chrome或Edge。');
  }
  function deviceId() {
    let id = localStorage.getItem('uuid');
    if (!id) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      id = btoa(String.fromCharCode(...bytes)).replace(/\//g, '_').replace(/\+/g, '-');
      localStorage.setItem('uuid', id);
    }
    return id;
  }
  function retryInterval() {
    const saved = Number(GM_getValue(RETRY_KEY, RETRY_INTERVAL_MS));
    return Number.isFinite(saved) && saved >= 1 ? Math.floor(saved) : RETRY_INTERVAL_MS;
  }
  async function send(payload, attempt = 1) {
    const csrf = ensureCsrf();
    if (!csrf || !schema?.form.token) throw new Error('WPS页面校验已失效，请核对记录后刷新。');
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 25000);
    const body = JSON.stringify({ ...payload, answerJson: { ...payload.answerJson, consumeTime: Math.max(0, Math.floor((Date.now() - bootAt) / 1000)) }, token: schema.form.token, csrfmiddlewaretoken: csrf });
    const device = deviceId();
    const secrets = diagnosticSecrets(payload, [csrf, schema.form.token, device]);
    const headers = { 'Content-Type': 'application/json', 'Client-Type': 'pc', Deviceid: device, Channel: '' };
    const started = performance.now();
    const requestAt = Date.now();
    state.timing ||= {};
    state.timing.requestAt ??= requestAt;
    try {
      // 在任何日志持久化和面板重绘之前启动网络请求。
      const pending = fetch(`${API}/ksform/api/v3/campaign/${encodeURIComponent(urlId)}`, {
        method: 'POST', credentials: 'include', headers, body, signal: controller.signal,
      });
      // 重试时请求内容不变，发送详情只在首次记录；每次尝试的偏差记在结果行。
      if (attempt <= 1) {
        addLog(`请求已发起，比计划时间晚 ${requestAt - state.target} ms`, 'info', requestAt);
        addLog(`发送信息：POST ${API}/ksform/api/v3/campaign/${urlId}；JSON；携带浏览器会话；校验值已取得；答案 ${Object.keys(payload.answerJson?.answers || {}).length} 项（内容隐藏）`);
        addLog(`提交参数检查：answerJson.answersProperty.commitInfo.optionId=${payload.answerJson?.answersProperty?.commitInfo?.optionId || '缺失'}；optionText为空=${payload.answerJson?.answersProperty?.commitInfo?.optionText === '' ? '是' : '否'}`);
        addLog(`发送环境：开放 ${fullTime(schema.startTime)}；距开放 ${requestAt - schema.startTime} ms；页面 ${document.hidden ? '后台' : '前台'}；联网 ${navigator.onLine ? '是' : '否'}`);
      }
      const response = await pending;
      state.timing.responseAt = Date.now();
      state.timing.duration = Math.round(performance.now() - started);
      state.timing.httpStatus = response.status || 200;
      const contentType = response.headers?.get?.('Content-Type') || '响应头未公开';
      // 错误响应也必须读取正文。旧版在这里直接抛出 HTTP 403，丢掉了服务器原因。
      const text = await response.text();
      const diagnostic = responseDiagnostic(text, secrets);
      const notStarted = isNotStarted(diagnostic.result);
      // 重试期间只有最终结果不是“尚未开始填写”时才保留完整诊断，避免重试刷掉关键日志。
      const detail = attempt <= 1 || !notStarted;
      if (detail) {
        const serverDate = response.headers?.get?.('Date');
        if (serverDate && Number.isFinite(Date.parse(serverDate))) {
          state.timing.serverDate = Date.parse(serverDate);
          addLog(`服务器响应头时间 ${clock(state.timing.serverDate)}（秒精度，不能据此确定入库时刻）`);
        }
        addLog(`收到响应 HTTP ${state.timing.httpStatus}，往返 ${state.timing.duration} ms`);
        addLog(`响应信息：类型 ${safeDiagnostic(contentType, secrets, 120)}；跳转 ${response.redirected ? '是' : '否'}；最终地址 ${safeDiagnostic(response.url || '未提供', secrets, 180)}`);
        for (const name of ['X-Request-Id', 'X-Trace-Id', 'Request-Id', 'Trace-Id']) {
          const value = response.headers?.get?.(name);
          if (value) addLog(`请求追踪：${name}=${safeDiagnostic(value, secrets, 180)}`);
        }
      }
      state.timing.bodyAt = Date.now();
      state.timing.responseType = safeDiagnostic(contentType, secrets, 120);
      state.timing.serverSummary = diagnostic.summary;
      if (detail) addLog(`响应正文：${text.length} 字符；安全摘要：${diagnostic.summary}`, response.ok ? 'info' : 'error');
      if (attempt > 1 || notStarted) {
        const offset = requestAt - state.target;
        addLog(`第 ${attempt} 次尝试：HTTP ${state.timing.httpStatus}；业务码 ${diagnostic.result?.code ?? '未知'}${notStarted ? '（表单尚未开始填写，未记录）' : ''}；往返 ${state.timing.duration} ms；距计划 ${offset >= 0 ? '+' : ''}${offset} ms`, notStarted ? 'error' : 'info');
      }
      const commitRejected = response.status === 403 && diagnostic.result?.code === 13057;
      if (commitRejected) addLog('WPS明确拒绝：13057 提交选项出错。请重新识别表单并核对提交按钮编号；不会自动重发。', 'error');
      if (!response.ok && !commitRejected) {
        if (detail && response.status === 401) addLog('诊断提示：HTTP 401，请在WPS原页面核对登录状态。', 'error');
        if (detail && response.status === 403) {
          if (!notStarted) addLog('诊断提示：HTTP 403；需结合上方服务器摘要判断登录、CSRF、请求签名或访问限制，不能只凭状态码定因。', 'error');
          if (schema.startTime > requestAt) addLog(`时间检查：本次请求早于开放 ${schema.startTime - requestAt} ms。`, 'error');
        }
        if (notStarted) throw notStartedError(diagnostic.summary);
        throw new Error(`HTTP ${response.status}；${diagnostic.summary}`);
      }
      const result = diagnostic.result;
      if (!result || typeof result !== 'object') throw new Error(`服务器未返回有效JSON；${diagnostic.summary}`);
      state.timing.resultAt = Date.now();
      addLog(`响应解析完成，状态码 ${result?.code ?? '未知'}`);
      if (Number.isFinite(Number(result?.data?.createdTs)) && Number(result.data.createdTs) > 0) { state.timing.createdAt = Number(result.data.createdTs); addLog(`WPS返回的记录时间 ${clock(state.timing.createdAt)}`); }
      if (result.code !== 0) {
        for (const key of ['msg', 'message', 'result']) {
          if (typeof result[key] === 'string') result[key] = safeDiagnostic(result[key], secrets);
        }
      }
      return result;
    } catch (e) {
      state.timing.duration = Math.round(performance.now() - started);
      // “尚未开始填写”已由尝试结果行记录，不再重复记为请求异常。
      if (!e?.notStarted) addLog(`请求异常：${e.message}，已等待 ${state.timing.duration} ms`, 'error');
      throw e;
    } finally { clearTimeout(timeout); }
  }
  async function arm() {
    syncOpening();
    const cfg = save(), target = parseTime(cfg.time);
    if (!Number.isFinite(target) || target <= Date.now()) throw new Error('请选择未来的提交时间（北京时间）。');
    addLog(`启动检查：计划 ${fullTime(target)}；开放 ${fullTime(schema?.startTime)}；模式 ${$('#follow').checked ? '跟随开放' : '自定义'}`);
    validateOpening(target, schema?.startTime);
    const old = GM_getValue(TASK, { phase: 'idle' });
    if (['sending', 'unknown', 'success'].includes(old.phase)) throw new Error('已有提交或结果未知记录。请先核对网页，确需重新提交时再清除本地记录。');
    verify(); const answers = buildAnswers(schema.questions, cfg.values, required);
    const owner = localStorage.getItem(OWNERKEY);
    if (owner && owner !== OWNER) throw new Error('其他标签页已有定时，请先到该页取消；若该页已关闭，请清除记录再启动。');
    localStorage.setItem(OWNERKEY, OWNER); owned = true; retryStop = false;
    persist({ phase: 'armed', target, owner: OWNER, payload: payloadFor(schema, answers), timing: {}, message: '定时已启动，到点提交一次。' }); display(); $('#count').textContent = '倒计时已启动'; addLog(`计划时间 ${clock(target)}；定时已启用`); scheduleNext(); renderLogs();
  }
  function cancel(message = '定时已取消，预填内容仍保留。') {
    const s = GM_getValue(TASK, { phase: 'idle' });
    if (s.phase === 'sending') {
      if (!owned) { status('请求已经发出，不能撤销。请查看提交结果。'); return; }
      // 发送中不能撤回已发出的请求；若本次未被记录，则不再继续重试。
      retryStop = true; status('已请求停止：若本次提交未被记录，将不再重试。'); return;
    }
    if (s.phase === 'armed') persist({ ...s, phase: 'cancelled', message });
    release(); display(); status(message); $('#count').textContent = '已停止';
  }
  async function execute(triggerAt) {
    const shared = GM_getValue(TASK, { phase: 'idle' });
    if (shared.phase !== 'armed' || shared.owner !== OWNER) { state = shared; release(); display(); return; }
    state = shared;
    if (Date.now() - state.target > 90000) { cancel('超过预定时间90秒，已停止。请重新核对时间。'); return; }
    if (Date.now() < state.target) return;
    state.timing = { ...(state.timing || {}), triggerAt, lockAt: Date.now() };
    await runAttempt(state, { now: Date.now, save: persist, send, status, retryIntervalMs: retryInterval(), stopped: () => retryStop });
    release(); display(); renderLogs(); $('#count').textContent = state.phase === 'success' ? '提交成功' : state.phase === 'cancelled' ? '已停止重试' : '提交已结束，请查看结果';
  }
  function updateCountdown() {
    if (!owned || state.phase !== 'armed') return;
    const seconds = Math.max(0, Math.ceil((state.target - Date.now()) / 1000));
    const days = Math.floor(seconds / 86400);
    $('#count').textContent = `${days ? `${days}天 ` : ''}${pad(Math.floor(seconds / 3600) % 24)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
    $('#open').textContent = `报名助手 · ${$('#count').textContent}`;
  }
  function scheduleNext() {
    clearTimeout(submitTimer); submitTimer = 0;
    if (!owned || state.phase !== 'armed') return;
    updateCountdown();
    const remaining = state.target - Date.now();
    submitTimer = setTimeout(async () => {
      submitTimer = 0;
      await tick();
      if (owned && state.phase === 'armed') scheduleNext();
    }, remaining <= 0 ? 100 : nextDelay(remaining));
  }
  async function tick() {
    if (busy || !owned || state.phase !== 'armed' || Date.now() < state.target) return;
    const triggerAt = Date.now();
    busy = true;
    try { await navigator.locks.request(KEY, { ifAvailable: true }, async lock => { if (lock) await execute(triggerAt); }); }
    catch (e) { status(e.message); }
    finally { busy = false; }
  }
  const guard = fn => async () => { try { await fn(); } catch (e) { status(e.message); } };
  $('#tab-normal').onclick = () => switchTab('normal');
  $('#tab-log').onclick = () => switchTab('log');
  for (const name of ['normal', 'log']) $(`#tab-${name}`).addEventListener('keydown', e => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) { e.preventDefault(); switchTab(e.key === 'Home' ? 'normal' : e.key === 'End' ? 'log' : name === 'normal' ? 'log' : 'normal', true); }
  });
  $('#copy-log').onclick = () => {
    const t = state.timing || {};
    const summary = `WPS报名助手 1.0.4\n表单：${location.origin}${location.pathname}\n时区：北京时间 UTC+08:00\n开放：${fullTime(schema?.startTime)}\n要求登录：${schema?.form.setting?.baseSetting?.checkLogin ? '是，当前登录状态需在原页确认' : '否'}\n计划：${fullTime(state.target)}\n触发：${fullTime(t.triggerAt)}\n发出：${fullTime(t.requestAt)}\n响应：${fullTime(t.responseAt)}\nHTTP：${t.httpStatus ?? '未发出或未收到响应'}\n响应类型：${t.responseType || '未记录'}\n服务器摘要：${t.serverSummary || '未记录'}\n往返：${t.duration ?? '—'} ms\n提交次数：${t.attempts ?? 1}\n状态：${state.phase || 'idle'}\n校验值、Cookie和答案内容不包含在诊断中。`;
    GM_setClipboard(summary + '\n\n' + logs.map(e => `${fullTime(e.at)} [${e.level || 'info'}] ${e.message}`).join('\n'), 'text');
    $('#copy-log').textContent = '已复制'; setTimeout(() => { $('#copy-log').textContent = '复制日志'; }, 1500);
  };
  $('#close').onclick = () => { $('#panel').hidden = true; $('#open').hidden = false; };
  $('#open').onclick = showPanel;
  $('#save').onclick = guard(() => { save(); status('预填已保存在本浏览器，尚未启动提交。'); });
  $('#scan').onclick = guard(async () => { if (schema) save(); await scan(); });
  $('#arm').onclick = guard(arm); $('#stop').onclick = () => cancel();
  $('#reset-task').onclick = () => {
    const current = GM_getValue(TASK, { phase: 'idle' });
    if (['armed', 'sending'].includes(current.phase)) { status('定时或请求仍在进行，请先取消定时或等待结果。'); return; }
    if (!confirm('请先在WPS原网页核对是否已经提交。确定仅重置本表的提交状态？预填和日志会保留，不会自动重发。')) return;
    release(); persist({ phase: 'idle' }); display();
    status('提交状态已手动重置，预填和日志保留。请重新识别、核对时间后再启动。'); $('#count').textContent = '等待启动';
  };
  $('#force-refresh').onclick = () => {
    if (!confirm('请先在WPS原网页核对是否已经提交。强制清除本表的本地提交记录并刷新页面？预填和日志会保留，已发出的请求无法撤回。')) return;
    forced = true; retryStop = true;
    release(); localStorage.removeItem(OWNERKEY);
    GM_deleteValue(TASK);
    location.reload();
  };
  $('#clear').onclick = () => {
    if (!confirm('请先核对WPS网页的提交记录。清除本地记录不会撤销报名。确定清除本表预填和提交记录？')) return;
    release(); localStorage.removeItem(OWNERKEY); GM_deleteValue(KEY); GM_deleteValue(TASK);
    config = { values: {}, time: '' }; state = { phase: 'idle' }; if (schema) render(); status('本表本地内容已清除。'); $('#count').textContent = '尚未启动';
  };
  GM_registerMenuCommand('打开报名预填窗口', showPanel);
  GM_registerMenuCommand(`设置未开放重试间隔（当前 ${retryInterval()} ms）`, () => {
    const input = prompt(`表单尚未开始填写时的重试间隔（毫秒）。默认 ${RETRY_INTERVAL_MS}，留空恢复默认。`, String(retryInterval()));
    if (input === null) return;
    const text = String(input).trim();
    if (!text) GM_deleteValue(RETRY_KEY);
    else if (!Number.isFinite(Number(text)) || Number(text) < 1) { alert('请输入不小于 1 的毫秒数。'); return; }
    else GM_setValue(RETRY_KEY, Math.floor(Number(text)));
    alert(`重试间隔已设为 ${retryInterval()} ms，下次提交时生效。`);
  });
  window.addEventListener('pagehide', () => {
    const s = GM_getValue(TASK, {});
    if (s.phase === 'armed' && s.owner === OWNER) persist({ ...s, phase: 'cancelled', message: '页面已刷新或离开，定时已取消。预填保留，请重新核对并启动。' });
    release();
  });
  renderLogs(); guard(scan)(); setInterval(updateCountdown, 250);
  document.addEventListener('visibilitychange', () => {
    if (owned && state.phase === 'armed') {
      addLog(document.hidden ? '页面进入后台，浏览器可能延后计时' : '页面回到前台，重新检查定时');
      if (!document.hidden) { tick(); scheduleNext(); }
    }
  });
  window.addEventListener('pagehide', () => { if (logTimer) { clearTimeout(logTimer); logTimer = 0; GM_setValue(LOGKEY, logs); } });
})();

