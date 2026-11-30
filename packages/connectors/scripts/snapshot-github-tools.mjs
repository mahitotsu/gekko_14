// GitHub の MCP のツールの一覧の写し（src/github-tools.json）を作る。
// GitHub につないだ利用者のトークンで、ツール用 Gateway の tools/list を呼び、github___ で始まるツールを、名前の接頭辞を外して保存する。
// 中継は、未接続の利用者の tools/list にこの写しを返す（ツールが見えないと、呼ばれず、同意を求める機会がないため）。
// 上流の一覧（読み取りだけ、機能の絞り込み）が変わったら、作り直して再ビルド・再デプロイする。
//   node scripts/snapshot-github-tools.mjs [--user me]
import fs from 'node:fs';
import path from 'node:path';
import { outputs, readLocal, arg } from '../../../scripts/lib.mjs';

const user = arg('user', 'me');
const { accessToken } = readLocal(`tokens-${user}.json`);
const url = outputs().ToolsGatewayUrl;
let session;
async function rpc(method, params, id) {
  const headers = { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' };
  if (session) headers['mcp-session-id'] = session;
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(id === undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }) });
  session = r.headers.get('mcp-session-id') ?? session;
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} returned ${r.status}`);
  const last = text.trim().startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).pop()?.slice(5);
  return last ? JSON.parse(last) : undefined;
}
await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'snapshot', version: '1' } }, 1);
await rpc('notifications/initialized', {});
const tools = [];
let cursor;
do {
  const r = await rpc('tools/list', cursor ? { cursor } : {}, 2);
  tools.push(...(r?.result?.tools ?? []));
  cursor = r?.result?.nextCursor;
} while (cursor);
const github = tools.filter((t) => t.name.startsWith('github___')).map((t) => ({ ...t, name: t.name.slice('github___'.length) }));
if (github.length === 0) throw new Error(`利用者 ${user} は GitHub につながっていません（github___ のツールがありません）`);
const out = path.resolve(import.meta.dirname, '../src/github-tools.json');
fs.writeFileSync(out, JSON.stringify({ tools: github }, null, 2) + '\n');
console.log(`${github.length} tools -> ${out}`);
