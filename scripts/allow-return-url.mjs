// 段階3: GitHub の中継（connector-github）の Runtime の workload identity に、3LO の同意のあとの戻り先（BFF の /connect/github/callback）を許可する。
// Runtime が自動で作る workload identity は CDK で設定できないので、デプロイのあとにこのスクリプトで設定する。
//   node allow-return-url.mjs
import { BedrockAgentCoreControlClient, GetAgentRuntimeCommand, UpdateWorkloadIdentityCommand } from '@aws-sdk/client-bedrock-agentcore-control';
import { outputs } from './lib.mjs';

const o = outputs();
const client = new BedrockAgentCoreControlClient({ region: 'ap-northeast-1' });
const rt = await client.send(new GetAgentRuntimeCommand({ agentRuntimeId: o.ConnectorGithubRuntimeArn.split('/').pop() }));
const name = rt.workloadIdentityDetails.workloadIdentityArn.split('/').pop();
const returnUrl = `${o.WebUrl}/connect/github/callback`;
await client.send(new UpdateWorkloadIdentityCommand({ name, allowedResourceOauth2ReturnUrls: [returnUrl] }));
console.log(JSON.stringify({ workloadIdentity: name, allowedResourceOauth2ReturnUrls: [returnUrl] }));
