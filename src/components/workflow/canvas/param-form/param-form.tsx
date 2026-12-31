"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { IconButton } from "@/components/ui/button";
import { Label } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { typeName, typeOfDecl } from "@/lib/workflow/core/expression/value-type";
import { initialSource, isFixed, isOpaqueId, refValues, type ParamControl, type ParamField } from "@/lib/workflow/editor/param-fields";
import { ExpressionField, FieldErrors, useFieldErrors } from "../fields";
import { FixedControl, fieldHint } from "./fixed-control";
import { useRefNames } from "./ref-picker";

export type Arg = { key: string; value: string };
/** typeHint 只在写表达式时显示 */
export type ParamItem = { key: string; label: string; required: boolean; hint?: string; typeHint?: string; placeholder?: string; control: ParamControl; /** 必填时一开始填的表达式 */ initial?: string };

/** 没有控件信息的参数（Skill）只能写表达式 */
export const EXPRESSION_ONLY: ParamControl = { kind: "expression" };
export const TEXT_EXAMPLE = '如 "本周"';

export const paramItem = (f: ParamField): ParamItem => ({
  key: f.key,
  label: f.label ?? f.key,
  required: f.required,
  hint: fieldHint(f),
  initial: initialSource(f),
  typeHint: typeName(typeOfDecl(f.type)),
  placeholder: f.type.type === "string" ? TEXT_EXAMPLE : undefined,
  control: f.control,
});

/** 必填参数先占位（声明了默认值的直接填上），没填时能定位到输入框；换了对象时保留同名参数 */
export const argsFor = (params: readonly ParamItem[], args: readonly Arg[]): Arg[] => params.flatMap((p) => args.find((a) => a.key === p.key) ?? (p.required ? [{ key: p.key, value: p.initial ?? "" }] : []));

type Mode = "fixed" | "variable";
const MODES: readonly [Mode, string][] = [["fixed", "固定值"], ["variable", "变量"]];

function ModeSwitch({ label, mode, onChange }: { label: string; mode: Mode; onChange: (mode: Mode) => void }) {
  return (
    <div role="group" aria-label={`「${label}」的填写方式`} className="mb-0.5 inline-flex shrink-0 items-center rounded-md bg-hover p-0.5">
      {MODES.map(([value, text]) => (
        <button
          key={value}
          type="button"
          aria-pressed={mode === value}
          onClick={() => value !== mode && onChange(value)}
          className={cn("h-5 rounded px-1.5 text-[12px] transition-colors duration-instant focus-visible:outline-2 focus-visible:outline-ink/35", mode === value ? "bg-canvas text-ink shadow-card" : "text-ink-3 hover:text-ink")}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/** 一个参数。显示方式由表达式本身决定，不另外保存；只有用户动手时才调用 onChange */
export function ParamInput({ param, field, value, onChange }: { param: ParamItem; field: string; value: string; onChange: (value: string) => void }) {
  const { control, label, required, hint, typeHint, placeholder } = param;
  const [picked, setPicked] = useState<Mode | null>(null);
  const ids = refValues(control, value);
  const names = useRefNames(control.kind === "ref" ? control.entity : null, ids);
  // 旧流程里手写的姓名、项目编号查不到对应的编号，按原文显示，不能说它「不可用」
  const asFixed = !value || (isFixed(control, value) && ids.every((id) => isOpaqueId(id) || !!names.get(id)));
  const mode: Mode = control.kind === "expression" || !asFixed ? "variable" : (picked ?? "fixed");
  const choose = (next: Mode) => {
    setPicked(next);
    // 表达式没法变成固定值，清空重填；可以撤销
    if (next === "fixed" && !asFixed) onChange("");
  };
  const action = control.kind === "expression" ? undefined : <ModeSwitch label={label} mode={mode} onChange={choose} />;
  return (
    <div data-param={param.key} data-param-mode={mode}>
      {mode === "fixed" ? (
        <FixedControl control={control} field={field} label={label} required={required} hint={hint} value={value} onChange={onChange} action={action} names={names} />
      ) : (
        <ExpressionField
          field={field}
          label={label}
          required={required}
          hint={[typeHint, hint].filter(Boolean).join(" · ") || undefined}
          placeholder={placeholder ?? "表达式"}
          modeSwitch={action}
          value={value}
          onChange={(next) => {
            // 正在写的表达式碰巧成了固定值时，不要中途换成控件
            setPicked("variable");
            onChange(next);
          }}
        />
      )}
    </div>
  );
}

/** 按声明逐个填写参数；声明里没有的列在最后，只能移除。params 为 null 表示还没选，或选的已不可用 */
export function ParamForm({ args, params, onChange }: { args: readonly Arg[]; params: readonly ParamItem[] | null; onChange: (args: Arg[], field: string) => void }) {
  const errors = useFieldErrors("config.args");
  /** 选填参数清空就是不传 */
  const setArg = ({ key, required }: ParamItem, value: string) => {
    const next = args.some((a) => a.key === key) ? args.map((a) => (a.key === key ? { ...a, value } : a)) : [...args, { key, value }];
    onChange(value || required ? next : args.filter((a) => a.key !== key), `args.${key}`);
  };
  const unknown = args.filter((a) => !params?.some((p) => p.key === a.key));
  return (
    <>
      {params?.map((p) => {
        const i = args.findIndex((a) => a.key === p.key);
        return <ParamInput key={p.key} param={p} field={i < 0 ? `config.args.${p.key}` : `config.args.${i}.value`} value={args[i]?.value ?? ""} onChange={(value) => setArg(p, value)} />;
      })}
      <FieldErrors errors={errors} />
      {params && !params.length && <p className="text-[13px] text-ink-3">不需要参数。</p>}
      {unknown.length > 0 && (
        <div className="space-y-1.5" data-unknown-args>
          <Label>{params ? "没有声明的参数" : "参数"}</Label>
          {unknown.map((a) => (
            <div key={a.key} className="flex items-center gap-1 text-[13px] text-ink-2">
              <span className="min-w-0 flex-1 break-all font-mono text-[12.5px]">
                {a.key} = {a.value}
              </span>
              <IconButton title={`移除 ${a.key}`} aria-label={`移除参数 ${a.key}`} onClick={() => onChange(args.filter((x) => x !== a), "args")}>
                <X className="size-3.5" />
              </IconButton>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
