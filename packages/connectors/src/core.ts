// つなぎ先への中継（connector）の共通の土台。AgentCore Runtime（MCP プロトコル）で動き、ツール用の Gateway の MCP ターゲットになる。
//
//   エージェント ─利用者の JWT─▶ ツール用 Gateway ─トークン交換（sub = 利用者、aud = この中継）─▶ この中継 ─認証を付けて─▶ つなぎ先の MCP サーバー
//
// - POST /mcp で MCP の JSON-RPC（1件ずつ）を受ける。initialize には自分で答え、上流（つなぎ先の MCP サーバー）とのセッションは、
//   上流に送るものが来たときに作る。上流とのセッション（Mcp-Session-Id）は、このプロセスのメモリで持つ。
//   Runtime は Mcp-Session-Id ごとにセッション（microVM）を分け、Gateway は自分のセッションごとに、この中継とのセッションを持つ。
// - 認証の付け方（AWS は B5 + SigV4、GitHub は 3LO + 照合 + Bearer）は、つなぎ先ごとの部分（Connector）が決める。
// - 上流を持たず、自分でツールに答える中継もある（local。ヘルプは 2LO のトークン、アクティビティは交換後のトークンで受ける）。
// - 使えないとき:
//   - 利用者が他社サービスで同意すれば使える（未接続、照合に通らない）→ tools/call に URL モードのエリシテーションを求めるエラー
//     （URLElicitationRequiredError、-32042）を返す。URL は利用者に見せるもので、モデルには渡らない（MCP 2025-11-25）。
//   - それ以外（認証情報を作れない）→ tools/call にツールのエラー（isError）を返す。
//   - tools/list には、つなぎ先ごとの写し（fallbackTools）を返す。ツールが見えないと呼ばれず、同意を求める機会がないため。
// - 記録には、利用者（sub）、つなぎ先、JSON-RPC のメソッドとツールの名前、上流の状態コード、時間だけを残す。
// - トレース: 受け取った要求（SERVER）、上流への fetch と AWS SDK の呼び出し（CLIENT）は、ADOT の自動の計装が作る。
//   ここでは、MCP のメソッド名とツール名を載せる内側のスパンだけを作る（tracing.ts）。
import http from 'node:http';
import crypto from 'node:crypto';
import { endSpan, requestContext, startInnerSpan, withContext } from './tracing.js';

export type ConnectionEvent = {
  provider: string;
  status: 'connected' | 'not_connected' | 'rejected' | 'error';
  login?: string;
  authorizationUrl?: string;
  reasons?: string[];
};

// 1件のリクエストの文脈。Runtime が、検証済みの JWT（Gateway が交換したもの）と workload access token を渡す。
export type CallContext = {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  bearer: string;
  workloadToken?: string;  // requiresWorkloadToken の中継では必ずある
  sessionId: string;
  // トークンの claim の値（記録と確認に使う。トークンそのものは記録しない）
  clientId?: string;
  scope?: string;
  iat?: number;
  jti?: string;
};

// 上流を持たずに、自分でツールに答える中継の部分
export type LocalTools = {
  tools: McpTool[];
  call: (name: string, args: Record<string, unknown>, ctx: CallContext) => Promise<{ text: string; isError?: boolean }>;
};

// 上流へのリクエストに付けるもの。undefined なら上流に送らない。
export type Upstream = { url: URL; headers: (body: string, extra: Record<string, string>) => Promise<Record<string, string>> };

export type McpTool = { name: string; [k: string]: unknown };

export type Connector = {
  name: string;
  // 接続の状態を確かめる（照合を含む）。使えるときだけ upstream を返す。
  // local の中継では使わない。
  resolve?: (ctx: CallContext) => Promise<{ event: ConnectionEvent; upstream?: Upstream }>;
  // 上流を持たずに、自分でツールに答える（指定したときは resolve を使わない）
  local?: LocalTools;
  // workload access token を必須にするか（Identity から外のトークンを取る中継だけが要る。既定は true）
  requiresWorkloadToken?: boolean;
  // 使えないときに tools/list で返す一覧（上流の一覧の写し）
  fallbackTools?: McpTool[];
  // 使わせるツールの名前（指定したときは、これ以外を一覧から外し、呼び出しも断る）
  allowTools?: string[];
  // 同意を求めるときの、利用者向けの文
  consentMessage?: (event: ConnectionEvent) => string;
};

