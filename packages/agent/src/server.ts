// AgentCore Runtime（AGUI プロトコル）で、本物の Claude Agent SDK を AG-UI のエージェントとして動かす。
//
// 認証の流れ:
//   Web アプリ（BFF）─Cognito JWT─▶ Gateway ─JWT_PASSTHROUGH─▶ Runtime（JWT を検証し、workload access token を作る）
//   → このサーバーが workload access token で AgentCore Identity から setup-token を取り出す
//   → Claude Code（Agent SDK の子プロセス）に CLAUDE_CODE_OAUTH_TOKEN として渡す
//
// つなぎ先（AWS MCP、GitHub の MCP）へは、Gateway を通してだけ出る（mcp-proxy.ts）。認証の付け方は Gateway の背後の中継
// （packages/connectors）が受け持つ。このサーバーは、ユーザーの JWT を付けて Gateway を呼ぶだけで、外の認証情報を持たない。
//
// 入出力は AG-UI: POST /invocations に RunAgentInput を受け取り、text/event-stream でイベントを返す。
// AG-UI への変換は公式の @ag-ui/claude-agent-sdk（ClaudeAgentAdapter）に任せる。
//
// setup-token はプロセスのメモリと子プロセスの環境変数にだけ置く。ユーザーの JWT は子プロセスに渡さない。
// どちらもログやレスポンスには出さない。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeAgentAdapter } from '@ag-ui/claude-agent-sdk';
import { EventEncoder } from '@ag-ui/encoder';
import { EventType, type BaseEvent, type RunAgentInput } from '@ag-ui/core';
import { BedrockAgentCoreClient, GetResourceApiKeyCommand } from '@aws-sdk/client-bedrock-agentcore';
import { startGatewayProxy } from './mcp-proxy.js';

const PORT = 8080;
const SUBSCRIPTION_PROVIDER = process.env.SUBSCRIPTION_PROVIDER ?? 'claude-subscription';
const MODEL = process.env.CLAUDE_MODEL; // 未指定なら Claude Code の既定
const MAX_TURNS = Number(process.env.MAX_TURNS ?? '6');
const CONNECTOR_GATEWAY_URL = process.env.CONNECTOR_GATEWAY_URL ?? '';
const agentcore = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });

// つなぎ先: MCP サーバーの名前（Claude Code から見える名前）と、Gateway のターゲットの名前
const CONNECTORS = [
  { name: 'aws', target: 'aws-mcp' },
  { name: 'github', target: 'github-mcp' },
];
// AWS MCP Server のツールのうち、使わせるもの（読み取りと文書の参照）。presigned URL の発行は使わせない。
const AWS_MCP_TOOLS = ['run_script', 'get_tasks', 'list_regions', 'get_regional_availability', 'search_documentation', 'read_documentation', 'retrieve_skill']
  .map((t) => `mcp__aws__aws___${t}`);

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

function claimsOf(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));
}

async function subscriptionToken(workloadToken: string): Promise<string> {
  const r = await agentcore.send(new GetResourceApiKeyCommand({
    workloadIdentityToken: workloadToken,
    resourceCredentialProviderName: SUBSCRIPTION_PROVIDER,
  }));
  if (!r.apiKey) throw new Error('subscription token not found in AgentCore Identity');
  return r.apiKey;
}

// つなぎ先の Runtime のセッション ID（つなぎ先ごと、会話ごと）
const connectorSession = (target: string, sessionId: string) => `${target}-${sessionId}`.slice(0, 200);

type Proxy = Awaited<ReturnType<typeof startGatewayProxy>>;

// Runtime のセッション（microVM）は会話のスレッド1つに対応する。統合のインスタンスもセッションに1つだけ作る。
// 最初に来たユーザーに結びつけ、別のユーザーの JWT では使わせない。
type Context = { sub: string; adapter: ClaudeAgentAdapter; proxies: Proxy[] };
let context: Promise<Context> | undefined;
let running = 0;

