// プローブを呼ぶ。--via gateway（区間①、Gateway 経由）か --via runtime（Runtime を直接）。
import crypto from 'node:crypto';
import { outputs, readLocal, arg } from './lib.mjs';

const o = outputs();
const user = arg('user', 'me');
const via = arg('via', 'gateway');
const body = { action: arg('action', 'env') };
if (arg('provider')) body.providerName = arg('provider');
if (arg('scopes')) body.scopes = arg('scopes').split(',');
if (arg('method')) body.method = arg('method');
if (arg('impersonate')) body.impersonate = arg('impersonate');
const { accessToken, idToken } = readLocal(`tokens-${user}.json`);

const url = via === 'gateway'
  ? `https://${o.GatewayId}.gateway.bedrock-agentcore.ap-northeast-1.amazonaws.com/probe-runtime/invocations`
  : `https://bedrock-agentcore.ap-northeast-1.amazonaws.com/runtimes/${encodeURIComponent(o.RuntimeArn)}/invocations?qualifier=DEFAULT`;

const started = Date.now();
const res = await fetch(url, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': arg('session', `probe-${user}-${crypto.randomUUID()}`),
    'X-Amzn-Bedrock-AgentCore-Runtime-Custom-Probe': 'hello',
    ...(body.method === 'b2' ? { 'X-Amzn-Bedrock-AgentCore-Runtime-Custom-IdToken': idToken } : {}),
  },
  body: JSON.stringify(body),
});
const text = await res.text();
console.log(`HTTP ${res.status} (${Date.now() - started} ms) via ${via}`);
try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text.slice(0, 2000)); }
