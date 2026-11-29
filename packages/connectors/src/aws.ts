// connector-aws: AWS MCP Server への中継。ユーザーのロールセッション（B5）で、SigV4 の署名を付けて送る。
//
// B5: workload access token → AgentCore Identity の OBO（GetResourceOauth2Token）→ 中継 → Cognito のトークン交換
//     → 交換後のトークン（sub = ユーザー、act = この中継）→ AssumeRoleWithWebIdentity（SourceIdentity = sub）
// AWS の利用は運営者が許可したもので、ユーザーの同意は要らない（grantedBy: operator）。
// 認証情報はこのプロセスのメモリにだけ置き、ログには出さない。
import crypto from 'node:crypto';
import { BedrockAgentCoreClient, GetResourceOauth2TokenCommand } from '@aws-sdk/client-bedrock-agentcore';
import { STSClient, AssumeRoleWithWebIdentityCommand } from '@aws-sdk/client-sts';
import { SignatureV4 } from '@smithy/signature-v4';
import { startConnector, type CallContext, type ConnectionEvent, type Upstream } from './core.js';

const region = process.env.AWS_REGION;
const agentcore = new BedrockAgentCoreClient({ region });
// AssumeRoleWithWebIdentity は署名しない呼び出し。この中継の実行ロールの認証情報は使わない。
const anonymousSts = new STSClient({ region, credentials: { accessKeyId: 'unused', secretAccessKey: 'unused' } });
const endpoint = new URL(process.env.AWS_MCP_ENDPOINT ?? 'https://aws-mcp.us-east-1.api.aws/mcp');

type Creds = { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiration?: Date };
let cached: { creds: Creds; assumedRoleArn: string } | undefined;

class Sha256 {
  private h: crypto.Hash | crypto.Hmac;
  constructor(secret?: string | ArrayBuffer | ArrayBufferView) { this.h = secret ? crypto.createHmac('sha256', toBuffer(secret)) : crypto.createHash('sha256'); }
  update(d: string | ArrayBuffer | ArrayBufferView) { this.h.update(toBuffer(d)); }
  async digest() { return new Uint8Array(this.h.digest()); }
  reset() { /* 使い捨てにするので不要 */ }
}
function toBuffer(d: string | ArrayBuffer | ArrayBufferView): Buffer {
  if (typeof d === 'string') return Buffer.from(d, 'utf8');
  if (ArrayBuffer.isView(d)) return Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  return Buffer.from(d);
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

// ユーザーのロールセッション。切れる2分前までは使い回す。
async function roleSession(ctx: CallContext) {
  if (cached?.creds.expiration && cached.creds.expiration.getTime() - Date.now() > 120_000) return cached;
  const exchanged = await agentcore.send(new GetResourceOauth2TokenCommand({
    workloadIdentityToken: ctx.workloadToken,
    resourceCredentialProviderName: required('B5_PROVIDER'),
    scopes: [],
    oauth2Flow: 'ON_BEHALF_OF_TOKEN_EXCHANGE',
    resources: [required('B5_AUDIENCE')],
  }));
  if (!exchanged.accessToken) throw new Error('token exchange returned no access token');
  const r = await anonymousSts.send(new AssumeRoleWithWebIdentityCommand({
    RoleArn: required('B5_ROLE_ARN'),
    // セッション名には Runtime のセッション ID を入れ、CloudTrail で会話と結びつけられるようにする
    RoleSessionName: ctx.sessionId.replace(/[^\w+=,.@-]/g, '_').slice(0, 64),
    WebIdentityToken: exchanged.accessToken,
    DurationSeconds: 900,
  }));
  const c = r.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error('AssumeRoleWithWebIdentity returned no credentials');
  cached = { creds: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiration: c.Expiration }, assumedRoleArn: r.AssumedRoleUser?.Arn ?? '' };
  console.log(JSON.stringify({ event: 'role-session', sub: ctx.sub, assumedRoleArn: cached.assumedRoleArn, sourceIdentity: r.SourceIdentity ?? null }));
  return cached;
}

startConnector({
  name: 'aws',
  async resolve(ctx) {
    let session;
    try { session = await roleSession(ctx); } catch (e) {
      const event: ConnectionEvent = { provider: 'aws', status: 'error', grantedBy: 'operator', reasons: [`ロールセッションを作れませんでした（${(e as Error).name}）`] };
      return { event };
    }
    const signer = new SignatureV4({ service: 'aws-mcp', region: 'us-east-1', credentials: session.creds, sha256: Sha256 });
    const upstream: Upstream = {
      url: endpoint,
      headers: async (body, extra) => (await signer.sign({
        method: 'POST', protocol: 'https:', hostname: endpoint.hostname, path: endpoint.pathname,
        headers: { ...extra, host: endpoint.hostname }, body,
      })).headers,
    };
    return { event: { provider: 'aws', status: 'connected', grantedBy: 'operator', access: 'あなたの名前で、読み取りだけ' }, upstream };
  },
});
