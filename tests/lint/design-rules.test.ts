// 设计红线（docs/OA_DESIGN_SYSTEM.md）的 lint 规则：每条都要在真实写过的违规写法上报错，在规范写法上不报错
import assert from "node:assert/strict";
import test from "node:test";
import { ESLint, RuleTester } from "eslint";
import type { Rule } from "eslint";
import oaPlugin from "../../eslint-rules/index.mjs";
import nextTs from "eslint-config-next/typescript";

const parser = nextTs.find((config) => config.languageOptions?.parser)?.languageOptions?.parser;

const tester = new RuleTester({
  plugins: { oa: oaPlugin },
  languageOptions: { parser, ecmaVersion: 2022, sourceType: "module", parserOptions: { ecmaFeatures: { jsx: true } } },
});

const RADIX = 'import { Dialog as D } from "radix-ui";\n';

type Violation = { code: string; messageId: string | string[]; count?: number; filename?: string };

function check(name: string, valid: string[], invalid: Violation[]) {
  test(`oa/${name}`, () => {
    tester.run(name, oaPlugin.rules[name as keyof typeof oaPlugin.rules] as Rule.RuleModule, {
      valid: valid.map((code) => ({ code })),
      invalid: invalid.map(({ code, messageId, count = 1, filename }) => ({
        code,
        ...(filename && { filename }),
        errors: (Array.isArray(messageId) ? messageId : Array<string>(count).fill(messageId)).map((id) => ({ messageId: id })),
      })),
    });
  });
}

check(
  "surface-token",
  [
    '<div className="rounded-lg border border-line bg-canvas" />;',
    '<button className="bg-dock-fg/10 text-white hover:bg-dock-fg/20" />;',
    'const id = "#ffff12"; const issue = "#fffab";',
  ],
  [
    { code: '<div className="rounded-lg border border-line bg-white" />;', messageId: "whiteClass" },
    { code: '<div className="focus:border-accent max-md:focus:bg-white/80" />;', messageId: "whiteClass" },
    { code: '<div className={cn("p-2", active ? "bg-white shadow-card" : "ring-2 ring-white")} />;', messageId: "whiteClass", count: 2 },
    { code: 'const CARD = `border bg-white ${extra}`;', messageId: "whiteClass" },
    { code: 'ctx.fillStyle = "#ffffff";', messageId: "whiteHex" },
    { code: '<rect fill="#FFF" />;', messageId: "whiteHex" },
    { code: '<div className="bg-[#fff]" />;', messageId: "whiteHex" },
  ],
);

check(
  "palette-token",
  [
    '<p className="border-tag-orange-ink/20 bg-tag-orange text-tag-orange-ink" />;',
    '<div className="bg-[var(--dot-teal)] text-ink-2 bg-black/40" />;',
    '<div className="bg-gradient-to-t from-black/60 via-black/25 to-transparent" />;',
    '<div className="bg-linear-to-b from-sidebar from-10% to-canvas" />;',
    '<div className="shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]" />;',
    // 颜色数据放在 .ts 模块里（这里的默认文件名不是 .tsx）
    'export const PROJECT_COLORS = ["#448361", "#d9730d"];',
  ],
  [
    { code: '<span className="rounded bg-emerald-50 text-emerald-700" />;', messageId: "palette", count: 2 },
    { code: '<i className="placeholder:text-slate-400/70 hover:bg-rose-500/90" />;', messageId: "palette", count: 2 },
    { code: 'const TONE = { ok: "text-[#448361]", bad: "bg-[rgb(220,90,90)]" };', messageId: "palette", count: 2 },
    { code: '<div className="border-l-amber-500" />;', messageId: "palette" },
    { code: 'const STATUS = { DONE: "#448361" }; <Bar fill="#2383e2" />;', messageId: "hex", count: 2, filename: "src/chart.tsx" },
    { code: 'const style = { border: "1px solid #e9e9e7" };', messageId: "hex", filename: "src/chart.tsx" },
    { code: '<div className="h-1 bg-gradient-to-r from-dot-blue to-[var(--glow-2)]" />;', messageId: "gradient", count: 2 },
  ],
);

check(
  "motion-token",
  [
    '<div className="transition-transform duration-fast ease-standard" />;',
    '<div className="animate-pop-in animate-spin [animation-delay:180ms]" />;',
    'const style = { transition: dragging ? "none" : "transform var(--duration-fast) var(--ease-standard)" };',
    'const retry = { delay: "200ms" };',
  ],
  [
    { code: '<div className="transition-colors duration-[70ms]" />;', messageId: "duration" },
    { code: '<div className="transition-shadow duration-500 delay-100" />;', messageId: "duration", count: 2 },
    { code: '<div className="ease-[cubic-bezier(0.4,0,0.2,1)] md:ease-in-out" />;', messageId: "ease", count: 2 },
    { code: '<div className="animate-[fade-in_150ms_ease-out]" />;', messageId: "animation" },
    { code: 'const style = { transition: dragging ? "none" : "transform 160ms ease-out" };', messageId: ["style", "ease"] },
    { code: 'const style = { animationDuration: `.3s` };', messageId: "style" },
  ],
);

