"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { createWorkflowAction } from "@/app/(app)/studio/workflows/actions";
import { WORKFLOW_DESCRIPTION_MAX, WORKFLOW_NAME_MAX } from "@/lib/workflow/definitions-shared";

const EMPTY = { name: "", description: "" };

export function NewWorkflowButton() {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const toggle = (next: boolean) => {
    if (next) setForm(EMPTY);
    setOpen(next);
  };
  const submit = () => run(() => createWorkflowAction(form), { success: "流程已创建", onSuccess: () => setOpen(false) });

  return (
    <Dialog open={open} onOpenChange={toggle}>
      <DialogTrigger asChild>
        <Button variant="primary">
          <Plus className="size-3.5" />
          新建流程
        </Button>
      </DialogTrigger>
      <DialogContent
        title="新建流程"
        description="创建后只有你能看到，可以再添加成员。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" type="submit" form="new-workflow" loading={pending} disabled={!form.name.trim()}>
              创建
            </Button>
          </>
        }
      >
        <form
          id="new-workflow"
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="流程名称" required>
            <Input name="name" value={form.name} maxLength={WORKFLOW_NAME_MAX} placeholder="例如：每周客户跟进汇总" onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="说明">
            <Textarea name="description" value={form.description} maxLength={WORKFLOW_DESCRIPTION_MAX} placeholder="这个流程做什么、什么时候用" onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </Field>
        </form>
      </DialogContent>
    </Dialog>
  );
}