async function createContext(sub: string, workloadToken: string, sessionId: string): Promise<Context> {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  const home = path.join(os.homedir(), 'sessions', safe);
  fs.mkdirSync(path.join(home, 'work'), { recursive: true });
  // 会話の記録の置き場所を、親（統合が再開の前に記録を探す）と子（Claude Code が記録を書く）でそろえる。
  // このプロセスは Runtime のセッション1つにだけ使うので、親の環境変数を書き換えてよい。
  const configDir = path.join(home, '.claude');
  process.env.CLAUDE_CONFIG_DIR = configDir;

  const token = await subscriptionToken(workloadToken);
  const proxies = CONNECTOR_GATEWAY_URL
    ? await Promise.all(CONNECTORS.map((c) => startGatewayProxy(c.target, CONNECTOR_GATEWAY_URL, connectorSession(c.target, sessionId))))
    : [];
  const mcpServers = Object.fromEntries(CONNECTORS.map((c, i) => [c.name, proxies[i]]).filter(([, p]) => p)
    .map(([name, p]) => [name, { type: 'http' as const, url: (p as Proxy).url }]));

  const adapter = new ClaudeAgentAdapter({
    agentId: 'gekko-agent',
    cwd: path.join(home, 'work'),
    tools: [],                 // 組み込みツールは使わない（MCP のツールだけ）
    settingSources: [],        // ファイルの設定を読まない
    maxTurns: MAX_TURNS,
    ...(MODEL ? { model: MODEL } : {}),
    mcpServers,
    strictMcpConfig: true,
    allowedTools: proxies.length ? [...AWS_MCP_TOOLS, 'mcp__github'] : [],
    disallowedTools: ['mcp__aws__aws___get_presigned_url'],
    // env は子プロセスの環境を丸ごと置き換える。AWS の認証情報やユーザーの JWT は渡さない。
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_CODE_OAUTH_TOKEN: token,
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_AGENT_SDK_CLIENT_APP: 'gekko-agentcore-poc/0.3',
    },
    stderr: (line: string) => {
      // トークンが混ざる可能性がある行は捨てる
      if (!/sk-ant-|authorization/i.test(line)) console.error(`[claude] ${line.trimEnd()}`);
    },
  });
  return { sub, adapter, proxies };
}

// つなぎ先の状態を、Gateway 経由で問い合わせる（独自のメソッド gekko/status）
async function connectorStatuses(bearer: string, sessionId: string, proxies?: Proxy[]) {
  const list = proxies ?? await Promise.all(CONNECTORS.map((c) => startGatewayProxy(c.target, CONNECTOR_GATEWAY_URL, connectorSession(c.target, sessionId))));
  try {
    return await Promise.all(list.map(async (p) => {
      p.setBearer(bearer);
      try { return (await p.status()) ?? { provider: p.target, status: 'error' }; }
      catch (e) { return { provider: p.target, status: 'error', reasons: [(e as Error).message] }; }
    }));
  } finally {
    if (!proxies) await Promise.all(list.map((p) => p.close()));
  }
}

