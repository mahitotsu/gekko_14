// connector-activity: ユーザー自身のアクティビティのレポートを返す、疑似のサービス（MCP サーバー）。上流は持たない。
//
// OBO（トークン交換、OAuth のまま）の検証の題材。ツール用 Gateway が、ユーザーの JWT を、この中継宛て（aud）のトークンに交換して渡す。
// トークンの sub（ユーザー）で「誰の分か」を決め、データはこの中継の Runtime のロールで読む。
// ロールは全員の分を読めるので、本人の分に絞るのはこのコードの役目になる。そのため:
// - 誰の分かは、検証済みのトークン（Runtime の authorizer が署名と aud を確かめたもの）の sub からだけ取る。
//   ツールには、ユーザーを指定する引数を持たせない。
// - sub は UUID の形でなければ断る（Logs Insights のクエリに埋め込むため）。
// データの元:
// - Runtime のログ（エージェントと中継が、1行ごとに sub を出している）を、Logs Insights で sub に絞って読む。
// - CloudTrail のイベントの履歴（LookupEvents）。sourceIdentity では絞り込めないので、2段で読む。証跡は作らない。
//   1. 期間内の AssumeRoleWithWebIdentity のうち、sourceIdentity = sub のもの（AWS の中継が作った本人のロールセッション）から、
//      ロールセッションの名前を集める。
//   2. その名前（イベントの Username）で、各リージョンの API の呼び出しを引く。念のため、sessionContext.sourceIdentity = sub も確かめる。
//   アクセスキーでは引けない。AWS MCP Server が API を呼ぶときは、ロールセッションとは別のアクセスキー（転送されたセッション、
//   invokedBy = aws-mcp.amazonaws.com）が使われるため。
import { CloudWatchLogsClient, DescribeLogGroupsCommand, StartQueryCommand, GetQueryResultsCommand, StopQueryCommand } from '@aws-sdk/client-cloudwatch-logs';
import { CloudTrailClient, LookupEventsCommand } from '@aws-sdk/client-cloudtrail';
import { startConnector, type McpTool } from './core.js';

const region = process.env.AWS_REGION;
const logs = new CloudWatchLogsClient({ region });
const LOG_GROUP_PREFIX = process.env.LOG_GROUP_PREFIX ?? '/aws/bedrock-agentcore/runtimes/';
const TRAIL_REGIONS = (process.env.TRAIL_REGIONS ?? `${region},us-east-1`).split(',').map((s) => s.trim()).filter(Boolean);
const STS_REGION = process.env.STS_REGION ?? region!; // AWS の中継が AssumeRoleWithWebIdentity を呼ぶリージョン
const MAX_SESSIONS = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_LOG_ROWS = 100;
const MAX_TRAIL_PAGES = 5; // 1ページ50件（ロールセッションの検索）
const MAX_SESSION_PAGES = 2; // ロールセッションごと、リージョンごと
const QUERY_WAIT_MS = 20_000;

const tools: McpTool[] = [{
  name: 'my_activity',
  description: 'このサイトでの、あなた（ログインしているユーザー）自身の操作の記録を返す。エージェントが使ったツールと、AWS の API の呼び出し（CloudTrail）。他の人の記録は返せない。',
  inputSchema: {
    type: 'object',
    properties: { hours: { type: 'integer', minimum: 1, maximum: 72, description: 'さかのぼる時間（1〜72、既定24）' } },
    additionalProperties: false,
  },
}];

type LogRow = { time: string; source: string; event: string; rpc: string; status: string };

// Runtime のロググループ（エージェントと中継）。Logs Insights は1回に50個まで。
async function runtimeLogGroups(): Promise<string[]> {
  const names: string[] = [];
  let token: string | undefined;
  do {
    const r = await logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: LOG_GROUP_PREFIX, nextToken: token }));
    names.push(...(r.logGroups ?? []).map((g) => g.logGroupName!).filter(Boolean));
    token = r.nextToken;
  } while (token && names.length < 50);
  return names.slice(0, 50);
}

async function logRows(sub: string, from: Date, to: Date): Promise<LogRow[]> {
  const groups = await runtimeLogGroups();
  if (groups.length === 0) return [];
  const started = await logs.send(new StartQueryCommand({
    logGroupNames: groups,
    startTime: Math.floor(from.getTime() / 1000),
    endTime: Math.ceil(to.getTime() / 1000),
    // sub は UUID の形を確かめてから埋め込む
    // MCP の手続き（initialize、通知、一覧）は外し、ツールの呼び出しと、それ以外の出来事（実行、ロールセッションなど）を残す
    queryString: `fields @timestamp, @log, event, connector, rpc, status | filter sub = "${sub}" | filter event != "mcp" or rpc like "tools/call" | sort @timestamp desc | limit ${MAX_LOG_ROWS}`,
  }));
  const queryId = started.queryId!;
  const deadline = Date.now() + QUERY_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const r = await logs.send(new GetQueryResultsCommand({ queryId }));
    if (r.status === 'Complete') {
      return (r.results ?? []).map((fields) => {
        const f = Object.fromEntries(fields.map((x) => [x.field, x.value ?? '']));
        // @log は <アカウント>:<ロググループ>。Runtime の部分だけを残す
        const source = (String(f['@log'] ?? '').split(LOG_GROUP_PREFIX).pop() ?? '').replace(/-[A-Za-z0-9]{10}-DEFAULT$/, '');
        return { time: f['@timestamp'] ?? '', source: f.connector ? `connector:${f.connector}` : source, event: f.event ?? '', rpc: f.rpc ?? '', status: f.status ?? '' };
      });
    }
    if (r.status === 'Failed' || r.status === 'Cancelled' || r.status === 'Timeout') throw new Error(`Logs Insights query ${r.status}`);
  }
  await logs.send(new StopQueryCommand({ queryId })).catch(() => undefined);
  throw new Error('Logs Insights query did not finish in time');
}

