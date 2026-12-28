import Image from "next/image";
import type { ProfileBackground } from "@/lib/profile-background/model";

/** 铺满整个资料面板的背景层；没设置就什么都不画，露出白色画布 */
export function ProfileBackdrop({ background }: { background: ProfileBackground }) {
  if (!background) return null;
  return (
    <div
      aria-hidden
      data-profile-bg={background.type}
      className="absolute inset-0 overflow-hidden bg-sunken"
      style={background.type === "preset" ? { backgroundImage: `var(--profile-bg-${background.key})` } : undefined}
    >
      {/* unoptimized：图片由带登录校验的接口直接流式给出，不经过图片优化服务 */}
      {background.type === "image" && <Image key={background.url} src={background.url} alt="" fill unoptimized loading="eager" className="size-full object-cover object-center" />}
    </div>
  );
}
