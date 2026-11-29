// Cognito ユーザー → AWS ロールセッション（B5）。
//   workload access token → AgentCore Identity の OBO（GetResourceOauth2Token）→ 中継 → Cognito のトークン交換
//   → 交換後のトークン（sub = ユーザー、act = エージェント、aud = ロール用のリソースサーバー）
//   → AssumeRoleWithWebIdentity（SourceIdentity とタグは、トークンの claim から STS が付ける）
// 一時認証情報はこのプロセスのメモリにだけ置き、Claude Code の子プロセスには渡さない。
import { BedrockAgentCoreClient, GetResourceOauth2TokenCommand } from '@aws-sdk/client-bedrock-agentcore';
import { STSClient, AssumeRoleWithWebIdentityCommand } from '@aws-sdk/client-sts';

export type AwsCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiration?: Date };
export type RoleSession = { credentials: AwsCredentials; assumedRoleArn: string; sourceIdentity: string | null };

const region = process.env.AWS_REGION;
// AssumeRoleWithWebIdentity は署名しない呼び出し。実行環境のロールの認証情報は使わない。
const anonymousSts = new STSClient({ region, credentials: { accessKeyId: 'unused', secretAccessKey: 'unused' } });

export async function userRoleSession(agentcore: BedrockAgentCoreClient, workloadToken: string, sessionId: string): Promise<RoleSession> {
  const provider = required('B5_PROVIDER');
  const audience = required('B5_AUDIENCE');
  const roleArn = required('B5_ROLE_ARN');

  const exchanged = await agentcore.send(new GetResourceOauth2TokenCommand({
    workloadIdentityToken: workloadToken,
    resourceCredentialProviderName: provider,
    scopes: [],
    oauth2Flow: 'ON_BEHALF_OF_TOKEN_EXCHANGE',
    resources: [audience],
  }));
  if (!exchanged.accessToken) throw new Error('token exchange returned no access token');

  const r = await anonymousSts.send(new AssumeRoleWithWebIdentityCommand({
    RoleArn: roleArn,
    // セッション名には Runtime のセッション ID を入れ、CloudTrail で実行と結びつけられるようにする
    RoleSessionName: sessionId.replace(/[^\w+=,.@-]/g, '_').slice(0, 64),
    WebIdentityToken: exchanged.accessToken,
    DurationSeconds: 900,
  }));
  const c = r.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error('AssumeRoleWithWebIdentity returned no credentials');
  return {
    credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiration: c.Expiration },
    assumedRoleArn: r.AssumedRoleUser?.Arn ?? '',
    sourceIdentity: r.SourceIdentity ?? null,
  };
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}
