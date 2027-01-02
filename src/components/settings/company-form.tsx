"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { saveCompanyName } from "@/app/(app)/settings/actions";

export function CompanyForm({ name, max }: { name: string; max: number }) {
  const { run, pending } = useAction();
  const [value, setValue] = useState(name);
  return (
    <form
      className="max-w-md space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => saveCompanyName(value), { success: value.trim() ? "公司名称已保存" : "公司名称已清空" });
      }}
    >
      <Field label="公司名称" hint="留空时，打印件不显示抬头。">
        <Input value={value} maxLength={max} onChange={(e) => setValue(e.target.value)} placeholder="例如：上海星辰科技有限公司" />
      </Field>
      <Button type="submit" variant="primary" loading={pending} disabled={value.trim() === name}>
        保存
      </Button>
    </form>
  );
}
