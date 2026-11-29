// Claude Code（子プロセス）と Gateway の間に置く、ローカルの中継。
//
// エージェントが外のつなぎ先（AWS MCP、GitHub の MCP）へ出る道は、Gateway だけにする。認証の付け方（B5 + SigV4、3LO + 照合）は、
// Gateway の背後の中継（packages/connectors）が受け持つ。このローカルの中継が付けるのは、次の2つだけ。
//   - ユーザーの JWT（Runtime から受け取ったもの。実行のたびに新しいものに差し替える）。Claude Code には渡さない。
//   - Runtime のセッション ID（つなぎ先ごと、会話ごと）。つなぎ先の中継は、これで会話ごとに上流とのセッションを持つ。
// URL のパスに推測できない値を入れ、同じ環境の他のプロセスから使われにくくする。
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';

export type McpTrace = { rpc: string; status: number; ms: number }[];

export async function startGatewayProxy(target: string, gatewayUrl: string, sessionId: string) {
  const url = new URL(`${gatewayUrl.replace(/\/$/, '')}/${target}/invocations`);
  const secret = crypto.randomBytes(16).toString('hex');
  const trace: McpTrace = [];
  let bearer = '';
  // Runtime のセッションは一度に1件ずつしか処理しない（同時に来ると 409 SESSION_BUSY）。
  // Claude Code は MCP のリクエストを並行して送ることがあるので、同じつなぎ先へは1件ずつ順に送り、409 なら少し待ってやり直す。
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };
  // 本文を受け取り終わるまでがセッションの使用中なので、consume（本文の処理）まで含めて1件ずつ行う
  const post = <T>(headers: Record<string, string>, body: BodyInit, consume: (r: Response) => Promise<T>) => serial(async () => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(url, { method: 'POST', headers, body });
      if (r.status === 409 && attempt < 3) {
        await r.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        continue;
      }
      return consume(r);
    }
  });

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url?.startsWith(`/${secret}/`)) { res.writeHead(404).end(); return; }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; } // つなぎ先の中継は、SSE の購読（GET）を使わない
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const started = Date.now();
      await post({
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId,
      }, body, async (up) => {
        trace.push({ rpc: rpcName(body), status: up.status, ms: Date.now() - started });
        res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
        if (up.body) for await (const c of up.body) res.write(c);
        res.end();
      });
    } catch (e) {
      console.error(JSON.stringify({ event: 'gateway-proxy-error', target, message: (e as Error).message }));
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/${secret}/mcp`,
    target,
    trace,
    setBearer: (b: string) => { bearer = b; },
    // つなぎ先の状態（独自のメソッド gekko/status）を、Gateway 経由で問い合わせる
    async status(): Promise<Record<string, unknown> | undefined> {
      return post(
        { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json', 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId },
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'gekko/status' }),
        async (res): Promise<Record<string, unknown> | undefined> => {
          if (!res.ok) { await res.body?.cancel(); return { provider: target, status: 'error', reasons: [`Gateway が ${res.status} を返しました`] }; }
          return ((await res.json()) as { result?: Record<string, unknown> }).result;
        },
      );
    },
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
