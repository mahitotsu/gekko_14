// 接続の状態（gekko.connection）だけを確かめる。イベントを受け取ったら、すぐに切る（推論をなるべく走らせない）。
//   node connection-probe.mjs --user other
import crypto from 'node:crypto';
import { HttpAgent } from '@ag-ui/client';
import { agentUrl } from './agui-run.mjs';
import { readLocal, arg } from '../scripts/lib.mjs';

const user = arg('user', 'other');
const { accessToken } = readLocal(`tokens-${user}.json`);
const threadId = crypto.randomUUID();
const agent = new HttpAgent({ url: agentUrl('gateway'), headers: { Authorization: `Bearer ${accessToken}`, 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': `probe-${user}-${threadId}` } });
const started = Date.now();
await new Promise((resolve) => {
  const s = agent.run({ threadId, runId: crypto.randomUUID(), messages: process.argv.includes('--empty') ? [] : [{ id: '1', role: 'user', content: '「はい」とだけ答えてください。' }], tools: [], context: [], state: {}, forwardedProps: {} }).subscribe({
    next: (e) => {
      if (e.type === 'CUSTOM' && e.name === 'gekko.connection') {
        const v = e.value;
        console.log(JSON.stringify({ user, ms: Date.now() - started, ...v, authorizationUrl: v.authorizationUrl ? '(あり)' : undefined }));
        s.unsubscribe(); resolve();
      }
    },
    error: (e) => { console.log('error', e?.message ?? e); resolve(); },
    complete: resolve,
  });
});
