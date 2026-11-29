// 最小の画面。@ag-ui/client の HttpAgent で、同じオリジンの /api/agent（BFF）を呼ぶ。
// トークンはブラウザに来ない。Cookie（HttpOnly）のセッションで BFF が認証する。
import { HttpAgent } from '@ag-ui/client';

const $ = (id) => document.getElementById(id);
let threadId = crypto.randomUUID();
let messages = [];

function line(cls, text) {
  const el = document.createElement('div');
  el.className = cls;
  el.textContent = text;
  $('log').append(el);
  return el;
}

async function start() {
  const r = await fetch('/api/me');
  if (r.status === 401) { $('signin').hidden = false; return; }
  const me = await r.json();
  $('who').innerHTML = '';
  $('who').append(`${me.username} `);
  const form = document.createElement('form');
  form.method = 'post'; form.action = '/logout';
  const b = document.createElement('button'); b.textContent = 'ログアウト'; form.append(b);
  $('who').append(form);
  $('app').hidden = false;
  showThread();
  refreshConnections();
  // 同意のタブから戻ってきたら、状態を取り直す
  window.addEventListener('focus', refreshConnections);
  $('refresh').addEventListener('click', refreshConnections);
}

// つなぎ先の状態（エージェントが CUSTOM イベント gekko.connection で送る）を、つなぎ先ごとの行に表示する
function showConnection(v) {
  const id = `conn-${v.provider}`;
  let el = document.getElementById(id);
  if (!el) { el = document.createElement('div'); el.id = id; $('connection').append(el); }
  el.textContent = '';
  const name = v.provider === 'aws' ? 'AWS' : 'GitHub';
  const labels = v.provider === 'aws'
    ? { connected: `使用中（${v.access ?? ''}。運営者が許可）`, error: '使えません' }
    : { connected: `接続済み（${v.login}）`, not_connected: '未接続', rejected: `使えません（${v.login ?? ''}）`, error: '確認できませんでした' };
  el.append(`${name}: ${labels[v.status] ?? v.status}`);
  if (v.reasons?.length) el.append(` — ${v.reasons.join('、')}`);
  if (typeof v.authorizationUrl === 'string' && v.authorizationUrl.startsWith('https://')) {
    const link = document.createElement('a');
    link.href = v.authorizationUrl; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = v.status === 'rejected' ? '別のアカウントでつなぎ直す' : `${name} に接続`;
    el.append(' ', link);
  }
}

// 接続の状態を、メッセージを送らずに取り直す（ページを開いたとき、タブに戻ったとき、「更新」を押したとき）
let refreshing = false;
async function refreshConnections() {
  if (refreshing) return;
  refreshing = true;
  $('connection').textContent = '確認中…';
  try {
    const r = await fetch('/api/connections');
    $('connection').textContent = '';
    if (r.ok) { for (const v of (await r.json()).connections) showConnection(v); }
    else $('connection').textContent = `つなぎ先の状態を確認できませんでした（${r.status}）`;
  } finally { refreshing = false; }
}

function showThread() { $('thread').textContent = `thread ${threadId.slice(0, 8)}`; }

$('new').addEventListener('click', () => { threadId = crypto.randomUUID(); messages = []; $('log').textContent = ''; showThread(); });

$('form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const prompt = $('prompt').value.trim();
  if (!prompt) return;
  $('prompt').value = '';
  $('send').disabled = true;
  line('user', `> ${prompt}`);
  const out = line('assistant', '');
  messages.push({ id: crypto.randomUUID(), role: 'user', content: prompt });

  const agent = new HttpAgent({ url: '/api/agent' });
  const started = performance.now();
  let firstEvent, firstText, text = '';
  const ms = () => Math.round(performance.now() - started);
  agent.run({ threadId, runId: crypto.randomUUID(), messages, tools: [], context: [], state: {}, forwardedProps: {} }).subscribe({
    next: (e) => {
      firstEvent ??= ms();
      if (e.type === 'TEXT_MESSAGE_CONTENT') { firstText ??= ms(); text += e.delta; out.textContent = text; }
      if (e.type === 'TOOL_CALL_START') line('tool', `🔧 ${e.toolCallName}`);
      if (e.type === 'TOOL_CALL_RESULT') line('tool', `   ↳ 結果 ${String(e.content ?? '').length} 文字`);
      if (e.type === 'RUN_ERROR') line('error', `エラー: ${e.message}`);
      if (e.type === 'CUSTOM' && e.name === 'gekko.connection') showConnection(e.value ?? {});
    },
    error: (e) => { line('error', `エラー: ${e?.message ?? e}`); done(); },
    complete: () => { messages.push({ id: crypto.randomUUID(), role: 'assistant', content: text }); done(); },
  });
  function done() {
    line('timing', `最初のイベント ${firstEvent ?? '-'} ms / 最初のテキスト ${firstText ?? '-'} ms / 全体 ${ms()} ms`);
    $('send').disabled = false;
  }
});

start();
