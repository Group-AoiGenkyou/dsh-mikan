import test from 'node:test';
import assert from 'node:assert/strict';
import { agentEscape, agentMaskSecrets, agentMarkdown, createAgentRender } from '../desktop/renderer/agent-render.js';

test('agent-render：Markdown 渲染转义 HTML、代码块、粗体与列表', () => {
  const html = agentMarkdown('**你好** <script>alert(1)</script>\n\n- 第一项\n- 第二项\n\n```js\nconst x = 1 < 2;\n```');
  assert.match(html, /<strong>你好<\/strong>/);
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<ul><li>第一项<\/li><li>第二项<\/li><\/ul>/);
  assert.match(html, /<pre class="agent-code"><code>const x = 1 &lt; 2;/);
  assert.equal(agentEscape('a"b'), 'a&quot;b');
});

test('agent-render：工具参数里的敏感字段被遮罩且不修改原对象', () => {
  const raw = { apiKey: 'secret1', nested: { token: 'secret2', keep: 'ok' }, list: [{ password: 'p' }] };
  const masked = agentMaskSecrets(raw);
  assert.deepEqual(masked, { apiKey: '***', nested: { token: '***', keep: 'ok' }, list: [{ password: '***' }] });
  assert.equal(raw.apiKey, 'secret1');
  assert.equal(raw.nested.token, 'secret2');
});

test('agent-render：工具卡根据结果状态显示并保留确认卡按钮回调', () => {
  const calls = [];
  const el = (tag, cls, text) => {
    const node = { tag, className: cls || '', textContent: text === undefined ? '' : String(text), children: [], style: {}, appendChild(c) { this.children.push(c); return c; }, addEventListener(ev, fn) { this['on' + ev] = fn; } };
    return node;
  };
  globalThis.document = { createElement: (tag) => el(tag) };
  try {
    const agent = { pendingConfirms: new Map(), streaming: false };
    const render = createAgentRender({ el, getAgent: () => agent, getToolLabels: () => ({ search: '搜索动画' }), onRespondConfirm: (id, allow) => calls.push([id, allow]) });
    assert.deepEqual(render.agentToolStatus({ id: 't1', name: 'search' }, { meta: { ok: true } }), ['完成', 'ok']);
    assert.deepEqual(render.agentToolStatus({ id: 't1', name: 'search' }, null), ['等待结果', 'pending']);
    agent.pendingConfirms.set('p1', { toolCallId: 't1' });
    assert.deepEqual(render.agentToolStatus({ id: 't1', name: 'search' }, null), ['等待确认', 'warn']);
    const card = render.agentToolCard({ id: 't1', name: 'search', arguments: '{"q":"番","apiKey":"hide"}' }, { meta: { ok: true, preview: '结果' } });
    assert.equal(card.className, 'agent-toolcard');
    const confirm = render.agentConfirmCard({ id: 'p1', name: 'search', args: { q: 'x' } });
    const btnrow = confirm.children[confirm.children.length - 1];
    btnrow.children[0].onclick();
    btnrow.children[1].onclick();
    assert.deepEqual(calls, [['p1', true], ['p1', false]]);
  } finally { delete globalThis.document; }
});
