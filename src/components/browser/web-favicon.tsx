"use client";

import { useState } from "react";
import { domainBadgeStyle } from "@/lib/browser/url";
import { cn } from "@/lib/utils";

/**
 * 网页 Favicon 图标：加载失败或缺失时优雅回退为按域名稳定着色的圆角首字母徽标。
 */
export function WebFavicon({
  url,
  faviconUrl,
  size = 20,
  className,
}: {
  url: string;
  faviconUrl?: string | null;
  size?: number;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = Boolean(faviconUrl && failedSrc !== faviconUrl);
  const badge = domainBadgeStyle(url);

  if (showImage) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={faviconUrl!}
        alt=""
        width={size}
        height={size}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(faviconUrl ?? null)}
        className={cn("shrink-0 rounded object-contain bg-canvas", className)}
        style={{ width: size, height: size }}
      />
    );
  }

  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center rounded font-semibold text-white",
        className,
      )}
      style={{
        width: size,
        height: size,
        backgroundColor: badge.bg,
        fontSize: Math.max(10, Math.round(size * 0.54)),
        lineHeight: 1,
      }}
    >
      {badge.letter}
    </span>
  );
}
