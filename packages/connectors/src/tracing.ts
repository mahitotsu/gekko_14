// トレースの境界を結ぶ、薄い補助（packages/agent/src/tracing.ts と同じ考え方。中継は上流への呼び出しの補助も持つ）。
//
// スパンの送り先（X-Ray の OTLP）、伝え方（X-Amzn-Trace-Id、traceparent、baggage）、tracer provider は、ADOT
// （@aws/aws-distro-opentelemetry-node-autoinstrumentation、NODE_OPTIONS で読み込む）が用意する。読み込まれていなければ、
// ここの関数は何もしない（@opentelemetry/api の既定の no-op）。
//
// 自動の計装は使わない（NODE_OPTIONS の設定で切っている。理由は infra/lib/probe-stack.ts の otelEnv）。
// つながりに要る境界と、外への呼び出しのスパンを、ここの関数で明示的に作る。
// - 受け取った要求: 呼び出し元（Gateway、Runtime）の文脈を引き継ぐ SERVER スパン
// - 外への要求: CLIENT スパンを作り、その文脈をヘッダーに入れる
// スパンの属性には、メソッド名、ツール名、宛先のホスト、状態コードだけを入れる。トークン、引数、URL のクエリは入れない。
import type { IncomingHttpHeaders } from 'node:http';
import { context, propagation, trace, SpanKind, SpanStatusCode, type Attributes, type Context, type Span } from '@opentelemetry/api';

const tracer = trace.getTracer('gekko');

const headerGetter = {
  keys: (h: IncomingHttpHeaders) => Object.keys(h),
  get: (h: IncomingHttpHeaders, key: string) => h[key.toLowerCase()],
};

// 受け取った要求のヘッダーから、呼び出し元の文脈を取り出す
export function extractContext(headers: IncomingHttpHeaders): Context {
  return propagation.extract(context.active(), headers, headerGetter);
}

export function startServerSpan(name: string, parent: Context, attributes: Attributes = {}): { span: Span; ctx: Context } {
  const span = tracer.startSpan(name, { kind: SpanKind.SERVER, attributes }, parent);
  return { span, ctx: trace.setSpan(parent, span) };
}

// 外への要求の CLIENT スパンを作り、その文脈を入れたヘッダーを返す
export function startClientSpan(name: string, parent: Context, attributes: Attributes = {}): { span: Span; ctx: Context; headers: Record<string, string> } {
  const span = tracer.startSpan(name, { kind: SpanKind.CLIENT, attributes }, parent);
  const ctx = trace.setSpan(parent, span);
  const headers: Record<string, string> = {};
  propagation.inject(ctx, headers);
  return { span, ctx, headers };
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

// 指定した文脈を有効にして処理する（中で作るスパンが、この文脈の子になる）
export function withContext<T>(ctx: Context, fn: () => T): T {
  return context.with(ctx, fn);
}

export { ROOT_CONTEXT } from '@opentelemetry/api';

// いま有効な文脈の子の CLIENT スパンで、外への呼び出しを包む。peerService はトレースマップに出る呼び先の名前。
// 外のサービスには、トレースの文脈を渡さない（ヘッダーを足さない）。
export async function traced<T>(name: string, peerService: string, attributes: Attributes, fn: () => Promise<T>, statusOf?: (r: T) => number | undefined): Promise<T> {
  const span = tracer.startSpan(name, { kind: SpanKind.CLIENT, attributes: { 'peer.service': peerService, ...attributes } }, context.active());
  try {
    const r = await context.with(trace.setSpan(context.active(), span), fn);
    endSpan(span, statusOf?.(r));
    return r;
  } catch (e) {
    endSpan(span, undefined, e);
    throw e;
  }
}
