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

// 実行中の表示: 経過の秒数と、いまの段階（最後に届いたイベントで決める）。
// 思考の要約（REASONING_MESSAGE_CONTENT）は薄い字の欄に流し、終わったら畳む。
// 本文とツールは、届いた順に並べる（本文の欄は、本文が始まったときに作る）。
const TOOL_PREFIX = 'mcp__tools__';
const shortTool = (name) => String(name ?? '?').replace(TOOL_PREFIX, '');

$('form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const prompt = $('prompt').value.trim();
  if (!prompt) return;
  $('prompt').value = '';
  $('send').disabled = true;
  line('user', `> ${prompt}`);
  messages.push({ id: crypto.randomUUID(), role: 'user', content: prompt });

  const agent = new HttpAgent({ url: '/api/agent' });
  const started = performance.now();
  let firstEvent, firstText, text = '';
  const ms = () => Math.round(performance.now() - started);

  // 実行中の表示（いちばん下に置き続ける）
  const status = document.createElement('div');
  status.className = 'status';
  let phase = '送っています';
  const tick = () => { status.textContent = `⏳ ${phase}… ${Math.floor(ms() / 1000)}秒`; $('log').append(status); };
  tick();
  const timer = setInterval(tick, 1000);
  const setPhase = (p) => { phase = p; tick(); };

  let out;            // いまの本文の欄
  let thinking;       // いまの思考の欄
  const thinkings = [];
  const toolEls = new Map(); // toolCallId → { el, name, args }

  agent.run({ threadId, runId: crypto.randomUUID(), messages, tools: [], context: [], state: {}, forwardedProps: {} }).subscribe({
    next: (e) => {
      firstEvent ??= ms();
      switch (e.type) {
        case 'RUN_STARTED': setPhase('準備しています'); break;
        case 'REASONING_START':
        case 'REASONING_MESSAGE_START': {
          setPhase('考えています');
          if (!thinking) {
            const d = document.createElement('details');
            d.className = 'reasoning'; d.open = true;
            const sm = document.createElement('summary'); sm.textContent = '考えたこと';
            const body = document.createElement('div');
            d.append(sm, body);
            $('log').append(d);
            thinking = body; thinkings.push(d);
          }
          break;
        }
        case 'REASONING_MESSAGE_CONTENT': setPhase('考えています'); if (thinking) thinking.textContent += e.delta ?? ''; break;
        case 'REASONING_END': thinking = undefined; break;
        case 'TEXT_MESSAGE_START': out = line('assistant', ''); thinking = undefined; break;
        case 'TEXT_MESSAGE_CONTENT':
          firstText ??= ms();
          setPhase('書いています');
          if (!out) out = line('assistant', '');
          out.textContent += e.delta ?? '';
          text += e.delta ?? '';
          break;
        case 'TEXT_MESSAGE_END': out = undefined; break;
        case 'TOOL_CALL_START': {
          const name = shortTool(e.toolCallName);
          setPhase(`ツールを使っています（${name}）`);
          thinking = undefined;
          toolEls.set(e.toolCallId, { el: line('tool', `🔧 ${name}`), name, args: '' });
          break;
        }
        case 'TOOL_CALL_ARGS': {
          const t = toolEls.get(e.toolCallId);
          if (t) { t.args += e.delta ?? ''; const a = t.args.length > 80 ? `${t.args.slice(0, 80)}…` : t.args; t.el.textContent = `🔧 ${t.name} ${a}`; }
          break;
        }
        case 'TOOL_CALL_RESULT': {
          const t = toolEls.get(e.toolCallId);
          line('tool', `   ↳ ${t?.name ?? ''} の結果 ${String(e.content ?? '').length} 文字`);
          setPhase('考えています');
          break;
        }
        case 'RUN_ERROR': line('error', `エラー: ${e.message}`); break;
        case 'CUSTOM': if (e.name === 'gekko.connect_required') showConnectRequired(e.value ?? {}); break;
        default: break;
      }
      $('log').append(status);
    },
    error: (e) => { line('error', `エラー: ${e?.message ?? e}`); done(); },
    complete: () => { messages.push({ id: crypto.randomUUID(), role: 'assistant', content: text }); done(); },
  });
  function done() {
    clearInterval(timer);
    status.remove();
    for (const d of thinkings) d.open = false;
    line('timing', `最初のイベント ${firstEvent ?? '-'} ms / 最初のテキスト ${firstText ?? '-'} ms / 全体 ${ms()} ms`);
    $('send').disabled = false;
  }
});

start();