async function handleInvocation(req: http.IncomingMessage, res: http.ServerResponse, raw: string) {
  const workloadToken = header(req, 'WorkloadAccessToken');
  if (!workloadToken) return sendJson(res, 401, { error: 'workload access token missing' });
  const bearer = (header(req, 'Authorization') ?? '').replace(/^Bearer /, '');
  const claims = bearer ? claimsOf(bearer) : {}; // Runtime の authorizer で検証済み
  const sub = String(claims.sub ?? '');
  if (!sub) return sendJson(res, 401, { error: 'user not identified' });
  const sessionId = header(req, 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id') ?? 'default';

  let input: RunAgentInput;
  try { input = JSON.parse(raw) as RunAgentInput; } catch { return sendJson(res, 400, { error: 'invalid json' }); }
  if (!input.threadId || !input.runId || !Array.isArray(input.messages)) return sendJson(res, 400, { error: 'RunAgentInput is required' });
  // クライアントに実行の設定（resume、model、maxTurns など）を書き換えさせない
  input = { ...input, forwardedProps: {} };
  const encoder = new EventEncoder({ accept: header(req, 'Accept') });

  // メッセージが空の実行は「状態の確認」として扱う。Claude を呼ばず、つなぎ先の状態だけを返して終わる。
  if (input.messages.length === 0) {
    res.writeHead(200, { 'Content-Type': encoder.getContentType(), 'Cache-Control': 'no-cache' });
    res.write(encoder.encode({ type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId } as BaseEvent));
    if (CONNECTOR_GATEWAY_URL) {
      for (const s of await connectorStatuses(bearer, sessionId)) {
        console.log(JSON.stringify({ event: 'connection', sub, provider: s.provider, status: s.status, statusOnly: true }));
        res.write(encoder.encode({ type: EventType.CUSTOM, name: 'gekko.connection', value: s } as BaseEvent));
      }
    }
    res.write(encoder.encode({ type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId } as BaseEvent));
    res.end();
    return;
  }

  if (!context) context = createContext(sub, workloadToken, sessionId).catch((e) => { context = undefined; throw e; });
  const ctx = await context;
  if (ctx.sub !== sub) return sendJson(res, 403, { error: 'this session belongs to another user' });
  // ユーザーの JWT は実行のたびに新しいものに差し替え、つなぎ先の状態を確かめる
  for (const p of ctx.proxies) p.trace.length = 0;
  const connections = ctx.proxies.length ? await connectorStatuses(bearer, sessionId, ctx.proxies) : [];
  for (const s of connections) console.log(JSON.stringify({ event: 'connection', sub, provider: s.provider, status: s.status }));

  res.writeHead(200, { 'Content-Type': encoder.getContentType(), 'Cache-Control': 'no-cache' });
  const started = Date.now();
  const counts: Record<string, number> = {};
  const tools: string[] = [];
  let firstTextMs: number | undefined;
  running++;
  try {
    await new Promise<void>((resolve) => {
      const sub$ = ctx.adapter.run(input).subscribe({
        next: (e: BaseEvent) => {
          counts[e.type] = (counts[e.type] ?? 0) + 1;
          if (e.type === EventType.TEXT_MESSAGE_CONTENT && firstTextMs === undefined) firstTextMs = Date.now() - started;
          if (e.type === EventType.TOOL_CALL_START) tools.push((e as BaseEvent & { toolCallName?: string }).toolCallName ?? '?');
          res.write(encoder.encode(e));
          // 接続の状態は、RUN_STARTED の直後に画面へ送る（AG-UI では最初のイベントが RUN_STARTED でなければならない）
          if (e.type === EventType.RUN_STARTED) {
            for (const c of connections) res.write(encoder.encode({ type: EventType.CUSTOM, name: 'gekko.connection', value: c } as BaseEvent));
          }
        },
        error: (err: Error) => {
          res.write(encoder.encode({ type: EventType.RUN_ERROR, message: err.message } as BaseEvent));
          resolve();
        },
        complete: () => resolve(),
      });
      res.on('close', () => sub$.unsubscribe()); // クライアントが切ったら止める
    });
  } finally {
    running--;
    res.end();
    console.log(JSON.stringify({
      event: 'run', sub, sessionId, threadId: input.threadId, runId: input.runId,
      elapsedMs: Date.now() - started, firstTextMs, counts, tools,
      gatewayTrace: Object.fromEntries(ctx.proxies.map((p) => [p.target, p.trace])),
    }));
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/ping') {
    // 実行中は HealthyBusy を返し、待機時間の上限でセッションが切られないようにする
    return sendJson(res, 200, { status: running > 0 ? 'HealthyBusy' : 'Healthy' });
  }
  if (req.method === 'POST' && req.url?.startsWith('/invocations')) {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      handleInvocation(req, res, raw).catch((e: Error) => {
        console.error(JSON.stringify({ event: 'error', name: e.name, message: e.message }));
        if (!res.headersSent) sendJson(res, 500, { error: e.name, message: e.message });
        else res.end();
      });
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(PORT, '0.0.0.0', () => console.log(`agent listening on ${PORT}`));
