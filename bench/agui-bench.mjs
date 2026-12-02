// 区間①の比較: BFF → エージェントの呼び方（AG-UI の SSE）で、Gateway 経由（A）と Runtime を直接（B）を交互に呼ぶ。
//   node agui-bench.mjs [--rounds 3] [--scenario short|tool|long|all] [--user me] [--vias gateway,runtime]
// 結果: bench/results/agui-<日時>.csv（1行が1回の実行）と、経路ごとの中央値
//
// シナリオ:
//   short … ツールなしの短い応答（遅延の差を見る）
//   tool  … AWS MCP のツールを1回呼ぶ（ツールの呼び出しのイベントが通るか）
//   long  … ツールを数回呼ぶ長めの実行（途中で切れないか、イベントの間隔が空いても保たれるか）
import fs from 'node:fs';
import path from 'node:path';
import { runOnce } from './agui-run.mjs';
import { arg } from '../scripts/lib.mjs';

const SCENARIOS = {
  short: 'こんにちは。あなたは誰ですか？1文で答えてください。ツールは使わないでください。',
  tool: 'AWS MCP の run_script で、ap-northeast-1 の Lambda 関数の数を数えてください（ListFunctions）。数だけを答えてください。',
  long: 'AWS MCP の run_script を3回、別々に呼んでください。1回目: ap-northeast-1 の Lambda 関数の数。2回目: ap-northeast-1 の DynamoDB の表の数。3回目: ap-northeast-1 の CloudWatch Logs のロググループの数。最後に3つの数を表にしてください。',
};

const rounds = Number(arg('rounds', '3'));
const which = arg('scenario', 'all');
const user = arg('user', 'chikage.sanjo');
const names = which === 'all' ? Object.keys(SCENARIOS) : [which];
const vias = arg('vias', 'gateway,runtime').split(',');

const rows = [];
for (const scenario of names) {
  for (let i = 0; i < rounds; i++) {
    // 順番の影響（温まり具合）を打ち消すため、回ごとに A と B の順を入れ替える
    const order = i % 2 === 0 ? vias : [...vias].reverse();
    for (const via of order) {
      const r = await runOnce({ via, prompt: SCENARIOS[scenario], user });
      const row = {
        scenario, round: i + 1, via, totalMs: r.totalMs, firstEventMs: r.firstEventMs, firstTextMs: r.firstTextMs,
        maxGapMs: r.maxGapMs, events: r.events, tools: r.tools.length, finished: r.finished, error: r.error ?? '',
      };
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  }
}

const dir = path.join(import.meta.dirname, 'results');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `agui-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
const cols = Object.keys(rows[0]);
fs.writeFileSync(file, [cols.join(','), ...rows.map((r) => cols.map((c) => JSON.stringify(r[c] ?? '')).join(','))].join('\n') + '\n');

const median = (xs) => { const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
console.log('\n経路ごとの中央値（ms）');
for (const scenario of names) {
  for (const via of vias) {
    const rs = rows.filter((r) => r.scenario === scenario && r.via === via);
    console.log(JSON.stringify({ scenario, via, n: rs.length, ok: rs.filter((r) => r.finished && !r.error).length,
      firstEventMs: median(rs.map((r) => r.firstEventMs)), firstTextMs: median(rs.map((r) => r.firstTextMs)),
      totalMs: median(rs.map((r) => r.totalMs)), maxGapMs: median(rs.map((r) => r.maxGapMs)) }));
  }
}
console.log(`\n${file}`);
