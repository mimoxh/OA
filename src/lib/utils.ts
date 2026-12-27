import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** globals.css 里登记的时长、曲线、动画名与页面宽度；不登记的话 cn("duration-fast", "duration-instant") 两个都会留下 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: { ease: ["standard", "expressive", "move", "exit"], animate: ["fade-in", "pop-in", "bot-dot"], container: ["page", "page-wide"] },
    classGroups: { duration: [{ duration: ["instant", "fast", "medium", "slow", "exit"] }] },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
