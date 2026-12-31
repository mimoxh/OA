"use client";

import { SquareFunction } from "lucide-react";
import { IconButton } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { functionUsages } from "@/lib/workflow/core/expression";

/** 「写法：说明」，来自函数表，与校验和生成流程用的是同一份 */
const FUNCTIONS = functionUsages().map((usage) => {
  const at = usage.indexOf("：");
  return { usage: usage.slice(0, at), about: usage.slice(at + 1) };
});

/** 表达式里能用的函数，只供查阅 */
export function FunctionReference({ label }: { label: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton title="可用的函数" aria-label={`「${label}」可用的函数`}>
          <SquareFunction className="size-3.5" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-1.5" data-function-reference>
        <p className="px-2 py-1 text-[12px] text-ink-3">
          文字加双引号，拼接用 <span className="font-mono">+</span>；列表写成 <span className="font-mono">[a, b]</span>
        </p>
        <dl className="max-h-72 divide-y divide-line overflow-y-auto">
          {FUNCTIONS.map(({ usage, about }) => (
            <div key={usage} className="px-2 py-1.5">
              <dt className="break-words font-mono text-[12.5px] text-ink">{usage}</dt>
              <dd className="mt-0.5 break-words text-[12px] text-ink-3">{about}</dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  );
}
