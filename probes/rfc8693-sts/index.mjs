// B4: AgentCore Identity の OBO から呼ばれる、最小限の RFC 8693 トークン交換サーバー。
//
// 準拠する標準:
//   - OAuth 2.0 Token Exchange (RFC 8693): grant_type=urn:ietf:params:oauth:grant-type:token-exchange
//     subject_token_type は jwt / access_token を受け付ける（RFC 8693 §3 で定義された識別子）。
//   - OAuth 2.0 client authentication: client_secret_basic (RFC 6749 §2.3.1)
//   - JSON Web Key Set (RFC 7517)、JWT (RFC 7519)、OpenID Connect Discovery 1.0
//
// 発行するトークン（JWT, RS256, KMS で署名）:
//   sub = 交換元（subject）のユーザー、act = エージェント（RFC 8693 §4.1）、aud = 要求された AWS ロール用の audience
//   https://aws.amazon.com/source_identity と https://aws.amazon.com/tags/... = AssumeRoleWithWebIdentity 用
//
// 記録するのは判定の結果とリクエストの形だけで、トークンや secret の値は記録しない。
import crypto from 'node:crypto';
import { KMSClient, GetPublicKeyCommand, SignCommand } from '@aws-sdk/client-kms';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';

const kms = new KMSClient({});
const sm = new SecretsManagerClient({});
const {
  KEY_ID,                    // KMS の非対称鍵（RSA_2048, SIGN_VERIFY）
  CLIENT_SECRET_ARN,         // {"clientId": "...", "clientSecret": "..."}
  SUBJECT_ISSUER,            // 受け付ける subject token の issuer（Cognito のユーザープール）
  SUBJECT_CLIENT_IDS,        // 受け付ける subject token の client_id / aud（カンマ区切り）
  ACTOR_CLIENT_IDS = '',     // 受け付ける actor token の client_id（カンマ区切り）
  ALLOWED_AUDIENCES,         // 発行できる aud（カンマ区切り。先頭が既定値）
  TOKEN_TTL_SECONDS = '900',
} = process.env;

const TOKEN_TYPES = {
  jwt: 'urn:ietf:params:oauth:token-type:jwt',
  access: 'urn:ietf:params:oauth:token-type:access_token',
};
const GRANT_TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const list = (s) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

let cached = {};

async function clientCredentials() {
  if (!cached.client) {
    const r = await sm.send(new GetSecretValueCommand({ SecretId: CLIENT_SECRET_ARN }));
    cached.client = JSON.parse(r.SecretString);
  }
  return cached.client;
}

async function publicJwk() {
  if (!cached.jwk) {
    const r = await kms.send(new GetPublicKeyCommand({ KeyId: KEY_ID }));
    const jwk = crypto.createPublicKey({ key: Buffer.from(r.PublicKey), format: 'der', type: 'spki' }).export({ format: 'jwk' });
    const kid = crypto.createHash('sha256').update(Buffer.from(r.PublicKey)).digest('base64url').slice(0, 16);
    cached.jwk = { ...jwk, kid, alg: 'RS256', use: 'sig' };
  }
  return cached.jwk;
}

async function issuerJwks() {
  const now = Date.now();
  if (!cached.subjectJwks || now - cached.subjectJwksAt > 3600_000) {
    const res = await fetch(`${SUBJECT_ISSUER}/.well-known/jwks.json`);
    cached.subjectJwks = (await res.json()).keys;
    cached.subjectJwksAt = now;
  }
  return cached.subjectJwks;
}

const b64urlJson = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const parseJwt = (t) => {
  const [h, p, s] = String(t).split('.');
  return { header: JSON.parse(Buffer.from(h, 'base64url')), payload: JSON.parse(Buffer.from(p, 'base64url')), signingInput: `${h}.${p}`, signature: Buffer.from(s, 'base64url') };
};

// Cognito が発行した JWT を検証する（署名 RS256、iss、exp、client_id / aud）。
async function verifyCognitoJwt(token, allowedClients) {
  const jwt = parseJwt(token);
  if (jwt.header.alg !== 'RS256') throw new Error('unsupported alg');
  const jwk = (await issuerJwks()).find((k) => k.kid === jwt.header.kid);
  if (!jwk) throw new Error('unknown kid');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(jwt.signingInput), crypto.createPublicKey({ key: jwk, format: 'jwk' }), jwt.signature);
  if (!ok) throw new Error('bad signature');
  const c = jwt.payload;
  if (c.iss !== SUBJECT_ISSUER) throw new Error('bad iss');
  if (typeof c.exp !== 'number' || c.exp * 1000 < Date.now()) throw new Error('expired');
  const client = c.client_id ?? c.aud;
  if (!allowedClients.includes(client)) throw new Error('client not allowed');
  return c;
}

