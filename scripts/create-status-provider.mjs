// 2LO（client_credentials）: ツール用 Gateway が、サイトの稼働状況の中継（connector-status）を呼ぶときのトークンを取る、
// M2M の credential provider を Identity に作る（あれば更新する）。
// クライアントは status-reader（OBO の actor の agent-actor とは別）。secret は Cognito から読んで API に直接渡し、表示しない。
// B5 の方針（Identity は Cognito の secret を持たない）とは違い、素の2LO として Identity に預ける。
import { CognitoIdentityProviderClient, DescribeUserPoolClientCommand } from '@aws-sdk/client-cognito-identity-provider';
import {
  BedrockAgentCoreControlClient,
  CreateOauth2CredentialProviderCommand, UpdateOauth2CredentialProviderCommand, GetOauth2CredentialProviderCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { outputs } from './lib.mjs';

const region = 'ap-northeast-1';
const name = 'cognito-status-m2m';
const o = outputs();
if (!o.StatusClientId) throw new Error('StatusClientId がスタックの出力にない。先にデプロイして、出力を .local/probe-outputs.json に書く');

const { UserPoolClient: c } = await new CognitoIdentityProviderClient({ region })
  .send(new DescribeUserPoolClientCommand({ UserPoolId: o.UserPoolId, ClientId: o.StatusClientId }));
const params = {
  name,
  credentialProviderVendor: 'CustomOauth2',
  oauth2ProviderConfigInput: { customOauth2ProviderConfig: {
    oauthDiscovery: { discoveryUrl: `https://cognito-idp.${region}.amazonaws.com/${o.UserPoolId}/.well-known/openid-configuration` },
    clientId: c.ClientId,
    clientSecret: c.ClientSecret,
    clientAuthenticationMethod: 'CLIENT_SECRET_BASIC',
  } },
};
const ctl = new BedrockAgentCoreControlClient({ region });
let exists = true;
try { await ctl.send(new GetOauth2CredentialProviderCommand({ name })); } catch (e) { if (e.name === 'ResourceNotFoundException') exists = false; else throw e; }
const r = exists
  ? await ctl.send(new UpdateOauth2CredentialProviderCommand(params))
  : await ctl.send(new CreateOauth2CredentialProviderCommand({ ...params, tags: { project: 'gekko' } }));
console.log(`${exists ? 'updated' : 'created'} ${name}: ${r.credentialProviderArn}`);
