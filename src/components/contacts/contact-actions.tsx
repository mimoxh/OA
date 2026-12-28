"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { MessageSquare, Phone, Users, Video } from "lucide-react";
import { createGroupChat, openDirect } from "@/app/(app)/messages/actions";
import { startOrJoinConversationCall } from "@/components/call/store";
import { MemberMultiSelect } from "@/components/oa/member-picker";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Label } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import type { MemberOption } from "@/lib/oa/types";

/** 发起协作：拉上对方（和其他人）建一个群聊 */
function CollabDialog({ targetId, meId, members }: { targetId: string; meId: string; members: MemberOption[] }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>([targetId]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setName("");
          setPicked([targetId]);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button data-contact-action="collab">
          <Users className="size-3.5" />
          发起协作
        </Button>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title="发起协作"
        description="建一个群聊，把一起做这件事的人拉进来。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              disabled={!picked.length}
              onClick={() =>
                void run(() => createGroupChat({ name: name.trim() || undefined, memberIds: picked }), {
                  refresh: false,
                  onSuccess: (d) => router.push(`/messages/${d.conversationId}`),
                })
              }
            >
              创建群聊
            </Button>
          </>
        }
      >
        <div className="space-y-3 py-1">
          <Field label="群名称">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="不填则用成员名字" />
          </Field>
          <div>
            <Label>成员</Label>
            <MemberMultiSelect members={members} value={picked} onChange={setPicked} exclude={[meId]} />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 对一位同事能做的事：发消息、发起协作、语音、视频。空间不够时整组换行，按钮本身不压缩 */
export function PersonActions({ targetId, meId, members }: { targetId: string; meId: string; members: MemberOption[] }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const withDirect = (then: (conversationId: string) => void) => void run(() => openDirect(targetId), { refresh: false, onSuccess: (d) => then(d.conversationId) });

  return (
    <div className="flex min-w-0 flex-wrap gap-2">
      <Button variant="primary" disabled={pending} data-contact-action="message" onClick={() => withDirect((id) => router.push(`/messages/${id}`))}>
        <MessageSquare className="size-3.5" />
        发消息
      </Button>
      <CollabDialog targetId={targetId} meId={meId} members={members} />
      <Button disabled={pending} data-contact-action="audio" onClick={() => withDirect((id) => void startOrJoinConversationCall(id, "audio"))}>
        <Phone className="size-3.5" />
        电话
      </Button>
      <Button disabled={pending} data-contact-action="video" onClick={() => withDirect((id) => void startOrJoinConversationCall(id, "video"))}>
        <Video className="size-3.5" />
        视频
      </Button>
    </div>
  );
}
