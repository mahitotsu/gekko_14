// Cognito ユーザー → AWS ロールセッションの結びつけ方（B1〜B5）を、Runtime の中から試す。
// 採用したのは B5。B1〜B4 のリソース（ロール、交換サーバー、provider）は削除済みなので、b1〜b4 は再現の記録としてだけ残している。
// 得た一時認証情報は GetCallerIdentity にだけ使い、値は返さない。
import { STSClient, AssumeRoleCommand, AssumeRoleWithWebIdentityCommand, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { CognitoIdentityProviderClient, GetDerivedTokenCommand } from '@aws-sdk/client-cognito-identity-provider';
import { GetResourceApiKeyCommand, GetResourceOauth2TokenCommand } from '@aws-sdk/client-bedrock-agentcore';

const region = process.env.AWS_REGION;
const sts = new STSClient({ region });
const anonymousSts = new STSClient({ region, credentials: { accessKeyId: 'unused', secretAccessKey: 'unused' } });
const cip = new CognitoIdentityProviderClient({ region });
const env = process.env;

const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
// 署名を変えずに claim だけを書き換えた JWT（なりすましの試験用。正しい検証なら必ず拒否される）
const tamper = (jwt, sub) => {
  const [h, p, s] = jwt.split('.');
  const c = JSON.parse(Buffer.from(p, 'base64url').toString());
  c.sub = sub;
  if (c['https://aws.amazon.com/source_identity']) c['https://aws.amazon.com/source_identity'] = sub;
  return `${h}.${Buffer.from(JSON.stringify(c)).toString('base64url')}.${s}`;
};

async function whoAmI(credentials) {
  const c = new STSClient({ region, credentials: { accessKeyId: credentials.AccessKeyId, secretAccessKey: credentials.SecretAccessKey, sessionToken: credentials.SessionToken } });
  return (await c.send(new GetCallerIdentityCommand({}))).Arn;
}

async function viaWebIdentity(roleArn, token, label) {
  const r = await anonymousSts.send(new AssumeRoleWithWebIdentityCommand({ RoleArn: roleArn, RoleSessionName: label, WebIdentityToken: token, DurationSeconds: 900 }));
  return { assumedRole: r.AssumedRoleUser.Arn, sourceIdentity: r.SourceIdentity ?? null, subjectFromToken: r.SubjectFromWebIdentityToken, audience: r.Audience, callerArn: await whoAmI(r.Credentials) };
}

async function attempt(fn) {
  try { return { ok: true, ...(await fn()) }; } catch (e) { return { ok: false, error: e.name, message: e.message }; }
}

export async function bind(agentcore, body, headers, workloadToken) {
  const method = body.method;
  const impersonate = body.impersonate; // 別のユーザーの sub（なりすましの試験）
  const bearer = (headers.authorization ?? '').replace(/^Bearer /, '');
  const userClaims = claimsOf(bearer); // Runtime の authorizer で検証済み
  const result = { method, userSub: userClaims.sub };

  if (method === 'b1') {
    // アプリが、検証済みの JWT の sub を SourceIdentity に入れて AssumeRole する。
    const assume = (sub) => attempt(async () => {
      const r = await sts.send(new AssumeRoleCommand({ RoleArn: env.B1_ROLE_ARN, RoleSessionName: 'b1', SourceIdentity: sub, Tags: [{ Key: 'user', Value: sub }], TransitiveTagKeys: ['user'], DurationSeconds: 900 }));
      return { assumedRole: r.AssumedRoleUser.Arn, sourceIdentity: r.SourceIdentity, callerArn: await whoAmI(r.Credentials) };
    });
    result.normal = await assume(userClaims.sub);
    if (impersonate) result.impersonation = await assume(impersonate);
    return result;
  }

  if (method === 'b2') {
    // クライアントが ID トークンをカスタムヘッダーで渡し、それで AssumeRoleWithWebIdentity する。
    const idToken = headers['x-amzn-bedrock-agentcore-runtime-custom-idtoken'];
    if (!idToken) return { ...result, error: 'id token header missing' };
    result.idTokenClaims = pick(claimsOf(idToken));
    result.normal = await attempt(() => viaWebIdentity(env.B2_ROLE_ARN, idToken, 'b2'));
    if (impersonate) result.impersonation = await attempt(() => viaWebIdentity(env.B2_ROLE_ARN, tamper(idToken, impersonate), 'b2'));
    return result;
  }

  if (method === 'b3') {
    // Runtime から Cognito の GetDerivedToken（RFC 8693 の OBO）を呼ぶ。エージェントのクライアントの secret は Identity から取り出す。
    const { apiKey: clientSecret } = await agentcore.send(new GetResourceApiKeyCommand({ workloadIdentityToken: workloadToken, resourceCredentialProviderName: env.B3_CLIENT_SECRET_PROVIDER }));
    const basic = 'Basic ' + Buffer.from(`${env.AGENT_CLIENT_ID}:${clientSecret}`).toString('base64');
    const cc = await (await fetch(`${env.COGNITO_DOMAIN}/oauth2/token`, { method: 'POST', headers: { Authorization: basic, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials' })).json();
    const exchanged = await cip.send(new GetDerivedTokenCommand({
      ClientId: env.AGENT_CLIENT_ID, ClientSecret: clientSecret,
      SubjectToken: bearer, SubjectTokenType: 'ACCESS_TOKEN',
      ActorToken: cc.access_token, ActorTokenType: 'ACCESS_TOKEN',
      Resources: [env.B3_AUDIENCE],
    }));
    result.exchangedClaims = pick(claimsOf(exchanged.IssuedToken));
    result.normal = await attempt(() => viaWebIdentity(env.B3_ROLE_ARN, exchanged.IssuedToken, 'b3'));
    if (impersonate) result.impersonation = await attempt(() => viaWebIdentity(env.B3_ROLE_ARN, tamper(exchanged.IssuedToken, impersonate), 'b3'));
    return result;
  }

  if (method === 'b4') {
    // AgentCore Identity の OBO（RFC 8693）で、自前の交換サーバーからトークンを得る。
    const r = await agentcore.send(new GetResourceOauth2TokenCommand({
      workloadIdentityToken: workloadToken,
      resourceCredentialProviderName: env.B4_PROVIDER,
      scopes: [],
      oauth2Flow: 'ON_BEHALF_OF_TOKEN_EXCHANGE',
      audiences: [env.B4_AUDIENCE],
    }));
    result.exchangedClaims = pick(claimsOf(r.accessToken));
    result.normal = await attempt(() => viaWebIdentity(env.B4_ROLE_ARN, r.accessToken, 'b4'));
    if (impersonate) result.impersonation = await attempt(() => viaWebIdentity(env.B4_ROLE_ARN, tamper(r.accessToken, impersonate), 'b4'));
    return result;
  }

  if (method === 'b5') {
    // AgentCore Identity の OBO → 付け直しの中継 → Cognito のトークン交換。aud は B3' と同じリソースサーバー。
    const r = await agentcore.send(new GetResourceOauth2TokenCommand({
      workloadIdentityToken: workloadToken,
      resourceCredentialProviderName: env.B5_PROVIDER,
      scopes: [],
      oauth2Flow: 'ON_BEHALF_OF_TOKEN_EXCHANGE',
      resources: [env.B5_AUDIENCE],
    }));
    result.exchangedClaims = pick(claimsOf(r.accessToken));
    result.normal = await attempt(() => viaWebIdentity(env.B5_ROLE_ARN, r.accessToken, 'b5'));
    if (impersonate) result.impersonation = await attempt(() => viaWebIdentity(env.B5_ROLE_ARN, tamper(r.accessToken, impersonate), 'b5'));
    return result;
  }

  return { ...result, error: `unknown method ${method}` };
}

// 表示してよい claim だけを残す
function pick(c) {
  const keep = ['iss', 'sub', 'aud', 'client_id', 'act', 'token_use', 'exp', 'username', 'cognito:username',
    'https://aws.amazon.com/source_identity', 'https://aws.amazon.com/tags/principal_tags/user', 'https://aws.amazon.com/tags/principal_tags/agent'];
  return Object.fromEntries(Object.entries(c).filter(([k]) => keep.includes(k)));
}
