// AgentCore Runtime（HTTP プロトコル）で、本物の Claude Agent SDK を動かすエージェント。
//
// 認証の流れ:
//   クライアント ─Cognito JWT─▶ Gateway ─JWT_PASSTHROUGH─▶ Runtime（JWT を検証し、workload access token を作る）
//   → このサーバーが workload access token で AgentCore Identity から setup-token を取り出す
//   → Claude Code（Agent SDK の子プロセス）に CLAUDE_CODE_OAUTH_TOKEN として渡す
//
// setup-token はプロセスのメモリと子プロセスの環境変数にだけ置く。ログやレスポンスには出さない。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { BedrockAgentCoreClient, GetResourceApiKeyCommand } from '@aws-sdk/client-bedrock-agentcore';

const PORT = 8080;
const SUBSCRIPTION_PROVIDER = process.env.SUBSCRIPTION_PROVIDER ?? 'claude-subscription';
const MODEL = process.env.CLAUDE_MODEL; // 未指定なら Claude Code の既定
const MAX_TURNS = Number(process.env.MAX_TURNS ?? '4');
const agentcore = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });

type Invocation = { prompt?: string };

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

async function runAgent(prompt: string, oauthToken: string, sessionId: string) {
  const home = sessionHome(sessionId);
  const started = Date.now();
  const summary: Record<string, unknown> = {};
  let resultText = '';

  const messages = query({
    prompt,
    options: {
      cwd: path.join(home, 'work'),
      tools: [],                 // 段階1の最初は組み込みツールを使わない
      settingSources: [],        // ファイルの設定を読まない
      maxTurns: MAX_TURNS,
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
  return { text: resultText, ...summary, elapsedMs: Date.now() - started };
}

async function handleInvocation(req: http.IncomingMessage, body: Invocation) {
  const workloadToken = header(req, 'WorkloadAccessToken');
  if (!workloadToken) return { status: 401, body: { error: 'workload access token missing' } };
  const bearer = (header(req, 'Authorization') ?? '').replace(/^Bearer /, '');
  const user = bearer ? claimsOf(bearer) : {};
  const sessionId = header(req, 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id') ?? 'default';
  const prompt = body.prompt?.trim();
  if (!prompt) return { status: 400, body: { error: 'prompt is required' } };

  const token = await subscriptionToken(workloadToken);
  const out = await runAgent(prompt, token, sessionId);
  console.log(JSON.stringify({ event: 'invocation', user: user.sub, sessionId, elapsedMs: out.elapsedMs }));
  return { status: 200, body: { user: { sub: user.sub, username: user.username }, ...out } };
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
