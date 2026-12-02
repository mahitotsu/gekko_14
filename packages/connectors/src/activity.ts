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
import definition from './tools/activity.json' with { type: 'json' };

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
const MAX_TOKEN_ROWS = 30;
// クライアント ID → 名前（CDK が ID=名前 をカンマでつないで渡す）
const CLIENT_NAMES = new Map((process.env.CLIENT_NAMES ?? '').split(',').map((kv) => kv.split('=') as [string, string]).filter(([k, v]) => k && v));
const clientName = (id: string) => (id ? CLIENT_NAMES.get(id) ?? id : '');

// ツールの定義は JSON に置く。ツール用 Gateway のターゲットにも、同じ定義を渡す（infra/lib/tool-schemas.ts）。
const tools = definition.tools as McpTool[];

// token は、記録に残したトークンの要約（claim の一部だけ。値と署名は残していない）。role は STS のロールセッション
type LogRow = {
  time: string; source: string; event: string; rpc: string; status: string;
  token?: { tokenUse: string; clientId: string; aud: string; act: string; exp: string; jti: string };
  role?: { arn: string; expiration: string };
};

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
    queryString: `fields @timestamp, @log, event, connector, rpc, status, token.tokenUse, token.clientId, token.aud, token.actClientId, token.exp, token.jti, assumedRoleArn, expiration | filter sub = "${sub}" | filter event != "mcp" or rpc like "tools/call" | sort @timestamp desc | limit ${MAX_LOG_ROWS}`,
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
        // 変更前の形式の記録（token_use を持たない）は、項目が揃わないので表に出さない
        const token = f['token.tokenUse']
          ? { tokenUse: f['token.tokenUse'] ?? '', clientId: f['token.clientId'] ?? '', aud: f['token.aud'] ?? '', act: f['token.actClientId'] ?? '', exp: f['token.exp'] ?? '', jti: f['token.jti'] ?? '' }
          : undefined;
        const role = f.event === 'role-session' ? { arn: f.assumedRoleArn ?? '', expiration: f.expiration ?? '' } : undefined;
        // 中継の Runtime のロググループ（gekko_connector_aws）は、connector の欄（connector:aws）と同じ表記にそろえる
        const named = source.replace(/^gekko_connector_/, 'connector:').replace(/^gekko_agent_agui$/, 'agent');
        return { time: f['@timestamp'] ?? '', source: f.connector ? `connector:${f.connector}` : named, event: f.event ?? '', rpc: f.rpc ?? '', status: f.status ?? '', token, role };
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

// Logs Insights の時刻（2026-12-02 03:04:05.678、UTC）をミリ秒に
const ms = (t: string) => Date.parse(`${t.replace(' ', 'T')}Z`);
const minutesLeft = (at: string, until: number) => (until > 1e12 && Number.isFinite(ms(at)) ? `${Math.round((until - ms(at)) / 60000)}` : '');

// 届いたトークンの表。同じトークン（受け取った所と jti が同じ）は1行にまとめる
function tokenSection(rows: LogRow[]): string[] {
  const out: string[] = ['', '## あなたの身元で届いたトークン（各所の記録）'];
  out.push('各所が受け取ったトークンの、中身（claim）の要約です。トークンの値と署名は記録していません。');
  out.push('稼働状況（2LO、site_status）に届くトークンは、アプリの身元（status-reader）だけで利用者を持たないので、ここには出ません。');
  type Agg = { first: string; last: string; count: number; place: string; kind: string; client: string; aud: string; act: string; left: string; id: string };
  const seen = new Map<string, Agg>();
  for (const r of rows) {
    let a: Omit<Agg, 'first' | 'last' | 'count'> | undefined;
    if (r.token) {
      a = { place: r.source, kind: r.token.tokenUse === 'access' ? 'アクセストークン' : r.token.tokenUse, client: clientName(r.token.clientId),
        aud: r.token.aud, act: clientName(r.token.act), left: minutesLeft(r.time, Number(r.token.exp) * 1000), id: r.token.jti };
    } else if (r.role) {
      a = { place: r.source, kind: 'STS の一時認証情報（ロールセッション）', client: '', aud: r.role.arn.split('/')[1] ?? '', act: '',
        left: minutesLeft(r.time, Date.parse(r.role.expiration)), id: r.role.arn.split('/').pop() ?? '' };
    }
    if (!a) continue;
    const key = `${a.place} ${a.id}`;
    const cur = seen.get(key);
    // rows は新しい順。最初に見たものを残し、いちばん古い時刻と回数を足していく
    if (cur) { cur.count++; cur.first = r.time; cur.left = a.left || cur.left; }
    else seen.set(key, { ...a, first: r.time, last: r.time, count: 1 });
  }
  if (seen.size === 0) { out.push('', '記録はありません。'); return out; }
  out.push('', '| 最後に届いた時刻（UTC） | 受け取った所 | 種類 | クライアント | 宛先（aud）／ロール | エージェントの印（act） | 受け取った時の残り（分） | 回数 | 識別子の先頭 |',
    '|---|---|---|---|---|---|---|---|---|');
  for (const a of [...seen.values()].slice(0, MAX_TOKEN_ROWS)) {
    out.push(`| ${a.last} | ${a.place} | ${a.kind} | ${a.client} | ${a.aud} | ${a.act} | ${a.left} | ${a.count} | ${a.id} |`);
  }
  if (seen.size > MAX_TOKEN_ROWS) out.push(`（ほかに${seen.size - MAX_TOKEN_ROWS}個。新しい${MAX_TOKEN_ROWS}個までを出しました）`);
  return out;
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
  if (!(logRowsOrError instanceof Error)) out.push(...tokenSection(logRowsOrError));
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
