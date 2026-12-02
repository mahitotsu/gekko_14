// AG-UI のクライアント（@ag-ui/client の HttpAgent）で、エージェントを1回呼ぶ。
// Web アプリ（BFF）→ エージェントの区間を、BFF と同じ呼び方で再現する。
//   node agui-run.mjs --via gateway|runtime --prompt "..." [--user chikage.sanjo] [--thread <id>] [--quiet]
// 出力: イベントの種類ごとの数と時刻、最初のイベントとテキストまでの時間、応答のテキスト
import crypto from 'node:crypto';
import { HttpAgent } from '@ag-ui/client';
import { outputs, readLocal, arg } from '../scripts/lib.mjs';

// via: gateway（エージェント用 Gateway のターゲット agent 経由）/ runtime（Runtime を直接）。Runtime は AGUI プロトコル。
export function agentUrl(via, o = outputs()) {
  return via === 'gateway'
    ? `https://${o.AgentGatewayId}.gateway.bedrock-agentcore.ap-northeast-1.amazonaws.com/agent/invocations`
    : `https://bedrock-agentcore.ap-northeast-1.amazonaws.com/runtimes/${encodeURIComponent(o.AgentRuntimeArn)}/invocations?qualifier=DEFAULT`;
}

// 1回の実行。threadId を同じにすると、同じ Runtime のセッション（会話の続き）になる。
export async function runOnce({ via, prompt, user = 'chikage.sanjo', threadId = crypto.randomUUID(), history = [] }) {
  const { accessToken } = readLocal(`tokens-${user}.json`);
  const agent = new HttpAgent({
    url: agentUrl(via),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      // Runtime のセッション ID（33文字以上）。スレッドに対応させる。
      'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': `agui-${user.replace(/[^A-Za-z0-9-]/g, "-")}-${threadId}`,
    },
  });
  const messages = [...history, { id: crypto.randomUUID(), role: 'user', content: prompt }];
  const input = { threadId, runId: crypto.randomUUID(), messages, tools: [], context: [], state: {}, forwardedProps: {} };

  const started = Date.now();
  const events = [];
  let text = '';
  let error;
  const customs = [];
  await new Promise((resolve) => {
    agent.run(input).subscribe({
      next: (e) => {
        events.push({ t: Date.now() - started, type: e.type, ...(e.toolCallName ? { tool: e.toolCallName } : {}) });
        if (e.type === 'TEXT_MESSAGE_CONTENT') text += e.delta;
        if (e.type === 'RUN_ERROR') error = e.message;
        if (e.type === 'CUSTOM') customs.push({ name: e.name, value: e.value });
      },
      error: (e) => { error = e?.message ?? String(e); resolve(); },
      complete: resolve,
    });
  });
  const totalMs = Date.now() - started;
  const firstEventMs = events[0]?.t;
  const firstTextMs = events.find((e) => e.type === 'TEXT_MESSAGE_CONTENT')?.t;
  const gaps = events.slice(1).map((e, i) => e.t - events[i].t);
  const counts = {};
  for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1;
  return {
    via, threadId, totalMs, firstEventMs, firstTextMs,
    maxGapMs: gaps.length ? Math.max(...gaps) : undefined,
    events: events.length, counts,
    tools: events.filter((e) => e.type === 'TOOL_CALL_START').map((e) => e.tool),
    finished: events.some((e) => e.type === 'RUN_FINISHED'),
    // つなぎ先への同意の要求（gekko.connect_required）。URL は長いので、あるかどうかだけを出す。
    connectRequired: customs.filter((c) => c.name === 'gekko.connect_required').map(({ value: v }) => ({ message: v.message, url: v.url ? '(あり)' : undefined })),
    error, text,
    reply: { id: crypto.randomUUID(), role: 'assistant', content: text },
    messages,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await runOnce({
    via: arg('via', 'gateway'),
    prompt: arg('prompt', 'こんにちは。あなたは誰ですか？1文で答えてください。'),
    user: arg('user', 'chikage.sanjo'),
    threadId: arg('thread'),
  });
  const { messages, reply, ...summary } = r;
  console.log(JSON.stringify(summary, null, 2));
}
