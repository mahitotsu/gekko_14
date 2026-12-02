// Cognito のトークン交換（RFC 8693）を手元から直接試し、エラーの本文か、発行されたトークンの claim を表示する。
// トークンそのものは表示しない。
import { CognitoIdentityProviderClient, DescribeUserPoolClientCommand } from '@aws-sdk/client-cognito-identity-provider';
import { outputs, readLocal, arg } from './lib.mjs';

const o = outputs();
const cip = new CognitoIdentityProviderClient({ region: 'ap-northeast-1' });
const { UserPoolClient: c } = await cip.send(new DescribeUserPoolClientCommand({ UserPoolId: o.UserPoolId, ClientId: o.AgentClientId }));
const basic = 'Basic ' + Buffer.from(`${c.ClientId}:${c.ClientSecret}`).toString('base64');
const tokenUrl = `${o.CognitoDomain}/oauth2/token`;
const user = readLocal(`tokens-${arg('user', 'chikage.sanjo')}.json`);
const claims = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());

async function post(form) {
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { Authorization: basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const m2m = await post({ grant_type: 'client_credentials', scope: 'agent/act' });
console.log('client_credentials:', m2m.status, m2m.json.error ?? 'ok');
const actorToken = m2m.json.access_token;

const AT = 'urn:ietf:params:oauth:token-type:access_token';
const IT = 'urn:ietf:params:oauth:token-type:id_token';
const variants = {
  'delegation(subject=access, actor=m2m)': { subject_token: user.accessToken, subject_token_type: AT, actor_token: actorToken, actor_token_type: AT },
  'delegation + scope=agent/act': { subject_token: user.accessToken, subject_token_type: AT, actor_token: actorToken, actor_token_type: AT, scope: 'agent/act' },
  'delegation(subject=id)': { subject_token: user.idToken, subject_token_type: IT, actor_token: actorToken, actor_token_type: AT },
  'delegation + resource=agent': { subject_token: user.accessToken, subject_token_type: AT, actor_token: actorToken, actor_token_type: AT, resource: 'agent' },
  'no actor (impersonation)': { subject_token: user.accessToken, subject_token_type: AT },
};

for (const [label, v] of Object.entries(variants)) {
  const r = await post({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', ...v });
  if (r.status === 200) {
    const t = r.json.access_token ?? r.json.id_token ?? r.json.issued_token;
    console.log(`\n[${label}] 200 issued_token_type=${r.json.issued_token_type}`);
    if (t) console.log(JSON.stringify(claims(t), null, 2));
  } else {
    console.log(`\n[${label}] ${r.status}`, JSON.stringify(r.json));
  }
}
