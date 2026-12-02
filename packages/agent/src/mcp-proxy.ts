// Claude Code（子プロセス）とツール用 Gateway の間に置く、ローカルの中継。
//
// エージェントが外のつなぎ先（AWS MCP、GitHub の MCP）へ出る道は、ツール用 Gateway（MCP）だけにする。
// Gateway がつなぎ先（MCP ターゲット）のツールを1つの MCP サーバーにまとめ、利用者のトークンをつなぎ先ごとに交換して渡す。
// 認証の付け方（B5 + SigV4、3LO + 照合）は、Gateway の背後の中継（packages/connectors）が受け持つ。
// このローカルの中継が付けるのは、利用者の JWT（Runtime から受け取ったもの。実行のたびに新しいものに差し替える）だけ。
// JWT は Claude Code には渡さない。MCP のセッション（Mcp-Session-Id）は、Claude Code と Gateway の間でそのまま通す。
// URL のパスに推測できない値を入れ、同じ環境の他のプロセスから使われにくくする。
// トレース: Claude Code は MCP の要求にトレースの文脈を付けない。このプロキシは、Gateway への fetch を、実行（invoke_agent）の
// 文脈を有効にして呼ぶ。fetch の自動の計装が、その子の CLIENT スパンを作り、文脈をヘッダーに入れる。
// Claude Code からこのプロキシへのローカルの要求は、親のないトレースになるので、サンプリングの設定で記録しない（infra の otelEnv）。
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Context } from '@opentelemetry/api';
import { ROOT_CONTEXT, endSpan, startInnerSpan, withContext } from './tracing.js';

export type McpTraceEntry = { rpc: string; status: number; ms: number; local?: boolean };
export type McpTrace = McpTraceEntry[];

// 双方向に通すヘッダー
const PASS_REQUEST = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
const PASS_RESPONSE = ['content-type', 'mcp-session-id'];
// このエージェントはツールしか使わない。リソースとプロンプトの一覧は、ここで空を返す。
// ツール用 Gateway は一覧を呼ばれた時点でつなぎ先に問い合わせる（DYNAMIC）ので、送ると1回あたり数秒かかる。
const EMPTY_LISTS: Record<string, Record<string, unknown[]>> = {
  'resources/list': { resources: [] },
  'resources/templates/list': { resourceTemplates: [] },
  'prompts/list': { prompts: [] },
};

export async function startGatewayProxy(gatewayUrl: string) {
  const url = new URL(gatewayUrl);
  const secret = crypto.randomBytes(16).toString('hex');
  const trace: McpTrace = [];
  let bearer = '';
  let runContext: Context = ROOT_CONTEXT; // 実行中の実行（invoke_agent）のスパンの文脈
  // 記録を1件足すたびに呼ぶ（エージェントが画面へ送る）。記録はメソッド名、ツール名、状態コード、時間だけ
  let onTrace: ((t: McpTraceEntry) => void) | undefined;
  const record = (t: McpTraceEntry) => { trace.push(t); onTrace?.(t); };

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url?.startsWith(`/${secret}/`)) { res.writeHead(404).end(); return; }
      if (!['POST', 'GET', 'DELETE'].includes(req.method ?? '')) { res.writeHead(405).end(); return; }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const local = req.method === 'POST' ? emptyList(body) : undefined;
      if (local) {
        record({ rpc: local.method, status: 200, ms: 0, local: true });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: local.id, result: local.result }));
        return;
      }
      const rpc = req.method === 'POST' ? rpcName(body) : String(req.method);
      const [method, tool] = rpc.split(':');
      const inner = startInnerSpan(`mcp ${method}`, runContext, { 'rpc.system': 'jsonrpc', 'rpc.method': method, ...(tool ? { 'mcp.tool.name': tool } : {}) });
      const headers: Record<string, string> = { authorization: `Bearer ${bearer}` };
      for (const h of PASS_REQUEST) { const v = req.headers[h]; if (typeof v === 'string') headers[h] = v; }
      const started = Date.now();
      let status: number | undefined;
      try {
        const up = await withContext(inner.ctx, () => fetch(url, { method: req.method, headers, body: req.method === 'POST' ? body : undefined }));
        status = up.status;
        record({ rpc, status: up.status, ms: Date.now() - started });
        const out: Record<string, string> = {};
        for (const h of PASS_RESPONSE) { const v = up.headers.get(h); if (v) out[h] = v; }
        res.writeHead(up.status, out);
        if (up.body) for await (const c of up.body) res.write(c);
        res.end();
        endSpan(inner.span, status);
      } catch (e) {
        endSpan(inner.span, status, e);
        throw e;
      }
    } catch (e) {
      console.error(JSON.stringify({ event: 'gateway-proxy-error', message: (e as Error).message }));
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/${secret}/mcp`,
    trace,
    setBearer: (b: string) => { bearer = b; },
    // 実行ごとに、その実行のスパンの文脈を入れる（実行の外の要求は、新しいトレースになる）
    setTraceContext: (ctx: Context) => { runContext = ctx; },
    setOnTrace: (fn: ((t: McpTraceEntry) => void) | undefined) => { onTrace = fn; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function emptyList(body: Buffer): { id: unknown; method: string; result: Record<string, unknown[]> } | undefined {
  try {
    const j = JSON.parse(body.toString('utf8'));
    const result = j && j.id !== undefined ? EMPTY_LISTS[j.method] : undefined;
    return result ? { id: j.id, method: j.method, result } : undefined;
  } catch { return undefined; }
}

// 記録には JSON-RPC のメソッド名（tools/call ならツール名も）だけを残す。引数は残さない。
function rpcName(body: Buffer): string {
  try {
    const j = JSON.parse(body.toString('utf8'));
    return j.method === 'tools/call' ? `tools/call:${j.params?.name}` : String(j.method ?? (j.result !== undefined ? '(response)' : '?'));
  } catch { return body.length ? 'non-json' : '(empty)'; }
}