type TrailRow = { time: string; region: string; source: string; name: string; error?: string };
type TrailResult = { rows: TrailRow[]; sessions: number; truncated: boolean };
type TrailEvent = { CloudTrailEvent?: string; EventTime?: Date; EventName?: string; EventSource?: string };

async function lookup(r: string, attr: { AttributeKey: 'EventName' | 'Username'; AttributeValue: string }, from: Date, to: Date, maxPages: number) {
  const trail = new CloudTrailClient({ region: r });
  const events: TrailEvent[] = [];
  let token: string | undefined;
  let page = 0;
  do {
    const res = await trail.send(new LookupEventsCommand({ LookupAttributes: [attr], StartTime: from, EndTime: to, MaxResults: 50, NextToken: token }));
    events.push(...(res.Events ?? []));
    token = res.NextToken;
  } while (token && ++page < maxPages);
  return { events, truncated: !!token };
}

const parse = (e: TrailEvent) => { try { return JSON.parse(e.CloudTrailEvent ?? '{}'); } catch { return {}; } };

async function trailRows(sub: string, from: Date, to: Date): Promise<TrailResult> {
  // 1. 本人のロールセッション（sourceIdentity = sub）の名前
  const assumed = await lookup(STS_REGION, { AttributeKey: 'EventName', AttributeValue: 'AssumeRoleWithWebIdentity' }, from, to, MAX_TRAIL_PAGES);
  const names = assumed.events
    .map(parse)
    .filter((d) => d.responseElements?.sourceIdentity === sub)
    .map((d) => String(d.requestParameters?.roleSessionName ?? ''))
    .filter(Boolean);
  const sessions = [...new Set(names)].slice(0, MAX_SESSIONS);
  // 2. その名前での呼び出し
  const rows: TrailRow[] = [];
  let truncated = assumed.truncated || new Set(names).size > MAX_SESSIONS;
  for (const session of sessions) {
    for (const r of TRAIL_REGIONS) {
      const got = await lookup(r, { AttributeKey: 'Username', AttributeValue: session }, from, to, MAX_SESSION_PAGES);
      truncated ||= got.truncated;
      for (const e of got.events) {
        const d = parse(e);
        if (d.userIdentity?.sessionContext?.sourceIdentity !== sub) continue;
        rows.push({ time: e.EventTime?.toISOString() ?? '', region: r, source: d.eventSource ?? e.EventSource ?? '', name: e.EventName ?? '', error: d.errorCode });
      }
    }
  }
  rows.sort((a, b) => b.time.localeCompare(a.time));
  return { rows, sessions: sessions.length, truncated };
}

function report(hours: number, logRowsOrError: LogRow[] | Error, trail: TrailResult | Error): string {
  const out: string[] = [`直近${hours}時間の、あなたの操作の記録です。`];
  out.push('', '## エージェントとツールの記録（Runtime のログ）');
  if (logRowsOrError instanceof Error) out.push(`読めませんでした（${logRowsOrError.message}）`);
  else if (logRowsOrError.length === 0) out.push('記録はありません。');
  else {
    const count = new Map<string, number>();
    for (const r of logRowsOrError) count.set(r.source, (count.get(r.source) ?? 0) + 1);
    out.push(`件数（新しい${MAX_LOG_ROWS}件まで）: ${[...count].map(([k, v]) => `${k} ${v}件`).join('、')}`);
    out.push('', '| 時刻（UTC） | 記録の元 | 種類 | rpc | 状態 |', '|---|---|---|---|---|');
    for (const r of logRowsOrError.slice(0, 30)) out.push(`| ${r.time} | ${r.source} | ${r.event} | ${r.rpc} | ${r.status} |`);
  }
  out.push('', '## AWS の API の呼び出し（CloudTrail、反映まで数分かかる）');
  if (trail instanceof Error) out.push(`読めませんでした（${trail.message}）`);
  else {
    out.push(`あなたのロールセッション: ${trail.sessions}個（調べたリージョン: ${TRAIL_REGIONS.join('、')}）${trail.truncated ? '。件数の上限で打ち切ったので、古いものは漏れている可能性がある' : ''}`);
    if (trail.rows.length === 0) out.push('あなたの身元（sourceIdentity）の呼び出しはありません。');
    else {
      out.push('', '| 時刻（UTC） | リージョン | サービス | API | エラー |', '|---|---|---|---|---|');
      for (const r of trail.rows.slice(0, 30)) out.push(`| ${r.time} | ${r.region} | ${r.source} | ${r.name} | ${r.error ?? ''} |`);
    }
  }
  return out.join('\n');
}

startConnector({
  name: 'activity',
  requiresWorkloadToken: false,
  local: {
    tools,
    async call(_name, args, ctx) {
      // 誰の分かは、検証済みのトークンの sub だけで決める
      if (!UUID.test(ctx.sub)) return { isError: true, text: 'ユーザーを確かめられませんでした。' };
      const h = Number(args.hours ?? 24);
      const hours = Number.isInteger(h) && h >= 1 && h <= 72 ? h : 24;
      const to = new Date();
      const from = new Date(to.getTime() - hours * 3600_000);
      const [l, t] = await Promise.all([
        logRows(ctx.sub, from, to).catch((e: Error) => e),
        trailRows(ctx.sub, from, to).catch((e: Error) => e),
      ]);
      console.log(JSON.stringify({ event: 'report', sub: ctx.sub, hours, logRows: l instanceof Error ? l.name : l.length, trailRows: t instanceof Error ? t.name : t.rows.length }));
      return { text: report(hours, l, t) };
    },
  },
});
