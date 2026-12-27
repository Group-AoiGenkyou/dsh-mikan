(function () {
  const api = window.dshMikan;
    const $ = (id) => document.getElementById(id);
    if (!api) return;
    (function setupDiagErrors() {
      const report = (level, msg, data) => { try { api.diagLog?.(level, 'float-ui', msg, data); } catch { /* ignore */ } };
      window.addEventListener('error', (ev) => {
        report('ERROR', 'window.error', { message: ev.message || '', source: String(ev.filename || '').slice(-140), line: ev.lineno || 0, col: ev.colno || 0, stack: ev.error && ev.error.stack ? String(ev.error.stack).slice(0, 2000) : '' });
      });
      window.addEventListener('unhandledrejection', (ev) => {
        const r = ev.reason;
        report('ERROR', 'unhandledrejection', { message: r && r.message ? r.message : String(r), stack: r && r.stack ? String(r.stack).slice(0, 2000) : '' });
      });
    })();

  const TITLES = { download: '内置下载进度', messages: '消息', chat: 'Agent 对话' };
  const TYPE_LABELS = { download: '下载完成', updates: '订阅更新', 'app-update': '应用更新', info: '提示' };
  const TOOL_LABELS = {
    mikan_status: '查看状态', mikan_ops: '维护操作', mikan_browse: '浏览蜜柑', mikan_subscribe: '订阅字幕组',
    mikan_unsubscribe: '取消订阅', mikan_order: '加入点单', mikan_resolve_names: '名称转换',
    mikan_check_updates: '检查订阅更新', mikan_download: '直接下载', mikan_mkv: '字幕 / 封面压制',
    mikan_bili: 'B 站缓存转换', source_search: '资源搜索',
  };
  const state = {
    tab: 'messages', messages: [], conv: null, live: null, streaming: false, runId: '',
      pending: new Map(), chatLoading: false, chatRenderQueued: false, dlBusy: false, dlLastGood: null,
    aiSettings: null, aiConfigured: null,
  };

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const p2 = (n) => String(n).padStart(2, '0');
  function fmtBytes(n) {
    const b = Number(n) || 0;
    if (b <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0; let v = b;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    return v.toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }
  function fmtSpeed(n) {
    const v = Number(n) || 0;
    return v <= 0 ? '0 B/s' : fmtBytes(v) + '/s';
  }
  function fmtTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return (sameDay ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  }
  function hint(text) {
    const p = el('div', 'fhint', text);
    return p;
  }

  /* ---------------- 页签 ---------------- */

  function switchTabUI(tab, notify) {
    if (!TITLES[tab]) tab = 'messages';
    state.tab = tab;
    document.querySelectorAll('.ftabbtn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    ['download', 'messages', 'chat'].forEach((t) => {
      const p = $('tab-' + t);
      if (p) p.classList.toggle('hidden', t !== tab);
    });
    const title = $('floatTitle');
    if (title) title.textContent = TITLES[tab];
    if (notify && api.floatSetTab) api.floatSetTab(tab);
    if (tab === 'download') refreshDownloads();
    if (tab === 'messages') renderMessages();
    if (tab === 'chat') {
      ensureFloatChatReady();
      if (notify && $('chatInput') && state.aiConfigured !== false) setTimeout(() => { try { $('chatInput').focus(); } catch { /* ignore */ } }, 40);
    }
  }

  function applySide(d) {
    const s = d && d.side;
    const side = (s === 'right' || s === 'top' || s === 'bottom') ? s : 'left';
    document.body.dataset.side = side;
    document.documentElement.style.setProperty('--tail', (Number(d && d.tail) || 60) + 'px');
  }

  function hexLum(hex) {
    const h = String(hex || '').replace('#', ''); const n = parseInt(h.length === 6 ? h : '000000', 16);
    const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  }
  function mixHex(hex, to, ratio) {
    const h = String(hex || '').replace('#', ''); if (h.length !== 6) return hex;
    const n = parseInt(h, 16); const t = parseInt(to.replace('#', ''), 16);
    const mix = (c, d) => Math.round(c + (d - c) * ratio);
    return '#' + [mix((n >> 16) & 255, (t >> 16) & 255), mix((n >> 8) & 255, (t >> 8) & 255), mix(n & 255, t & 255)].map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  let lastFloatTheme = null;
  let bgImgNatural = { url: '', w: 0, h: 0 };
  function applyFloatTheme(d) {
    const p = d && typeof d === 'object' ? d : {};
    lastFloatTheme = p;
    const theme = ['default', 'midnight', 'sakura', 'mint', 'paper'].includes(p.theme) ? p.theme : 'default';
    const root = document.documentElement;
    root.dataset.theme = theme;
    const accent = /^#[0-9a-fA-F]{6}$/.test(String(p.accent || '')) ? String(p.accent) : '';
    if (accent) {
      root.style.setProperty('--fb-accent', accent);
      root.style.setProperty('--fb-accent-2', theme === 'paper' ? mixHex(accent, '#000000', 0.22) : mixHex(accent, '#ffffff', 0.22));
      root.style.setProperty('--fb-on-accent', hexLum(accent) > 0.36 ? '#101820' : '#ffffff');
    } else {
      root.style.removeProperty('--fb-accent');
      root.style.removeProperty('--fb-accent-2');
      root.style.removeProperty('--fb-on-accent');
    }
    const bgUrl = typeof p.bgUrl === 'string' && /^file:/i.test(p.bgUrl) ? p.bgUrl : '';
    if (!bgUrl) {
      root.style.setProperty('--fb-bg-image', 'none');
      root.style.setProperty('--fb-bg-blur', '0px');
      root.style.setProperty('--fb-bg-dim', '0');
      root.style.setProperty('--fb-card-opacity', '1');
      document.body.classList.remove('has-bg');
      return;
    }
    const known = bgImgNatural.url === bgUrl && bgImgNatural.w > 0 && bgImgNatural.h > 0;
    if (!known) {
      document.body.classList.remove('has-bg');
      if (bgImgNatural.url !== bgUrl) {
        bgImgNatural = { url: bgUrl, w: 0, h: 0 };
        const im = new Image();
        im.onload = () => {
          bgImgNatural = { url: bgUrl, w: im.naturalWidth || 1, h: im.naturalHeight || 1 };
          applyFloatTheme(lastFloatTheme || p);
        };
        im.onerror = () => { bgImgNatural = { url: bgUrl, w: 0, h: 0 }; };
        im.src = bgUrl;
      }
      return;
    }
    const targetAsp = 348 / 428;
    const cr = p.bgCrop && typeof p.bgCrop === 'object' ? p.bgCrop : { x: 0, y: 0, w: 1, h: 1 };
    let cw = Math.max(0.05, Math.min(1, Number(cr.w) || 1));
    let ch = Math.max(0.05, Math.min(1, Number(cr.h) || 1));
    let cx = Math.max(0, Math.min(1 - cw, Number(cr.x) || 0));
    let cy = Math.max(0, Math.min(1 - ch, Number(cr.y) || 0));
    // 若裁切区域与气泡宽高比不一致（例如默认整张图），按气泡比例居中收紧，避免拉伸变形
    const pixelAsp = (cw * bgImgNatural.w) / (ch * bgImgNatural.h);
    if (Math.abs(pixelAsp - targetAsp) > 0.002) {
      let nw = cw; let nh = ch;
      if (pixelAsp > targetAsp) nw = targetAsp * nh * bgImgNatural.h / bgImgNatural.w;
      else nh = nw * bgImgNatural.w / (targetAsp * bgImgNatural.h);
      nw = Math.max(0.02, Math.min(cw, nw)); nh = Math.max(0.02, Math.min(ch, nh));
      cx += (cw - nw) / 2; cy += (ch - nh) / 2; cw = nw; ch = nh;
      cx = Math.max(0, Math.min(1 - cw, cx)); cy = Math.max(0, Math.min(1 - ch, cy));
    }
    root.style.setProperty('--fb-bg-image', `url("${bgUrl.replace(/"/g, '%22')}")`);
    root.style.setProperty('--fb-bg-size', `${(100 / cw).toFixed(3)}% ${(100 / ch).toFixed(3)}%`);
    const px = cw >= 0.999 ? 0 : (cx / (1 - cw)) * 100;
    const py = ch >= 0.999 ? 0 : (cy / (1 - ch)) * 100;
    root.style.setProperty('--fb-bg-pos', `${px.toFixed(3)}% ${py.toFixed(3)}%`);
    root.style.setProperty('--fb-bg-blur', `${Math.max(0, Math.min(24, Number(p.bgBlur) || 0))}px`);
    root.style.setProperty('--fb-bg-dim', String(Math.max(0, Math.min(80, Number(p.bgDim) || 0)) / 100));
    root.style.setProperty('--fb-card-opacity', String(Math.max(0.4, Math.min(1, (Number(p.cardOpacity) || 100) / 100))));
    document.body.classList.add('has-bg');
  }

  document.querySelectorAll('.ftabbtn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      switchTabUI(tab, true);
      if (tab === 'messages') {
        state.messages = state.messages.map((m) => ({ ...m, read: true }));
        updateMsgDot(0);
        renderMessages();
      }
    });
  });

  /* ---------------- 消息 ---------------- */

  function updateMsgDot(n) {
    const dot = $('msgDot');
    if (dot) dot.classList.toggle('hidden', !(Number(n) > 0));
  }

  function renderMessages() {
    const root = $('msgRoot');
    if (!root) return;
    root.textContent = '';
    if (!state.messages.length) {
      root.appendChild(hint('还没有消息。\n下载完成、订阅更新、应用更新提示会出现在这里。'));
      return;
    }
    for (const m of [...state.messages].reverse()) {
      const item = el('div', 'fmsg' + (m.read ? '' : ' unread'));
      const head = el('div', 'fmsg-head');
      head.appendChild(el('span', 'fmsg-type ' + (m.type || 'info'), TYPE_LABELS[m.type] || '提示'));
      head.appendChild(el('span', 'fmsg-title', m.title || ''));
      head.appendChild(el('span', 'fmsg-time', fmtTime(m.at)));
      item.appendChild(head);
      item.appendChild(el('div', 'fmsg-body', m.body || ''));
      if (!m.read) item.appendChild(el('span', 'fmsg-dot'));
      item.title = '点击打开主窗口查看';
      item.addEventListener('click', () => { if (api.floatOpenMessage) api.floatOpenMessage(m.id); });
      root.appendChild(item);
    }
  }

  api.onFloatMessages((d) => {
    state.messages = (d && Array.isArray(d.messages)) ? d.messages : [];
    updateMsgDot(d && d.unread);
    if (state.tab === 'messages') renderMessages();
  });

  /* ---------------- 内置下载 ---------------- */

  function dlCls(t) {
    if (t.rawStatus === 'complete') return 'ok';
    if (t.rawStatus === 'error') return t.errorCode === '13' ? 'warn' : 'bad';
    if (t.rawStatus === 'paused' || t.rawStatus === 'waiting') return 'warn';
    return 'active';
  }

  function renderDownloads(r) {
    const root = $('dlRoot');
    if (!root) return;
    root.textContent = '';
    const stale = Boolean(r && !r.ok && state.dlLastGood && state.dlLastGood.builtin && Array.isArray(state.dlLastGood.tasks));
    const data = stale ? state.dlLastGood : r;
    if (!data || !data.ok) { root.appendChild(hint((data && data.reason) || '内置下载任务获取失败')); return; }
    if (!data.builtin) {
      state.dlLastGood = null;
      root.appendChild(hint('当前下载器不是内置 aria2c。\n到主窗口「设置 → 下载器」切换为「内置（aria2c）」并保存后，这里会显示下载进度。'));
      return;
    }
    if (!stale) state.dlLastGood = data;
    const tasks = data.tasks || [];
    if (!tasks.length) { root.appendChild(hint('暂无内置下载任务。')); return; }
    for (const t of tasks) {
      const item = el('div', 'fdl-item');
      const head = el('div', 'fdl-head');
      const name = el('div', 'fdl-name', t.name || '获取元数据中…');
      name.title = t.name || '';
      head.appendChild(name);
      head.appendChild(el('span', 'fdl-badge ' + dlCls(t), t.statusLabel || t.rawStatus || ''));
      item.appendChild(head);
      const bar = el('div', 'fdl-bar');
      const fill = el('div', 'fdl-bar-fill ' + dlCls(t));
      fill.style.width = Math.max(0, Math.min(100, Number(t.progress) || 0)) + '%';
      bar.appendChild(fill);
      item.appendChild(bar);
      const meta = [];
      if (t.seeding) meta.push('做种中 · 上传 ' + fmtSpeed(t.uploadSpeed) + ' · ' + fmtBytes(t.completedLength) + ' / ' + fmtBytes(t.totalLength));
      else if (t.rawStatus === 'complete') meta.push(t.isBt ? '已完成 · 可在主窗口点「开始做种」' : '已完成');
      else if (t.rawStatus === 'error') meta.push(t.errorMessage || ('aria2 下载出错' + (t.errorCode ? '（错误码 ' + t.errorCode + '）' : '')));
      else if (t.pausedSeeding) meta.push('做种已暂停 · 可在主窗口点「开始做种」');
      else if (t.rawStatus === 'paused') meta.push(`已暂停 · ${fmtBytes(t.completedLength)} / ${fmtBytes(t.totalLength)}`);
      else if (t.rawStatus === 'waiting') meta.push('排队等待');
      else if (t.rawStatus === 'meta') meta.push('正在获取种子信息…' + (Number(t.downloadSpeed) > 0 ? ' · ' + fmtSpeed(t.downloadSpeed) : ''));
      else {
        if (Number(t.totalLength) > 0) meta.push(`${fmtBytes(t.completedLength)} / ${fmtBytes(t.totalLength)}（${t.progress}%）`);
        else meta.push('已下载 ' + fmtBytes(t.completedLength));
        meta.push(fmtSpeed(t.downloadSpeed));
        if (Number(t.connections) > 0 || Number(t.numSeeders) > 0) meta.push(`连接 ${t.connections || 0} · 做种 ${t.numSeeders || 0}`);
      }
      item.appendChild(el('div', 'fdl-meta', meta.join(' · ')));
      root.appendChild(item);
    }
    if (stale) root.appendChild(hint('aria2c 暂时没有回应，正在自动重试…（上方为上次成功状态）'));
  }

  async function refreshDownloads() {
    if (state.dlBusy) return;
    state.dlBusy = true;
    try {
      const r = await api.downloaderTasks();
      if (state.tab === 'download') renderDownloads(r);
    } catch (err) {
      if (state.tab === 'download') renderDownloads({ ok: false, reason: err && err.message ? err.message : String(err) });
    } finally { state.dlBusy = false; }
  }
  setInterval(() => { if (state.tab === 'download') refreshDownloads(); }, 1100);

  /* ---------------- 对话 ---------------- */

  const scheduleChatRender = () => {
    if (state.chatRenderQueued) return;
    state.chatRenderQueued = true;
    requestAnimationFrame(() => { state.chatRenderQueued = false; renderChat(); });
  };
  function setChatNotice(text) {
    const n = $('chatNotice');
    if (n) n.textContent = text || '';
  }
  function aiConfiguredNow() {
    const s = state.aiSettings || {};
    const local = /^http:\/\/(127\.0\.0\.1|localhost)/i.test(s.baseUrl || '');
    return Boolean(s.baseUrl && s.model && (s.hasKey || local));
  }
  async function loadFloatAiSettings() {
    if (!api.aiSettingsGet) { state.aiConfigured = null; return; }
    try {
      const r = await api.aiSettingsGet();
      if (r && r.ok) { state.aiSettings = r.settings; state.aiConfigured = aiConfiguredNow(); }
    } catch { /* ignore */ }
    renderChat();
    updateChatButtons();
  }
  function ensureFloatChatReady() {
    loadFloatAiSettings().then(() => {
      if (state.aiConfigured !== false && !state.conv && !state.streaming) loadChat();
    });
  }

  function updateChatButtons() {
    const send = $('chatSend'); const stop = $('chatStop'); const input = $('chatInput');
    const notReady = state.aiConfigured === false;
    if (send) send.disabled = state.streaming || notReady;
    if (input) {
      input.disabled = notReady;
      input.placeholder = notReady ? '请先配置模型…' : '跟 Agent 说点什么…（Enter 发送）';
    }
    if (stop) stop.classList.toggle('hidden', !state.streaming);
  }
  function chatBubble(role, text) { return el('div', 'fchat-msg ' + role, text); }

  function confirmCard(p) {
    const card = el('div', 'fconfirm');
    card.appendChild(el('div', 'fconfirm-title', '需要你确认：' + (TOOL_LABELS[p.name] || p.name) + '（' + p.name + '）'));
    const pre = el('pre', 'fconfirm-args', JSON.stringify(p.args || {}, null, 2));
    card.appendChild(pre);
    const row = el('div', 'fconfirm-btns');
    const allow = el('button', 'fbtn', '允许执行'); allow.type = 'button';
    allow.addEventListener('click', () => respondConfirm(p.id, true));
    const deny = el('button', 'fbtn ghost', '拒绝'); deny.type = 'button';
    deny.addEventListener('click', () => respondConfirm(p.id, false));
    row.appendChild(allow); row.appendChild(deny);
    card.appendChild(row);
    return card;
  }

  async function respondConfirm(id, allow) {
    let r;
    try { r = await api.aiConfirm({ id, allow }); } catch (err) { r = { ok: false, reason: String(err) }; }
    if (!r || !r.ok) { setChatNotice((r && r.reason) || '确认失败'); return; }
    state.pending.delete(id);
    scheduleChatRender();
  }

  function renderChat() {
    const box = $('chatMsgs');
    if (!box) return;
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    box.textContent = '';
    if (state.aiConfigured === false) {
      const tip = hint('还没配置 Agent 模型。\n请先配置 API 地址、Key 和模型；写操作仍会在这里先请你确认。');
      const btn = el('button', 'fbtn', '去模型设置');
      btn.type = 'button';
      btn.addEventListener('click', () => { try { api.floatOpenAgentSettings?.(); } catch { /* ignore */ } });
      tip.appendChild(btn);
      box.appendChild(tip);
      return;
    }
    const msgs = (state.conv && Array.isArray(state.conv.messages)) ? state.conv.messages : [];
    if (!msgs.length && !state.live && state.pending.size === 0) {
      box.appendChild(hint('和 Agent 聊聊：搜番、加点单、查更新、整理媒体库…\n写操作会先在这里弹出确认卡片，需要你点「允许执行」。'));
    }
    for (const m of msgs) {
      if (!m) continue;
      if (m.role === 'user') {
        box.appendChild(chatBubble('user', m.content || ''));
      } else if (m.role === 'assistant') {
        if (m.error) box.appendChild(chatBubble('error', '请求失败：' + m.error));
        else if (m.content) box.appendChild(chatBubble('assistant', m.content));
        else if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
          box.appendChild(el('div', 'fchat-tool', '🔧 ' + m.tool_calls.map((t) => TOOL_LABELS[t.name] || t.name).join('、')));
        }
      }
    }
    if (state.live) {
      if (state.live.content) box.appendChild(chatBubble('assistant', state.live.content));
      else if (state.streaming) box.appendChild(el('div', 'fchat-tool', '… 正在思考 / 调用工具'));
    }
    for (const p of state.pending.values()) box.appendChild(confirmCard(p));
    if (stick) box.scrollTop = box.scrollHeight; else box.scrollTop = box.scrollHeight;
  }

  async function loadChat() {
    if (state.chatLoading || state.streaming) return;
    state.chatLoading = true;
    try {
      const list = await api.aiChatsList();
      if (list && list.ok) {
        let id = state.conv ? state.conv.id : (list.chats && list.chats[0] ? list.chats[0].id : '');
        let conv = null;
        if (id) {
          const r = await api.aiChatGet(id);
          if (r && r.ok) conv = r.conversation;
        }
        if (!conv) {
          const c = await api.aiChatCreate();
          if (c && c.ok) conv = c.conversation;
        }
        if (conv) state.conv = conv;
      }
    } catch { /* ignore */ } finally {
      state.chatLoading = false;
      renderChat();
      updateChatButtons();
    }
  }

  async function sendChat() {
    if (state.streaming) return;
    const input = $('chatInput');
    const text = input.value.trim();
    if (!text) return;
    if (state.aiConfigured === null) await loadFloatAiSettings();
    if (state.aiConfigured === false) { setChatNotice('还没配置模型，请先点「去模型设置」配置'); return; }
    if (!state.conv) {
      await loadChat();
      if (!state.conv) { const c = await api.aiChatCreate(); if (c && c.ok) state.conv = c.conversation; }
    }
    if (!state.conv) { setChatNotice('无法创建对话，请先打开主窗口'); return; }
    input.value = '';
    setChatNotice('');
    if (!Array.isArray(state.conv.messages)) state.conv.messages = [];
    const tempId = 'local_' + Date.now();
    state.conv.messages.push({ id: tempId, role: 'user', content: text });
    state.streaming = true; state.runId = ''; state.live = null;
    renderChat(); updateChatButtons();
    let r;
    try { r = await api.aiSend({ convId: state.conv.id, text }); } catch (err) { r = { ok: false, reason: err && err.message ? err.message : String(err) }; }
    if (!r || !r.ok) {
      state.streaming = false; state.runId = '';
      if (state.conv) state.conv.messages = state.conv.messages.filter((m) => m.id !== tempId);
      setChatNotice((r && r.reason) || '发送失败');
      renderChat(); updateChatButtons();
      return;
    }
    if (state.streaming && !state.runId) state.runId = r.runId;
    updateChatButtons();
  }

  function handleAiEvent(ev) {
    if (!ev || !ev.type) return;
    const convId = state.conv ? state.conv.id : '';
    if (ev.type === 'done') {
      if (!state.streaming || !convId || ev.convId !== convId) return;
      state.streaming = false; state.runId = ''; state.live = null; state.pending.clear();
      updateChatButtons();
      if (ev.aborted) setChatNotice('已停止生成');
      else if (ev.ok) setChatNotice('');
      else setChatNotice(ev.error || '生成失败');
      const cid = convId;
      api.aiChatGet(cid).then((r) => {
        if (r && r.ok && state.conv && state.conv.id === cid && !state.streaming) { state.conv = r.conversation; scheduleChatRender(); }
      }).catch(() => {});
      return;
    }
    if (!convId || ev.convId !== convId) return;
    switch (ev.type) {
      case 'assistant-start':
        state.streaming = true;
        if (ev.runId) state.runId = ev.runId;
        state.live = { id: ev.msgId, content: '', reasoning: '' };
        scheduleChatRender(); updateChatButtons();
        break;
      case 'delta':
        if (state.live && state.live.id === ev.msgId) {
          if (ev.kind === 'reasoning') state.live.reasoning += (ev.text || '');
          else state.live.content += (ev.text || '');
          scheduleChatRender();
        }
        break;
      case 'assistant-complete':
        if (ev.msg) {
          const exists = state.conv.messages.some((m) => m && m.id === ev.msg.id);
          if (!exists) state.conv.messages.push(ev.msg);
        }
        if (state.live && ev.msg && state.live.id === ev.msg.id) state.live = null;
        scheduleChatRender();
        break;
      case 'confirm-request':
        state.pending.set(ev.id, ev);
        setChatNotice('Agent 请求执行写操作，请在下方确认');
        scheduleChatRender();
        break;
      case 'confirm-resolved':
        state.pending.delete(ev.id);
        scheduleChatRender();
        break;
      case 'tool-result':
        for (const [id, p] of [...state.pending.entries()]) if (p.toolCallId === ev.toolCallId) state.pending.delete(id);
        scheduleChatRender();
        break;
      case 'error':
        setChatNotice(ev.message || '请求失败');
        break;
      default: break;
    }
  }

  $('chatSend').addEventListener('click', sendChat);
  $('chatStop').addEventListener('click', async () => {
    if (!state.runId) return;
    setChatNotice('正在停止…');
    try { await api.aiStop(state.runId); } catch { /* ignore */ }
  });
  $('chatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendChat(); }
  });

  /* ---------------- 初始化与主进程事件 ---------------- */

  document.documentElement.addEventListener('mouseenter', () => { if (api.floatHover) api.floatHover('panel', true); });
  document.documentElement.addEventListener('mouseleave', () => { if (api.floatHover) api.floatHover('panel', false); });

  api.onFloatShow((d) => {
    const tab = (d && d.tab) || 'messages';
    switchTabUI(tab, false);
    if (tab === 'download') refreshDownloads();
    if (tab === 'chat') ensureFloatChatReady();
  });
  api.onFloatSide((d) => applySide(d));
  if (api.onFloatTheme) api.onFloatTheme((d) => applyFloatTheme(d));
  api.onAiEvent(handleAiEvent);

  if (api.floatGetMessages) {
    api.floatGetMessages().then((r) => {
      if (r && r.ok) { state.messages = r.messages || []; updateMsgDot(r.unread || 0); renderMessages(); }
    }).catch(() => {});
  }
  switchTabUI('messages', false);
  updateChatButtons();

  // 0.4.5-beta.2：气泡自带关闭/拖动兜底，图标被其他窗口遮住时也能收起、挪动对话框
  $('floatCloseBtn')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    try { api.floatClosePanel?.(); } catch { /* ignore */ }
  });
  (function initPanelDrag() {
    const head = document.querySelector('.bubble-head');
    if (!head) return;
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      try { api.floatDragEnd?.(); } catch { /* ignore */ }
    };
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('button,input,textarea,select,a')) return;
      dragging = true;
      moved = false;
      startX = e.screenX;
      startY = e.screenY;
      try { head.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      try { api.floatDragStart?.(); } catch { /* ignore */ }
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      if (Math.abs(e.screenX - startX) + Math.abs(e.screenY - startY) > 4) moved = true;
      if (moved) { try { api.floatDragMove?.(); } catch { /* ignore */ } }
    });
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);
    window.addEventListener('blur', endDrag);
  })();
})();
