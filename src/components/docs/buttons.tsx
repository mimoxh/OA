"use client";

import { useState } from "react";
import { FolderPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SpaceFormDialog } from "./space-dialog";

export function NewSpaceButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <FolderPlus className="size-3.5" />
        新建空间
      </Button>
      <SpaceFormDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
