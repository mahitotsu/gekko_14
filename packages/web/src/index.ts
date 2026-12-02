// Web アプリ（BFF）。Lambda Web Functions の上で動く Node の HTTP サーバー。
//
// - ログイン: Cognito のマネージドログイン（認可コード + PKCE、機密クライアント）。トークンはサーバー側（DynamoDB）にだけ置き、
//   ブラウザには HttpOnly の Cookie でセッション ID だけを渡す。
// - /api/agent: ブラウザの AG-UI のリクエスト（RunAgentInput）に、ユーザーのアクセストークンを付けてエージェントへ転送し、
//   SSE をそのまま流す。経路は AgentCore Gateway 経由だけ（Runtime を直接呼ぶ経路との比較は済んだ。ノートの18節）。
//
// トークン、secret、Cookie の値はログに出さない。
import { createRequire } from 'node:module';
import type * as Http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DynamoDBClient, GetItemCommand, PutItemCommand, DeleteItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { BedrockAgentCoreClient, CompleteResourceTokenAuthCommand, GetResourceOauth2TokenCommand, GetWorkloadAccessTokenForJWTCommand } from '@aws-sdk/client-bedrock-agentcore';
import { CognitoIdentityProviderClient, DescribeUserPoolClientCommand, ListUserPoolClientsCommand } from '@aws-sdk/client-cognito-identity-provider';

// http は require で読み込む。ADOT（NODE_OPTIONS で読み込む）の http の自動の計装は、require の読み込みに割り込んで当たる。
// ESM の import だけで読み込むと当たらず、受け取った要求のスパン（トレースの入口）ができない。
const http = createRequire(import.meta.url)('node:http') as typeof Http;

const env = (name: string) => { const v = process.env[name]; if (!v) throw new Error(`${name} is not set`); return v; };
const COGNITO_DOMAIN = env('COGNITO_DOMAIN');           // https://<prefix>.auth.<region>.amazoncognito.com
const USER_POOL_ID = env('USER_POOL_ID');
// クライアント ID は名前から探す（CloudFormation で、クライアントのコールバック URL と Web Functions が互いに参照し合うのを避けるため）
const CLIENT_NAME = env('WEB_CLIENT_NAME');
let CLIENT_ID = '';
const TABLE = env('SESSION_TABLE');
// エージェントの URL は SSM のパラメーターから読む（CloudFormation の参照が輪にならないように、名前だけを環境変数で受け取る）
const CONFIG_PARAMETER = env('CONFIG_PARAMETER');
let agentUrls: Promise<Record<string, string>> | undefined;
const loadAgentUrls = () => {
  agentUrls ??= ssm.send(new GetParameterCommand({ Name: CONFIG_PARAMETER }))
    .then((r) => JSON.parse(r.Parameter?.Value ?? '{}') as Record<string, string>)
    .catch((e) => { agentUrls = undefined; throw e; });
  return agentUrls;
};
const SESSION_TTL_S = 8 * 3600;
const PUBLIC_DIR = path.join(import.meta.dirname, 'public');

const ddb = new DynamoDBClient({});
const cip = new CognitoIdentityProviderClient({});
const ssm = new SSMClient({});
const agentcore = new BedrockAgentCoreClient({});

// ---------- Cognito ----------
let clientInfo: Promise<{ id: string; secret: string }> | undefined;
function loadClient() {
  clientInfo ??= (async () => {
    let token: string | undefined;
    do {
      const page = await cip.send(new ListUserPoolClientsCommand({ UserPoolId: USER_POOL_ID, MaxResults: 60, NextToken: token }));
      const hit = page.UserPoolClients?.find((c) => c.ClientName === CLIENT_NAME);
      if (hit?.ClientId) {
        const d = await cip.send(new DescribeUserPoolClientCommand({ UserPoolId: USER_POOL_ID, ClientId: hit.ClientId }));
        CLIENT_ID = hit.ClientId;
        return { id: hit.ClientId, secret: d.UserPoolClient?.ClientSecret ?? '' };
      }
      token = page.NextToken;
    } while (token);
    throw new Error(`user pool client ${CLIENT_NAME} not found`);
  })().catch((e) => { clientInfo = undefined; throw e; });
  return clientInfo;
}
async function basicAuth() {
  const c = await loadClient();
  return 'Basic ' + Buffer.from(`${encodeURIComponent(c.id)}:${encodeURIComponent(c.secret)}`).toString('base64');
}

