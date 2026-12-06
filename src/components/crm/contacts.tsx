"use client";

import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Mail, MoreHorizontal, Pencil, Phone, Plus, Star, Trash2 } from "lucide-react";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { ActionDropdownMenu, normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button, IconButton } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input } from "@/components/ui/input";
import { Table, TBody, TD, TEmpty, TH, THead, TR } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Avatar } from "@/components/ui/avatar";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { createContact, deleteContact, setPrimaryContact, updateContact } from "@/app/(app)/crm/actions";

export type ContactRow = {
  id: string;
  name: string;
  title: string | null;
  phone: string | null;
  email: string | null;
  isPrimary: boolean;
};

type Form = { name: string; title: string; phone: string; email: string; isPrimary: boolean };

export function ContactDialog({
  customerId,
  contact,
  trigger,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: {
  customerId: string;
  contact?: ContactRow;
  trigger?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const setOpen = (v: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(v);
    controlledOnOpenChange?.(v);
  };
  const [form, setForm] = useState<Form>(() =>
    contact
      ? { name: contact.name, title: contact.title ?? "", phone: contact.phone ?? "", email: contact.email ?? "", isPrimary: contact.isPrimary }
      : { name: "", title: "", phone: "", email: "", isPrimary: false },
  );
  const { run, pending } = useAction();
  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = () =>
    run(() => (contact ? updateContact(contact.id, form) : createContact(customerId, form)), {
      success: contact ? "联系人已更新" : "联系人已添加",
      onSuccess: () => setOpen(false),
    });
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (v)
          setForm(
            contact
              ? { name: contact.name, title: contact.title ?? "", phone: contact.phone ?? "", email: contact.email ?? "", isPrimary: contact.isPrimary }
              : { name: "", title: "", phone: "", email: "", isPrimary: false },
          );
        setOpen(v);
      }}
    >
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent
        title={contact ? "编辑联系人" : "添加联系人"}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} onClick={submit}>
              保存
            </Button>
          </>
        }
      >
        <form
          className="grid grid-cols-2 gap-3 pb-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <Field label="姓名" required>
            <Input autoFocus value={form.name} onChange={set("name")} />
          </Field>
          <Field label="职务">
            <Input value={form.title} onChange={set("title")} placeholder="例如：采购经理" />
          </Field>
          <Field label="电话">
            <Input value={form.phone} onChange={set("phone")} />
          </Field>
          <Field label="邮箱">
            <Input type="email" value={form.email} onChange={set("email")} />
          </Field>
          <Checkbox
            className="col-span-2"
            label="设为首要联系人（销售订单默认收货人）"
            checked={form.isPrimary}
            onChange={(e) => setForm((f) => ({ ...f, isPrimary: e.target.checked }))}
          />
          <button type="submit" className="hidden" />
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ContactsPanel({ customerId, contacts, canEdit }: { customerId: string; contacts: ContactRow[]; canEdit: boolean }) {
  const { run, pending } = useAction();
  const mobile = useIsMobileLayout();
  const [editing, setEditing] = useState<ContactRow | null>(null);
  const [deleting, setDeleting] = useState<ContactRow | null>(null);
  const [sheetContact, setSheetContact] = useState<ContactRow | null>(null);

  const getItems = (c: ContactRow): ActionMenuItem[] => [
    {
      key: "edit",
      label: "编辑联系人",
      icon: <Pencil />,
      hidden: !canEdit,
      onSelect: () => setEditing(c),
    },
    { kind: "separator", key: "sep-copy", hidden: !canEdit },
    {
      key: "copy-phone",
      label: "复制电话",
      icon: <Phone />,
      hidden: !c.phone,
      onSelect: () => {
        if (c.phone) void copyWithToast(c.phone, "联系人电话已复制", { label: "联系人电话" });
      },
    },
    {
      key: "copy-email",
      label: "复制邮箱",
      icon: <Mail />,
      hidden: !c.email,
      onSelect: () => {
        if (c.email) void copyWithToast(c.email, "联系人邮箱已复制", { label: "联系人邮箱" });
      },
    },
    { kind: "separator", key: "sep-primary", hidden: !canEdit || c.isPrimary },
    {
      key: "primary",
      label: "设为首要联系人",
      icon: <Star />,
      hidden: !canEdit || c.isPrimary,
      onSelect: () => void run(() => setPrimaryContact(c.id), { success: "已设为首要联系人" }),
    },
    { kind: "separator", key: "sep-danger", hidden: !canEdit },
    {
      key: "delete",
      label: "删除联系人",
      icon: <Trash2 />,
      danger: true,
      hidden: !canEdit,
      onSelect: () => setDeleting(c),
    },
  ];

  const onContextMenuFor = (c: ContactRow) => (e: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(e)) return;
    const items = normalizeActionItems(getItems(c));
    if (!items.length) return;
    e.preventDefault();
    e.stopPropagation();
    openGlobalContextMenu({
      x: e.clientX,
      y: e.clientY,
      items,
      preventCloseAutoFocus: true,
    });
  };

  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <div className="text-sm text-ink-2">共 {contacts.length} 位联系人</div>
        {canEdit && (
          <ContactDialog
            customerId={customerId}
            trigger={
              <Button size="sm">
                <Plus className="size-3.5" />
                添加联系人
              </Button>
            }
          />
        )}
      </div>
      <Table>
        <THead>
          <TR>
            <TH>姓名</TH>
            <TH>职务</TH>
            <TH>电话</TH>
            <TH>邮箱</TH>
            <TH className="w-16" />
          </TR>
        </THead>
        <TBody>
          {contacts.length === 0 && <TEmpty colSpan={5}>还没有联系人</TEmpty>}
          {contacts.map((c) => {
            const hasActions = normalizeActionItems(getItems(c)).length > 0;
            return (
              <TR key={c.id} data-contact-row={c.id} onContextMenu={onContextMenuFor(c)} className="group">
                <TD>
                  <span className="inline-flex items-center gap-2">
                    <Avatar name={c.name} size={22} color="#9b9a97" />
                    <span className="font-medium">{c.name}</span>
                    {c.isPrimary && <Badge color="yellow">首要联系人</Badge>}
                  </span>
                </TD>
                <TD className="text-ink-2">{c.title ?? "—"}</TD>
                <TD className="tabular-nums">{c.phone ?? "—"}</TD>
                <TD className="text-ink-2">{c.email ?? "—"}</TD>
                <TD>
                  {hasActions && (
                    <span className="flex items-center justify-end gap-0.5">
                      {canEdit && (
                        <IconButton aria-label="编辑联系人" className="max-md:hidden" onClick={() => setEditing(c)}>
                          <Pencil className="size-3.5" />
                        </IconButton>
                      )}
                      {mobile ? (
                        <button
                          type="button"
                          aria-label="更多"
                          onClick={() => setSheetContact(c)}
                          className="flex size-8 items-center justify-center rounded-md text-ink-3 active:bg-hover active:text-ink"
                        >
                          <MoreHorizontal className="size-4" />
                        </button>
                      ) : (
                        <ActionDropdownMenu
                          items={() => getItems(c)}
                          align="end"
                          preventCloseAutoFocus
                          trigger={
                            <IconButton aria-label="更多">
                              <MoreHorizontal className="size-4" />
                            </IconButton>
                          }
                        />
                      )}
                    </span>
                  )}
                </TD>
              </TR>
            );
          })}
        </TBody>
      </Table>

      {editing && (
        <ContactDialog
          key={editing.id}
          customerId={customerId}
          contact={editing}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
        />
      )}

      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
      >
        <DialogContent
          size="sm"
          title="删除联系人"
          description={deleting ? `确定删除联系人「${deleting.name}」吗？此操作不可恢复。` : undefined}
          footer={
            <>
              <Button onClick={() => setDeleting(null)}>取消</Button>
              <Button
                variant="danger"
                loading={pending}
                onClick={() => {
                  if (!deleting) return;
                  void run(() => deleteContact(deleting.id), {
                    success: "联系人已删除",
                    onSuccess: () => setDeleting(null),
                  });
                }}
              >
                确认删除
              </Button>
            </>
          }
        />
      </Dialog>

      <ActionSheet
        open={sheetContact !== null}
        onOpenChange={(open) => {
          if (!open) setSheetContact(null);
        }}
        title={sheetContact ? `联系人操作：${sheetContact.name}` : "联系人操作"}
        actions={sheetContact ? toSheetActions(getItems(sheetContact), () => setSheetContact(null)).actions : []}
      />
    </div>
  );
}
