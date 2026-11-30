// connector-aws: AWS MCP Server への中継。利用者のロールセッション（B5）で、SigV4 の署名を付けて送る。
//
// B5: ツール用 Gateway が、利用者の JWT を中継（probes/b5-relay）経由で Cognito のトークンと交換する
//     → 交換後のトークン（sub = 利用者、act = エージェントの M2M クライアント、aud = aws-role）がこの中継に届く
//     → そのまま AssumeRoleWithWebIdentity（SourceIdentity = sub）
// AWS の利用は運営者が許可したもので、利用者の同意は要らない。使えないときは、ツールのエラーとして返す。
// 認証情報はこのプロセスのメモリにだけ置き、ログには出さない。
import crypto from 'node:crypto';
import { STSClient, AssumeRoleWithWebIdentityCommand } from '@aws-sdk/client-sts';
import { SignatureV4 } from '@smithy/signature-v4';
import { startConnector, type CallContext, type Upstream } from './core.js';
import { traced } from './tracing.js';

const region = process.env.AWS_REGION;
// AssumeRoleWithWebIdentity は署名しない呼び出し。この中継の実行ロールの認証情報は使わない。
const anonymousSts = new STSClient({ region, credentials: { accessKeyId: 'unused', secretAccessKey: 'unused' } });
const endpoint = new URL(process.env.AWS_MCP_ENDPOINT ?? 'https://aws-mcp.us-east-1.api.aws/mcp');
// AWS MCP Server のツールのうち、使わせるもの（読み取りと文書の参照）。presigned URL の発行は使わせない。
const ALLOW_TOOLS = ['run_script', 'get_tasks', 'list_regions', 'get_regional_availability', 'search_documentation', 'read_documentation', 'retrieve_skill']
  .map((t) => `aws___${t}`);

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

// 利用者のロールセッション。切れる2分前までは使い回す。
async function roleSession(ctx: CallContext) {
  if (cached?.creds.expiration && cached.creds.expiration.getTime() - Date.now() > 120_000) return cached;
  const r = await traced('STS.AssumeRoleWithWebIdentity', 'AWS::STS', { 'rpc.system': 'aws-api', 'rpc.service': 'STS', 'rpc.method': 'AssumeRoleWithWebIdentity' }, () => anonymousSts.send(new AssumeRoleWithWebIdentityCommand({
    RoleArn: required('B5_ROLE_ARN'),
    // セッション名には MCP のセッション ID を入れ、CloudTrail で会話と結びつけられるようにする
    RoleSessionName: `aws-mcp-${ctx.sessionId}`.replace(/[^\w+=,.@-]/g, '_').slice(0, 64),
    WebIdentityToken: ctx.bearer,
    DurationSeconds: 900,
  })));
  const c = r.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error('AssumeRoleWithWebIdentity returned no credentials');
  cached = { creds: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiration: c.Expiration }, assumedRoleArn: r.AssumedRoleUser?.Arn ?? '' };
  console.log(JSON.stringify({ event: 'role-session', sub: ctx.sub, assumedRoleArn: cached.assumedRoleArn, sourceIdentity: r.SourceIdentity ?? null }));
  return cached;
}

startConnector({
  name: 'aws',
  upstreamService: 'AWS MCP Server',
  allowTools: ALLOW_TOOLS,
  async resolve(ctx) {
    let session;
    try { session = await roleSession(ctx); } catch (e) {
      return { event: { provider: 'aws', status: 'error', reasons: [`ロールセッションを作れませんでした（${(e as Error).name}）`] } };
    }
    const signer = new SignatureV4({ service: 'aws-mcp', region: 'us-east-1', credentials: session.creds, sha256: Sha256 });
    const upstream: Upstream = {
      url: endpoint,
      headers: async (body, extra) => (await signer.sign({
        method: 'POST', protocol: 'https:', hostname: endpoint.hostname, path: endpoint.pathname,
        headers: { ...extra, host: endpoint.hostname }, body,
      })).headers,
    };
    return { event: { provider: 'aws', status: 'connected' }, upstream };
  },
});