type Tokens = { access_token: string; id_token?: string; refresh_token?: string; expires_in: number };
async function tokenRequest(form: Record<string, string>): Promise<Tokens> {
  const res = await fetch(`${COGNITO_DOMAIN}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: await basicAuth() },
    body: new URLSearchParams(form).toString(),
  });
  const body = await res.json() as Tokens & { error?: string };
  if (!res.ok) throw new Error(`token endpoint: ${body.error ?? res.status}`);
  return body;
}

// ---------- GitHub の接続（左のパネル） ----------
// 同意の完了（CompleteResourceTokenAuth）には、同意を始めたトークンそのものが要る（ノートの26節）。
// そのため、同意は BFF が利用者のアクセストークンで始め、そのトークンを控えて、同じトークンで完了する。
// 保管庫は、中継と共有の workload identity（GITHUB_WORKLOAD）。中継は、同じ workload で保管庫を読む（保管は利用者の sub ごと）。
const GITHUB_WORKLOAD = env('GITHUB_WORKLOAD');
const GITHUB_PROVIDER = env('GITHUB_PROVIDER');
const CONNECT_TTL_S = 600; // 同意の URL の期限（10分）に合わせる
type PendingConnect = { token: string; sessionUri: string };

async function githubVault(userToken: string, returnUrl: string, forceAuthentication = false) {
  const wat = (await agentcore.send(new GetWorkloadAccessTokenForJWTCommand({ workloadName: GITHUB_WORKLOAD, userToken }))).workloadAccessToken;
  return agentcore.send(new GetResourceOauth2TokenCommand({
    workloadIdentityToken: wat, resourceCredentialProviderName: GITHUB_PROVIDER, oauth2Flow: 'USER_FEDERATION', scopes: [],
    resourceOauth2ReturnUrl: returnUrl, forceAuthentication,
  }));
}

const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;

// ---------- セッション（DynamoDB。キーはセッション ID のハッシュ） ----------
// name: 画面に出す表示名（ID トークンの name。なければユーザー名）
type Session = { sub: string; username: string; name?: string; accessToken: string; refreshToken?: string; accessExp: number };
const keyOf = (kind: string, raw: string) => ({ pk: { S: `${kind}#${crypto.createHash('sha256').update(raw).digest('base64url')}` } });
const nowS = () => Math.floor(Date.now() / 1000);

async function putItem(kind: string, raw: string, data: unknown, ttlS: number) {
  await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...keyOf(kind, raw), data: { S: JSON.stringify(data) }, ttl: { N: String(nowS() + ttlS) } } }));
}
async function getItem<T>(kind: string, raw: string): Promise<T | undefined> {
  const r = await ddb.send(new GetItemCommand({ TableName: TABLE, Key: keyOf(kind, raw), ConsistentRead: true }));
  if (!r.Item || Number(r.Item.ttl?.N ?? 0) < nowS()) return undefined;
  return JSON.parse(r.Item.data?.S ?? 'null') as T;
}
async function deleteItem(kind: string, raw: string) {
  await ddb.send(new DeleteItemCommand({ TableName: TABLE, Key: keyOf(kind, raw) }));
}

function cookies(req: Http.IncomingMessage): Record<string, string> {
  return Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')).filter((p) => p.length === 2).map(([k, v]) => [k, decodeURIComponent(v!)]));
}
const cookie = (name: string, value: string, maxAge: number) => `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function currentSession(req: Http.IncomingMessage): Promise<{ sid: string; s: Session } | undefined> {
  const sid = cookies(req).gk_sid;
  if (!sid) return undefined;
  const s = await getItem<Session>('session', sid);
  if (!s) return undefined;
  // アクセストークンの期限が近ければ更新する
  if (s.accessExp - nowS() < 120) {
    if (!s.refreshToken) return undefined;
    await loadClient();
    try {
      const t = await tokenRequest({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: s.refreshToken });
      s.accessToken = t.access_token;
      s.accessExp = Number(claimsOf(t.access_token).exp);
      await ddb.send(new UpdateItemCommand({ TableName: TABLE, Key: keyOf('session', sid), UpdateExpression: 'SET #d = :d', ExpressionAttributeNames: { '#d': 'data' }, ExpressionAttributeValues: { ':d': { S: JSON.stringify(s) } } }));
    } catch { return undefined; }
  }
  return { sid, s };
}

// ---------- ハンドラー ----------
const origin = (req: Http.IncomingMessage) => `https://${req.headers.host}`;

