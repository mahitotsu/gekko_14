// ツール用 Gateway のターゲットに渡すツールの定義（mcpToolSchema）を作る。
//
// Gateway はこの定義を持っておき、tools/list にその場で答える（listingMode: DEFAULT）。つなぎ先に毎回問い合わせない。
// 定義の元:
// - 自分たちのサービス（status、activity）: packages/connectors/src/tools/<名前>.json。サービスのコードも同じ定義を使う。
// - 外のサーバー（aws、github）: 上流の一覧の写し（packages/connectors/src/<名前>-tools.json、scripts/snapshot-tools.mjs で作る）に、
//   このサイト向けの上書き（packages/connectors/src/tools/overrides.json）を当てる。
// 上書きでできること: 説明の前置き（prepend）か差し替え（description）、任意の引数を見せないこと（hideProperties）。
// 上流と食い違う型や、存在しない引数は足せない（呼び出しは上流が処理するため）。
// 次のときは、合成を失敗させる（cdk synth が止まる）: 上書きの対象のツールが写しにない、見せない引数が任意でない・存在しない。
import * as fs from 'node:fs';
import * as path from 'node:path';

type JsonSchema = { type?: string; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown };
export type ToolDefinition = { name: string; description?: string; inputSchema: JsonSchema; [k: string]: unknown };
type ToolOverride = { prepend?: string; description?: string; hideProperties?: string[] };
type TargetOverride = { all?: { prepend?: string }; tools?: Record<string, ToolOverride> };

const connectorsSrc = path.join(__dirname, '../../packages/connectors/src');
const readTools = (file: string): ToolDefinition[] => {
  const j = JSON.parse(fs.readFileSync(path.join(connectorsSrc, file), 'utf8')) as { tools?: ToolDefinition[] };
  if (!Array.isArray(j.tools) || j.tools.length === 0) throw new Error(`${file} にツールがない`);
  return j.tools;
};
const overrides = JSON.parse(fs.readFileSync(path.join(connectorsSrc, 'tools/overrides.json'), 'utf8')) as Record<string, TargetOverride>;

function applyOverrides(target: string, tools: ToolDefinition[]): ToolDefinition[] {
  const o = overrides[target] ?? {};
  const names = new Set(tools.map((t) => t.name));
  for (const name of Object.keys(o.tools ?? {})) {
    if (!names.has(name)) throw new Error(`overrides.json の ${target}.${name} が、写しにない（上流から消えたか、名前が違う）`);
  }
  return tools.map((t) => {
    const to = o.tools?.[t.name] ?? {};
    const description = [o.all?.prepend, to.prepend, to.description ?? t.description].filter(Boolean).join('\n\n');
    let inputSchema = t.inputSchema;
    if (to.hideProperties?.length) {
      const props = { ...(inputSchema.properties ?? {}) };
      for (const p of to.hideProperties) {
        if (!(p in props)) throw new Error(`overrides.json の ${target}.${t.name} の hideProperties: 引数 ${p} がない`);
        if (inputSchema.required?.includes(p)) throw new Error(`overrides.json の ${target}.${t.name} の hideProperties: 引数 ${p} は必須なので隠せない`);
        delete props[p];
      }
      inputSchema = { ...inputSchema, properties: props };
    }
    return { ...t, description, inputSchema };
  });
}

// ターゲットの名前 → mcpToolSchema の inlinePayload（{"tools":[...]} の JSON。配列だけでは Gateway が受け付けない）
export function toolSchemaPayload(target: 'status' | 'activity' | 'aws' | 'github'): string {
  const tools = target === 'status' || target === 'activity'
    ? readTools(`tools/${target}.json`)
    : applyOverrides(target, readTools(`${target}-tools.json`));
  return JSON.stringify({ tools });
}
