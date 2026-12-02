// デモの画面。@ag-ui/client の HttpAgent で、同じオリジンの /api/agent（BFF）を呼ぶ。
// トークンはブラウザに来ない。Cookie（HttpOnly）のセッションで BFF が認証する。
//
// 左に操作パネル、中央に対話、右に計器（構成図・この実行・イベント）を出す。計器に出すものは、すべて AG-UI のイベントから作る。
// - アダプター（@ag-ui/claude-agent-sdk）が送るもの: 本文、思考、ツールの呼び出しと結果、CUSTOM system:*（モデル、API への要求、
//   思考のトークン数）、RUN_FINISHED の result（トークンの使用量、ターン数など）
// - エージェント（packages/agent/src/server.ts）が足すもの: CUSTOM gekko.run_info（セッション、準備の時間、トレース ID）、
//   gekko.mcp（ツール用 Gateway への要求1件ごと）、gekko.connect_required（つなぎ先への同意）
//
// 表示の演出:
// - 本文と思考は、タイプライターのように1文字ずつ出す（Typer）。届いた量が多いほど速く打つ。前の欄を打ち終えてから次の欄を打つ。
// - 思考とツールのカードは、開いた状態で出し、次のカードか本文が始まり、打ち終えて少し経ってから畳む。利用者が開閉したカードは触らない。
import { HttpAgent } from '@ag-ui/client';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...children) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children) if (c != null) e.append(c);
  return e;
};
const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let threadId = crypto.randomUUID();
let messages = [];
let running = false;

// ---- つなぎ先と認証のしかた（ノートの24節） ----------------------------------------------------
const TARGETS = {
  status: { p: '2lo', badge: '2LO', title: '稼働状況', how: 'client_credentials。Identity が取ったアプリのトークン（status-reader）で呼ぶ。利用者の身元は Gateway で切れる。' },
  activity: { p: 'obo', badge: 'OBO', title: 'アクティビティ', how: 'トークン交換（aud = activity）。上流は利用者の sub だけで本人の分に絞る。' },
  aws: { p: 'iam', badge: 'OBO→IAM', title: 'AWS MCP', how: 'トークン交換のあと、中継が AssumeRoleWithWebIdentity で読み取り専用のロールに変え、SigV4 で呼ぶ。' },
  github: { p: '3lo', badge: '3LO', title: 'GitHub MCP', how: '下のボタンで、利用者が GitHub に同意する（BFF が同意を始めて完了する）。トークンは Identity が保管し、中継が GitHub のアカウントを照合してから使う。' },
  search: { p: 'gw', badge: 'SEARCH', title: 'ツールの検索', how: 'ツール用 Gateway の中のセマンティック検索。つなぎ先には出ない。' },
};
const TOOL_PREFIX = 'mcp__tools__';
// mcp__tools__aws___aws___list_regions → { target: 'aws', tool: 'list_regions', rpc: 'aws___aws___list_regions' }
function parseTool(name) {
  const rpc = String(name ?? '').replace(TOOL_PREFIX, '');
  if (rpc === 'x_amz_bedrock_agentcore_search') return { target: 'search', tool: 'search', rpc };
  const [target, ...rest] = rpc.split('___');
  const tool = rest.join('___').replace(new RegExp(`^${target}___`), '');
  return { target: TARGETS[target] ? target : undefined, tool: tool || rpc, rpc };
}

const EXAMPLES = [
  { t: 'status', prompt: 'このサイトの直近1時間の稼働状況を教えて。気になる点があれば理由も。' },
  { t: 'activity', prompt: '私のこのサイトでの直近24時間の操作をまとめて。' },
  { t: 'aws', prompt: 'ap-northeast-1 の Lambda 関数を一覧して、ランタイムごとに数えて。' },
  { t: 'github', prompt: 'GitHub の私のアカウントの情報と、最近更新したリポジトリを教えて。' },
];