async function login(req: Http.IncomingMessage, res: Http.ServerResponse) {
  await loadClient();
  const state = crypto.randomBytes(24).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  await putItem('login', state, { verifier }, 600);
  const q = new URLSearchParams({
    response_type: 'code', client_id: CLIENT_ID, redirect_uri: `${origin(req)}/callback`,
    scope: 'openid profile', state, code_challenge: challenge, code_challenge_method: 'S256',
  });
  res.writeHead(302, { Location: `${COGNITO_DOMAIN}/oauth2/authorize?${q}`, 'Set-Cookie': cookie('gk_login', state, 600) }).end();
}

async function callback(req: Http.IncomingMessage, res: Http.ServerResponse, url: URL) {
  await loadClient();
  const state = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code') ?? '';
  // state は、このブラウザで始めたログインのものだけを受け付ける（ログインの CSRF 対策）
  if (!state || !code || cookies(req).gk_login !== state) return text(res, 400, 'invalid login state');
  const pending = await getItem<{ verifier: string }>('login', state);
  await deleteItem('login', state);
  if (!pending) return text(res, 400, 'login expired');
  const t = await tokenRequest({ grant_type: 'authorization_code', client_id: CLIENT_ID, code, redirect_uri: `${origin(req)}/callback`, code_verifier: pending.verifier });
  const c = claimsOf(t.access_token);
  if (c.client_id !== CLIENT_ID || c.token_use !== 'access') return text(res, 400, 'unexpected token');
  const sid = crypto.randomBytes(32).toString('base64url');
  // 表示名は ID トークン（スコープ profile）から読む。トークンのエンドポイントから TLS で直接受け取ったものなので、表示に使うだけなら署名の検証は省く
  const id = t.id_token ? claimsOf(t.id_token) : {};
  const name = typeof id.name === 'string' && id.name ? id.name : undefined;
  const s: Session = { sub: String(c.sub), username: String(c.username ?? ''), name, accessToken: t.access_token, refreshToken: t.refresh_token, accessExp: Number(c.exp) };
  await putItem('session', sid, s, SESSION_TTL_S);
  console.log(JSON.stringify({ event: 'login', sub: s.sub, username: s.username }));
  res.writeHead(302, { Location: '/', 'Set-Cookie': [cookie('gk_sid', sid, SESSION_TTL_S), cookie('gk_login', '', 0)] }).end();
}

async function logout(req: Http.IncomingMessage, res: Http.ServerResponse) {
  await loadClient();
  const sid = cookies(req).gk_sid;
  if (sid) await deleteItem('session', sid);
  const q = new URLSearchParams({ client_id: CLIENT_ID, logout_uri: `${origin(req)}/` });
  res.writeHead(302, { Location: `${COGNITO_DOMAIN}/logout?${q}`, 'Set-Cookie': cookie('gk_sid', '', 0) }).end();
}

async function agent(req: Http.IncomingMessage, res: Http.ServerResponse) {
  // 同じオリジンからのリクエストだけを受け付ける（SameSite=Lax に加えた CSRF 対策）
  if (req.headers.origin !== origin(req)) return json(res, 403, { error: 'cross-origin request' });
  const cur = await currentSession(req);
  if (!cur) return json(res, 401, { error: 'login required' });
  const target = (await loadAgentUrls()).gateway;
  if (!target) return json(res, 500, { error: 'agent url not configured' });

  const raw = await readBody(req, 1_000_000);
  let input: Record<string, unknown>;
  try { input = JSON.parse(raw); } catch { return json(res, 400, { error: 'invalid json' }); }
  const threadId = String(input.threadId ?? '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(threadId)) return json(res, 400, { error: 'invalid threadId' });
  // ブラウザから実行の設定を書き換えさせない
  input.forwardedProps = {};

  // Runtime のセッション ID（33文字以上）は、ユーザーとスレッドから作る（別のユーザーとセッションを共有しない）
  const userKey = crypto.createHash('sha256').update(cur.s.sub).digest('hex').slice(0, 16);
  const sessionId = `web-${userKey}-${threadId}`;
  const started = Date.now();
  const ac = new AbortController();
  res.on('close', () => ac.abort()); // ブラウザが切ったら、エージェントへの接続も切る
  let up: Response;
  try {
    up = await fetch(target, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cur.s.accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId,
      },
      body: JSON.stringify(input),
      signal: ac.signal,
    });
  } catch (e) {
    return json(res, 502, { error: 'agent unreachable', message: (e as Error).message });
  }
  const firstByteMs = Date.now() - started;
  res.writeHead(up.status, {
    'Content-Type': up.headers.get('content-type') ?? 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Gekko-Upstream-Headers-Ms': String(firstByteMs),
  });
  let bytes = 0;
  try {
    if (up.body) for await (const chunk of up.body) { bytes += chunk.length; res.write(chunk); }
  } catch (e) {
    console.error(JSON.stringify({ event: 'agent-stream-error', message: (e as Error).message }));
  }
  res.end();
  console.log(JSON.stringify({ event: 'agent', sub: cur.s.sub, status: up.status, threadId, upstreamHeadersMs: firstByteMs, totalMs: Date.now() - started, bytes }));
}

