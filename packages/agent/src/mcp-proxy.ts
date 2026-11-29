// Claude Code（子プロセス）と AWS MCP Server の間に置く、SigV4 で署名するだけのローカルの中継。
//
// Claude Code の MCP クライアントは SigV4 で署名できない。また、AWS の認証情報を子プロセスに渡したくない。
// そこで、このプロセスの中で 127.0.0.1 に中継を立て、受け取った MCP のリクエストに署名して転送する。
// 認証情報はこのプロセスのメモリにだけある。URL のパスに推測できない値を入れ、同じ環境の他のプロセスから使われにくくする。
//
// 転送先（MCP_MODE）:
//   direct         … AWS MCP Server を直接（service = aws-mcp）
//   gateway-caller … Gateway（AWS_IAM）→ パススルー（CALLER_IAM_CREDENTIALS）→ AWS MCP Server
//   gateway-role   … Gateway（AWS_IAM）→ パススルー（GATEWAY_IAM_ROLE）→ AWS MCP Server
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { SignatureV4 } from '@smithy/signature-v4';
import type { AwsCredentials } from './aws-session.js';

export type McpMode = 'direct' | 'gateway-caller' | 'gateway-role';
export const MCP_MODES: McpMode[] = ['direct', 'gateway-caller', 'gateway-role'];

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

function upstreamOf(mode: McpMode): { url: URL; service: string; region: string } {
  if (mode === 'direct') return { url: new URL(process.env.AWS_MCP_ENDPOINT ?? 'https://aws-mcp.us-east-1.api.aws/mcp'), service: 'aws-mcp', region: 'us-east-1' };
  const gw = process.env.MCP_GATEWAY_URL;
  if (!gw) throw new Error('MCP_GATEWAY_URL is not set');
  const target = mode === 'gateway-caller' ? 'aws-mcp-caller' : 'aws-mcp-role';
  return { url: new URL(`${gw.replace(/\/$/, '')}/${target}/mcp`), service: 'bedrock-agentcore', region: process.env.AWS_REGION ?? 'ap-northeast-1' };
}

const FORWARD_REQUEST = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
const FORWARD_RESPONSE = ['content-type', 'mcp-session-id', 'mcp-protocol-version'];

export type McpTrace = { rpc: string; status: number; ms: number }[];

export async function startMcpProxy(mode: McpMode, credentials: AwsCredentials) {
  const upstream = upstreamOf(mode);
  // 認証情報は差し替えられるようにする（ロールセッションは15分で切れるので、実行のたびに作り直す）
  let current = credentials;
  const signer = new SignatureV4({ service: upstream.service, region: upstream.region, credentials: async () => current, sha256: Sha256 });
  const secret = crypto.randomBytes(16).toString('hex');
  const trace: McpTrace = [];

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url?.startsWith(`/${secret}/`)) { res.writeHead(404).end(); return; }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const headers: Record<string, string> = { host: upstream.url.hostname };
      for (const k of FORWARD_REQUEST) { const v = req.headers[k]; if (typeof v === 'string') headers[k] = v; }
      const signed = await signer.sign({
        method: req.method ?? 'POST', protocol: 'https:', hostname: upstream.url.hostname, path: upstream.url.pathname,
        headers, body: body.length ? body.toString('utf8') : undefined,
      });
      const started = Date.now();
      const up = await fetch(upstream.url, { method: req.method, headers: signed.headers, body: body.length ? body : undefined });
      trace.push({ rpc: rpcName(body), status: up.status, ms: Date.now() - started });
      const out: Record<string, string> = {};
      for (const k of FORWARD_RESPONSE) { const v = up.headers.get(k); if (v) out[k] = v; }
      res.writeHead(up.status, out);
      if (up.body) for await (const c of up.body) res.write(c);
      res.end();
    } catch (e) {
      console.error(JSON.stringify({ event: 'mcp-proxy-error', message: (e as Error).message }));
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/${secret}/mcp`,
    upstream: `${upstream.url.origin}${upstream.url.pathname}`,
    trace,
    setCredentials: (c: AwsCredentials) => { current = c; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// 記録には JSON-RPC のメソッド名（tools/call ならツール名も）だけを残す。引数は残さない。
function rpcName(body: Buffer): string {
  try {
    const j = JSON.parse(body.toString('utf8'));
    return j.method === 'tools/call' ? `tools/call:${j.params?.name}` : String(j.method);
  } catch { return body.length ? 'non-json' : '(empty)'; }
}
