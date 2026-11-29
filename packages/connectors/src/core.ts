// つなぎ先への中継（connector）の共通の土台。AgentCore Runtime（HTTP プロトコル）で動き、Gateway の背後に置く。
//
//   エージェント ─ユーザーの JWT─▶ Gateway ─JWT_PASSTHROUGH─▶ この中継 ─認証を付けて─▶ つなぎ先の MCP サーバー
//
// - POST /invocations で MCP の JSON-RPC（1件ずつ）を受け、上流（つなぎ先の MCP サーバー）へ認証を付けて送り、応答を返す。
// - 認証の付け方（AWS は B5 + SigV4、GitHub は 3LO + 照合 + Bearer）は、つなぎ先ごとの部分（Connector）が決める。
// - 上流とのセッション（Mcp-Session-Id）は、このプロセスのメモリで持つ。Runtime のセッション1つが、エージェントの会話1つに
//   対応するので、エージェントの側にはセッションのない MCP サーバーとして見せる（ヘッダーが Gateway と Runtime を通るかに頼らない）。
// - 使えないとき（未接続、照合に通らない、認証情報を作れない）は、ツールのない MCP サーバーとして答える。
// - 独自のメソッド gekko/status で、接続の状態を返す。
// - 記録には、ユーザー（sub）、つなぎ先、JSON-RPC のメソッドとツールの名前、上流の状態コード、時間だけを残す。
import http from 'node:http';

export type ConnectionEvent = {
  provider: string;
  status: 'connected' | 'not_connected' | 'rejected' | 'error';
  grantedBy?: 'operator' | 'user';
  access?: string;
  authorizationUrl?: string;
  reasons?: string[];
  login?: string;
};

// 1件のリクエストの文脈。Runtime が、検証済みの JWT と workload access token を渡す。
export type CallContext = {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  workloadToken: string;
  sessionId: string;
};

// 上流へのリクエストに付けるもの。undefined なら上流に送らない（ツールのない MCP サーバーとして答える）。
export type Upstream = { url: URL; headers: (body: string, extra: Record<string, string>) => Promise<Record<string, string>> };

export type Connector = {
  name: string;
  // 接続の状態を確かめる（照合を含む）。使えるときだけ upstream を返す。
  resolve: (ctx: CallContext) => Promise<{ event: ConnectionEvent; upstream?: Upstream }>;
};

const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}
function rpcName(msg: { method?: string; params?: { name?: string } }): string {
  return msg.method === 'tools/call' ? `tools/call:${msg.params?.name}` : String(msg.method ?? '(response)');
}

export function startConnector(connector: Connector) {
  let owner: string | undefined;           // このプロセス（Runtime のセッション）を使うユーザー
  let upstreamSession: string | undefined; // 上流の Mcp-Session-Id
  let initializeParams: unknown;           // 上流のセッションを作り直すときに使う
  let running = 0;

  async function send(up: Upstream, body: string): Promise<Response> {
    const extra: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (upstreamSession) extra['mcp-session-id'] = upstreamSession;
    return fetch(up.url, { method: 'POST', headers: await up.headers(body, extra), body });
  }

  // 上流とのセッションを作る（initialize と initialized の通知）
  async function openSession(up: Upstream, id: unknown, params: unknown): Promise<Response> {
    upstreamSession = undefined;
    const res = await send(up, JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params }));
    upstreamSession = res.headers.get('mcp-session-id') ?? undefined;
    if (res.ok) {
      const note = await send(up, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
      await note.body?.cancel();
    }
    return res;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, raw: string) {
    const started = Date.now();
    const bearer = (header(req, 'Authorization') ?? '').replace(/^Bearer /, '');
    const claims = bearer ? claimsOf(bearer) : {}; // Runtime の authorizer で検証済み
    const workloadToken = header(req, 'WorkloadAccessToken');
    const sub = String(claims.sub ?? '');
    if (!sub || !workloadToken) return json(res, 401, { error: 'user not identified' });
    owner ??= sub;
    if (owner !== sub) return json(res, 403, { error: 'this session belongs to another user' });
    const ctx: CallContext = {
      sub,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      emailVerified: claims.email_verified === true,
      workloadToken,
      sessionId: header(req, 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id') ?? 'default',
    };

    let msg: { jsonrpc?: string; id?: unknown; method?: string; params?: { name?: string } };
    try { msg = JSON.parse(raw); } catch { return json(res, 400, { error: 'invalid json' }); }
    const log = (extra: Record<string, unknown>) => console.log(JSON.stringify({ event: 'mcp', connector: connector.name, sub, rpc: rpcName(msg), ms: Date.now() - started, ...extra }));

    const { event, upstream } = await connector.resolve(ctx);

    // 独自のメソッド: 接続の状態
    if (msg.method === 'gekko/status') {
      log({ status: event.status, reasons: event.reasons });
      return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: event });
    }

    // 使えないときは、ツールのない MCP サーバーとして答える
    if (!upstream) {
      log({ status: event.status, upstream: 'none' });
      return answerEmpty(msg, res, connector.name);
    }

    // initialize は上流のセッションを作る。応答から Mcp-Session-Id は外して返す（エージェントにはセッションのない形に見せる）
    let up: Response;
    if (msg.method === 'initialize') {
      initializeParams = msg.params;
      up = await openSession(upstream, msg.id, msg.params);
    } else if (msg.id === undefined) {
      // 通知は、上流のセッションを作るときに送り済み。ほかの通知だけを転送する。
      if (msg.method === 'notifications/initialized') { log({ status: 'skipped' }); res.writeHead(202).end(); return; }
      up = await send(upstream, raw);
    } else {
      if (!upstreamSession) await (await openSession(upstream, 0, initializeParams ?? defaultInit())).body?.cancel();
      up = await send(upstream, raw);
      // 上流のセッションが切れていたら、作り直して1回だけやり直す
      if (up.status === 404 || up.status === 400) {
        await up.body?.cancel();
        await (await openSession(upstream, 0, initializeParams ?? defaultInit())).body?.cancel();
        up = await send(upstream, raw);
      }
    }
    log({ status: event.status, upstreamStatus: up.status });
    res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
    if (up.body) for await (const c of up.body) res.write(c);
    res.end();
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/ping') return json(res, 200, { status: running > 0 ? 'HealthyBusy' : 'Healthy' });
    if (req.method === 'POST' && req.url?.startsWith('/invocations')) {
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
  server.listen(8080, '0.0.0.0', () => console.log(`connector ${connector.name} listening on 8080`));
}

function defaultInit() {
  return { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gekko-connector', version: '0' } };
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

// 上流に送らないときの、ツールのない MCP サーバーとしての最小の応答
function answerEmpty(msg: { id?: unknown; method?: string }, res: http.ServerResponse, name: string) {
  if (msg.id === undefined) { res.writeHead(202).end(); return; } // 通知
  const result = msg.method === 'initialize'
    ? { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: `${name}-not-connected`, version: '0' } }
    : msg.method === 'tools/list' ? { tools: [] }
    : undefined;
  json(res, 200, result ? { jsonrpc: '2.0', id: msg.id, result } : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not connected' } });
}