// 3LO の同意のあとの戻り先。Identity が session_id を付けてブラウザをここへ戻す。
// Cookie のセッションの持ち主のトークンを、中継と同じ条件で交換し、そのトークンで CompleteResourceTokenAuth を呼ぶ。
// 同意を始めた人と違えば、Identity が拒否する。
const connectReturnUrl = (req: Http.IncomingMessage) => `${origin(req)}/connect/github/callback`;

// 状態: 保管庫に GitHub のトークンがあれば、GitHub のログイン名を返す。トークンの値は返さない。
// 未接続のときも Identity は同意のセッションを作るが、使わずに捨てる（このトークンを控えていないので、完了には使えない）。
async function githubStatus(req: Http.IncomingMessage, res: Http.ServerResponse) {
  const cur = await currentSession(req);
  if (!cur) return json(res, 401, { error: 'login required' });
  try {
    const r = await githubVault(cur.s.accessToken, connectReturnUrl(req));
    if (!r.accessToken) return json(res, 200, { status: 'not_connected' });
    const u = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${r.accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'gekko-bff' } });
    const login = u.ok ? ((await u.json()) as { login?: string }).login : undefined;
    return json(res, 200, { status: 'connected', login });
  } catch (e) {
    console.log(JSON.stringify({ event: 'connect-status', sub: cur.s.sub, error: (e as Error).name, message: (e as Error).message }));
    return json(res, 200, { status: 'error', message: (e as Error).name });
  }
}

// 接続: 同意を始め、同意の URL を返す。使ったトークンと session URI を控える（完了に同じトークンが要る）
async function githubConnect(req: Http.IncomingMessage, res: Http.ServerResponse) {
  if (req.headers.origin !== origin(req)) return json(res, 403, { error: 'cross-origin request' });
  const cur = await currentSession(req);
  if (!cur) return json(res, 401, { error: 'login required' });
  const token = cur.s.accessToken;
  const r = await githubVault(token, connectReturnUrl(req));
  if (r.accessToken) return json(res, 200, { status: 'connected' });
  if (!r.authorizationUrl || !r.sessionUri) return json(res, 502, { error: 'no authorization url' });
  await putItem('connect', cur.sid, { token, sessionUri: r.sessionUri } satisfies PendingConnect, CONNECT_TTL_S);
  console.log(JSON.stringify({ event: 'connect', sub: cur.s.sub, provider: 'github', result: 'started' }));
  json(res, 200, { status: 'consent', url: r.authorizationUrl });
}

// 切断: 保管庫のトークンを消す（forceAuthentication で呼ぶと消える。ノートの20節）。作られた同意のセッションは使わない
async function githubDisconnect(req: Http.IncomingMessage, res: Http.ServerResponse) {
  if (req.headers.origin !== origin(req)) return json(res, 403, { error: 'cross-origin request' });
  const cur = await currentSession(req);
  if (!cur) return json(res, 401, { error: 'login required' });
  await githubVault(cur.s.accessToken, connectReturnUrl(req), true);
  await deleteItem('connect', cur.sid);
  console.log(JSON.stringify({ event: 'connect', sub: cur.s.sub, provider: 'github', result: 'disconnected' }));
  json(res, 200, { status: 'not_connected' });
}

