// AgentCore Runtime（AGUI プロトコル）で、本物の Claude Agent SDK を AG-UI のエージェントとして動かす。
//
// 認証の流れ:
//   Web アプリ（BFF）─Cognito JWT─▶ Gateway ─JWT_PASSTHROUGH─▶ Runtime（JWT を検証し、workload access token を作る）
//   → このサーバーが workload access token で AgentCore Identity から setup-token を取り出す
//   → Claude Code（Agent SDK の子プロセス）に CLAUDE_CODE_OAUTH_TOKEN として渡す
//
// つなぎ先（AWS MCP、GitHub の MCP）へは、ツール用 Gateway（MCP）を通してだけ出る（mcp-proxy.ts）。認証の付け方は Gateway の背後の
// 中継（packages/connectors）が受け持つ。このサーバーは、ユーザーの JWT を付けて Gateway を呼ぶだけで、外の認証情報を持たない。
// つなぎ先への同意が要るときは、中継が URL モードのエリシテーションを求め、Claude Code が onElicitation を呼ぶ。
// このサーバーは URL を AG-UI のイベント（gekko.connect_required）で画面に渡す。URL はモデルの文脈に入らない。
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
import { ROOT_CONTEXT, endSpan, requestContext, startInnerSpan, withContext } from './tracing.js';

const PORT = 8080;
const SUBSCRIPTION_PROVIDER = process.env.SUBSCRIPTION_PROVIDER ?? 'claude-subscription';
const MODEL = process.env.CLAUDE_MODEL; // 未指定なら Claude Code の既定
const MAX_TURNS = Number(process.env.MAX_TURNS ?? '6');
// 考える量。既定（未指定）では、モデルがほとんど考えず、思考の要約が画面に届かない（ノートの26節）
const EFFORT = (process.env.CLAUDE_EFFORT ?? 'xhigh') as 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const TOOLS_GATEWAY_URL = process.env.TOOLS_GATEWAY_URL ?? '';
const agentcore = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });

// ツール用 Gateway の、Claude Code から見える MCP サーバーの名前。ツールの名前は mcp__tools__<ターゲット>___<ツール> になる。
// どのツールを使わせるかは、つなぎ先の中継が決める（AWS は読み取りと文書の参照だけ）。
const TOOLS_SERVER = 'tools';


// エージェントの前提。利用者は、この Web サイト（gekko agent）にログインして話しかける。
// つなぎ先の性質（誰の権限で読むか）をここに書き、モデルが「このサイト」やツールの範囲を取り違えないようにする。
const SYSTEM_PROMPT = `あなたは「gekko agent」という Web サイトのアシスタントです。利用者は、このサイトにログインして話しかけています。
利用者が「このサイト」「サイト」と言ったときは、この gekko agent 自身を指します。URL を聞き返さないでください。

使えるツールは、ツール用の MCP サーバー（${TOOLS_SERVER}）の先にある、次のつなぎ先です。ツールの名前は <つなぎ先>___<ツール> の形です。
- status: このサイトの稼働状況（Gateway、Runtime、Lambda の呼び出し数とエラー）。誰が聞いても同じ内容です。
- activity: 話しかけている利用者本人の、このサイトでの操作の記録。他の人の記録は取れません。
- aws: このサイトが動いている AWS アカウントのリソース。利用者の代理として、読み取り専用のロールで読みます。
- github: 利用者本人の GitHub のアカウントの権限で読める、コード、Issue、コミット。
目的のツールが分からないときは、x_amz_bedrock_agentcore_search（ツールの検索）に、したいことを短い文で渡して探せます。

守ること:
- どのつなぎ先も読み取りだけです。作成、変更、削除はしません。手順を聞かれたら、実行のしかたを答えますが、実行はしません。
- 他の利用者の情報は取れません。頼まれたら、取れない理由を伝えます。
- GitHub に未接続のときは、画面に同意のリンクが出ます。利用者には、リンクを開いてつないでから、もう一度頼むよう伝えます。
- 日本語で、簡潔に答えます。考えるときも日本語で考えます（考えた内容の要約は、利用者の画面に出ます）。`;

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