// ---- 構成図（左から右へ流れる横長の図） ------------------------------------------------------------
const NODES = {
  browser: { x: 4, y: 26, w: 88, h: 42, t: 'ブラウザ', s: 'Cookie だけ' },
  bff: { x: 108, y: 26, w: 104, h: 42, t: 'Web アプリ', s: 'BFF / Web Functions' },
  agentgw: { x: 228, y: 26, w: 112, h: 42, t: 'エージェント用 GW', s: 'JWT を確かめて通す' },
  runtime: { x: 356, y: 26, w: 122, h: 42, t: 'Runtime', s: 'Claude Agent SDK' },
  anthropic: { x: 494, y: 26, w: 68, h: 42, t: 'Claude', s: 'Anthropic API' },
  cognito: { x: 4, y: 104, w: 88, h: 38, t: 'Cognito', s: 'ログイン・JWT' },
  b5: { x: 108, y: 104, w: 104, h: 38, t: '交換の取り次ぎ', s: 'Identity → Cognito' },
  identity: { x: 228, y: 104, w: 112, h: 38, t: 'Identity', s: 'トークンの保管・交換' },
  toolsgw: { x: 356, y: 104, w: 122, h: 38, t: 'ツール用 GW', s: 'MCP・定義・検査・検索' },
  status: { x: 196, y: 196, w: 86, h: 42, t: 'status', s: '2LO', p: '2lo' },
  activity: { x: 288, y: 196, w: 86, h: 42, t: 'activity', s: 'OBO', p: 'obo' },
  aws: { x: 380, y: 196, w: 86, h: 42, t: 'aws', s: 'OBO→IAM', p: 'iam' },
  github: { x: 472, y: 196, w: 90, h: 42, t: 'github', s: '3LO', p: '3lo' },
  sts: { x: 288, y: 270, w: 86, h: 34, t: 'STS', s: '一時認証情報' },
  awsmcp: { x: 380, y: 270, w: 86, h: 34, t: 'AWS MCP', s: 'Server（SigV4）' },
  ghapi: { x: 472, y: 270, w: 90, h: 34, t: 'GitHub', s: 'MCP / API' },
};
const EDGES = [
  ['browser', 'bff'], ['bff', 'agentgw'], ['agentgw', 'runtime'], ['runtime', 'anthropic'], ['bff', 'cognito'],
  ['runtime', 'toolsgw'], ['runtime', 'identity'], ['identity', 'toolsgw'],
  ['toolsgw', 'status'], ['toolsgw', 'activity'], ['toolsgw', 'aws'], ['toolsgw', 'github'],
  ['b5', 'cognito'], ['identity', 'b5'], ['aws', 'sts'], ['aws', 'awsmcp'], ['github', 'ghapi'],
];
// 線のラベル（箱の上の行に置く）
const EDGE_LABELS = [
  { x: 100, y: 11, t: 'SSE' }, { x: 220, y: 11, t: 'JWT' }, { x: 348, y: 11, t: 'AG-UI' }, { x: 486, y: 11, t: 'OAuth' },
  { x: 424, y: 90, t: 'MCP', a: 'start' }, { x: 192, y: 183, t: 'TARGETS // つなぎ先', a: 'start' },
  { x: 108, y: 90, t: 'TOKEN EXCHANGE', a: 'start' }, { x: 190, y: 290, t: 'UPSTREAM // 上流', a: 'start' },
];
const SVGNS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
const center = (n) => ({ x: n.x + n.w / 2, y: n.y + n.h / 2 });
function edgePath(a, b) {
  const A = NODES[a], B = NODES[b];
  const ca = center(A), cb = center(B);
  if (Math.abs(ca.y - cb.y) < 5) { // 横に並ぶ
    const [l, r] = ca.x < cb.x ? [A, B] : [B, A];
    return `M${l.x + l.w},${center(l).y} L${r.x},${center(r).y}`;
  }
  const [u, d] = ca.y < cb.y ? [A, B] : [B, A];
  const x1 = center(u).x, y1 = u.y + u.h, x2 = center(d).x, y2 = d.y;
  if (Math.abs(x1 - x2) < 5) return `M${x1},${y1} L${x2},${y2}`;
  const my = (y1 + y2) / 2;
  return `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
}
function drawDiagram() {
  const root = svg('svg', { viewBox: '0 0 566 308', role: 'img', 'aria-label': '構成図。ブラウザから Web アプリ、エージェント用 Gateway、Runtime、Claude へ。Runtime からツール用 Gateway を通って4つのつなぎ先へ。その先に STS、AWS MCP Server、GitHub。トークンの交換は、Identity から取り次ぎの Lambda を通って Cognito へ。' });
  root.append(svg('rect', { class: 'zone', x: 190, y: 187, width: 374, height: 55 }));
  for (const l of EDGE_LABELS) { const t = svg('text', { class: 'elabel', x: l.x, y: l.y, 'text-anchor': l.a ?? 'middle' }); t.textContent = l.t; root.append(t); }
  for (const [a, b] of EDGES) root.append(svg('path', { class: 'edge', d: edgePath(a, b), 'data-edge': `${a}-${b}` }));
  for (const [id, n] of Object.entries(NODES)) {
    const g = svg('g', { class: 'node', 'data-node': id, ...(n.p ? { 'data-p': n.p } : {}) });
    g.append(svg('rect', { x: n.x, y: n.y, width: n.w, height: n.h, rx: 2 }));
    const t = svg('text', { x: n.x + n.w / 2, y: n.y + n.h / 2 - 2, 'text-anchor': 'middle' }); t.textContent = n.t;
    const s = svg('text', { class: 's', x: n.x + n.w / 2, y: n.y + n.h / 2 + 11, 'text-anchor': 'middle' }); s.textContent = n.s;
    g.append(t, s);
    root.append(g);
  }
  root.append(svg('g', { class: 'tokens' })); // トークンの札は、いちばん上に重ねる
  $('diagram').replaceChildren(root);
}
const nodeEl = (id) => document.querySelector(`#diagram [data-node="${id}"]`);
const edgeEl = (a, b) => document.querySelector(`#diagram [data-edge="${a}-${b}"]`) ?? document.querySelector(`#diagram [data-edge="${b}-${a}"]`);
function setOn(ids, on) { for (const id of ids) nodeEl(id)?.classList.toggle('on', on); }
// 線を光らせ、光の粒（パケット）を流す
function setEdge(a, b, on) {
  const e = edgeEl(a, b);
  if (!e) return;
  e.classList.toggle('on', on);
  const key = e.dataset.edge;
  const old = document.querySelector(`#diagram .packet[data-for="${key}"]`);
  if (!on) { old?.remove(); return; }
  if (old || REDUCED) return;
  const c = svg('circle', { class: 'packet', r: 2.4, 'data-for': key });
  c.append(svg('animateMotion', { dur: '1.1s', repeatCount: 'indefinite', path: e.getAttribute('d') }));
  e.after(c);
}
function pulse(id) { const n = nodeEl(id); if (!n) return; n.classList.remove('pulse'); void n.getBBox(); n.classList.add('pulse'); }
function clearDiagram() {
  document.querySelectorAll('#diagram .on').forEach((e) => e.classList.remove('on'));
  document.querySelectorAll('#diagram .packet').forEach((e) => e.remove());
}

// ---- トークンの流れ（設計にもとづく表示） --------------------------------------------------------
// 実際のトークンは画面に来ない。イベント（実行の始まり、ツールの呼び出し、つなぎ先）から、構成（ノートの24節）で決まる流れを描く。
// 中身は、アクティビティ（私の操作の記録）のレポートで確かめる。
const TOKEN_KINDS = {
  user: { chip: 'AT', c: 'var(--accent)', type: '利用者のアクセストークン（web-bff）', issuer: 'Cognito', by: 'BFF（ログインのとき）' },
  wat: { chip: 'WAT', c: 'var(--p-gw)', type: 'workload access token', issuer: 'Identity', by: 'Runtime', note: '新しいセッションのとき' },
  setup: { chip: 'KEY', c: 'var(--amber)', type: 'setup-token（claude.ai）', issuer: '利用者が登録・Identity が保管', by: 'Runtime', note: '新しいセッションのとき' },
  m2m: { chip: 'M2M', c: 'var(--p-2lo)', type: 'M2M のトークン（status-reader、利用者なし）', issuer: 'Cognito', by: 'Identity ← ツール用 GW（client_credentials。取り次ぎは通らない）', note: 'キャッシュがあれば省略' },
  xact: { chip: 'OBO', c: 'var(--p-obo)', type: '交換後のトークン（aud = activity、act = agent-actor）', issuer: 'Cognito', by: 'Identity ← ツール用 GW（トークン交換。取り次ぎの Lambda が Cognito へ渡す）' },
  xaws: { chip: 'OBO', c: 'var(--p-iam)', type: '交換後のトークン（aud = aws-role、act = agent-actor）', issuer: 'Cognito', by: 'Identity ← ツール用 GW（トークン交換。取り次ぎの Lambda が Cognito へ渡す）' },
  sts: { chip: 'STS', c: 'var(--p-iam)', type: '一時認証情報（ロールセッション、sourceIdentity = sub）', issuer: 'STS', by: 'aws の中継', note: 'キャッシュがあれば省略' },
  xgh: { chip: 'OBO', c: 'var(--p-3lo)', type: '交換後のトークン（aud = github-connector、act = agent-actor）', issuer: 'Cognito', by: 'Identity ← ツール用 GW（トークン交換。取り次ぎの Lambda が Cognito へ渡す）' },
  gh: { chip: 'GH', c: 'var(--p-3lo)', type: 'GitHub のトークン（利用者が同意）', issuer: 'GitHub（同意のとき）・Identity が保管', by: 'github の中継', note: '照合済みならキャッシュ' },
  consent: { chip: 'URL', c: 'var(--amber)', type: '同意の URL（トークンではない）', issuer: 'Identity', by: 'BFF（左のパネルの「接続」）', note: '利用者のトークン（web-bff）で始め、同じトークンで完了する' },
  ghStore: { chip: 'GH', c: 'var(--p-3lo)', type: 'GitHub のトークン（同意で発行）', issuer: 'GitHub', by: 'Identity（BFF が同意を完了）', note: '中継と共有の保管庫に入る' },
};
const LABEL = { browser: 'ブラウザ', bff: 'BFF', agentgw: 'エージェント用 GW', runtime: 'Runtime', anthropic: 'Claude', b5: '交換の取り次ぎ', cognito: 'Cognito',
  identity: 'Identity', toolsgw: 'ツール用 GW', status: 'status', activity: 'activity', aws: 'aws の中継', github: 'github の中継', sts: 'STS', awsmcp: 'AWS MCP Server', ghapi: 'GitHub' };
// 種類ごとの道（発行元 → … → 使う先）と、持ち主
const FLOWS = {
  user: { path: ['cognito', 'bff', 'agentgw', 'runtime'], owner: 'user' },
  userTools: { kind: 'user', path: ['runtime', 'toolsgw'], owner: 'user' },
  wat: { path: ['identity', 'runtime'], owner: 'user' },
  setup: { path: ['identity', 'runtime', 'anthropic'], owner: 'user' },
  m2m: { path: ['cognito', 'identity', 'toolsgw', 'status'], owner: 'アプリ（status-reader）' }, // 2LO は取り次ぎを通らない（Identity が secret を預かる）
  xact: { path: ['cognito', 'b5', 'identity', 'toolsgw', 'activity'], owner: 'user' },
  xaws: { path: ['cognito', 'b5', 'identity', 'toolsgw', 'aws', 'sts'], owner: 'user' },
  sts: { path: ['sts', 'aws', 'awsmcp'], owner: 'user（sourceIdentity）' },
  xgh: { path: ['cognito', 'b5', 'identity', 'toolsgw', 'github'], owner: 'user' },
  gh: { path: ['identity', 'github', 'ghapi'], owner: 'user（GitHub のアカウント）' },
  consent: { path: ['bff', 'identity', 'bff', 'browser'], owner: 'user' },
  ghStore: { path: ['ghapi', 'identity'], owner: 'user（GitHub のアカウント）' },
};
const TARGET_FLOWS = { status: ['m2m'], activity: ['xact'], aws: ['xaws', 'sts'], github: ['xgh', 'gh'] };
let userName = '利用者';
let ledger = new Map(); // flow → { row, count }
let flight = Promise.resolve();
let pending = 0;

// 2点のあいだを、進む向きの右手へ少しふくらませた曲線でつなぐ（箱の上をまっすぐ横切らないように）
function lanePath(ids) {
  let d = '';
  ids.forEach((id, i) => {
    const c = center(NODES[id]);
    if (i === 0) { d = `M${c.x},${c.y}`; return; }
    const p = center(NODES[ids[i - 1]]);
    const dx = c.x - p.x, dy = c.y - p.y, len = Math.hypot(dx, dy) || 1;
    const k = Math.min(48, len * 0.22);
    d += ` Q${(p.x + c.x) / 2 + (dy / len) * k},${(p.y + c.y) / 2 - (dx / len) * k} ${c.x},${c.y}`;
  });
  return d;
}
function fly(kind, path) {
  const K = TOKEN_KINDS[kind];
  const layer = document.querySelector('#diagram .tokens');
  if (!layer) return Promise.resolve();
  const lane = svg('path', { class: 'lane', d: lanePath(path), style: `stroke:${K.c}` });
  const chip = svg('g', { class: 'chip' });
  const w = K.chip.length * 7.4 + 12;
  chip.append(svg('rect', { x: -w / 2, y: -8, width: w, height: 16, rx: 2, style: `stroke:${K.c}` }));
  const t = svg('text', { x: 0, y: 3.8, 'text-anchor': 'middle', style: `fill:${K.c}` }); t.textContent = K.chip;
  chip.append(t);
  layer.append(lane, chip);
  const total = lane.getTotalLength();
  const p0 = lane.getPointAtLength(0);
  chip.setAttribute('transform', `translate(${p0.x},${p0.y})`); // 最初のフレームの前に、原点に出ないように
  const dur = 420 * (path.length - 1);
  return new Promise((resolve) => {
    const t0 = performance.now();
    const step = (now) => {
      const f = Math.min(1, (now - t0) / dur);
      const e = f < .5 ? 2 * f * f : 1 - (-2 * f + 2) ** 2 / 2;
      const pt = lane.getPointAtLength(total * e);
      chip.setAttribute('transform', `translate(${pt.x},${pt.y})`);
      if (f < 1) { requestAnimationFrame(step); return; }
      pulse(path.at(-1));
      lane.classList.add('fade'); chip.classList.add('fade');
      setTimeout(() => { lane.remove(); chip.remove(); }, 900);
      resolve();
    };
    requestAnimationFrame(step);
  });
}
// 流れを1つ足す: 台帳に書き、図の上で札を動かす（順に。たまりすぎたら動きは省き、台帳だけにする）
function tokenFlow(name) {
  const F = FLOWS[name];
  const kind = F.kind ?? name;
  addLedger(name, kind, F);
  if (REDUCED || pending > 6) return;
  pending++;
  flight = flight.then(() => fly(kind, F.path)).finally(() => { pending--; });
}
function addLedger(name, kind, F) {
  const box = $('ledger');
  const cur = ledger.get(name);
  if (cur) { cur.count++; cur.n.textContent = `×${cur.count}`; cur.row.classList.remove('fresh'); void cur.row.offsetWidth; cur.row.classList.add('fresh'); return; }
  box.querySelector('.empty')?.remove();
  const K = TOKEN_KINDS[kind];
  const owner = F.owner.replace(/^user/, userName);
  const n = el('span', { class: 'n', text: '×1' });
  const row = el('div', { class: 'tok fresh' },
    el('span', { class: 'chip-l', style: `color:${K.c}`, text: K.chip }),
    el('div', { class: 'tb' },
      el('div', { class: 'tt' }, el('b', { text: K.type }), n),
      el('div', { class: 'tp', text: F.path.map((id) => LABEL[id]).join(' → ') }),
      el('div', { class: 'tm', text: `発行: ${K.issuer} ・ 依頼: ${K.by} ・ 持ち主: ${owner}${K.note ? ` ・ ${K.note}` : ''}` })));
  ledger.set(name, { row, n, count: 1 });
  box.append(row);
  $('tab-tokens').dataset.count = String(ledger.size);
}
function ledgerReset() {
  ledger = new Map();
  $('ledger').replaceChildren(el('div', { class: 'empty', text: '// 頼みを送ると、この実行で使われるトークンが並びます' }));
  delete $('tab-tokens').dataset.count;
  document.querySelectorAll('#diagram .tokens > *').forEach((e) => e.remove());
}
function showTab(name) {
  for (const t of ['events', 'tokens']) {
    $(`tab-${t}`).setAttribute('aria-selected', String(t === name));
    $(`pane-${t}`).hidden = t !== name;
  }
}

// ---- 上の帯: 時計と接続の状態 --------------------------------------------------------------------
function tickClock() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  $('clock').innerHTML = `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} <b>${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}</b> JST`;
}
function setLink(state, label) { $('link-led').className = `led ${state}`; $('link-text').textContent = label; }