// 戻り先: 控えた session URI と一致するときだけ、控えたトークン（同意を始めたもの）で完了する
async function connectCallback(req: Http.IncomingMessage, res: Http.ServerResponse, url: URL) {
  const sessionUri = url.searchParams.get('session_id') ?? '';
  const cur = await currentSession(req);
  if (!cur) return page(res, 401, 'ログインしていません。元のタブでログインしてから、もう一度接続してください。');
  const pending = await getItem<PendingConnect>('connect', cur.sid);
  if (!pending || !sessionUri || pending.sessionUri !== sessionUri) {
    console.log(JSON.stringify({ event: 'connect', sub: cur.s.sub, provider: 'github', result: 'rejected', error: pending ? 'session mismatch' : 'no pending connect' }));
    return page(res, 400, 'この接続は、この画面から始めたものではないか、期限（10分）が切れています。元のタブの左のパネルから、もう一度接続してください。');
  }
  try {
    await agentcore.send(new CompleteResourceTokenAuthCommand({ sessionUri, userIdentifier: { userToken: pending.token } }));
  } catch (e) {
    console.log(JSON.stringify({ event: 'connect', sub: cur.s.sub, provider: 'github', result: 'rejected', error: (e as Error).name, message: (e as Error).message }));
    return page(res, 403, `接続を完了できませんでした（${(e as Error).name}: ${(e as Error).message}）。元のタブの左のパネルから、もう一度接続してください。`);
  } finally {
    await deleteItem('connect', cur.sid);
  }
  console.log(JSON.stringify({ event: 'connect', sub: cur.s.sub, provider: 'github', result: 'completed' }));
  page(res, 200, 'GitHub に接続しました。このタブを閉じて、元のタブに戻ってください。');
}

function page(res: Http.ServerResponse, status: number, message: string) {
  const esc = message.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" })
    .end(`<!doctype html><html lang="ja"><meta charset="utf-8"><title>gekko agent</title><p>${esc}</p></html>`);
}

async function me(req: Http.IncomingMessage, res: Http.ServerResponse) {
  const cur = await currentSession(req);
  if (!cur) return json(res, 401, { error: 'login required' });
  json(res, 200, { username: cur.s.username, name: cur.s.name ?? cur.s.username, sub: cur.s.sub });
}

// ---------- 小物 ----------
function readBody(req: Http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > limit) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}
function json(res: Http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
}
function text(res: Http.ServerResponse, status: number, body: string) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(body);
}
const STATIC: Record<string, string> = { '/': 'index.html', '/app.js': 'app.js', '/app.css': 'app.css' };
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff',
};
// フォントのファイル（名前にハッシュが入るので、長くキャッシュしてよい）。名前に / を含めさせない
const FONT = /^\/fonts\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.woff2?)$/;
function serveStatic(res: Http.ServerResponse, file: string, immutable = false) {
  const body = fs.readFileSync(path.join(PUBLIC_DIR, file));
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
  }).end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const route = `${req.method} ${url.pathname}`;
  const handle = async () => {
    if (route === 'GET /login') return login(req, res);
    if (route === 'GET /callback') return callback(req, res, url);
    if (route === 'POST /logout') return logout(req, res);
    if (route === 'GET /api/me') return me(req, res);
    if (route === 'GET /connect/github/callback') return connectCallback(req, res, url);
    if (route === 'GET /api/connections/github') return githubStatus(req, res);
    if (route === 'POST /api/connections/github/connect') return githubConnect(req, res);
    if (route === 'POST /api/connections/github/disconnect') return githubDisconnect(req, res);
    if (route === 'POST /api/agent') return agent(req, res);
    if (req.method === 'GET' && STATIC[url.pathname]) return serveStatic(res, STATIC[url.pathname]!);
    const font = req.method === 'GET' ? FONT.exec(url.pathname) : null;
    if (font && fs.existsSync(path.join(PUBLIC_DIR, 'fonts', font[1]!))) return serveStatic(res, path.join('fonts', font[1]!), true);
    json(res, 404, { error: 'not found' });
  };
  handle().catch((e: Error) => {
    console.error(JSON.stringify({ event: 'error', route, name: e.name, message: e.message }));
    if (!res.headersSent) json(res, 500, { error: 'internal error' });
    else res.end();
  });
});

const [host, port] = (process.env.AWS_LAMBDA_HTTP_ENDPOINT ?? 'localhost:3000').split(':');
server.listen(Number(port), host, () => console.log(`web listening on ${host}:${port}`));