check(
  "row-hover-instant",
  [
    '<li className="transition-colors duration-instant hover:bg-hover" />;',
    '<li className="oa-row-hover hover:border-line-strong" />;',
    '<button className="opacity-0 transition-opacity hover:bg-active" />;',
    '<button className="bg-accent transition-colors hover:bg-accent-hover" />;',
  ],
  [
    { code: '<li className="px-4 transition-colors hover:bg-hover" />;', messageId: "slowHover" },
    { code: '<li className={cn("transition-colors duration-fast", !on && "text-ink-2 hover:bg-sidebar/60")} />;', messageId: "slowHover" },
    { code: 'const ROW = "transition-[background-color,color] hover:bg-hover";', messageId: "slowHover" },
    { code: '<li className="transition md:hover:bg-active" />;', messageId: "slowHover" },
  ],
);

check(
  "overlay-exit",
  [
    `${RADIX}<D.Overlay className="oa-overlay fixed inset-0" />;`,
    `${RADIX}<D.Content className={cn("oa-pop-panel fixed", className)} />;`,
    '<Tabs.Content className="p-4" />;',
  ],
  [
    { code: `${RADIX}<D.Content className="fixed bg-canvas" />;`, messageId: "missingExit" },
    { code: `${RADIX}<D.Content />;`, messageId: "missingExit" },
    { code: `${RADIX}<D.Overlay className="oa-overlay animate-fade-in" />;`, messageId: "entranceOnly" },
    { code: 'import * as M from "@radix-ui/react-dropdown-menu";\n<M.SubContent className="shadow-pop" />;', messageId: "missingExit" },
  ],
);

check(
  "status-dot",
  [
    '<span className="size-[7px] rounded-full bg-dot-teal" />;',
    '<span className={cn("h-[7px] w-[7px] rounded-full", DOT[color])} />;',
    '<div className="h-1.5 rounded-full bg-dot-teal" />;',
    '<span className="size-2.5 rounded-full border-2 border-canvas bg-dot-teal" />;',
    '<span className="size-1.5 animate-bot-dot rounded-full bg-[var(--glow-1)]" />;',
    '<span className="flex size-7 rounded-full bg-dot-violet" />;',
  ],
  [
    { code: '<span className="size-2 rounded-full bg-dot-teal" />;', messageId: "dotSize" },
    { code: '<span className="size-[6px] rounded-full bg-[var(--dot-gray)]" />;', messageId: "dotSize" },
    { code: '<span className={cn("size-2 rounded-full", DOT[status])} />;', messageId: "dotSize" },
    { code: '<span className="h-2.5 w-2.5 rounded-full bg-accent" />;', messageId: "dotSize" },
  ],
);

check(
  "page-emoji",
  [
    '<span className="text-base leading-none">{doc.icon || "📄"}</span>;',
    '<h1 className="text-2xl">客户</h1>;',
    '<div className="text-3xl">{row.icon || <FileText />}</div>;',
  ],
  [
    { code: '<div className="mb-4 text-5xl">🧭</div>;', messageId: "largeEmoji" },
    { code: '<div className="text-[44px] leading-none">📢</div>;', messageId: "largeEmoji" },
    { code: '<div className="text-3xl">{row.icon || "📄"}</div>;', messageId: "largeEmoji" },
  ],
);

check(
  "mono-code",
  [
    '<Link className="font-medium font-mono">{order.no}</Link>;',
    '<div className="font-mono"><span>{task.code}</span></div>;',
    '<option value={p.id}>{p.code}</option>;',
    '<Mono>{task.code}</Mono>;',
    '<Badge tone={status.code}>{status.label}</Badge>;',
  ],
  [
    { code: '<Link className="font-medium hover:underline">{order.no}</Link>;', messageId: "code" },
    { code: '<TD>{item.location?.code ?? "—"}</TD>;', messageId: "code" },
    { code: '<div className="text-xs">{row.product!.sku}</div>;', messageId: "code" },
    { code: '<kbd className="rounded border">⌘K</kbd>;', messageId: "code" },
  ],
);

check(
  "single-card-layer",
  [
    '<Card><div className="border-t border-line" /></Card>;',
    '<div><Card /><Card /></div>;',
    '<Card><input className="rounded border border-line bg-canvas" /></Card>;',
    '<Card><div className="absolute rounded-md border border-line bg-canvas" /></Card>;',
  ],
  [
    { code: '<Card><Card /></Card>;', messageId: "nestedCard" },
    { code: '<div className="rounded-lg border border-line bg-canvas"><div className="p-2"><section className="rounded-md border border-line bg-canvas" /></div></div>;', messageId: "nestedCard" },
    { code: '<Card>{rows.map((r) => <li className={cn("rounded-[8px] border", r.on ? "border-accent" : "border-line bg-canvas")} />)}</Card>;', messageId: "nestedCard" },
  ],
);

test("设计规则对 src 全部生效，豁免只有登记的两个文件", async () => {
  const eslint = new ESLint();
  const rulesFor = async (file: string) => {
    const config = (await eslint.calculateConfigForFile(file)) as { rules: Record<string, [number]> };
    return DESIGN_RULES.filter((rule) => config.rules[`oa/${rule}`]?.[0] !== 2);
  };
  assert.deepEqual(await rulesFor("src/components/ui/page.tsx"), []);
  assert.deepEqual(await rulesFor("src/lib/docs/upload-formats.ts"), []);
  assert.deepEqual(await rulesFor("src/lib/paper.ts"), ["surface-token"]);
  assert.deepEqual(await rulesFor("src/components/im/orca-agent-icons.generated.ts"), ["surface-token"]);
});

const DESIGN_RULES = [
  "mono-code",
  "motion-token",
  "overlay-exit",
  "page-emoji",
  "palette-token",
  "row-hover-instant",
  "single-card-layer",
  "status-dot",
  "surface-token",
];