// ---- 左: つなぎ先のランプ ------------------------------------------------------------------------
function renderConnectors() {
  $('patterns').replaceChildren(...['status', 'activity', 'aws', 'github'].map((k) => {
    const T = TARGETS[k];
    return el('div', { class: 'conn', 'data-conn': k },
      el('span', { class: 'led' }),
      el('div', { class: 'head' }, el('span', { class: `badge p-${T.p}`, text: T.badge }), el('b', { text: T.title })),
      el('div', { class: 'how', text: T.how }),
      k === 'github' ? el('div', { class: 'gh-ctl' },
        el('span', { class: 'gh-led' }), el('span', { id: 'gh-state', text: '確認中…' }),
        el('button', { class: 'btn small', id: 'gh-connect', type: 'button', text: '接続', onclick: githubConnect }),
        el('button', { class: 'btn small', id: 'gh-disconnect', type: 'button', text: '切断', onclick: githubDisconnect })) : null);
  }));
}

// ---- 左: GitHub の接続 ------------------------------------------------------------------------------
// 同意は会話の外で行う。BFF が利用者のトークンで同意を始め、同じトークンで完了する（同意の完了には、始めたトークンそのものが要る）。
let ghStatus = 'unknown';
function showGithub(st, login) {
  const row = document.querySelector('[data-conn="github"] .gh-ctl');
  if (!row) return;
  row.dataset.state = st;
  $('gh-state').textContent = st === 'connected' ? `接続中: ${login ?? '?'}` : st === 'not_connected' ? '未接続' : st === 'consent' ? '同意を待っています（開いたタブで）' : st === 'busy' ? '処理中…' : '状態を取れませんでした';
  $('gh-connect').hidden = st === 'connected';
  $('gh-disconnect').hidden = st !== 'connected';
}
async function refreshGithub() {
  try {
    const r = await fetch('/api/connections/github');
    if (!r.ok) return;
    const v = await r.json();
    if (v.status === 'connected' && ghStatus === 'consent') tokenFlow('ghStore'); // 同意のあと、GitHub のトークンが保管された
    if (!(ghStatus === 'consent' && v.status === 'not_connected')) ghStatus = v.status;
    showGithub(ghStatus === 'consent' ? 'consent' : v.status, v.login);
  } catch { showGithub('error'); }
}
async function githubConnect() {
  // ポップアップの遮断を避けるため、押したときに先に空のタブを開き、URL が来たら移す
  const w = window.open('', '_blank');
  if (w) w.opener = null;
  showGithub('busy');
  try {
    const r = await fetch('/api/connections/github/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const v = await r.json();
    if (v.url && w) {
      w.location.href = v.url; ghStatus = 'consent'; showGithub('consent'); tokenFlow('consent');
      setTimeout(() => { if (ghStatus === 'consent') { ghStatus = 'not_connected'; refreshGithub(); } }, 600_000); // 同意の URL の期限
      return;
    }
    w?.close();
  } catch { w?.close(); }
  refreshGithub();
}
async function githubDisconnect() {
  showGithub('busy');
  try { await fetch('/api/connections/github/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch { /* 状態を取り直して出す */ }
  ghStatus = 'not_connected';
  refreshGithub();
}
window.addEventListener('focus', () => refreshGithub());
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshGithub(); });
function markConnector(target, state) {
  const c = document.querySelector(`[data-conn="${target}"]`);
  if (!c) return;
  c.classList.toggle('active', state === 'active');
  c.classList.toggle('used', state === 'used');
}
function resetConnectors() { document.querySelectorAll('.conn').forEach((c) => c.classList.remove('active', 'used')); }

// ---- 右: この実行 --------------------------------------------------------------------------------
const fmtMs = (v) => (v == null ? '–' : v >= 10000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`);
const fmtN = (v) => (v == null ? '–' : Number(v).toLocaleString('ja-JP'));
function renderStats(r) {
  const u = r.result?.usage ?? {};
  const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  const cells = [
    ['最初のイベント', fmtMs(r.firstEvent)], ['最初の本文', fmtMs(r.firstText)], ['全体', fmtMs(r.total)], ['API の時間', fmtMs(r.result?.durationApiMs)],
    ['Claude への要求', fmtN(r.requests)], ['ツール', fmtN(r.tools)], ['Gateway への要求', fmtN(r.mcp)], ['ターン', fmtN(r.result?.numTurns)],
    ['入力トークン', r.result ? fmtN(input) : '–'], ['キャッシュ読み', r.result ? fmtN(u.cache_read_input_tokens) : '–'], ['出力トークン', fmtN(u.output_tokens)], ['思考トークン', fmtN(u.output_tokens_details?.thinking_tokens)],
  ];
  $('stats').replaceChildren(...cells.map(([k, v]) => el('div', { class: 'stat' }, el('div', { class: 'k', text: k }), el('div', { class: `v${v === '–' ? ' dim' : ''}`, text: v }))));
  const facts = [];
  if (r.init?.model) facts.push(['モデル', `${r.init.model}${r.info?.effort ? ` ・ effort ${r.info.effort}` : ''}`]);
  if (r.init?.claude_code_version) facts.push(['Claude Code', `${r.init.claude_code_version} ・ ツール ${r.init.tools ?? '?'} 個`]);
  if (r.init?.mcp_servers?.length) facts.push(['MCP サーバー', r.init.mcp_servers.map((m) => `${m.name}: ${m.status}`).join(' ・ ')]);
  if (r.info) {
    facts.push(['セッション', `${r.info.fresh ? '新しく作った' : '前の実行から続けて使う'} ・ …${r.info.sessionId.slice(-12)}`]);
    if (r.info.fresh) facts.push(['準備', `setup-token ${fmtMs(r.info.prep?.tokenMs)} ・ 中継の起動 ${fmtMs(r.info.prep?.proxyMs)}`]);
  }
  if (r.result?.totalCostUsd != null) facts.push(['参考の費用', `$${r.result.totalCostUsd.toFixed(4)}（API の料金で換算。実際はサブスクリプション）`]);
  const dl = el('dl', { class: 'kv' });
  for (const [k, v] of facts) dl.append(el('dt', { text: k }), el('dd', { text: v }));
  if (r.info?.trace) {
    const t = r.info.trace;
    const link = el('a', { href: `https://${t.region}.console.aws.amazon.com/cloudwatch/home?region=${t.region}#xray:traces/${t.id}`, target: '_blank', rel: 'noopener noreferrer', text: t.id });
    dl.append(el('dt', { text: 'トレース' }), el('dd', {}, link, t.sampled ? '' : '（記録の対象外）'));
  }
  $('facts').replaceChildren(dl);
}

