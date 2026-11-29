// Gateway 経由（区間①）で、Agent SDK のエージェントを呼ぶ。
//   node invoke-agent.mjs --prompt "こんにちは" [--user me] [--session <id>] [--via gateway|runtime] [--mcp direct|gateway-caller|gateway-role|none]
import crypto from 'node:crypto';
import { outputs, readLocal, arg } from './lib.mjs';

const o = outputs();
const user = arg('user', 'me');
const via = arg('via', 'gateway');
const prompt = arg('prompt', 'こんにちは。あなたは誰で、どのモデルですか？1文で答えてください。');
const { accessToken } = readLocal(`tokens-${user}.json`);

const url = via === 'gateway'
  ? `https://${o.GatewayId}.gateway.bedrock-agentcore.ap-northeast-1.amazonaws.com/agent/invocations`
  : `https://bedrock-agentcore.ap-northeast-1.amazonaws.com/runtimes/${encodeURIComponent(o.AgentRuntimeArn)}/invocations?qualifier=DEFAULT`;

const started = Date.now();
const res = await fetch(url, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': arg('session', `agent-${user}-${crypto.randomUUID()}`),
  },
  body: JSON.stringify({ prompt, ...(arg('mcp') ? { mcp: arg('mcp') } : {}) }),
});
const text = await res.text();
console.log(`HTTP ${res.status} (${Date.now() - started} ms) via ${via}`);
try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text.slice(0, 3000)); }
