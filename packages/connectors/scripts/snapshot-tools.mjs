// 外のサーバー（GitHub の MCP、AWS MCP Server）のツールの一覧の写し（src/<つなぎ先>-tools.json）を作る。
// 利用者のトークンで、ツール用 Gateway の tools/list を呼び、<つなぎ先>___ で始まるツールを、名前の接頭辞を外して保存する。
// 使い道:
// - ツール用 Gateway のターゲットに渡すツールの定義（mcpToolSchema）の元。infra/lib/tool-schemas.ts が、
//   src/tools/overrides.json の上書きを当てて合成する。
// - GitHub の中継は、未接続の利用者の tools/list にこの写しを返す。
// 写しは、ターゲットが listingMode: DYNAMIC のときに作る（DEFAULT では、Gateway が写しそのものを返すため）。
// 上流の一覧（読み取りだけ、機能の絞り込み、許可リスト）が変わったら、作り直して再ビルド・再デプロイする。
//   node scripts/snapshot-tools.mjs --target github|aws [--user me]
import fs from 'node:fs';
import path from 'node:path';
import { outputs, readLocal, arg } from '../../../scripts/lib.mjs';

const user = arg('user', 'me');
const target = arg('target', 'github');
if (!['github', 'aws'].includes(target)) throw new Error('--target は github か aws');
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
const prefix = `${target}___`;
const picked = tools.filter((t) => t.name.startsWith(prefix)).map((t) => ({ ...t, name: t.name.slice(prefix.length) }));
if (picked.length === 0) throw new Error(`${prefix} で始まるツールがありません（GitHub なら、利用者 ${user} がつながっているか確かめる）`);
const out = path.resolve(import.meta.dirname, `../src/${target}-tools.json`);
fs.writeFileSync(out, JSON.stringify({ tools: picked }, null, 2) + '\n');
console.log(`${picked.length} tools -> ${out}`);
