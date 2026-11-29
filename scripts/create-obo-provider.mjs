// 候補 B3: Cognito を交換サーバーにした OBO（RFC 8693 トークン交換）の credential provider を AgentCore Identity に作る。
// エージェント用の M2M クライアント（agent-actor）の secret は、Cognito から読み出して API に直接渡す。表示はしない。
import { CognitoIdentityProviderClient, DescribeUserPoolClientCommand } from '@aws-sdk/client-cognito-identity-provider';
import {
  BedrockAgentCoreControlClient,
  CreateOauth2CredentialProviderCommand,
  UpdateOauth2CredentialProviderCommand,
  GetOauth2CredentialProviderCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { outputs, arg } from './lib.mjs';

const region = 'ap-northeast-1';
const name = arg('name', 'cognito-obo');
const actor = arg('actor', 'M2M'); // M2M | NONE
const o = outputs();

const cip = new CognitoIdentityProviderClient({ region });
const { UserPoolClient } = await cip.send(new DescribeUserPoolClientCommand({ UserPoolId: o.UserPoolId, ClientId: o.AgentClientId }));

const config = {
  customOauth2ProviderConfig: {
    oauthDiscovery: { discoveryUrl: `https://cognito-idp.${region}.amazonaws.com/${o.UserPoolId}/.well-known/openid-configuration` },
    clientId: UserPoolClient.ClientId,
    clientSecret: UserPoolClient.ClientSecret,
    clientAuthenticationMethod: 'CLIENT_SECRET_BASIC',
    onBehalfOfTokenExchangeConfig: {
      grantType: 'TOKEN_EXCHANGE',
      tokenExchangeGrantTypeConfig: actor === 'M2M'
        ? { actorTokenContent: 'M2M', actorTokenScopes: ['agent/act'] }
        : { actorTokenContent: 'NONE' },
    },
  },
};

const ctl = new BedrockAgentCoreControlClient({ region });
let exists = true;
try { await ctl.send(new GetOauth2CredentialProviderCommand({ name })); } catch (e) { if (e.name === 'ResourceNotFoundException') exists = false; else throw e; }

const params = { name, credentialProviderVendor: 'CustomOauth2', oauth2ProviderConfigInput: config };
const res = exists
  ? await ctl.send(new UpdateOauth2CredentialProviderCommand(params))
  : await ctl.send(new CreateOauth2CredentialProviderCommand({ ...params, tags: { project: 'gekko' } }));
console.log(`${exists ? 'updated' : 'created'} ${name} (actor=${actor}): ${res.credentialProviderArn}`);
