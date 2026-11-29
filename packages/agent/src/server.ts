// AgentCore Runtime（HTTP プロトコル）で、本物の Claude Agent SDK を動かすエージェント。
//
// 認証の流れ:
//   クライアント ─Cognito JWT─▶ Gateway ─JWT_PASSTHROUGH─▶ Runtime（JWT を検証し、workload access token を作る）
//   → このサーバーが workload access token で AgentCore Identity から setup-token を取り出す
//   → Claude Code（Agent SDK の子プロセス）に CLAUDE_CODE_OAUTH_TOKEN として渡す
//   → 同じ workload access token で、ユーザーのロールセッションを得る（B5、aws-session.ts）
//   → Claude Code の MCP のリクエストを、ローカルの中継がそのロールセッションで署名して AWS MCP Server へ送る（mcp-proxy.ts）
//
// setup-token はプロセスのメモリと子プロセスの環境変数にだけ置く。AWS の認証情報は子プロセスにも渡さない。
// どちらもログやレスポンスには出さない。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { BedrockAgentCoreClient, GetResourceApiKeyCommand } from '@aws-sdk/client-bedrock-agentcore';
import { userRoleSession } from './aws-session.js';
import { startMcpProxy, MCP_MODES, type McpMode } from './mcp-proxy.js';

const PORT = 8080;
const SUBSCRIPTION_PROVIDER = process.env.SUBSCRIPTION_PROVIDER ?? 'claude-subscription';
const MODEL = process.env.CLAUDE_MODEL; // 未指定なら Claude Code の既定
const MAX_TURNS = Number(process.env.MAX_TURNS ?? '4');
const DEFAULT_MCP_MODE = (process.env.MCP_MODE ?? 'direct') as McpMode;
const agentcore = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });

// AWS MCP Server のツールのうち、使わせるもの（読み取りと文書の参照）。presigned URL の発行は使わせない。
const AWS_MCP_TOOLS = ['run_script', 'get_tasks', 'list_regions', 'get_regional_availability', 'search_documentation', 'read_documentation', 'retrieve_skill']
  .map((t) => `mcp__aws__aws___${t}`);

type Invocation = { prompt?: string; mcp?: McpMode | 'none' };
type Mcp = { url: string };
type ToolCall = { name: string; isError?: boolean };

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

// セッションごとに HOME と作業ディレクトリを分ける（Runtime はセッションごとに microVM が分かれるが、念のため）
function sessionHome(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  const dir = path.join(os.homedir(), 'sessions', safe);
  fs.mkdirSync(path.join(dir, 'work'), { recursive: true });
  return dir;
}

async function runAgent(prompt: string, oauthToken: string, sessionId: string, mcp?: Mcp) {
  const home = sessionHome(sessionId);
  const started = Date.now();
  const summary: Record<string, unknown> = {};
  let resultText = '';
  const toolCalls = new Map<string, ToolCall>();

  const messages = query({
    prompt,
    options: {
      cwd: path.join(home, 'work'),
      tools: [],                 // 組み込みツールは使わない（MCP のツールだけ）
      settingSources: [],        // ファイルの設定を読まない
      maxTurns: MAX_TURNS,
      ...(mcp ? {
        mcpServers: { aws: { type: 'http' as const, url: mcp.url } },
        strictMcpConfig: true,
        allowedTools: AWS_MCP_TOOLS,
        disallowedTools: ['mcp__aws__aws___get_presigned_url'],
      } : {}),
      ...(MODEL ? { model: MODEL } : {}),
      // env は子プロセスの環境を丸ごと置き換える。AWS の認証情報などは渡さない。
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CODE_OAUTH_TOKEN: oauthToken,
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_AGENT_SDK_CLIENT_APP: 'gekko-agentcore-poc/0.1',
      },
      stderr: (line: string) => {
        // トークンが混ざる可能性がある行は捨てる
        if (!/sk-ant-|authorization/i.test(line)) console.error(`[claude] ${line.trimEnd()}`);
      },
    },
  });

  for await (const m of messages as AsyncIterable<SDKMessage>) {
    if (m.type === 'system' && m.subtype === 'init') {
      summary.init = { model: m.model, apiKeySource: m.apiKeySource, tools: m.tools, mcpServers: m.mcp_servers, claudeCodeVersion: m.claude_code_version };
    } else if (m.type === 'assistant') {
      for (const b of m.message.content) if (b.type === 'tool_use') toolCalls.set(b.id, { name: b.name });
    } else if (m.type === 'user' && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (typeof b === 'object' && b.type === 'tool_result') {
          const c = toolCalls.get(b.tool_use_id);
          if (c) c.isError = Boolean(b.is_error);
        }
      }
    } else if (m.type === 'result') {
      summary.result = {
        subtype: m.subtype,
        isError: m.is_error,
        numTurns: m.num_turns,
        durationMs: m.duration_ms,
        totalCostUsd: m.total_cost_usd,
        usage: m.usage,
      };
      if (m.subtype === 'success') resultText = m.result;
    }
  }
  return { text: resultText, ...summary, toolCalls: [...toolCalls.values()], elapsedMs: Date.now() - started };
}

async function handleInvocation(req: http.IncomingMessage, body: Invocation) {
  const workloadToken = header(req, 'WorkloadAccessToken');
  if (!workloadToken) return { status: 401, body: { error: 'workload access token missing' } };
  const bearer = (header(req, 'Authorization') ?? '').replace(/^Bearer /, '');
  const user = bearer ? claimsOf(bearer) : {};
  const sessionId = header(req, 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id') ?? 'default';
  const prompt = body.prompt?.trim();
  if (!prompt) return { status: 400, body: { error: 'prompt is required' } };

  const mode = body.mcp ?? DEFAULT_MCP_MODE;
  if (mode !== 'none' && !MCP_MODES.includes(mode)) return { status: 400, body: { error: `unknown mcp mode ${mode}` } };

  const [token, role] = await Promise.all([
    subscriptionToken(workloadToken),
    mode === 'none' ? Promise.resolve(undefined) : userRoleSession(agentcore, workloadToken, sessionId),
  ]);
  const proxy = role && mode !== 'none' ? await startMcpProxy(mode, role.credentials) : undefined;
  try {
    const out = await runAgent(prompt, token, sessionId, proxy && { url: proxy.url });
    const mcp = proxy && role ? { mode, upstream: proxy.upstream, assumedRoleArn: role.assumedRoleArn, sourceIdentity: role.sourceIdentity, trace: proxy.trace } : { mode };
    console.log(JSON.stringify({ event: 'invocation', user: user.sub, sessionId, mcp: { mode, assumedRoleArn: role?.assumedRoleArn, sourceIdentity: role?.sourceIdentity, trace: proxy?.trace }, toolCalls: out.toolCalls, elapsedMs: out.elapsedMs }));
    return { status: 200, body: { user: { sub: user.sub, username: user.username }, mcp, ...out } };
  } finally {
    await proxy?.close();
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'Healthy' }));
    return;
  }
  if (req.method === 'POST' && req.url?.startsWith('/invocations')) {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      try {
        const body = raw ? (JSON.parse(raw) as Invocation) : {};
        const r = await handleInvocation(req, body);
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r.body));
      } catch (e) {
        const err = e as Error;
        console.error(JSON.stringify({ event: 'error', name: err.name, message: err.message }));
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.name, message: err.message }));
      }
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(PORT, '0.0.0.0', () => console.log(`agent listening on ${PORT}`));