const PROTOCOL_VERSION = '2025-11-25';
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
// 受け取ったトークンの要約（記録用）。値と署名は残さず、claim のうち決めた項目だけを残す。
// アクティビティのレポートが、これを読んで「あなたの身元で届いたトークン」を作る（activity.ts）。
export type TokenSummary = {
  tokenUse?: string; clientId?: string; aud?: string; scope?: string; actClientId?: string; iat?: number; exp?: number; jti?: string;
};
export function tokenSummary(claims: Record<string, unknown>): TokenSummary {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
  const act = claims.act && typeof claims.act === 'object' ? claims.act as Record<string, unknown> : undefined;
  return {
    tokenUse: str(claims.token_use),
    clientId: str(claims.client_id),
    aud: Array.isArray(claims.aud) ? claims.aud.filter((a) => typeof a === 'string').join(' ') : str(claims.aud),
    scope: str(claims.scope),
    actClientId: str(act?.client_id) ?? str(act?.sub),
    iat: num(claims.iat),
    exp: num(claims.exp),
    jti: str(claims.jti)?.slice(0, 8),
  };
}

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}
type Rpc = { jsonrpc?: string; id?: unknown; method?: string; params?: { name?: string; [k: string]: unknown } };
function rpcName(msg: Rpc): string {
  return msg.method === 'tools/call' ? `tools/call:${msg.params?.name}` : String(msg.method ?? '(response)');
}