// ---- 右: イベントの時系列 ------------------------------------------------------------------------
// 本文・思考・引数の差分は数が多いので、続けて届いた同じ種類（CUSTOM は同じ名前）を1行にまとめる。
const KIND = (type, name) => {
  if (type === 'RUN_ERROR') return 'err';
  if (type.startsWith('RUN_') || type.endsWith('_SNAPSHOT')) return 'run';
  if (type.startsWith('REASONING')) return 'think';
  if (type.startsWith('TEXT_')) return 'text';
  if (type.startsWith('TOOL_')) return 'tool';
  if (type === 'CUSTOM') return name === 'gekko.mcp' ? 'mcp' : 'custom';
  return 'custom';
};
function describe(e) {
  switch (e.type) {
    case 'TOOL_CALL_START': return parseTool(e.toolCallName).rpc;
    case 'TOOL_CALL_RESULT': return `${String(e.content ?? '').length.toLocaleString()} 文字`;
    case 'CUSTOM': {
      const v = e.value ?? {};
      if (e.name === 'gekko.mcp') return `${e.name} ・ ${v.rpc}${v.local ? '（中継で応答）' : ''} → ${v.status} ・ ${v.ms}ms`;
      if (e.name === 'gekko.run_info') return `${e.name} ・ ${v.fresh ? '新しいセッション' : '続きのセッション'}`;
      if (e.name === 'system:init') return `${e.name} ・ ${v.model ?? ''}`;
      if (e.name === 'system:status') return `${e.name} ・ ${v.status ?? ''}`;
      if (e.name === 'system:thinking_tokens') return `${e.name} ・ 約 ${v.estimated_tokens ?? '?'} トークン`;
      if (e.name === 'claude:assistant_content') return `${e.name} ・ ${(v.content ?? []).map((c) => c.type).join(', ')}`;
      return e.name;
    }
    case 'RUN_FINISHED': return e.result ? `${e.result.numTurns} ターン` : '';
    case 'RUN_ERROR': return e.message;
    default: return '';
  }
}
let tl = { last: undefined };
// 利用者が上へスクロールしたら、自動で下へ送らない（欄の高さが変わっても、送り続けるかは利用者の操作で決める）
let tlStick = true;
// ホイールだけでなく、スクロールバーのドラッグやキーの操作でも判定する（scroll のイベントで、欄の端からの距離を見る）
$('timeline').addEventListener('scroll', () => { const b = $('timeline'); tlStick = b.scrollHeight - b.scrollTop - b.clientHeight < 40; }, { passive: true });
function timelineReset() { $('timeline').replaceChildren(); tl = { last: undefined }; tlStick = true; }
function timelineAdd(e, t) {
  // 思考の差分と思考のトークン数の見込みは交互に届くので、まとめて1行にする
  const think = e.type === 'REASONING_MESSAGE_CONTENT' || e.name === 'system:thinking_tokens';
  const key = think ? 'THINK_STREAM' : e.type === 'CUSTOM' ? `CUSTOM:${e.name}` : e.type;
  const merge = think || /_(CONTENT|ARGS)$/.test(e.type) || e.type === 'REASONING_ENCRYPTED_VALUE';
  const summarize = (x) => (key === 'THINK_STREAM'
    ? `思考の差分 ×${x.n} ・ ${x.chars.toLocaleString()} 文字${x.tokens ? ` ・ 約 ${x.tokens} トークン` : ''}`
    : `×${x.n} ・ ${x.chars.toLocaleString()} 文字`);
  if (merge && tl.last?.type === key) {
    if (e.type === 'CUSTOM') tl.last.tokens = e.value?.estimated_tokens; else { tl.last.n++; tl.last.chars += String(e.delta ?? '').length; }
    tl.last.d.textContent = summarize(tl.last);
    tl.last.events.push(e);
    return;
  }
  const first = { n: e.type === 'CUSTOM' ? 0 : 1, chars: String(e.delta ?? '').length, tokens: e.type === 'CUSTOM' ? e.value?.estimated_tokens : undefined };
  const d = el('span', { class: 'd', text: merge ? summarize(first) : describe(e) });
  const row = el('div', { class: `ev k-${KIND(e.type, e.name)}` },
    el('span', { class: 't', text: `+${fmtMs(t)}` }),
    el('span', {}, el('span', { class: 'ty', text: key === 'THINK_STREAM' ? 'REASONING' : e.type }), ' ', d));
  const entry = { type: key, ...first, d, events: [e] };
  row.addEventListener('click', () => {
    const open = row.querySelector('pre');
    if (open) return open.remove();
    const body = entry.events.length > 1 ? { count: entry.events.length, joined: entry.events.map((x) => x.delta ?? '').join('') } : entry.events[0];
    if (key === 'THINK_STREAM') body.estimatedTokens = entry.tokens;
    row.append(el('pre', { text: JSON.stringify(body, null, 2).slice(0, 20000) }));
  });
  const box = $('timeline');
  box.append(row);
  if (tlStick) box.scrollTop = box.scrollHeight;
  tl.last = merge ? entry : undefined;
}

