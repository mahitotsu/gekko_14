// connector-github: GitHub の公式のリモートの MCP サーバーへの中継。
//
// - AgentCore Identity の 3LO（USER_FEDERATION）で、ユーザーの GitHub のトークンを得る。トークンは、この中継の workload identity に
//   ひも付いて保管される。同意がまだなら、同意の URL を返す（status: not_connected）。
// - トークンを使う前に照合する。照合の条件（CHECKS）をすべて満たしたときだけ使う（status: connected）。
//   満たさなければ使わず、同意をやり直すための URL を返す（status: rejected）。forceAuthentication で呼ぶので、保管庫のトークンは消える。
// - 上流には、Bearer のトークンと、読み取りだけ・使う機能を絞るヘッダーを付ける。
// - 使えないときの tools/list には、上流の一覧の写し（github-tools.json、scripts/snapshot-github-tools.mjs で作る）を返す。
//   ツールが呼ばれたら、core が同意の URL を URL モードのエリシテーション（-32042）で返す。
// 照合の条件は差し替えられる。本番の SAML SSO では、IdP の ID（GitHub Enterprise Cloud の externalIdentities）で照合する条件にする。
// トークンとメールアドレスの値は、ログにも応答にも出さない。
import { BedrockAgentCoreClient, GetResourceOauth2TokenCommand } from '@aws-sdk/client-bedrock-agentcore';
import { startConnector, type CallContext, type ConnectionEvent, type McpTool, type Upstream } from './core.js';
import snapshot from './github-tools.json' with { type: 'json' };
import { traced } from './tracing.js';

const agentcore = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });
const PROVIDER = process.env.GITHUB_PROVIDER ?? 'github';
const ORG = process.env.GITHUB_ORG ?? '';
const RETURN_URL = process.env.CONNECT_RETURN_URL ?? '';
const endpoint = new URL(process.env.GITHUB_MCP_URL ?? 'https://api.githubcopilot.com/mcp/');
// 読み取りだけ。使う機能もリポジトリ、Issue、自分の情報に絞る。
const FIXED_HEADERS = { 'X-MCP-Readonly': 'true', 'X-MCP-Toolsets': 'context,repos,issues' };
const VERIFIED_TTL_MS = 5 * 60_000; // 照合に通った結果を使い回す時間

type GithubFacts = { login: string; verifiedEmails: string[]; orgState?: string };
type Check = { name: string; test: (ctx: CallContext, gh: GithubFacts) => string | undefined }; // 失敗なら理由を返す

const CHECKS: Check[] = [
  {
    name: 'email',
    test: (ctx, gh) => {
      if (!ctx.email || ctx.emailVerified !== true) return 'ログインしたユーザーに、確認済みのメールアドレスがない';
      const mine = ctx.email.toLowerCase();
      return gh.verifiedEmails.some((e) => e.toLowerCase() === mine) ? undefined : 'GitHub の確認済みのメールアドレスに、ログインしたユーザーのメールアドレスがない';
    },
  },
  {
    name: 'org',
    test: (_ctx, gh) => (gh.orgState === 'active' ? undefined : `許可した Organization（${ORG}）に所属していない`),
  },
];

async function github<T>(token: string, path: string): Promise<{ status: number; body?: T }> {
  // スパンの名前には、パスの形だけを入れる（Organization の名前は入れない）
  const route = path.replace(/\/orgs\/[^/]+$/, '/orgs/{org}');
  const res = await traced(`GET ${route}`, 'GitHub API', { 'http.request.method': 'GET', 'server.address': 'api.github.com', 'url.template': route }, () => fetch(`https://api.github.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'gekko-connector' },
  }), (r) => r.status);
  return { status: res.status, body: res.ok ? await res.json() as T : undefined };
}

async function factsOf(token: string): Promise<GithubFacts> {
  const [user, emails, membership] = await Promise.all([
    github<{ login: string }>(token, '/user'),
    github<{ email: string; verified: boolean }[]>(token, '/user/emails'),
    github<{ state: string }>(token, `/user/memberships/orgs/${encodeURIComponent(ORG)}`),
  ]);
  if (!user.body) throw new Error(`GitHub /user returned ${user.status}`);
  return { login: user.body.login, verifiedEmails: (emails.body ?? []).filter((e) => e.verified).map((e) => e.email), orgState: membership.body?.state };
}

let verified: { token: string; login: string; at: number } | undefined;

async function resolveGithub(ctx: CallContext): Promise<{ event: ConnectionEvent; token?: string }> {
  if (verified && Date.now() - verified.at < VERIFIED_TTL_MS) {
    return { event: { provider: 'github', status: 'connected', login: verified.login }, token: verified.token };
  }
  verified = undefined;
  const request = (forceAuthentication: boolean) => traced('BedrockAgentCore.GetResourceOauth2Token', 'AWS::BedrockAgentCore', { 'rpc.system': 'aws-api', 'rpc.service': 'BedrockAgentCore', 'rpc.method': 'GetResourceOauth2Token' }, () => agentcore.send(new GetResourceOauth2TokenCommand({
    workloadIdentityToken: ctx.workloadToken,
    resourceCredentialProviderName: PROVIDER,
    oauth2Flow: 'USER_FEDERATION',
    scopes: [], // GitHub App の権限は App の設定で決まる
    resourceOauth2ReturnUrl: RETURN_URL,
    forceAuthentication,
  })));
  let r;
  try { r = await request(false); } catch (e) {
    return { event: { provider: 'github', status: 'error', reasons: [`${(e as Error).name}: ${(e as Error).message}`] } };
  }
  if (!r.accessToken) return { event: { provider: 'github', status: 'not_connected', authorizationUrl: r.authorizationUrl } };

  let facts: GithubFacts;
  try { facts = await factsOf(r.accessToken); } catch (e) {
    return { event: { provider: 'github', status: 'error', reasons: [(e as Error).message] } };
  }
  const reasons = CHECKS.map((c) => c.test(ctx, facts)).filter((x): x is string => !!x);
  if (reasons.length === 0) {
    verified = { token: r.accessToken, login: facts.login, at: Date.now() };
    return { event: { provider: 'github', status: 'connected', login: facts.login }, token: r.accessToken };
  }
  // 照合に通らなければ、トークンは使わない。同意をやり直す URL を作る（このとき保管庫のトークンは消える）。
  let authorizationUrl: string | undefined;
  try { authorizationUrl = (await request(true)).authorizationUrl; } catch { /* URL が出せなくても拒否は変えない */ }
  return { event: { provider: 'github', status: 'rejected', reasons, login: facts.login, authorizationUrl } };
}

startConnector({
  name: 'github',
  upstreamService: 'GitHub MCP',
  fallbackTools: snapshot.tools as McpTool[],
  consentMessage: (e) => e.status === 'rejected'
    ? `GitHub のアカウント（${e.login ?? '不明'}）を使えません（${(e.reasons ?? []).join('、')}）。別のアカウントでつなぎ直してください。`
    : 'GitHub につなぐと、このツールを使えます。',
  async resolve(ctx) {
    if (!ORG) return { event: { provider: 'github', status: 'error', reasons: ['許可する Organization が設定されていない'] } };
    const { event, token } = await resolveGithub(ctx);
    const upstream: Upstream | undefined = token
      ? { url: endpoint, headers: async (_body, extra) => ({ ...extra, ...FIXED_HEADERS, authorization: `Bearer ${token}` }) }
      : undefined;
    return { event, upstream };
  },
});
