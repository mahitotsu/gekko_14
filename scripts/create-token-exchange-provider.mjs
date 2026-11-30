// ツール用 Gateway が、ユーザーの JWT を Cognito のトークンに交換するときの、OBO の credential provider を Identity に作る（あれば更新する）。
// 交換後のトークンの宛先（aud）は、Gateway のターゲットごとに customParameters.resource で決める（AWS のロール用、GitHub の中継用）。
// B5 の変換役（probes/b5-relay、トークンの種類のラベルを付け直す）を discovery に指定する。
// クライアントの認証は AWS_IAM_ID_TOKEN_JWT（STS が署名した JWT を client_assertion として送る）。
// Identity は Cognito の secret を持たない。変換役が送り元を識別したうえで、自分で Cognito に認証する。
// --auth basic を付けると、比較用に Cognito の secret を使う方式（CLIENT_SECRET_BASIC）で作る。
// actor は M2M（Identity が client_credentials で取得する）。
import { CognitoIdentityProviderClient, DescribeUserPoolClientCommand } from '@aws-sdk/client-cognito-identity-provider';
import {
  BedrockAgentCoreControlClient,
  CreateOauth2CredentialProviderCommand, UpdateOauth2CredentialProviderCommand, GetOauth2CredentialProviderCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { outputs, arg } from './lib.mjs';

const region = 'ap-northeast-1';
const o = outputs();
const { UserPoolClient: c } = await new CognitoIdentityProviderClient({ region }).send(new DescribeUserPoolClientCommand({ UserPoolId: o.UserPoolId, ClientId: o.AgentClientId }));
const ctl = new BedrockAgentCoreControlClient({ region });
const name = 'cognito-token-exchange';
const params = {
  name,
  credentialProviderVendor: 'CustomOauth2',
  oauth2ProviderConfigInput: { customOauth2ProviderConfig: {
    oauthDiscovery: { discoveryUrl: `${o.B5RelayUrl}.well-known/openid-configuration` },
    clientId: c.ClientId,
    ...(arg('auth', 'iam') === 'basic'
      ? { clientSecret: c.ClientSecret, clientAuthenticationMethod: 'CLIENT_SECRET_BASIC' }
      : { clientAuthenticationMethod: 'AWS_IAM_ID_TOKEN_JWT' }),
    onBehalfOfTokenExchangeConfig: { grantType: 'TOKEN_EXCHANGE', tokenExchangeGrantTypeConfig: { actorTokenContent: 'M2M' } },
  } },
};
let exists = true;
try { await ctl.send(new GetOauth2CredentialProviderCommand({ name })); } catch (e) { if (e.name === 'ResourceNotFoundException') exists = false; else throw e; }
const r = exists ? await ctl.send(new UpdateOauth2CredentialProviderCommand(params)) : await ctl.send(new CreateOauth2CredentialProviderCommand({ ...params, tags: { project: 'gekko' } }));
console.log(`${exists ? 'updated' : 'created'} ${name}: ${r.credentialProviderArn}`);