// ---- タイプライター ------------------------------------------------------------------------------
// 届いた文字をためておき、毎フレーム少しずつ出す。ためた量が多いほど速く打つ（最低 60 文字/秒、ためた分を約 1.2 秒で出す速さ）。
// after: 前の欄を打ち終えるまで、打ち始めない。render(text, state) の state は typing（打っている）、waiting（次の文字を待っている）、done。
class Typer {
  constructor(render, after = Promise.resolve()) {
    this.chars = []; this.n = 0; this.carry = 0; this.last = 0; this.raf = 0;
    this.closed = false; this.gate = false; this.render = render;
    this.done = new Promise((r) => { this.resolve = r; });
    after.then(() => { this.gate = true; this.kick(); });
  }
  get text() { return this.chars.slice(0, this.n).join(''); }
  get typedAll() { return this.n >= this.chars.length; }
  push(s) { for (const c of String(s ?? '')) this.chars.push(c); this.kick(); }
  close() { this.closed = true; this.kick(); }
  kick() { if (!this.raf && this.gate) this.raf = requestAnimationFrame((t) => this.frame(t)); }
  frame(t) {
    this.raf = 0;
    const dt = this.last ? Math.min(100, t - this.last) : 16;
    this.last = t;
    if (this.n < this.chars.length) {
      if (REDUCED) this.n = this.chars.length;
      else {
        const cps = Math.max(60, (this.chars.length - this.n) / 1.2);
        this.carry += (cps * dt) / 1000;
        const k = Math.floor(this.carry);
        if (k > 0) { this.carry -= k; this.n = Math.min(this.chars.length, this.n + k); }
      }
      this.render(this.text, 'typing');
      this.kick();
      return;
    }
    this.last = 0; this.carry = 0;
    if (!this.closed) { this.render(this.text, 'waiting'); return; }
    if (!this.finished) { this.finished = true; this.render(this.text, 'done'); this.resolve(); }
  }
}
// カーソルを、描いた内容の最後の文字の後ろに置く
function appendCaret(root, state) {
  let target = root;
  while (target.lastElementChild && !['BR', 'HR', 'TABLE', 'IMG'].includes(target.lastElementChild.tagName)) target = target.lastElementChild;
  target.append(el('span', { class: `caret${state === 'typing' ? ' typing' : ''}` }));
}

