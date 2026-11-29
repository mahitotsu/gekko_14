// B5: AgentCore Identity の OBO と Cognito のトークン交換の間に置く、ラベルを付け直すだけの中継。
//
// 食い違い: Identity は subject_token_type=urn:ietf:params:oauth:token-type:jwt を送る。
//           Cognito は access_token / id_token しか受け付けない（どちらも中身は JWT）。
// この中継は、トークンの token_use claim を見て、より具体的な識別子（RFC 8693 §3）に付け直して Cognito に渡す。
// トークンの中身には触れない。発行と署名は Cognito が行う。応答もそのまま返す。
//
// 送り元（AgentCore Identity）の識別:
//   Identity の provider は clientAuthenticationMethod=AWS_IAM_ID_TOKEN_JWT で、STS が署名した JWT を
//   client_assertion（RFC 7523 / RFC 7521）として送る。中継はそれを STS の JWKS で検証し、
//   issuer（このアカウント）・aud（中継のトークンエンドポイント）・期限・sub（呼び出し元の IAM プリンシパル）の許可リストを確かめる。
//   通ったものだけを、中継自身のクライアントの認証（Cognito の secret、Basic）に付け替えて Cognito に渡す。
//   secret は cognito-idp:DescribeUserPoolClient で読み、メモリにだけ置く。
//
// 前段の絞り込み（Cognito に届く前に弾く）:
//   パス、grant_type、送り元の識別、subject_token / actor_token の署名・iss・期限・token_use
//
// 記録するのは、安全な項目の値と判定の結果だけ。トークン・client_assertion・secret の値は記録しない。
import crypto from 'node:crypto';
import { CognitoIdentityProviderClient, DescribeUserPoolClientCommand } from '@aws-sdk/client-cognito-identity-provider';

const {
  COGNITO_ISSUER, COGNITO_DOMAIN, USER_POOL_ID, COGNITO_CLIENT_ID,
  ASSERTION_ISSUER,                 // STS の outbound web identity federation の issuer
  ALLOWED_PRINCIPALS = '',          // client_assertion の sub として許可する IAM プリンシパルの ARN（カンマ区切り）
  ALLOW_BASIC = 'false',            // 比較用: Basic 認証（Cognito の secret）をそのまま通すか
  ASSERTION_ISSUER_ACCOUNT,         // client_assertion の aws_account として許可するアカウント
} = process.env;
const allowedPrincipals = ALLOWED_PRINCIPALS.split(',').map((s) => s.trim()).filter(Boolean);
const cip = new CognitoIdentityProviderClient({});

const TYPES = {
  jwt: 'urn:ietf:params:oauth:token-type:jwt',
  access: 'urn:ietf:params:oauth:token-type:access_token',
  id: 'urn:ietf:params:oauth:token-type:id_token',
};
const GRANTS = new Set(['urn:ietf:params:oauth:grant-type:token-exchange', 'client_credentials']);
const JWT_BEARER_ASSERTION = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const SAFE_KEYS = new Set(['grant_type', 'subject_token_type', 'actor_token_type', 'requested_token_type', 'resource', 'audience', 'scope', 'client_id', 'client_assertion_type']);

const jwksCache = new Map();
async function jwks(issuer) {
  const c = jwksCache.get(issuer);
  if (c && Date.now() - c.at < 3600_000) return c.keys;
  const doc = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json();
  const keys = (await (await fetch(doc.jwks_uri)).json()).keys;
  jwksCache.set(issuer, { keys, at: Date.now() });
  return keys;
}

// JWT の署名（RS256 / ES384）と iss・exp を検証して claim を返す
async function verifyJwt(token, issuer) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) throw new Error('not a JWT');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  const jwk = (await jwks(issuer)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown kid');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2], 'base64url');
  let ok;
  if (header.alg === 'RS256') ok = crypto.verify('sha256', data, key, sig);
  else if (header.alg === 'ES384') ok = crypto.verify('sha384', data, { key, dsaEncoding: 'ieee-p1363' }, sig);
  else throw new Error(`unsupported alg ${header.alg}`);
  if (!ok) throw new Error('bad signature');
  if (claims.iss !== issuer) throw new Error('iss mismatch');
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) throw new Error('expired');
  return claims;
}

let cognitoSecret;
async function cognitoBasic() {
  if (!cognitoSecret) {
    const r = await cip.send(new DescribeUserPoolClientCommand({ UserPoolId: USER_POOL_ID, ClientId: COGNITO_CLIENT_ID }));
    cognitoSecret = r.UserPoolClient.ClientSecret;
  }
  return 'Basic ' + Buffer.from(`${encodeURIComponent(COGNITO_CLIENT_ID)}:${encodeURIComponent(cognitoSecret)}`).toString('base64');
}

// コールドスタートで Identity が応答を待ちきれないことがあるため、起動時に secret と JWKS を先に読み込む
const warmUp = Promise.allSettled([cognitoBasic(), jwks(COGNITO_ISSUER), ASSERTION_ISSUER ? jwks(ASSERTION_ISSUER) : Promise.resolve()]);

