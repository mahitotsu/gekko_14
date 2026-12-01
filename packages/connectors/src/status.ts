// connector-status: このサイトの稼働状況（ステータスページ）を返す、疑似のサービス（MCP サーバー）。上流は持たない。
//
// 2LO（client_credentials）の検証の題材。ツール用 Gateway が、Identity の M2M のフローで Cognito からトークンを取り、
// この中継に渡す。届くトークンはアプリ（status-reader のクライアント）の身元だけで、ユーザーの情報は入らない。
// 稼働状況は誰が聞いても同じなので、ユーザーを区別しない。Runtime の authorizer が、クライアントとスコープを確かめる。
// 中身は、CloudWatch のメトリクスをその場で集計して作る（保守するデータを持たない）。
// 記録には、トークンの client_id、scope、iat、jti を残す（core が出す。Identity が M2M のトークンを使い回すかを、jti で見る）。
import { CloudWatchClient, GetMetricDataCommand, ListMetricsCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { startConnector, type McpTool } from './core.js';

const cw = new CloudWatchClient({ region: process.env.AWS_REGION });
// 見る部品。表示名 → ID（Gateway と Runtime は ID、Lambda は関数名）。CDK が環境変数で渡す。
const COMPONENTS = JSON.parse(process.env.STATUS_COMPONENTS ?? '{}') as {
  agentcore?: Record<string, string>;
  lambda?: Record<string, string>;
  lambdaWeb?: Record<string, string>; // Lambda Web Functions（名前空間が AWS/Lambda/Web で、指標の名前も違う）
};
const AGENTCORE_NAMESPACE = 'AWS/Bedrock-AgentCore';
const COUNT_METRICS = { calls: 'Invocations', systemErrors: 'SystemErrors', userErrors: 'UserErrors', throttles: 'Throttles' } as const;
const ERROR_RATE_WARN = 0.05;

const tools: McpTool[] = [{
  name: 'site_status',
  description: 'このサイト（gekko agent）の稼働状況を返す。入口とツールの Gateway、エージェントとつなぎ先の Runtime、Web アプリと変換役の Lambda について、呼び出し数、エラー、絞り込み（スロットリング）の数を集計する。誰が聞いても同じ内容になる。',
  inputSchema: {
    type: 'object',
    properties: { minutes: { type: 'integer', minimum: 5, maximum: 1440, description: '集計する直近の時間（分、5〜1440、既定60）' } },
    additionalProperties: false,
  },
}];

type Counts = { calls: number; systemErrors: number; userErrors: number; throttles: number };
const zero = (): Counts => ({ calls: 0, systemErrors: 0, userErrors: 0, throttles: 0 });

// AgentCore のメトリクスは、次元の名前と値の形が部品によって違う。そのため、名前空間のメトリクスを一覧して、
// 次元の値に部品の ID を含むものを、その部品のものとして数える。
async function agentcoreQueries(): Promise<{ queries: MetricDataQuery[]; owner: Map<string, { label: string; key: keyof Counts }> }> {
  const queries: MetricDataQuery[] = [];
  const owner = new Map<string, { label: string; key: keyof Counts }>();
  const ids = Object.entries(COMPONENTS.agentcore ?? {});
  for (const [key, metricName] of Object.entries(COUNT_METRICS) as [keyof Counts, string][]) {
    let token: string | undefined;
    do {
      const r = await cw.send(new ListMetricsCommand({ Namespace: AGENTCORE_NAMESPACE, MetricName: metricName, NextToken: token }));
      for (const m of r.Metrics ?? []) {
        const values = (m.Dimensions ?? []).map((d) => d.Value ?? '');
        const hit = ids.find(([, id]) => values.some((v) => v.includes(id)));
        if (!hit) continue;
        const qid = `q${queries.length}`;
        queries.push({ Id: qid, MetricStat: { Metric: m, Period: 60, Stat: 'Sum' }, ReturnData: true, Label: `${hit[0]}|${key}|${(m.Dimensions ?? []).length}` });
        owner.set(qid, { label: hit[0], key });
      }
      token = r.NextToken;
    } while (token);
  }
  return { queries, owner };
}

function lambdaQueries(start: number): { queries: MetricDataQuery[]; owner: Map<string, { label: string; key: keyof Counts }> } {
  const queries: MetricDataQuery[] = [];
  const owner = new Map<string, { label: string; key: keyof Counts }>();
  const map: [keyof Counts, string][] = [['calls', 'Invocations'], ['systemErrors', 'Errors'], ['throttles', 'Throttles']];
  Object.entries(COMPONENTS.lambda ?? {}).forEach(([label, fn]) => {
    for (const [key, metricName] of map) {
      const qid = `l${start + queries.length}`;
      queries.push({ Id: qid, MetricStat: { Metric: { Namespace: 'AWS/Lambda', MetricName: metricName, Dimensions: [{ Name: 'FunctionName', Value: fn }] }, Period: 60, Stat: 'Sum' }, ReturnData: true, Label: `${label}|${key}|1` });
      owner.set(qid, { label, key });
    }
  });
  return { queries, owner };
}

// Web Functions: 次元（EndpointName）を含めて一覧し、当たったものをすべて数える
async function lambdaWebQueries(start: number): Promise<{ queries: MetricDataQuery[]; owner: Map<string, { label: string; key: keyof Counts }> }> {
  const queries: MetricDataQuery[] = [];
  const owner = new Map<string, { label: string; key: keyof Counts }>();
  const map: [keyof Counts, string][] = [['calls', 'ExecutedRequests'], ['systemErrors', 'HTTPResponseStatusClass5XX'], ['userErrors', 'HTTPResponseStatusClass4XX']];
  for (const [label, fn] of Object.entries(COMPONENTS.lambdaWeb ?? {})) {
    for (const [key, metricName] of map) {
      const r = await cw.send(new ListMetricsCommand({ Namespace: 'AWS/Lambda/Web', MetricName: metricName, Dimensions: [{ Name: 'FunctionName', Value: fn }] }));
      for (const m of r.Metrics ?? []) {
        const qid = `w${start + queries.length}`;
        queries.push({ Id: qid, MetricStat: { Metric: m, Period: 60, Stat: 'Sum' }, ReturnData: true, Label: `${label}|${key}|${(m.Dimensions ?? []).length}` });
        owner.set(qid, { label, key });
      }
    }
  }
  return { queries, owner };
}

async function collect(minutes: number): Promise<Map<string, Counts>> {
  const end = new Date();
  const start = new Date(end.getTime() - minutes * 60_000);
  const ac = await agentcoreQueries();
  const lq = lambdaQueries(ac.queries.length);
  const wq = await lambdaWebQueries(ac.queries.length + lq.queries.length);
  const queries = [...ac.queries, ...lq.queries, ...wq.queries];
  const owner = new Map([...ac.owner, ...lq.owner, ...wq.owner]);
  const result = new Map<string, Counts>();
  for (const label of [...Object.keys(COMPONENTS.agentcore ?? {}), ...Object.keys(COMPONENTS.lambdaWeb ?? {}), ...Object.keys(COMPONENTS.lambda ?? {})]) result.set(label, zero());
  // 部品・指標・次元の数ごとに合計する。同じ部品・指標で複数の集計の単位が当たったら、次元が最も少ない（最も粗い）ものを使う。
  const sums = new Map<string, Map<number, number>>(); // "部品|指標" → 次元の数 → 合計
  for (let i = 0; i < queries.length; i += 500) {
    let token: string | undefined;
    do {
      const r = await cw.send(new GetMetricDataCommand({ MetricDataQueries: queries.slice(i, i + 500), StartTime: start, EndTime: end, NextToken: token }));
      for (const d of r.MetricDataResults ?? []) {
        const o = owner.get(d.Id ?? '');
        if (!o) continue;
        const dims = Number(String(d.Label ?? '').split('|')[2] ?? '99');
        const k = `${o.label}|${o.key}`;
        const byDims = sums.get(k) ?? new Map<number, number>();
        byDims.set(dims, (byDims.get(dims) ?? 0) + (d.Values ?? []).reduce((x, y) => x + y, 0));
        sums.set(k, byDims);
      }
      token = r.NextToken;
    } while (token);
  }
  for (const [k, byDims] of sums) {
    const [label, key] = k.split('|') as [string, keyof Counts];
    const c = result.get(label) ?? zero();
    c[key] = Math.round(byDims.get(Math.min(...byDims.keys())) ?? 0);
    result.set(label, c);
  }
  return result;
}

function judge(c: Counts): string {
  if (c.calls === 0) return '利用なし';
  if (c.systemErrors / c.calls >= ERROR_RATE_WARN) return '障害の疑い（サーバー側のエラーが多い）';
  if (c.throttles > 0) return '一部で絞り込み（混雑）';
  return '正常';
}

startConnector({
  name: 'status',
  requiresWorkloadToken: false,
  local: {
    tools,
    async call(_name, args) {
      const m = Number(args.minutes ?? 60);
      const minutes = Number.isInteger(m) && m >= 5 && m <= 1440 ? m : 60;
      const counts = await collect(minutes);
      const rows = [...counts].map(([label, c]) => `| ${label} | ${judge(c)} | ${c.calls} | ${c.systemErrors} | ${c.userErrors} | ${c.throttles} |`);
      const bad = [...counts].filter(([, c]) => judge(c).startsWith('障害'));
      return { text: [
        `直近${minutes}分の、このサイトの稼働状況です（CloudWatch のメトリクス、数分の遅れがある）。`,
        bad.length ? `全体: 障害の疑いがある部品があります（${bad.map(([l]) => l).join('、')}）。` : '全体: 障害の疑いはありません。',
        '',
        '| 部品 | 状態 | 呼び出し | サーバー側のエラー | 利用者側のエラー | 絞り込み |',
        '|---|---|---|---|---|---|',
        ...rows,
      ].join('\n') };
    },
  },
});
