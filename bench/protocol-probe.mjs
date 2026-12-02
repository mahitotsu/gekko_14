// Runtime（AGUI プロトコル）の異常系の返り方を、Gateway 経由と直接で確かめる（Claude は呼ばない）。
// HTTP プロトコルとの比較の結果はノートの19節（HTTP プロトコルの Runtime は削除した）。
import crypto from 'node:crypto';
import { agentUrl } from './agui-run.mjs';
import { readLocal } from '../scripts/lib.mjs';
const { accessToken } = readLocal('tokens-chikage.sanjo.json');
const cases = [
  ['正しくない入力（{}）', { Authorization: `Bearer ${accessToken}` }, '{}'],
  ['JWT なし', {}, '{}'],
  ['JWT が不正', { Authorization: 'Bearer abc.def.ghi' }, '{}'],
];
for (const via of ['gateway', 'runtime']) {
  for (const [name, h, body] of cases) {
    const res = await fetch(agentUrl(via), { method: 'POST', headers: { ...h, 'Content-Type': 'application/json', Accept: 'text/event-stream', 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': `probe-${crypto.randomUUID()}` }, body });
    const t = (await res.text()).replace(/\s+/g, ' ').slice(0, 140);
    console.log(`${via.padEnd(13)} ${name.padEnd(14)} ${res.status} ${res.headers.get('content-type')} ${t}`);
  }
}