const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });

export const handler = async (event) => {
  await warmUp;
  const self = `https://${event.requestContext.domainName}`;
  const tokenEndpoint = `${self}/token`;
  const path = event.rawPath;
  const method = event.requestContext.http.method;

  if (method === 'GET' && path === '/.well-known/openid-configuration') {
    const doc = await (await fetch(`${COGNITO_ISSUER}/.well-known/openid-configuration`)).json();
    // issuer と JWKS は Cognito のまま。トークンエンドポイントだけを中継に向ける。
    return json(200, { ...doc, token_endpoint: tokenEndpoint, token_endpoint_auth_methods_supported: ['private_key_jwt', 'client_secret_basic'] });
  }
  if (!(method === 'POST' && path === '/token')) return json(404, { error: 'not_found' });

  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString() : (event.body ?? '');
  const form = new URLSearchParams(raw);
  const shape = Object.fromEntries([...form.keys()].map((k) => [k, SAFE_KEYS.has(k) ? form.get(k) : `<redacted:${form.get(k).length}>`]));
  const authScheme = (event.headers?.authorization ?? '').split(' ')[0] || null;
  const log = (extra) => console.log(JSON.stringify({ relay: 'token', shape, authScheme, ...extra }));
  const reject = (reason, status = 400, error = 'invalid_request', extra = {}) => { log({ decision: 'rejected', reason, ...extra }); return json(status, { error, error_description: reason }); };

  const grant = form.get('grant_type');
  if (!GRANTS.has(grant)) return reject('unsupported grant_type', 400, 'unsupported_grant_type');

  // 送り元の識別
  let caller;
  let upstreamAuth;
  if (form.get('client_assertion_type') === JWT_BEARER_ASSERTION && form.get('client_assertion')) {
    let a;
    try { a = await verifyJwt(form.get('client_assertion'), ASSERTION_ISSUER); } catch (e) { return reject(`client_assertion rejected: ${e.message}`, 401, 'invalid_client'); }
    const aud = Array.isArray(a.aud) ? a.aud : [a.aud];
    const assertionInfo = { sub: a.sub, aud: a.aud, iss: a.iss, sts: a['https://sts.amazonaws.com/'] };
    if (!aud.includes(tokenEndpoint) && !aud.includes(self)) return reject('client_assertion aud mismatch', 401, 'invalid_client', { assertion: assertionInfo });
    if (!allowedPrincipals.includes(a.sub)) return reject('caller principal not allowed', 401, 'invalid_client', { assertion: assertionInfo });
    // AgentCore（Identity）が呼び出し元のために取得した JWT であること、同じアカウントであることも確かめる
    const sts = a['https://sts.amazonaws.com/'] ?? {};
    if (sts.invoked_by !== 'bedrock-agentcore.amazonaws.com') return reject('client_assertion not invoked by AgentCore', 401, 'invalid_client', { assertion: assertionInfo });
    if (sts.aws_account !== ASSERTION_ISSUER_ACCOUNT) return reject('client_assertion account mismatch', 401, 'invalid_client', { assertion: assertionInfo });
    caller = { type: 'aws_iam_id_token_jwt', principal: a.sub };
    for (const k of ['client_assertion', 'client_assertion_type', 'client_id']) form.delete(k);
    upstreamAuth = await cognitoBasic();
  } else if (ALLOW_BASIC === 'true' && authScheme === 'Basic') {
    caller = { type: 'client_secret_basic' };
    upstreamAuth = event.headers.authorization; // secret の照合は Cognito に任せる
  } else {
    return reject('caller not identified', 401, 'invalid_client');
  }

  // トークン交換なら、トークンを検証してからラベルを付け直す
  const relabeled = [];
  if (grant !== 'client_credentials') {
    for (const [tokenKey, typeKey, required] of [['subject_token', 'subject_token_type', true], ['actor_token', 'actor_token_type', false]]) {
      const token = form.get(tokenKey);
      if (!token) { if (required) return reject(`${tokenKey} missing`); continue; }
      let claims;
      try { claims = await verifyJwt(token, COGNITO_ISSUER); } catch (e) { return reject(`${tokenKey} rejected: ${e.message}`, 400, 'invalid_grant'); }
      if (!['access', 'id'].includes(claims.token_use)) return reject(`${tokenKey} has unexpected token_use`, 400, 'invalid_grant');
      if (form.get(typeKey) === TYPES.jwt) {
        const specific = claims.token_use === 'access' ? TYPES.access : TYPES.id;
        form.set(typeKey, specific);
        relabeled.push(`${typeKey}:jwt->${specific.split(':').pop()}`);
      }
    }
  }

  const res = await fetch(`${COGNITO_DOMAIN}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: upstreamAuth },
    body: form.toString(),
  });
  const text = await res.text();
  let error;
  try { error = res.ok ? undefined : (JSON.parse(text).error_description ?? JSON.parse(text).error); } catch { error = 'non-json'; }
  log({ decision: 'forwarded', caller, status: res.status, relabeled, error });
  return { statusCode: res.status, headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store' }, body: text };
};
