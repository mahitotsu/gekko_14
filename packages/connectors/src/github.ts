// connector-github: GitHub の公式のリモートの MCP サーバーへの中継。
//
// - AgentCore Identity の 3LO（USER_FEDERATION）で保管したユーザーの GitHub のトークンを使う。保管庫は BFF と共有の workload identity
//   （GITHUB_WORKLOAD）。同意は画面の左のパネルから BFF が行う。未接続なら、そこから接続するよう案内する（status: not_connected）。
// - トークンを使う前に照合する。照合の条件（CHECKS）をすべて満たしたときだけ使う（status: connected）。
//   満たさなければ使わず、保管庫から消して、接続し直すよう案内する（status: rejected）。
// - 上流には、Bearer のトークンと、読み取りだけ・使う機能を絞るヘッダーを付ける。
// - 使えないときの tools/list には、上流の一覧の写し（github-tools.json、scripts/snapshot-tools.mjs --target github で作る）を返す。
//   ツールが呼ばれたら、使えない理由（未接続、照合に通らない）をツールのエラーで返す。
// 照合の条件は差し替えられる。本番の SAML SSO では、IdP の ID（GitHub Enterprise Cloud の externalIdentities）で照合する条件にする。
// トークンとメールアドレスの値は、ログにも応答にも出さない。
import { BedrockAgentCoreClient, GetResourceOauth2TokenCommand, GetWorkloadAccessTokenForJWTCommand } from '@aws-sdk/client-bedrock-agentcore';
import { startConnector, type CallContext, type ConnectionEvent, type McpTool, type Upstream } from './core.js';
import snapshot from './github-tools.json' with { type: 'json' };

const agentcore = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });
const PROVIDER = process.env.GITHUB_PROVIDER ?? 'github';
const ORG = process.env.GITHUB_ORG ?? '';
const RETURN_URL = process.env.CONNECT_RETURN_URL ?? '';
const WORKLOAD = process.env.GITHUB_WORKLOAD ?? 'gekko-github-connect';
const endpoint = new URL(process.env.GITHUB_MCP_URL ?? 'https://api.githubcopilot.com/mcp/');
// 読み取りだけ。使う機能もリポジトリ、Issue、自分の情報に絞る。
const FIXED_HEADERS = { 'X-MCP-Readonly': 'true', 'X-MCP-Toolsets': 'context,repos,issues' };
const VERIFIED_TTL_MS = 60_000; // 照合に通った結果を使い回す時間（左のパネルで切断しても、この間は使われうる）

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
  const res = await fetch(`https://api.github.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'gekko-connector' },
  });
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

// 照合済みのトークン。利用者（sub）ごとに持つ
const verified = new Map<string, { token: string; login: string; at: number }>();
const PANEL = '画面の左のパネルの GitHub から接続してください';

// 保管庫は、BFF と共有の workload identity（GITHUB_WORKLOAD）にある。同意は BFF が左のパネルから行う。
// 同意の完了には、同意を始めたトークンそのものが要る（ノートの26節）。中継が受け取るのは Gateway が交換したトークンで、
// BFF の手元にないので、中継は同意を始めない。受け取ったトークンで、共有の workload の workload access token を取り、保管庫を読むだけにする。
// 保管庫の利用者は sub で決まるので、BFF のトークン（web-bff）で入れたものを、交換後のトークン（agent-actor）で引ける。
async function workloadToken(ctx: CallContext): Promise<string> {
  const r = await agentcore.send(new GetWorkloadAccessTokenForJWTCommand({ workloadName: WORKLOAD, userToken: ctx.bearer }));
  return r.workloadAccessToken ?? '';
}

async function resolveGithub(ctx: CallContext): Promise<{ event: ConnectionEvent; token?: string }> {
  const v = verified.get(ctx.sub);
  if (v && Date.now() - v.at < VERIFIED_TTL_MS) {
    return { event: { provider: 'github', status: 'connected', login: v.login }, token: v.token };
  }
  verified.delete(ctx.sub);
  let wat: string;
  try { wat = await workloadToken(ctx); } catch (e) {
    return { event: { provider: 'github', status: 'error', reasons: [`${(e as Error).name}: ${(e as Error).message}`] } };
  }
  const request = (forceAuthentication: boolean) => agentcore.send(new GetResourceOauth2TokenCommand({
    workloadIdentityToken: wat,
    resourceCredentialProviderName: PROVIDER,
    oauth2Flow: 'USER_FEDERATION',
    scopes: [], // GitHub App の権限は App の設定で決まる
    resourceOauth2ReturnUrl: RETURN_URL,
    forceAuthentication,
  }));
  let r;
  try { r = await request(false); } catch (e) {
    return { event: { provider: 'github', status: 'error', reasons: [`${(e as Error).name}: ${(e as Error).message}`] } };
  }
  // 未接続。同意の URL（このトークンで始めたセッション。BFF では完了できない）は使わない
  if (!r.accessToken) return { event: { provider: 'github', status: 'not_connected', reasons: [`まだ接続されていません。${PANEL}`] } };

  let facts: GithubFacts;
  try { facts = await factsOf(r.accessToken); } catch (e) {
    return { event: { provider: 'github', status: 'error', reasons: [(e as Error).message] } };
  }
  const reasons = CHECKS.map((c) => c.test(ctx, facts)).filter((x): x is string => !!x);
  if (reasons.length === 0) {
    verified.set(ctx.sub, { token: r.accessToken, login: facts.login, at: Date.now() });
    return { event: { provider: 'github', status: 'connected', login: facts.login }, token: r.accessToken };
  }
  // 照合に通らなければ、トークンは使わず、保管庫から消す（forceAuthentication で呼ぶと消える。20節）
  try { await request(true); } catch { /* 消せなくても拒否は変えない */ }
  return { event: { provider: 'github', status: 'rejected', login: facts.login,
    reasons: [...reasons, `GitHub のアカウント（${facts.login}）の接続を外しました。${PANEL}（別のアカウントで）`] } };
}

startConnector({
  name: 'github',
  requiresWorkloadToken: false, // Runtime が渡す workload access token（この中継の workload のもの）は使わない
  fallbackTools: snapshot.tools as McpTool[],
  async resolve(ctx) {
    if (!ORG) return { event: { provider: 'github', status: 'error', reasons: ['許可する Organization が設定されていない'] } };
    const { event, token } = await resolveGithub(ctx);
    const upstream: Upstream | undefined = token
      ? { url: endpoint, headers: async (_body, extra) => ({ ...extra, ...FIXED_HEADERS, authorization: `Bearer ${token}` }) }
      : undefined;
    return { event, upstream };
  },
});
