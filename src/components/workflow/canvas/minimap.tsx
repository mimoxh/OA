"use client";

import { useMemo } from "react";
import { MiniMap, useReactFlow, useViewportStore } from "@xyflow/react";
import { absoluteRect, clearestCorner, indexNodes, type Corner } from "@/lib/workflow/editor/geometry";
import { useDefinition } from "./context";

const SIZE = { width: 160, height: 110 };
/** 画布库给浮层的外边距 */
const MARGIN = 15;
/** 画布工具栏占用的高度 */
const TOOLBAR = 72;

/**
 * 缩略图平时在右下角。底部面板展开后画布变矮，它会盖住节点，这时换到挡得最少的角。
 * 只在画布大小或流程变化时重新选，平移缩放时不动，免得拖着缩略图它自己跑开。
 */
export function CanvasMiniMap({ avoid }: { avoid: boolean }) {
  const definition = useDefinition();
  const flow = useReactFlow();
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);
  const position = useMemo((): Corner => {
    if (!avoid) return "bottom-right";
    const { x, y, zoom } = flow.getViewport();
    const index = indexNodes(definition);
    // 循环是容器，看它里面的节点
    const rects = definition.nodes.filter((n) => n.type !== "loop").map((n) => {
      const r = absoluteRect(index, n);
      return { x: r.x * zoom + x, y: r.y * zoom + y, width: r.width * zoom, height: r.height * zoom };
    });
    return clearestCorner({ width, height }, SIZE, rects, { margin: MARGIN, top: TOOLBAR });
  }, [avoid, definition, flow, width, height]);
  return <MiniMap pannable zoomable position={position} className="max-lg:hidden" style={{ ...SIZE, ...(position.startsWith("top") ? { marginTop: TOOLBAR } : {}) }} />;
}