// ---- 会話の欄 -----------------------------------------------------------------------------------
const log = () => $('log');
let stick = true; // 利用者が上へスクロールしたら、自動で下へ送らない
log().addEventListener('scroll', () => { const l = log(); stick = l.scrollHeight - l.scrollTop - l.clientHeight < 60; }, { passive: true });
const scrollDown = () => { if (stick) log().scrollTop = log().scrollHeight; };
const pretty = (s) => { try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; } };
// ツールの結果は、MCP の content（[{type:'text', text:'...'}]）の文字列のことが多い。中の text を取り出して整える。
function prettyResult(raw) {
  let s = String(raw ?? '');
  try {
    const j = JSON.parse(s);
    const items = Array.isArray(j) ? j : Array.isArray(j?.content) ? j.content : undefined;
    if (items && items.every((c) => c?.type === 'text')) s = items.map((c) => pretty(c.text)).join('\n\n');
    else s = JSON.stringify(j, null, 2);
  } catch { /* 文字列のまま */ }
  return s.length > 20000 ? `${s.slice(0, 20000)}\n…（${s.length.toLocaleString()} 文字のうち先頭 20,000 文字）` : s;
}
function renderMarkdown(target, text) {
  target.innerHTML = DOMPurify.sanitize(marked.parse(text, { breaks: true }));
  for (const a of target.querySelectorAll('a')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
}
function showConnectRequired(container, v) {
  if (typeof v.url !== 'string' || !v.url.startsWith('https://')) return;
  const link = el('a', { href: v.url, target: '_blank', rel: 'noopener noreferrer', text: '接続する ▸' });
  container.append(el('div', { class: 'connect' }, `⚠ ${v.message ?? 'つなぎ先への接続が必要です'} `, link,
    el('div', { class: 'label', text: '同意のあと、もう一度頼むと使えます。この URL はモデルには渡っていません。' })));
}

// 思考とツールのカード。開いた状態で出し、次のカードか本文が始まったら畳む（中身を一度は見られるように）。
const MIN_OPEN_MS = 2200;
function makeStep(cls, summaryChildren, body) {
  const d = el('details', { class: `step ${cls}`, open: '' }, el('summary', {}, ...summaryChildren), body);
  const s = { d, at: performance.now(), ready: Promise.resolve(), user: false };
  d.querySelector('summary').addEventListener('click', () => { s.user = true; });
  return s;
}
function collapseLater(s) {
  if (!s) return;
  s.ready.then(() => {
    const wait = Math.max(0, MIN_OPEN_MS - (performance.now() - s.at));
    setTimeout(() => { if (!s.user) s.d.open = false; }, wait);
  });
}

function toolCard(e) {
  const { target, tool, rpc } = parseTool(e.toolCallName);
  const T = TARGETS[target] ?? { p: 'gw', badge: '?', title: target ?? '', how: '' };
  const state = el('span', { class: 'spin' });
  const meta = el('span', { class: 'meta', text: '' });
  const argsPre = el('pre', { class: 'code', text: '…' });
  const resultBox = el('div', {}, el('div', { class: 'empty', text: '// 結果を待っています' }));
  const gw = el('dd', { text: '–' });
  const body = el('div', { class: 'body' },
    el('dl', { class: 'kv' },
      el('dt', { text: 'つなぎ先' }), el('dd', { text: `${T.title}（${target ?? '-'}）` }),
      el('dt', { text: '認証' }), el('dd', { text: T.how }),
      el('dt', { text: 'MCP のツール名' }), el('dd', { class: 'tool-name', text: rpc }),
      el('dt', { text: 'ツール用 Gateway' }), gw),
    el('div', { class: 'label', text: 'ARGUMENTS // 引数' }), argsPre,
    el('div', { class: 'label', text: 'RESULT // 結果' }), resultBox);
  const s = makeStep('tool', [el('span', { class: 'kind', text: 'TOOL' }), el('span', { class: `badge p-${T.p}`, text: T.badge }),
    el('span', { class: 'grow' }, el('span', { class: 'tool-name', text: tool })), meta, state], body);
  return Object.assign(s, { target, rpc, args: '', argsPre, resultBox, state, meta, gw, started: performance.now() });
}

// ---- 実行 ---------------------------------------------------------------------------------------
async function start() {
  drawDiagram();
  renderConnectors();
  tickClock(); setInterval(tickClock, 1000);
  $('examples').replaceChildren(...EXAMPLES.map((x) => {
    const T = TARGETS[x.t];
    return el('button', { class: 'example', type: 'button', onclick: () => send(x.prompt) },
      el('span', { class: `badge p-${T.p}`, text: `${T.badge} ・ ${T.title}` }), el('span', { class: 'd', text: x.prompt }));
  }));
  renderStats({});
  for (const t of ['events', 'tokens']) $(`tab-${t}`).addEventListener('click', () => showTab(t));
  ledgerReset();

  const r = await fetch('/api/me');
  if (r.status === 401) { $('signin').hidden = false; return; }
  const me = await r.json();
  const form = el('form', { method: 'post', action: '/logout' }, el('button', { class: 'btn small', text: 'LOGOUT' }));
  // 表示名（Cognito の name）と、ログインに使うユーザー名
  const name = me.name ?? me.username;
  userName = name;
  refreshGithub();
  $('who').replaceChildren(
    el('span', { class: 'avatar', text: [...(name.trim().split(/\s+/).at(-1) ?? '?')][0] }), // 名の1文字目
    el('span', { class: 'who-name' }, el('b', { text: name }), el('small', { text: `ID: ${me.username}` })),
    form);
  $('app').hidden = false;
  showThread();
  setLink('ok', 'LINK ESTABLISHED');
  bootLines(name);
}

// 起動の表示（ようこその欄に、接続の手順を1行ずつ打つ）
function bootLines(name) {
  const lines = [
    `[ ok ] Cognito: 認証済み ・ ${name}`,
    '[ ok ] BFF: セッションは HttpOnly の Cookie だけ。トークンはブラウザに来ない',
    '[ ok ] エージェント用 Gateway → Runtime（AG-UI / SSE）',
    '[ ok ] ツール用 Gateway → status / activity / aws / github',
    '> 待機中',
  ];
  const t = new Typer((text, st) => { $('boot').textContent = text; if (st !== 'done') appendCaret($('boot'), st); else appendCaret($('boot'), 'waiting'); });
  t.push(lines.join('\n'));
  t.close();
}

function showThread() { $('thread').textContent = `THREAD ${threadId.slice(0, 8).toUpperCase()}`; $('thread-full').textContent = `#${threadId.slice(0, 8)}`; }

$('new').addEventListener('click', () => {
  if (running) return;
  threadId = crypto.randomUUID(); messages = [];
  log().replaceChildren($('welcome')); $('welcome').hidden = false;
  timelineReset(); $('timeline').append(el('div', { class: 'empty', text: '// 頼みを送ると、ここに AG-UI のイベントが流れます' }));
  renderStats({}); $('run-state').textContent = 'IDLE'; clearDiagram(); resetConnectors(); ledgerReset();
  showThread();
});

$('form').addEventListener('submit', (ev) => { ev.preventDefault(); send($('prompt').value); });
$('prompt').addEventListener('keydown', (ev) => {
  // 日本語の変換中（isComposing）の Enter では送らない
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); send($('prompt').value); }
});

