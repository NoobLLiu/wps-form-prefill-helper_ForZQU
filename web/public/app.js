'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const BJ = 8 * 3600 * 1000;

  const state = {
    user: null,
    form: null,
    savedAnswers: {},
    task: null,
    serverOffset: 0,
    pollTimer: null,
    countdownTimer: null,
    sessionConnected: false,
    sessionValid: null,
    sessionCheckedAt: 0,
    sessionMessage: '',
    sessionChecking: false,
    sessionAutoTimer: null,
    busy: false,
  };

  // ---------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------

  async function api(path, options = {}) {
    const opts = { credentials: 'same-origin', ...options };
    if (opts.body && typeof opts.body !== 'string') {
      opts.body = JSON.stringify(opts.body);
      opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    }
    let res;
    try {
      res = await fetch(path, opts);
    } catch (_) {
      throw new Error('网络异常，请检查连接后重试');
    }
    let data = {};
    try {
      data = await res.json();
    } catch (_) {
      data = {};
    }
    if (!res.ok) {
      if (res.status === 401 && state.user) {
        state.user = null;
        renderAuth();
      }
      throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
    }
    return data;
  }

  function bjText(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '未设置';
    return new Date(n + BJ).toISOString().slice(0, 19).replace('T', ' ');
  }

  function bjInputValue(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    return new Date(n + BJ).toISOString().slice(0, 19);
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function formatCountdown(ms) {
    if (ms <= 0) return '00:00:00';
    const total = Math.floor(ms / 1000);
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const base = `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
    return days > 0 ? `${days}天 ${base}` : base;
  }

  let toastTimer = null;
  function toast(message, type = '') {
    const el = $('toast');
    el.textContent = message;
    el.className = 'toast' + (type ? ` is-${type}` : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3600);
  }

  function setError(el, message) {
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = message;
  }

  function setBusy(button, busy, textWhenBusy = '处理中…') {
    if (!button) return;
    if (busy) {
      button.dataset.label = button.textContent;
      button.textContent = textWhenBusy;
      button.disabled = true;
    } else if (button.dataset.label) {
      button.textContent = button.dataset.label;
      delete button.dataset.label;
      button.disabled = false;
    }
  }

  // ---------------------------------------------------------------------
  // 账号
  // ---------------------------------------------------------------------

  function renderAuth() {
    $('authView').hidden = false;
    $('appView').hidden = true;
    $('accountBox').hidden = true;
    $('authError').hidden = true;
    $('authSubmit').textContent = '登录';
    $('authPass').autocomplete = 'current-password';
  }

  function renderApp() {
    $('authView').hidden = true;
    $('appView').hidden = false;
    $('accountBox').hidden = false;
    $('accountName').textContent = state.user.username;
    loadSession();
    loadTask();
  }

  async function submitAuth(event) {
    event.preventDefault();
    const btn = $('authSubmit');
    const username = $('authUser').value.trim();
    const password = $('authPass').value;
    setError($('authError'), '');
    if (!username || !password) {
      setError($('authError'), '请填写用户名和密码');
      return;
    }
    setBusy(btn, true);
    try {
      const data = await api('/api/login', { method: 'POST', body: { username, password } });
      state.user = data.user;
      $('authPass').value = '';
      renderApp();
      toast('登录成功', 'ok');
    } catch (err) {
      setError($('authError'), err.message);
    } finally {
      setBusy(btn, false);
    }
  }

  async function logout() {
    closeQrModal();
    try {
      await api('/api/logout', { method: 'POST' });
    } catch (_) {
      /* 忽略退出时的网络问题。 */
    }
    state.user = null;
    state.form = null;
    state.savedAnswers = {};
    state.task = null;
    state.sessionConnected = false;
    state.sessionValid = null;
    state.sessionCheckedAt = 0;
    state.sessionMessage = '';
    stopPolling();
    stopCountdown();
    stopSessionAutoCheck();
    renderAuth();
  }

  // ---------------------------------------------------------------------
  // WPS 会话
  // ---------------------------------------------------------------------

  function setSessionPill(connected, savedAt) {
    const pill = $('sessionPill');
    state.sessionConnected = !!connected;
    if (connected) {
      pill.textContent = '已连接';
      pill.className = 'pill pill-ok';
      $('sessionPreview').textContent = `已保存会话${savedAt ? `（${bjText(savedAt)}）` : ''}，重启服务后仍有效。`;
    } else {
      pill.textContent = '未连接';
      pill.className = 'pill pill-muted';
      $('sessionPreview').textContent = '';
      state.sessionValid = null;
      state.sessionCheckedAt = 0;
      state.sessionMessage = '';
    }
    renderSessionCheck();
  }

  function renderSessionCheck() {
    const pill = $('sessionCheckPill');
    const text = $('sessionCheckText');
    if (!state.sessionConnected) {
      pill.hidden = true;
      text.textContent = '';
      return;
    }
    pill.hidden = false;
    if (state.sessionChecking) {
      pill.textContent = '检测中';
      pill.className = 'pill pill-warn';
      text.textContent = '正在向 WPS 验证会话是否有效…';
      return;
    }
    if (state.sessionValid === true) {
      pill.textContent = '会话有效';
      pill.className = 'pill pill-ok';
      text.textContent = `上次检测：${bjText(state.sessionCheckedAt) || '刚刚'}${state.sessionMessage ? `，${state.sessionMessage}` : ''}`;
    } else if (state.sessionValid === false) {
      pill.textContent = '会话失效';
      pill.className = 'pill pill-bad';
      text.textContent = state.sessionMessage || '会话已失效，请重新获取 Cookie。';
    } else {
      pill.textContent = '未检测';
      pill.className = 'pill pill-muted';
      text.textContent = state.sessionMessage || '可点击“测试有效性”检查会话；检测需要先解析过一次表单。';
    }
  }

  function stopSessionAutoCheck() {
    if (state.sessionAutoTimer) {
      clearInterval(state.sessionAutoTimer);
      state.sessionAutoTimer = null;
    }
  }

  function startSessionAutoCheck() {
    stopSessionAutoCheck();
    state.sessionAutoTimer = setInterval(() => {
      if (document.hidden || !state.user || !state.sessionConnected) return;
      if (Date.now() - state.sessionCheckedAt < 90000) return;
      checkSession(false, true);
    }, 120000);
  }

  async function checkSession(manual = false, silent = false) {
    if (!state.user) return;
    if (!state.sessionConnected) {
      if (manual) toast('请先保存 WPS 会话', 'error');
      return;
    }
    if (state.sessionChecking) return;
    state.sessionChecking = true;
    renderSessionCheck();
    const url = manual ? $('formUrl').value.trim() : '';
    try {
      const data = await api('/api/wps/session/check', { method: 'POST', body: url ? { url } : {} });
      state.sessionConnected = !!data.connected;
      state.sessionValid = data.valid === true ? true : data.valid === false ? false : null;
      state.sessionMessage = data.message || '';
      state.sessionCheckedAt = Number(data.checkedAt) || 0;
      if (!silent) {
        if (state.sessionValid === true) toast('WPS 会话有效', 'ok');
        else if (state.sessionValid === false) toast(state.sessionMessage || 'WPS 会话已失效', 'error');
        else toast(state.sessionMessage || '暂时无法确认会话状态');
      }
    } catch (err) {
      state.sessionValid = null;
      state.sessionMessage = err.message;
      if (!silent) toast(err.message, 'error');
    } finally {
      state.sessionChecking = false;
      renderSessionCheck();
    }
  }

  async function loadSession() {
    try {
      const data = await api('/api/wps/session');
      setSessionPill(data.connected, data.savedAt);
      startSessionAutoCheck();
      // 每次打开都自动检测一次（服务端会使用上次解析过的表单链接）。
      if (data.connected) checkSession(false, true);
    } catch (err) {
      if (state.user) toast(err.message, 'error');
    }
  }

  async function saveSession() {
    const cookie = $('cookieInput').value.trim();
    if (!cookie) {
      toast('请先粘贴 Cookie', 'error');
      return;
    }
    const btn = $('saveSessionBtn');
    setBusy(btn, true, '保存中…');
    try {
      const data = await api('/api/wps/session', { method: 'POST', body: { cookie } });
      setSessionPill(true, data.savedAt);
      startSessionAutoCheck();
      $('cookieInput').value = '';
      if (data.warning) {
        $('sessionPreview').textContent = data.warning;
        toast(data.warning);
      } else {
        toast('会话已保存', 'ok');
      }
      checkSession(false, true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(btn, false);
    }
  }

  async function clearSession() {
    try {
      await api('/api/wps/session', { method: 'DELETE' });
      setSessionPill(false);
      stopSessionAutoCheck();
      toast('会话已清除', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ---------------------------------------------------------------------
  // 扫码登录 WPS
  // ---------------------------------------------------------------------

  let qrActive = false;

  function setQrStatus(text) {
    $('qrStatus').textContent = text;
  }

  function openQrLogin() {
    if (!state.user) return;
    qrActive = true;
    $('qrModal').hidden = false;
    $('qrImg').hidden = true;
    setQrStatus('正在获取二维码…');
    fetchQr();
  }

  function closeQrModal() {
    qrActive = false;
    $('qrModal').hidden = true;
  }

  async function fetchQr() {
    if (!qrActive) return;
    $('qrImg').hidden = true;
    setQrStatus('正在获取二维码…');
    try {
      const data = await api('/api/wps/qr/start', { method: 'POST' });
      if (!qrActive) return;
      $('qrImg').src = data.qrImageUrl;
      $('qrImg').hidden = false;
      setQrStatus('请使用手机 WPS 或微信扫码。');
      pollQr(data.sid);
    } catch (err) {
      if (qrActive) setQrStatus(`获取二维码失败：${err.message}`);
    }
  }

  async function pollQr(sid) {
    // 同时开启 scan / confirm 两个通道轮询，避免漏掉「已扫码」事件后卡在等待。
    let done = false;
    const startedAt = Date.now();
    let hinted = false;
    const finish = (fn) => {
      if (done) return;
      done = true;
      fn();
    };

    const channel = async (stateParam) => {
      while (qrActive && !done) {
        let data;
        try {
          data = await api(`/api/wps/qr/poll?sid=${encodeURIComponent(sid)}&state=${stateParam}`);
        } catch (_) {
          if (!qrActive || done) return;
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        if (!qrActive || done) return;
        if (data.state === 'pending') {
          if (!hinted && Date.now() - startedAt > 45000) {
            hinted = true;
            setQrStatus(
              '若一直无反应：请确认是用 WPS App 的「扫一扫」扫码（微信或系统相机无效），或改用下方粘贴 Cookie 登录。',
            );
          }
          await new Promise((r) => setTimeout(r, 250));
        } else if (data.state === 'scan') {
          setQrStatus(
            data.nickname
              ? `${data.nickname} 已扫码，请在手机上确认登录。`
              : data.message || '已扫码，请在手机上确认。',
          );
          await new Promise((r) => setTimeout(r, 250));
        } else if (data.state === 'logined') {
          finish(() => {
            qrActive = false;
            $('qrModal').hidden = true;
            toast(data.message || '扫码登录成功', 'ok');
            setSessionPill(true, data.savedAt);
            startSessionAutoCheck();
            state.sessionValid = data.valid === true ? true : data.valid === false ? false : null;
            state.sessionCheckedAt = Date.now();
            state.sessionMessage = data.message || '';
            renderSessionCheck();
            if (state.sessionValid !== true) checkSession(false, true);
          });
          return;
        } else if (data.state === 'expired') {
          finish(() => setQrStatus(data.message || '二维码已过期，点击「重新获取」。'));
          return;
        } else {
          // error：结束该通道；若两通道都结束仍无结果，用户可点「重新获取」。
          return;
        }
      }
    };

    channel('scan');
    channel('confirm');
  }

  // ---------------------------------------------------------------------
  // 表单解析
  // ---------------------------------------------------------------------

  function answerStorageKey(formKey) {
    const user = state.user ? state.user.username : 'anon';
    return `wps-assistant:v1:${user}:${formKey}`;
  }

  function readLocalAnswers(formKey) {
    try {
      const raw = localStorage.getItem(answerStorageKey(formKey));
      if (!raw) return {};
      const value = JSON.parse(raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch (_) {
      return {};
    }
  }

  function writeLocalAnswers(formKey, answers) {
    try {
      localStorage.setItem(answerStorageKey(formKey), JSON.stringify(answers));
    } catch (_) {
      /* 隐私模式或容量不足时忽略，服务端仍会保存。 */
    }
  }

  function questionTypeName(type) {
    return {
      text: '填空',
      radio: '单选',
      checkbox: '多选',
      unsupported: '不支持',
    }[type] || type;
  }

  function renderQuestions(form, saved) {
    const box = $('questions');
    box.textContent = '';
    box.hidden = false;

    for (const q of form.questions) {
      const wrap = document.createElement('div');
      wrap.className = 'question';
      wrap.dataset.qid = q.id;

      const label = document.createElement('div');
      label.className = 'question-label';
      const title = document.createElement('span');
      title.textContent = q.title;
      label.appendChild(title);
      if (q.required) {
        const star = document.createElement('span');
        star.className = 'req';
        star.textContent = '*';
        label.appendChild(star);
      }
      const badge = document.createElement('span');
      badge.className = 'q-type';
      badge.textContent = questionTypeName(q.type);
      label.appendChild(badge);
      wrap.appendChild(label);

      const savedValue = saved ? saved[q.id] : undefined;

      if (q.type === 'text') {
        const input = document.createElement('input');
        input.type = 'text';
        input.dataset.qid = q.id;
        input.className = 'q-input';
        input.placeholder = '输入你的内容';
        input.value = typeof savedValue === 'string' ? savedValue : '';
        wrap.appendChild(input);
      } else if (q.type === 'radio' || q.type === 'checkbox') {
        const choices = document.createElement('div');
        choices.className = 'choices';
        const selected = Array.isArray(savedValue)
          ? savedValue.map(String)
          : savedValue != null && savedValue !== ''
            ? [String(savedValue)]
            : [];
        if (!q.options.length) {
          const empty = document.createElement('span');
          empty.className = 'hint';
          empty.textContent = '该题没有读取到选项，请回原网页处理。';
          choices.appendChild(empty);
        }
        for (const opt of q.options) {
          const item = document.createElement('label');
          item.className = 'choice';
          const input = document.createElement('input');
          input.type = q.type === 'radio' ? 'radio' : 'checkbox';
          input.name = `q_${q.id}`;
          input.value = opt.id;
          input.dataset.qid = q.id;
          if (selected.includes(opt.id)) input.checked = true;
          const text = document.createElement('span');
          text.textContent = opt.title;
          item.appendChild(input);
          item.appendChild(text);
          choices.appendChild(item);
        }
        wrap.appendChild(choices);
      } else {
        const note = document.createElement('p');
        note.className = 'unsupported';
        note.textContent = `该题型（${q.wpsType}）暂不支持自动提交，请回 WPS 原网页填写。`;
        wrap.appendChild(note);
      }

      box.appendChild(wrap);
    }
  }

  function collectAnswers() {
    const answers = {};
    if (!state.form) return answers;
    for (const q of state.form.questions) {
      if (q.type === 'text') {
        const input = document.querySelector(`input.q-input[data-qid="${cssEscape(q.id)}"]`);
        const value = input ? input.value.trim() : '';
        if (value) answers[q.id] = value;
      } else if (q.type === 'radio') {
        const checked = document.querySelector(`input[type="radio"][data-qid="${cssEscape(q.id)}"]:checked`);
        if (checked) answers[q.id] = checked.value;
      } else if (q.type === 'checkbox') {
        const checked = Array.from(
          document.querySelectorAll(`input[type="checkbox"][data-qid="${cssEscape(q.id)}"]:checked`),
        ).map((el) => el.value);
        if (checked.length) answers[q.id] = checked;
      }
    }
    return answers;
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
    return String(value).replace(/["\\]/g, '\\$&');
  }

  async function inspectForm() {
    const url = $('formUrl').value.trim();
    setError($('formError'), '');
    $('profileSaved').textContent = '';
    if (!url) {
      setError($('formError'), '请填写表单链接');
      return;
    }
    const btn = $('inspectBtn');
    setBusy(btn, true, '解析中…');
    try {
      const data = await api('/api/form/inspect', { method: 'POST', body: { url } });
      state.form = data.form;
      state.savedAnswers = { ...(data.savedAnswers || {}), ...readLocalAnswers(data.form.key) };
      $('formUrl').value = data.form.url;

      $('formMeta').hidden = false;
      $('metaTitle').textContent = data.form.title || '未命名表单';
      $('metaStart').textContent = data.form.startTimeText || '未设置';

      const warnings = data.form.warnings || [];
      const warnBox = $('formWarnings');
      warnBox.textContent = '';
      warnBox.hidden = warnings.length === 0;
      for (const text of warnings) {
        const li = document.createElement('li');
        li.textContent = text;
        warnBox.appendChild(li);
      }

      renderQuestions(data.form, state.savedAnswers);
      $('saveProfileRow').hidden = false;

      const hasSaved = Object.keys(state.savedAnswers).length > 0;
      $('profileSaved').textContent = hasSaved ? '已载入上次保存的预填内容，可修改后重新保存。' : '';

      if (data.form.startTime > 0) {
        $('customTime').value = bjInputValue(data.form.startTime);
      } else {
        document.querySelector('input[name="mode"][value="custom"]').checked = true;
      }
      syncMode();
      state.sessionConnected = true;
      state.sessionValid = true;
      state.sessionCheckedAt = Date.now();
      state.sessionMessage = '刚刚成功读取表单，会话有效。';
      renderSessionCheck();
      toast('表单解析成功', 'ok');
    } catch (err) {
      state.form = null;
      $('formMeta').hidden = true;
      $('formWarnings').hidden = true;
      $('questions').hidden = true;
      $('questions').textContent = '';
      $('saveProfileRow').hidden = true;
      setError($('formError'), err.message);
    } finally {
      setBusy(btn, false);
    }
  }

  async function saveProfile() {
    if (!state.form) {
      toast('请先解析表单', 'error');
      return;
    }
    const btn = $('saveProfileBtn');
    setBusy(btn, true, '保存中…');
    const answers = collectAnswers();
    writeLocalAnswers(state.form.key, answers);
    try {
      await api('/api/profile', {
        method: 'POST',
        body: { formKey: state.form.key, answers },
      });
      $('profileSaved').textContent = `预填内容已保存（${bjText(Date.now())}）。`;
      toast('预填内容已保存', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(btn, false);
    }
  }

  // ---------------------------------------------------------------------
  // 定时任务
  // ---------------------------------------------------------------------

  function syncMode() {
    const mode = document.querySelector('input[name="mode"]:checked').value;
    $('customTimeField').hidden = mode !== 'custom';
  }

  const STATE_META = {
    idle: { text: '空闲', cls: 'pill-muted' },
    armed: { text: '等待提交', cls: 'pill-run' },
    sending: { text: '提交中', cls: 'pill-run' },
    success: { text: '提交成功', cls: 'pill-ok' },
    rejected: { text: '被拒绝', cls: 'pill-bad' },
    unknown: { text: '结果未知', cls: 'pill-warn' },
    cancelled: { text: '已取消', cls: 'pill-muted' },
  };

  function renderTask() {
    const task = state.task;
    const pill = $('taskPill');
    const meta = task ? STATE_META[task.state] || STATE_META.idle : STATE_META.idle;
    pill.textContent = meta.text;
    pill.className = `pill ${meta.cls}`;

    const active = task && (task.state === 'armed' || task.state === 'sending');
    const lockedByResult = task && (task.state === 'success' || task.state === 'unknown');

    $('startBtn').hidden = !!active || !!lockedByResult;
    $('cancelBtn').hidden = !(task && task.state === 'armed');
    $('resetBtn').hidden = !lockedByResult;
    $('startBtn').disabled = state.busy;

    $('taskMessage').textContent = task ? task.message || '任务已创建。' : '还没有任务。';

    const metaBox = $('taskMeta');
    if (task) {
      metaBox.hidden = false;
      $('taskTarget').textContent = task.targetText || bjText(task.target);
      $('serverClock').textContent = bjText(Date.now() + state.serverOffset);
      $('clockSkew').textContent = `${Math.round(state.serverOffset)} ms`;
    } else {
      metaBox.hidden = true;
    }

    const logs = $('logs');
    logs.textContent = '';
    if (task && Array.isArray(task.events)) {
      for (const event of task.events) {
        const li = document.createElement('li');
        li.className = `log-item level-${event.level || 'info'}`;
        const time = document.createElement('span');
        time.className = 'log-time';
        time.textContent = bjText(event.at).slice(11);
        const text = document.createElement('span');
        text.className = 'log-text';
        text.textContent = event.text;
        li.appendChild(time);
        li.appendChild(text);
        logs.appendChild(li);
      }
      logs.scrollTop = logs.scrollHeight;
    }

    const box = $('countdownBox');
    if (active) {
      box.hidden = false;
      if (!state.countdownTimer) startCountdown();
    } else {
      box.hidden = true;
      stopCountdown();
    }
    updateCountdown();
  }

  function updateCountdown() {
    const task = state.task;
    if (!task || (task.state !== 'armed' && task.state !== 'sending')) return;
    const remaining = task.target - (Date.now() + state.serverOffset);
    const label = $('countdownLabel');
    const value = $('countdownValue');
    const note = $('countdownNote');
    if (task.state === 'sending') {
      label.textContent = '正在提交';
      value.textContent = '请求已发出';
      note.textContent = '请等待服务器返回结果';
      return;
    }
    if (remaining <= 0) {
      label.textContent = '已到时间';
      value.textContent = '00:00:00';
      note.textContent = '正在发出提交请求…';
    } else {
      label.textContent = '距离提交还有';
      value.textContent = formatCountdown(remaining);
      note.textContent = `目标 ${task.targetText || bjText(task.target)}`;
    }
  }

  function startCountdown() {
    stopCountdown();
    state.countdownTimer = setInterval(updateCountdown, 100);
  }

  function stopCountdown() {
    if (state.countdownTimer) {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }
  }

  async function loadTask() {
    try {
      const data = await api('/api/task');
      applyServerNow(data.serverNow);
      state.task = data.task;
      renderTask();
      if (data.task && (data.task.state === 'armed' || data.task.state === 'sending')) startPolling();
      else stopPolling();
    } catch (err) {
      if (state.user) toast(err.message, 'error');
    }
  }

  function startPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(async () => {
      try {
        const data = await api('/api/task');
        applyServerNow(data.serverNow);
        state.task = data.task;
        renderTask();
        if (!data.task || (data.task.state !== 'armed' && data.task.state !== 'sending')) {
          stopPolling();
        }
      } catch (err) {
        stopPolling();
        toast(err.message, 'error');
      }
    }, 1000);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function applyServerNow(serverNow) {
    if (Number.isFinite(serverNow) && serverNow > 0) {
      state.serverOffset = serverNow - Date.now();
    }
  }

  async function startTask() {
    if (!state.form) {
      setError($('taskError'), '请先在第 2 步解析表单');
      return;
    }
    setError($('taskError'), '');
    const mode = document.querySelector('input[name="mode"]:checked').value;
    const targetTime = $('customTime').value;
    if (mode === 'custom' && !targetTime) {
      setError($('taskError'), '请选择自定义提交时间');
      return;
    }
    const btn = $('startBtn');
    state.busy = true;
    renderTask();
    setBusy(btn, true, '提交计划中…');
    try {
      const data = await api('/api/task', {
        method: 'POST',
        body: {
          url: state.form.url,
          answers: collectAnswers(),
          mode,
          targetTime: mode === 'custom' ? `${targetTime}` : undefined,
        },
      });
      applyServerNow(data.serverNow);
      state.task = data.task;
      renderTask();
      startPolling();
      toast('定时任务已启动', 'ok');
    } catch (err) {
      setError($('taskError'), err.message);
    } finally {
      state.busy = false;
      setBusy(btn, false);
      renderTask();
    }
  }

  async function cancelTask() {
    try {
      const data = await api('/api/task/cancel', { method: 'POST' });
      applyServerNow(data.serverNow);
      state.task = data.task;
      stopPolling();
      renderTask();
      toast('定时已取消', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function resetTask() {
    try {
      await api('/api/task/reset', { method: 'POST' });
      state.task = null;
      stopPolling();
      renderTask();
      toast('已重置，可重新设置定时', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ---------------------------------------------------------------------
  // 事件绑定与初始化
  // ---------------------------------------------------------------------

  function bind() {
    $('authForm').addEventListener('submit', submitAuth);
    $('logoutBtn').addEventListener('click', logout);

    $('saveSessionBtn').addEventListener('click', saveSession);
    $('checkSessionBtn').addEventListener('click', () => checkSession(true, false));
    $('clearSessionBtn').addEventListener('click', clearSession);
    $('qrLoginBtn').addEventListener('click', openQrLogin);
    $('qrCloseBtn').addEventListener('click', closeQrModal);
    $('qrRefreshBtn').addEventListener('click', fetchQr);
    $('inspectBtn').addEventListener('click', inspectForm);
    $('saveProfileBtn').addEventListener('click', saveProfile);

    for (const input of document.querySelectorAll('input[name="mode"]')) {
      input.addEventListener('change', syncMode);
    }
    $('startBtn').addEventListener('click', startTask);
    $('cancelBtn').addEventListener('click', cancelTask);
    $('resetBtn').addEventListener('click', resetTask);

    $('formUrl').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') inspectForm();
    });

    // 页面重新回到前台时，若距上次检测较久则再测一次。
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || !state.user || !state.sessionConnected) return;
      if (Date.now() - state.sessionCheckedAt < 90000) return;
      checkSession(false, true);
    });
  }

  async function init() {
    bind();
    try {
      const data = await api('/api/me');
      if (data.user) {
        state.user = data.user;
        renderApp();
      } else {
        renderAuth();
      }
    } catch (_) {
      renderAuth();
    }
  }

  init();
})();
