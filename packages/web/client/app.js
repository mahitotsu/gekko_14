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
}

// つなぎ先への同意が要るとき（エージェントが CUSTOM イベント gekko.connect_required で送る）、同意のリンクを出す。
// つなぎ先の中継が URL モードのエリシテーションで求めたもので、URL はモデルには渡っていない。
// 同意のあと、もう一度頼めば使える。
function showConnectRequired(v) {
  if (typeof v.url !== 'string' || !v.url.startsWith('https://')) return;
  const el = document.createElement('div');
  el.className = 'connect';
  el.append(`${v.message ?? 'つなぎ先への接続が必要です'} `);
  const link = document.createElement('a');
  link.href = v.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
  link.textContent = '接続する';
  el.append(link);
  $('log').append(el);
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
      if (e.type === 'CUSTOM' && e.name === 'gekko.connect_required') showConnectRequired(e.value ?? {});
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