function setBusy(busy) {
  running = busy;
  $('send').disabled = busy;
  $('new').disabled = busy;
  document.querySelectorAll('.example').forEach((b) => { b.disabled = busy; });
}

function send(raw) {
  const prompt = String(raw ?? '').trim();
  if (!prompt || running) return;
  setBusy(true);
  $('prompt').value = '';
  $('welcome').hidden = true;
  messages.push({ id: crypto.randomUUID(), role: 'user', content: prompt });
  stick = true;

  const turn = el('div', { class: 'turn' },
    el('div', { class: 'msg-user' }, el('div', { class: 'who-tag', text: 'OPERATOR ▸' }), el('div', { class: 'text', text: prompt })));
  const steps = el('div', { class: 'steps' });
  turn.append(steps);
  log().append(turn);

  const phaseEl = el('span', { class: 'phase', text: '' });
  const elapsed = el('span', { class: 'elapsed', text: '' });
  const progress = el('div', { class: 'progress' }, el('span', { text: 'PROCESSING' }), phaseEl, elapsed, el('div', { class: 'bar' }));
  turn.append(progress);
  scrollDown();

  const started = performance.now();
  const ms = () => performance.now() - started;
  const run = { tools: 0, mcp: 0, requests: 0 };
  let phase = 'BFF に送っています';
  const tick = () => { phaseEl.textContent = phase; elapsed.textContent = `${(ms() / 1000).toFixed(1)}s`; run.total = ms(); renderStats(run); };
  const timer = setInterval(tick, 200);
  const setPhase = (p) => { phase = p; tick(); };
  tick();
  timelineReset();
  $('run-state').textContent = 'RUNNING';
  setLink('on', 'TRANSMITTING');
  clearDiagram(); resetConnectors(); ledgerReset();
  setOn(['browser', 'bff'], true); setEdge('browser', 'bff', true);

  let lastTyped = Promise.resolve(); // 最後に作った欄を打ち終えたら解ける（次の欄はこれを待つ）
  let openStep;                      // いま開いているカード
  let out;                           // いまの本文の欄 { typer }
  let thinking;                      // いまの思考のカード
  let text = '';
  const tools = new Map(); // toolCallId → カード
  const anthropicOn = (on) => { setOn(['anthropic'], on); setEdge('runtime', 'anthropic', on); };
  const addStep = (s) => { collapseLater(openStep); openStep = s; steps.append(s.d); scrollDown(); };

  const startText = () => {
    collapseLater(openStep); openStep = undefined;
    const md = el('div', { class: 'md' });
    const box = el('div', { class: 'msg-assistant' }, el('div', { class: 'who-tag', text: 'GEKKO ◂' }), md);
    box.hidden = true;
    turn.insertBefore(box, progress);
    const typer = new Typer((t, st) => {
      box.hidden = false;
      renderMarkdown(md, t);
      if (st !== 'done') appendCaret(md, st);
      scrollDown();
    }, lastTyped);
    lastTyped = typer.done;
    out = { typer };
  };

  const agent = new HttpAgent({ url: '/api/agent' });
  agent.run({ threadId, runId: crypto.randomUUID(), messages, tools: [], context: [], state: {}, forwardedProps: {} }).subscribe({
    next: (e) => {
      const t = ms();
      run.firstEvent ??= t;
      timelineAdd(e, t);
      switch (e.type) {
        case 'RUN_STARTED':
          setPhase('エージェントが準備しています');
          setOn(['agentgw', 'runtime'], true); setEdge('bff', 'agentgw', true); setEdge('agentgw', 'runtime', true);
          tokenFlow('user');
          break;
        case 'REASONING_START':
        case 'REASONING_MESSAGE_START':
          setPhase('考えています');
          anthropicOn(true);
          if (!thinking) {
            const body = el('div', { class: 'body' });
            const sum = el('span', { class: 'grow', text: '考えています…' });
            const spin = el('span', { class: 'spin' });
            const s = makeStep('thinking', [el('span', { class: 'kind', text: 'THINK' }), sum, spin], body);
            const typer = new Typer((txt, st) => { body.textContent = txt; if (st !== 'done') appendCaret(body, st); scrollDown(); }, lastTyped);
            lastTyped = typer.done;
            s.ready = typer.done;
            typer.done.then(() => { s.at = performance.now(); });
            thinking = Object.assign(s, { body, sum, spin, typer, started: t });
            addStep(thinking);
          }
          break;
        case 'REASONING_MESSAGE_CONTENT':
          thinking?.typer.push(e.delta);
          break;
        case 'REASONING_END':
          if (thinking) {
            const th = thinking;
            th.spin.remove();
            const n = th.tokens ?? run.thinkingEstimate;
            const tok = n ? ` ・ 約 ${n} トークン` : '';
            if (!th.typer.chars.length) th.typer.push('モデルは考えましたが、要約の文は届きませんでした。届いたのは、次の頼みで思考を引き継ぐための暗号化された値だけです。');
            th.sum.textContent = `思考の要約${tok}`;
            th.typer.close();
            thinking = undefined;
          }
          anthropicOn(false);
          break;
        case 'TEXT_MESSAGE_START':
          startText();
          anthropicOn(true);
          break;
        case 'TEXT_MESSAGE_CONTENT':
          run.firstText ??= t;
          setPhase('書いています');
          anthropicOn(true);
          if (!out) startText();
          out.typer.push(e.delta);
          text += e.delta ?? '';
          break;
        case 'TEXT_MESSAGE_END':
          out?.typer.close(); out = undefined; anthropicOn(false);
          break;
        case 'TOOL_CALL_START': {
          const c = toolCard(e);
          tools.set(e.toolCallId, c);
          addStep(c);
          run.tools++;
          setPhase(`ツールを使っています（${c.rpc}）`);
          anthropicOn(false);
          setOn(['toolsgw'], true); setEdge('runtime', 'toolsgw', true);
          if (c.target) markConnector(c.target, 'active');
          if (c.target && c.target !== 'search') { setOn([c.target], true); setEdge('toolsgw', c.target, true); }
          if (c.target === 'aws') { setOn(['awsmcp'], true); setEdge('aws', 'awsmcp', true); }
          if (c.target === 'github') { setOn(['ghapi'], true); setEdge('github', 'ghapi', true); }
          tokenFlow('userTools');
          for (const f of TARGET_FLOWS[c.target] ?? []) tokenFlow(f);
          break;
        }
        case 'TOOL_CALL_ARGS': {
          const c = tools.get(e.toolCallId);
          if (c) { c.args += e.delta ?? ''; c.argsPre.textContent = pretty(c.args) || '（なし）'; }
          break;
        }
        case 'TOOL_CALL_END': {
          const c = tools.get(e.toolCallId);
          if (c && !c.args) c.argsPre.textContent = '（なし）';
          break;
        }
        case 'TOOL_CALL_RESULT': {
          const c = tools.get(e.toolCallId);
          if (c) {
            const content = String(e.content ?? '');
            c.state.remove();
            c.at = performance.now(); // 結果を見られるよう、ここから数える
            c.meta.textContent = `${fmtMs(performance.now() - c.started)} ・ ${content.length.toLocaleString()} 文字`;
            c.resultBox.replaceChildren(el('pre', { class: 'code', text: prettyResult(content) }));
            if (c.target) markConnector(c.target, 'used');
            if (c.target && c.target !== 'search') { setOn([c.target], false); setEdge('toolsgw', c.target, false); pulse(c.target); }
            if (c.target === 'aws') { setOn(['awsmcp'], false); setEdge('aws', 'awsmcp', false); }
            if (c.target === 'github') { setOn(['ghapi'], false); setEdge('github', 'ghapi', false); }
            if (![...tools.values()].some((x) => x.state.isConnected)) { setOn(['toolsgw'], false); setEdge('runtime', 'toolsgw', false); }
            scrollDown();
          }
          setPhase('結果を読んで考えています');
          break;
        }
        case 'RUN_FINISHED':
          run.result = e.result;
          break;
        case 'RUN_ERROR':
          turn.insertBefore(el('div', { class: 'error', text: `ERROR // ${e.message}` }), progress);
          break;
        case 'CUSTOM': {
          const v = e.value ?? {};
          if (e.name === 'gekko.connect_required') { showConnectRequired(steps, v); setOn(['identity'], true); }
          else if (e.name === 'gekko.run_info') {
            run.info = v;
            if (v.fresh) { pulse('identity'); setEdge('runtime', 'identity', true); setTimeout(() => setEdge('runtime', 'identity', false), 1500); tokenFlow('wat'); tokenFlow('setup'); }
          } else if (e.name === 'system:init') {
            run.init = v;
            $('model-tag').textContent = `MODEL ${v.model ?? '?'}`;
          } else if (e.name === 'system:status' && v.status === 'requesting') {
            // Claude Code が Anthropic の API に要求を出した（ターンの始まり）
            run.requests++;
            setPhase('Claude に問い合わせています');
            pulse('anthropic'); setEdge('runtime', 'anthropic', true);
          } else if (e.name === 'system:thinking_tokens') {
            run.thinkingEstimate = v.estimated_tokens;
            if (thinking) thinking.tokens = v.estimated_tokens;
          } else if (e.name === 'gekko.mcp') {
            run.mcp++;
            pulse('toolsgw');
            const [method, name] = String(v.rpc).split(':');
            if (method === 'tools/call') {
              const c = [...tools.values()].find((x) => x.rpc === name && x.gw.textContent === '–');
              if (c) { c.gw.textContent = `${v.status} ・ ${v.ms}ms`; c.gw.className = v.status < 300 ? 'ok' : 'err'; }
            }
          }
          break;
        }
        default: break;
      }
    },
    error: (err) => { turn.insertBefore(el('div', { class: 'error', text: `ERROR // ${err?.message ?? err}` }), progress); done(false); },
    complete: () => { messages.push({ id: crypto.randomUUID(), role: 'assistant', content: text }); done(true); },
  });

  function done(ok) {
    clearInterval(timer);
    run.total = ms();
    out?.typer.close(); thinking?.typer.close();
    for (const c of tools.values()) c.state.remove();
    renderStats(run);
    $('run-state').textContent = ok ? `COMPLETE ・ ${fmtMs(run.total)}` : 'FAILED';
    setLink(ok ? 'ok' : 'err', ok ? 'LINK ESTABLISHED' : 'LINK ERROR');
    clearDiagram();
    // 計器は先に止める。対話の欄は、打ち終えてから実行の時間を出す
    refreshGithub();
    lastTyped.then(() => {
      progress.remove();
      turn.append(el('div', { class: 'timing', text: `// 最初のイベント ${fmtMs(run.firstEvent)} ・ 最初の本文 ${fmtMs(run.firstText)} ・ 全体 ${fmtMs(run.total)}` }));
      setBusy(false);
      $('prompt').focus();
      scrollDown();
    });
  }
}

start();