// 受け取ったトークンの要約（記録用）。値と署名は残さない。中継の記録（packages/connectors/src/core.ts の tokenSummary）と同じ項目
function tokenSummary(c: Record<string, unknown>) {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
  return {
    tokenUse: str(c.token_use), clientId: str(c.client_id), aud: str(c.aud), scope: str(c.scope),
    iat: num(c.iat), exp: num(c.exp), jti: str(c.jti)?.slice(0, 8),
  };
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

type Proxy = Awaited<ReturnType<typeof startGatewayProxy>>;

// Runtime のセッション（microVM）は会話のスレッド1つに対応する。統合のインスタンスもセッションに1つだけ作る。
// 最初に来たユーザーに結びつけ、別のユーザーの JWT では使わせない。
// prep: セッションを作ったときの準備の時間（画面に出す）
type Context = { sub: string; adapter: ClaudeAgentAdapter; proxy?: Proxy; prep: { tokenMs: number; proxyMs: number } };
let context: Promise<Context> | undefined;
let running = 0;
// 実行中の応答にイベントを足す（onElicitation から使う）。実行のたびに差し替える。
let emit: ((e: BaseEvent) => void) | undefined;

async function createContext(sub: string, workloadToken: string, sessionId: string, bearer: string): Promise<Context> {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  const home = path.join(os.homedir(), 'sessions', safe);
  fs.mkdirSync(path.join(home, 'work'), { recursive: true });
  // 会話の記録の置き場所を、親（統合が再開の前に記録を探す）と子（Claude Code が記録を書く）でそろえる。
  // このプロセスは Runtime のセッション1つにだけ使うので、親の環境変数を書き換えてよい。
  const configDir = path.join(home, '.claude');
  process.env.CLAUDE_CONFIG_DIR = configDir;

  let t = Date.now();
  const token = await subscriptionToken(workloadToken);
  const tokenMs = Date.now() - t;
  t = Date.now();
  const proxy = TOOLS_GATEWAY_URL ? await startGatewayProxy(TOOLS_GATEWAY_URL) : undefined;
  const proxyMs = Date.now() - t;
  // Claude Code が接続を始める前に、JWT を入れておく
  proxy?.setBearer(bearer);
  const mcpServers: Record<string, { type: 'http'; url: string }> = proxy ? { [TOOLS_SERVER]: { type: 'http', url: proxy.url } } : {};

  const adapter = new ClaudeAgentAdapter({
    agentId: 'gekko-agent',
    cwd: path.join(home, 'work'),
    tools: [],                 // 組み込みツールは使わない（MCP のツールだけ）
    settingSources: [],        // ファイルの設定を読まない
    maxTurns: MAX_TURNS,
    systemPrompt: SYSTEM_PROMPT,
    // 思考を要約の文で受け取り、画面に出す（AG-UI の REASONING_MESSAGE_CONTENT になる）。既定では暗号化された形だけが届く。
    thinking: { type: 'adaptive', display: 'summarized' },
    effort: EFFORT,
    ...(MODEL ? { model: MODEL } : {}),
    mcpServers,
    strictMcpConfig: true,
    allowedTools: proxy ? [`mcp__${TOOLS_SERVER}`] : [],
    // つなぎ先への同意（URL モードのエリシテーション）。URL は画面にだけ渡し、モデルには渡さない。
    // 同意は利用者が画面で行うので、この実行では待たずに cancel を返す（同意のあと、利用者がもう一度頼めば使える）。
    onElicitation: async (request) => {
      const url = request.mode === 'url' && request.url?.startsWith('https://') ? request.url : undefined;
      console.log(JSON.stringify({ event: 'elicitation', sub, server: request.serverName, mode: request.mode ?? 'form', hasUrl: !!url }));
      if (url) emit?.({ type: EventType.CUSTOM, name: 'gekko.connect_required', value: { message: request.message, url } } as BaseEvent);
      return { action: 'cancel' };
    },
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
  return { sub, adapter, proxy, prep: { tokenMs, proxyMs } };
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
  if (!input.threadId || !input.runId || !Array.isArray(input.messages) || input.messages.length === 0) return sendJson(res, 400, { error: 'RunAgentInput is required' });
  // クライアントに実行の設定（resume、model、maxTurns など）を書き換えさせない
  input = { ...input, forwardedProps: {} };
  const encoder = new EventEncoder({ accept: header(req, 'Accept') });

  // 実行のスパン（受け取った要求の SERVER スパンの子）。setup-token の取り出しと MCP の要求は、この子にする。
  const runSpan = startInnerSpan('invoke_agent', requestContext(req.headers), {
    'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'gekko-agent', 'session.id': sessionId,
  });
  const fresh = !context; // このセッション（microVM）で最初の実行か
  const ctxStarted = Date.now();
  if (!context) context = withContext(runSpan.ctx, () => createContext(sub, workloadToken, sessionId, bearer)).catch((e) => { context = undefined; throw e; });
  let ctx: Context;
  try { ctx = await context; } catch (e) { endSpan(runSpan.span, 500, e); throw e; }
  if (ctx.sub !== sub) { endSpan(runSpan.span, 403); return sendJson(res, 403, { error: 'this session belongs to another user' }); }
  // ユーザーの JWT は実行のたびに新しいものに差し替える
  ctx.proxy?.setBearer(bearer);
  if (ctx.proxy) ctx.proxy.trace.length = 0;
  ctx.proxy?.setTraceContext(runSpan.ctx);

  const contextMs = Date.now() - ctxStarted;
  res.writeHead(200, { 'Content-Type': encoder.getContentType(), 'Cache-Control': 'no-cache' });
  const started = Date.now();
  const counts: Record<string, number> = {};
  const tools: string[] = [];
  let firstTextMs: number | undefined;
  running++;
  // AG-UI では RUN_STARTED が最初のイベントでなければならない。それより前に足すイベントは、RUN_STARTED のあとに送る。
  let runStarted = false;
  const pending: BaseEvent[] = [];
  const write = (e: BaseEvent) => { if (!res.writableEnded) res.write(encoder.encode(e)); };
  emit = (e) => { if (runStarted) write(e); else pending.push(e); };
  const custom = (name: string, value: unknown) => emit?.({ type: EventType.CUSTOM, name, value } as BaseEvent);
  // 画面で裏側を見せるための情報。トークン、JWT、利用者の ID は入れない。
  const sc = runSpan.span.spanContext();
  const traced = /^[0-9a-f]{32}$/.test(sc.traceId) && !/^0+$/.test(sc.traceId);
  custom('gekko.run_info', {
    sessionId, fresh, contextMs, prep: ctx.prep, model: MODEL ?? null, effort: EFFORT, maxTurns: MAX_TURNS,
    // X-Ray の形のトレース ID。sampled が false なら、記録されていない
    trace: traced ? { id: `1-${sc.traceId.slice(0, 8)}-${sc.traceId.slice(8)}`, sampled: (sc.traceFlags & 1) === 1, region: process.env.AWS_REGION } : null,
  });
  // ツール用 Gateway への要求を、1件ずつ画面へ送る（メソッド名、ツール名、状態コード、時間だけ）
  ctx.proxy?.setOnTrace((t) => custom('gekko.mcp', { ...t, at: Date.now() - started }));
  try {
    await new Promise<void>((resolve) => {
      const sub$ = ctx.adapter.run(input).subscribe({
        next: (e: BaseEvent) => {
          counts[e.type] = (counts[e.type] ?? 0) + 1;
          if (e.type === EventType.TEXT_MESSAGE_CONTENT && firstTextMs === undefined) firstTextMs = Date.now() - started;
          if (e.type === EventType.TOOL_CALL_START) tools.push((e as BaseEvent & { toolCallName?: string }).toolCallName ?? '?');
          write(sanitize(e));
          if (e.type === EventType.RUN_STARTED) { runStarted = true; for (const p of pending.splice(0)) write(p); }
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
    emit = undefined;
    ctx.proxy?.setOnTrace(undefined);
    ctx.proxy?.setTraceContext(ROOT_CONTEXT);
    endSpan(runSpan.span, res.statusCode);
    res.end();
    console.log(JSON.stringify({
      event: 'run', sub, sessionId, threadId: input.threadId, runId: input.runId,
      elapsedMs: Date.now() - started, firstTextMs, counts, tools, token: tokenSummary(claims),
      gatewayTrace: ctx.proxy?.trace,
    }));
  }
}

// アダプターが送る Claude Code の初期化の情報（CUSTOM system:init）は、画面に要る項目だけに絞る。
// 元の中身には作業ディレクトリや、MCP の接続先（ローカルの中継の URL。推測されにくい値を含む）が入りうる。
function sanitize(e: BaseEvent): BaseEvent {
  const c = e as BaseEvent & { name?: string; value?: Record<string, unknown> };
  if (e.type !== EventType.CUSTOM || c.name !== 'system:init' || !c.value) return e;
  const v = c.value;
  const servers = Array.isArray(v.mcp_servers) ? (v.mcp_servers as { name?: string; status?: string }[]).map((m) => ({ name: m.name, status: m.status })) : [];
  return { ...c, value: {
    model: v.model, claude_code_version: v.claude_code_version, permissionMode: v.permissionMode,
    tools: Array.isArray(v.tools) ? (v.tools as string[]).length : undefined, mcp_servers: servers,
  } } as BaseEvent;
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
