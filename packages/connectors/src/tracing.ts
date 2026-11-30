// トレースの補助（packages/agent/src/tracing.ts と同じもの）。
//
// スパンの大半は、ADOT（@aws/aws-distro-opentelemetry-node-autoinstrumentation、NODE_OPTIONS で読み込む）の自動の計装が作る。
// 受け取った HTTP の要求（SERVER）、fetch（undici、CLIENT。トレースの文脈をヘッダーに入れる）、AWS SDK の呼び出し（CLIENT）。
// 送り先（X-Ray の OTLP）と、伏せる属性（AWS_REDACT_SPAN_ATTRIBUTES）も、ADOT の設定で決まる（infra/lib/probe-stack.ts の otelEnv）。
// ADOT が読み込まれていなければ、ここの関数は何もしない（@opentelemetry/api の既定の no-op）。
//
// ここで作るのは、自動の計装では作れないものだけ。
// - 処理の意味を載せる内側のスパン（invoke_agent、MCP のメソッド名とツール名）
// - 文脈の受け渡し: 別の要求の中から外へ出るとき（エージェントの中のプロキシ）に、どの実行の子にするかを決める
// スパンの属性には、メソッド名、ツール名、状態コードだけを入れる。トークン、引数は入れない。
import type { IncomingHttpHeaders } from 'node:http';
import { context, propagation, trace, SpanKind, SpanStatusCode, type Attributes, type Context, type Span } from '@opentelemetry/api';

const tracer = trace.getTracer('gekko');

const headerGetter = {
  keys: (h: IncomingHttpHeaders) => Object.keys(h),
  get: (h: IncomingHttpHeaders, key: string) => h[key.toLowerCase()],
};

// 受け取った要求の文脈。http の自動の計装が SERVER スパンを作っていればそれを、なければヘッダーから取り出す。
export function requestContext(headers: IncomingHttpHeaders): Context {
  const active = context.active();
  return trace.getSpan(active) ? active : propagation.extract(active, headers, headerGetter);
}

// 処理の意味を載せる内側のスパン（INTERNAL）
export function startInnerSpan(name: string, parent: Context, attributes: Attributes = {}): { span: Span; ctx: Context } {
  const span = tracer.startSpan(name, { kind: SpanKind.INTERNAL, attributes }, parent);
  return { span, ctx: trace.setSpan(parent, span) };
}

// スパンを、HTTP の状態コード（と例外）で閉じる
export function endSpan(span: Span, status?: number, error?: unknown) {
  if (status !== undefined) span.setAttribute('http.response.status_code', status);
  if (error) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).name ?? 'error' });
  } else if (status !== undefined && status >= 500) {
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
  span.end();
}

// 指定した文脈を有効にして処理する（中の fetch や AWS SDK の自動の計装のスパンが、この文脈の子になる）
export function withContext<T>(ctx: Context, fn: () => T): T {
  return context.with(ctx, fn);
}

export { ROOT_CONTEXT } from '@opentelemetry/api';
