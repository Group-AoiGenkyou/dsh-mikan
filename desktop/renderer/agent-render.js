/**
 * 0.4.5-beta.1：从 renderer/app.js 拆出的 Agent 消息渲染（Markdown / 工具调用卡 / 写操作确认卡）。
 * 纯渲染函数 + 需要壳子上下文的卡片构造函数；不直接读 Electron API。
 */

export function agentEscape(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function agentMaskSecrets(value, depth = 0) {
  if (depth > 8) return value;
  if (Array.isArray(value)) return value.map((v) => agentMaskSecrets(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /password|passwd|secret|token|api[-_]?key|authorization/i.test(k) ? '***' : agentMaskSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function agentInlineMd(escaped) {
  const ph = [];
  const stash = (html) => { ph.push(html); return '\u0001' + (ph.length - 1) + '\u0001'; };
  let s = String(escaped || '').replace(/`([^`\n]+)`/g, (m, c) => stash('<code>' + c + '</code>'));
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, t, u) => stash('<a href="' + u + '" data-href="' + u + '">' + t + '</a>'));
  s = s.replace(/\u0001(\d+)\u0001/g, (m, i) => ph[Number(i)] || '');
  return s;
}

export function agentMarkdown(raw) {
  const blocks = [];
  const rest = String(raw || '').replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (m, lang, code) => {
    blocks.push({ lang: lang || '', code });
    return '\n@@AGENTCODE' + (blocks.length - 1) + '@@\n';
  });
  const lines = agentEscape(rest).split(/\r?\n/);
  const out = [];
  let list = null;
  let para = [];
  const flushPara = () => {
    if (para.length) { out.push('<p>' + para.map(agentInlineMd).join('<br>') + '</p>'); para = []; }
  };
  const flushList = () => {
    if (list) { out.push('<' + list.tag + '>' + list.items.map((it) => '<li>' + agentInlineMd(it) + '</li>').join('') + '</' + list.tag + '>'); list = null; }
  };
  for (const line of lines) {
    const cm = line.match(/^@@AGENTCODE(\d+)@@$/);
    if (cm) {
      flushPara(); flushList();
      const b = blocks[Number(cm[1])];
      out.push('<pre class="agent-code"><code>' + agentEscape(b ? b.code : '') + '</code></pre>');
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    let m = line.match(/^(#{1,4})\s+(.*)$/);
    if (m) {
      flushPara(); flushList();
      const lv = Math.min(4, m[1].length + 2);
      out.push('<h' + lv + ' class="agent-h">' + agentInlineMd(m[2]) + '</h' + lv + '>');
      continue;
    }
    m = line.match(/^\s*[-*]\s+(.*)$/);
    if (m) {
      flushPara();
      if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; }
      list.items.push(m[1]); continue;
    }
    m = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (m) {
      flushPara();
      if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; }
      list.items.push(m[1]); continue;
    }
    if (list) { list.items[list.items.length - 1] += ' ' + line.trim(); continue; }
    para.push(line);
  }
  flushPara(); flushList();
  return out.join('');
}

/** 构造依赖当前对话状态与 DOM 辅助函数的卡片渲染器。 */
export function createAgentRender({ el, getAgent, getToolLabels, onRespondConfirm }) {
  function agentToolStatus(tc, resultMsg) {
    if (resultMsg && resultMsg.meta) {
      if (resultMsg.meta.denied) return ['已拒绝', 'denied'];
      if (resultMsg.meta.ok) return ['完成', 'ok'];
      return ['失败', 'fail'];
    }
    const agent = getAgent();
    for (const p of agent.pendingConfirms.values()) if (p.toolCallId === tc.id) return ['等待确认', 'warn'];
    return agent.streaming ? ['执行中…', 'pending'] : ['等待结果', 'pending'];
  }

  function agentToolCard(tc, resultMsg) {
    const [statusText, statusCls] = agentToolStatus(tc, resultMsg);
    const labels = getToolLabels();
    const label = labels[tc.name] || tc.name;
    let parsed = null;
    try { parsed = JSON.parse(tc.arguments || '{}'); } catch { /* raw */ }
    const argLine = JSON.stringify(agentMaskSecrets(parsed === null ? tc.arguments : parsed));
    const card = el('div', 'agent-toolcard');
    const det = document.createElement('details');
    det.className = 'agent-tool-details';
    const sum = document.createElement('summary');
    sum.className = 'agent-tool-summary';
    sum.innerHTML = '<span class="agent-tool-ico">🔧</span>'
      + '<span class="agent-tool-name">' + agentEscape(label) + '</span>'
      + '<span class="agent-tool-arg">' + agentEscape(argLine.length > 90 ? argLine.slice(0, 90) + '…' : argLine) + '</span>'
      + '<span class="agent-tool-status ' + statusCls + '">' + agentEscape(statusText) + '</span>';
    det.appendChild(sum);
    const body = el('div', 'agent-tool-body');
    body.appendChild(el('div', 'agent-tool-sub', '工具：' + tc.name + ' · 调用参数'));
    const pre1 = el('pre', 'agent-tool-pre');
    pre1.textContent = JSON.stringify(agentMaskSecrets(parsed === null ? { raw: tc.arguments } : parsed), null, 2);
    body.appendChild(pre1);
    if (resultMsg && resultMsg.meta && resultMsg.meta.preview) {
      body.appendChild(el('div', 'agent-tool-sub', '执行结果'));
      const pre2 = el('pre', 'agent-tool-pre');
      pre2.textContent = resultMsg.meta.preview;
      body.appendChild(pre2);
    }
    det.appendChild(body);
    card.appendChild(det);
    return card;
  }

  function agentAssistantRow(msg, toolResults) {
    const row = el('div', 'agent-msg assistant');
    row.appendChild(el('div', 'agent-avatar', '✦'));
    const body = el('div', 'agent-body');
    if (msg.error) {
      const errBox = el('div', 'agent-error', '请求失败：' + msg.error);
      body.appendChild(errBox);
    } else {
      if (msg.reasoning) {
        const det = document.createElement('details');
        det.className = 'agent-reasoning';
        det.appendChild(el('summary', 'agent-reasoning-sum', '已深度思考'));
        const rt = el('div', 'agent-reasoning-text', msg.reasoning);
        rt.style.whiteSpace = 'pre-wrap';
        det.appendChild(rt);
        body.appendChild(det);
      }
      if (msg.content) {
        const md = el('div', 'agent-md');
        md.innerHTML = agentMarkdown(msg.content);
        body.appendChild(md);
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) body.appendChild(agentToolCard(tc, toolResults.get(tc.id)));
      }
    }
    row.appendChild(body);
    return row;
  }

  function agentConfirmCard(p) {
    const labels = getToolLabels();
    const card = el('div', 'agent-confirm');
    card.appendChild(el('div', 'agent-confirm-title', '需要你确认：' + (labels[p.name] || p.name) + '（' + p.name + '）'));
    card.appendChild(el('div', 'agent-confirm-desc', 'Agent 请求执行写操作。只有你点「允许执行」后才会真正改动数据；点「拒绝」不会改变任何东西。'));
    const pre = document.createElement('pre');
    pre.className = 'agent-confirm-args';
    pre.textContent = JSON.stringify(agentMaskSecrets(p.args || {}), null, 2);
    card.appendChild(pre);
    const row = el('div', 'agent-confirm-btnrow');
    const allow = el('button', 'btn primary small', '允许执行');
    allow.type = 'button';
    allow.addEventListener('click', () => onRespondConfirm(p.id, true));
    const deny = el('button', 'btn small', '拒绝');
    deny.type = 'button';
    deny.addEventListener('click', () => onRespondConfirm(p.id, false));
    row.appendChild(allow); row.appendChild(deny);
    card.appendChild(row);
    return card;
  }

  return { agentToolStatus, agentToolCard, agentAssistantRow, agentConfirmCard };
}