export function startConnector(connector: Connector) {
  let owner: string | undefined;           // このプロセス（Runtime のセッション）を使う利用者
  let upstreamSession: string | undefined; // 上流の Mcp-Session-Id
  let initializeParams: unknown;           // 上流のセッションを作るときに使う（エージェントの initialize の内容）
  let running = 0;
  const allowed = connector.allowTools ? new Set(connector.allowTools) : undefined;

  async function send(up: Upstream, body: string): Promise<Response> {
    const extra: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (upstreamSession) extra['mcp-session-id'] = upstreamSession;
    return fetch(up.url, { method: 'POST', headers: await up.headers(body, extra), body });
  }

  // 上流とのセッションを作る（initialize と initialized の通知）
  async function openSession(up: Upstream) {
    upstreamSession = undefined;
    const res = await send(up, JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: initializeParams ?? defaultInit() }));
    upstreamSession = res.headers.get('mcp-session-id') ?? undefined;
    await res.body?.cancel();
    if (!res.ok) throw new Error(`upstream initialize returned ${res.status}`);
    await (await send(up, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))).body?.cancel();
  }

  // 上流へ送る。セッションがなければ作り、切れていたら作り直して1回だけやり直す。
  async function forward(up: Upstream, raw: string): Promise<Response> {
    if (!upstreamSession) await openSession(up);
    let res = await send(up, raw);
    if (res.status === 404 || res.status === 400) {
      await res.body?.cancel();
      await openSession(up);
      res = await send(up, raw);
    }
    return res;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, raw: string) {
    const started = Date.now();
    let msg: Rpc;
    try { msg = JSON.parse(raw); } catch { return json(res, 400, { error: 'invalid json' }); }
    // Runtime のヘルスチェックは、認証なしの MCP の ping を POST /mcp に送る。2xx を返さないと、Runtime が起動しない。
    if (msg.method === 'ping') return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: {} });
    // MCP のメソッド名とツール名を載せる内側のスパン。中の上流への呼び出しは、この子になる。
    const [method, tool] = rpcName(msg).split(':');
    const server = startInnerSpan(`mcp ${method}`, requestContext(req.headers), {
      'rpc.system': 'jsonrpc', 'rpc.method': method, ...(tool ? { 'mcp.tool.name': tool } : {}), 'gekko.connector': connector.name,
    });
    try {
      await withContext(server.ctx, () => handleRpc(req, res, raw, msg, started));
    } finally {
      endSpan(server.span, res.statusCode);
    }
  }

  async function handleRpc(req: http.IncomingMessage, res: http.ServerResponse, raw: string, msg: Rpc, started: number) {
    const bearer = (header(req, 'Authorization') ?? '').replace(/^Bearer /, '');
    const claims = bearer ? claimsOf(bearer) : {}; // Runtime の authorizer で検証済み（aud がこの中継のもの）
    const workloadToken = header(req, 'WorkloadAccessToken');
    const sub = String(claims.sub ?? '');
    if (!sub || (connector.requiresWorkloadToken !== false && !workloadToken)) return json(res, 401, { error: 'user not identified' });
    owner ??= sub;
    if (owner !== sub) return json(res, 403, { error: 'this session belongs to another user' });

    // ツールの呼び出しの記録には、受け取ったトークンの要約を付ける（値は残さない）
    const token = msg.method === 'tools/call' ? tokenSummary(claims) : undefined;
    const log = (extra: Record<string, unknown>) => console.log(JSON.stringify({ event: 'mcp', connector: connector.name, sub, rpc: rpcName(msg), ms: Date.now() - started, ...(token ? { token } : {}), ...extra }));
    const reply = (body: Record<string, unknown>, headers: Record<string, string> = {}) => json(res, 200, { jsonrpc: '2.0', id: msg.id, ...body }, headers);

    // 通知は上流に送らない（上流の initialized はセッションを作るときに送る）
    if (msg.id === undefined) { log({ status: 'skipped' }); res.writeHead(202).end(); return; }

    // 上流に問い合わせずに答えるもの
    if (msg.method === 'initialize') {
      initializeParams = { ...(msg.params ?? {}), protocolVersion: PROTOCOL_VERSION };
      log({});
      return reply({ result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `gekko-connector-${connector.name}`, version: '1' },
      } }, header(req, 'mcp-session-id') ? {} : { 'mcp-session-id': crypto.randomUUID() });
    }
    if (msg.method === 'prompts/list') return reply({ result: { prompts: [] } });
    if (msg.method === 'resources/list') return reply({ result: { resources: [] } });
    if (msg.method === 'resources/templates/list') return reply({ result: { resourceTemplates: [] } });
    if (msg.method !== 'tools/list' && msg.method !== 'tools/call') return reply({ error: { code: -32601, message: 'method not found' } });
    if (msg.method === 'tools/call' && allowed && !allowed.has(String(msg.params?.name))) {
      log({ status: 'denied' });
      return reply({ error: { code: -32602, message: `tool not allowed: ${msg.params?.name}` } });
    }

    const ctx: CallContext = {
      sub,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      emailVerified: claims.email_verified === true,
      bearer,
      workloadToken,
      sessionId: header(req, 'mcp-session-id') ?? 'default',
      clientId: typeof claims.client_id === 'string' ? claims.client_id : undefined,
      scope: typeof claims.scope === 'string' ? claims.scope : undefined,
      iat: typeof claims.iat === 'number' ? claims.iat : undefined,
      jti: typeof claims.jti === 'string' ? claims.jti : undefined,
    };

    if (connector.local) {
      if (msg.method === 'tools/list') { log({}); return reply({ result: { tools: connector.local.tools } }); }
      const name = String(msg.params?.name ?? '');
      if (!connector.local.tools.some((t) => t.name === name)) { log({ status: 'unknown_tool' }); return reply({ error: { code: -32602, message: `unknown tool: ${name}` } }); }
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      let out: { text: string; isError?: boolean };
      try { out = await connector.local.call(name, args, ctx); } catch (e) {
        log({ status: 'error', error: (e as Error).name });
        return reply({ result: { isError: true, content: [{ type: 'text', text: `${connector.name} でエラーが起きました（${(e as Error).name}）` }] } });
      }
      log({ status: out.isError ? 'tool_error' : 'ok' });
      return reply({ result: { isError: out.isError ?? false, content: [{ type: 'text', text: out.text }] } });
    }

    if (!connector.resolve) return reply({ error: { code: -32603, message: 'connector has no upstream' } });
    const { event, upstream } = await connector.resolve(ctx);

    if (!upstream) {
      log({ status: event.status, upstream: 'none' });
      if (msg.method === 'tools/list') return reply({ result: { tools: connector.fallbackTools ?? [] } });
      if (event.authorizationUrl?.startsWith('https://')) {
        return reply({ error: {
          code: -32042,
          message: 'This request requires more information.',
          data: { elicitations: [{
            mode: 'url',
            elicitationId: crypto.randomUUID(),
            url: event.authorizationUrl,
            message: connector.consentMessage?.(event) ?? `${connector.name} への接続が必要です`,
          }] },
        } });
      }
      return reply({ result: { isError: true, content: [{ type: 'text', text: `${connector.name} を使えません: ${(event.reasons ?? [event.status]).join('、')}` }] } });
    }

    const up = await forward(upstream, raw);
    log({ status: event.status, upstreamStatus: up.status });
    if (msg.method === 'tools/list' && allowed && up.ok) {
      // 使わせないツールを一覧から外す（応答が SSE でも JSON でも、最後の JSON-RPC の応答を読む）
      const body = lastJsonRpc(await up.text());
      const tools = ((body?.result as { tools?: McpTool[] } | undefined)?.tools ?? []).filter((t) => allowed.has(t.name));
      return reply({ result: { ...(body?.result as object ?? {}), tools } });
    }
    res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
    if (up.body) for await (const c of up.body) res.write(c);
    res.end();
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/ping') return json(res, 200, { status: running > 0 ? 'HealthyBusy' : 'Healthy' });
    if (req.url?.startsWith('/mcp')) {
      if (req.method === 'DELETE') { res.writeHead(200).end(); return; } // セッションの終了。上流のセッションはプロセスとともに消える
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }  // サーバーからの通知の購読（GET）は使わない
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        running++;
        handle(req, res, raw)
          .catch((e: Error) => {
            console.error(JSON.stringify({ event: 'error', connector: connector.name, name: e.name, message: e.message }));
            if (!res.headersSent) json(res, 502, { error: e.name });
            else res.end();
          })
          .finally(() => { running--; });
      });
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(8000, '0.0.0.0', () => console.log(`connector ${connector.name} listening on 8000`));
}

function defaultInit() {
  return { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'gekko-connector', version: '1' } };
}

// 応答の本文（JSON か SSE）から、最後の JSON-RPC のメッセージを取り出す
function lastJsonRpc(text: string): Record<string, unknown> | undefined {
  const t = text.trim();
  if (t.startsWith('{')) { try { return JSON.parse(t); } catch { return undefined; } }
  let last: Record<string, unknown> | undefined;
  for (const line of t.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try { last = JSON.parse(line.slice(5)); } catch { /* 読めない行は飛ばす */ }
  }
  return last;
}

function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
}