async function signJwt(payload) {
  const jwk = await publicJwk();
  const signingInput = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: jwk.kid })}.${b64urlJson(payload)}`;
  const r = await kms.send(new SignCommand({ KeyId: KEY_ID, Message: Buffer.from(signingInput), MessageType: 'RAW', SigningAlgorithm: 'RSASSA_PKCS1_V1_5_SHA_256' }));
  return `${signingInput}.${Buffer.from(r.Signature).toString('base64url')}`;
}

function authenticateClient(headers, form, expected) {
  let id; let secret;
  const auth = headers.authorization ?? '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString();
    const i = decoded.indexOf(':');
    id = decodeURIComponent(decoded.slice(0, i));
    secret = decodeURIComponent(decoded.slice(i + 1));
  } else {
    ({ client_id: id, client_secret: secret } = form);
  }
  const eq = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  return eq(id, expected.clientId) && eq(secret, expected.clientSecret) ? id : undefined;
}

const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });
const oauthError = (error, description, status = 400) => json(status, { error, error_description: description });

async function tokenEndpoint(event, issuer) {
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString() : (event.body ?? '');
  const form = Object.fromEntries(new URLSearchParams(raw));
  const shape = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, /token$|secret/.test(k) ? `<${v.length}>` : v]));
  const log = (decision, extra = {}) => console.log(JSON.stringify({ decision, shape, ...extra }));

  const expected = await clientCredentials();
  const clientId = authenticateClient(event.headers ?? {}, form, expected);
  if (!clientId) { log('invalid_client'); return oauthError('invalid_client', 'client authentication failed', 401); }
  if (form.grant_type !== GRANT_TOKEN_EXCHANGE) { log('unsupported_grant_type'); return oauthError('unsupported_grant_type', 'only token exchange is supported'); }
  if (![TOKEN_TYPES.jwt, TOKEN_TYPES.access].includes(form.subject_token_type)) { log('bad subject_token_type'); return oauthError('invalid_request', 'unsupported subject_token_type'); }
  if (form.requested_token_type && ![TOKEN_TYPES.jwt, TOKEN_TYPES.access].includes(form.requested_token_type)) { log('bad requested_token_type'); return oauthError('invalid_request', 'unsupported requested_token_type'); }

  let subject;
  try { subject = await verifyCognitoJwt(form.subject_token, list(SUBJECT_CLIENT_IDS)); } catch (e) { log('invalid subject', { reason: e.message }); return oauthError('invalid_grant', `subject_token rejected: ${e.message}`); }

  // actor: actor_token があれば検証して使う。なければ、認証したクライアント（エージェント）を actor とする。
  let act = { sub: clientId, client_id: clientId };
  if (form.actor_token) {
    try {
      const a = await verifyCognitoJwt(form.actor_token, list(ACTOR_CLIENT_IDS));
      act = { sub: a.sub, client_id: a.client_id, iss: a.iss };
    } catch (e) { log('invalid actor', { reason: e.message }); return oauthError('invalid_grant', `actor_token rejected: ${e.message}`); }
  }

  const allowed = list(ALLOWED_AUDIENCES);
  const requested = [...list(form.audience), ...list(form.resource)];
  const aud = requested.length ? requested : [allowed[0]];
  if (!aud.every((x) => allowed.includes(x))) { log('invalid_target', { aud }); return oauthError('invalid_target', 'audience not allowed'); }

  const now = Math.floor(Date.now() / 1000);
  const ttl = Number(TOKEN_TTL_SECONDS);
  const payload = {
    iss: issuer,
    sub: subject.sub,
    aud: aud.length === 1 ? aud[0] : aud,
    iat: now,
    nbf: now,
    exp: Math.min(now + ttl, subject.exp),
    jti: crypto.randomUUID(),
    client_id: clientId,
    act,
    username: subject.username ?? subject['cognito:username'],
    // AssumeRoleWithWebIdentity 用（IAM の文書にある claim の名前空間）
    'https://aws.amazon.com/source_identity': subject.sub,
    'https://aws.amazon.com/tags/principal_tags/user': subject.sub,
    'https://aws.amazon.com/tags/principal_tags/agent': act.client_id ?? act.sub,
    'https://aws.amazon.com/tags/transitive_tag_keys': ['user', 'agent'],
  };
  const accessToken = await signJwt(payload);
  log('issued', { sub: payload.sub, act: payload.act.client_id, aud: payload.aud });
  return json(200, {
    access_token: accessToken,
    issued_token_type: TOKEN_TYPES.access,
    token_type: 'Bearer',
    expires_in: payload.exp - now,
  });
}

export const handler = async (event) => {
  const issuer = `https://${event.requestContext.domainName}`;
  const path = event.rawPath;
  const method = event.requestContext.http.method;
  if (method === 'GET' && path === '/.well-known/openid-configuration') {
    return json(200, {
      issuer,
      jwks_uri: `${issuer}/jwks.json`,
      token_endpoint: `${issuer}/token`,
      grant_types_supported: [GRANT_TOKEN_EXCHANGE],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      id_token_signing_alg_values_supported: ['RS256'],
      response_types_supported: ['token'],
      subject_types_supported: ['public'],
    });
  }
  if (method === 'GET' && path === '/jwks.json') return json(200, { keys: [await publicJwk()] });
  if (method === 'POST' && path === '/token') return tokenEndpoint(event, issuer);
  return json(404, { error: 'not_found' });
};
