// Gateway のユーザーごとのレート制限を確かめる。エージェントが 400 で返す空のリクエストを続けて送る（Claude は呼ばない）。
//   node ratelimit-probe.mjs [--user me] [--n 6]
import crypto from 'node:crypto';
import { agentUrl } from './agui-run.mjs';
import { readLocal, arg } from '../scripts/lib.mjs';

const user = arg('user', 'me');
const n = Number(arg('n', '6'));
const { accessToken } = readLocal(`tokens-${user}.json`);
for (let i = 1; i <= n; i++) {
  const t0 = Date.now();
  const res = await fetch(agentUrl('gateway'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': `rl-${user}-${crypto.randomUUID()}` },
    body: '{}',
  });
  const body = (await res.text()).slice(0, 200);
  console.log(JSON.stringify({ user, i, status: res.status, ms: Date.now() - t0, retryAfter: res.headers.get('retry-after'), body }));
}
