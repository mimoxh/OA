import { cn } from "@/lib/utils";

/** 协调低饱和莫兰迪 / 冷石板头像色阶（均满足白字 >= 4.5:1 对比度） */
const MORANDI_PALETTE = [
  "#475569", // 冷石板 Slate
  "#54687D", // 雾蓝 Steel
  "#4B6E68", // 青松 Sage Teal
  "#665D7E", // 烟紫 Muted Violet
  "#7B6457", // 暖褐 Taupe
  "#4A6A7A", // 浅黛 Petrol
  "#6D606F", // 丁香灰 Mauve
  "#556B5E", // 苔灰 Moss
] as const;

const LEGACY_TO_MORANDI: Record<string, string> = {
  "#2383e2": "#54687D",
  "#337ea9": "#4A6A7A",
  "#448361": "#4B6E68",
  "#9065b0": "#665D7E",
  "#d9730d": "#7B6457",
  "#e16b16": "#7B6457",
  "#cb912f": "#7B6457",
  "#d44c8a": "#6D606F",
  "#c14c8a": "#6D606F",
  "#e03e3e": "#82545A",
  "#d44c47": "#82545A",
  "#6b7280": "#475569",
  "#787774": "#475569",
};

function hashIndex(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % MORANDI_PALETTE.length;
}

/** 将原始成员色或姓名映射为协调的莫兰迪石板色 */
export function resolveMorandiColor(color?: string | null, name?: string | null): string {
  const normalized = color?.trim().toLowerCase();
  if (normalized && normalized in LEGACY_TO_MORANDI) {
    return LEGACY_TO_MORANDI[normalized];
  }
  if (normalized && /^#[0-9a-f]{6}$/.test(normalized)) {
    // 对任意遗留高饱和色，按色相就近收敛到低饱和石板色阶，保证整站柔和统一
    const r = parseInt(normalized.slice(1, 3), 16);
    const g = parseInt(normalized.slice(3, 5), 16);
    const b = parseInt(normalized.slice(5, 7), 16);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const sat = max === 0 ? 0 : (max - min) / max;
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    // 已经是低饱和深色（如自选莫兰迪/曜石色）则原样保留
    if (sat <= 0.38 && lum >= 0.2 && lum <= 0.55) return normalized;
    return MORANDI_PALETTE[hashIndex(name || normalized)];
  }
  return MORANDI_PALETTE[hashIndex(name || "oa")];
}

function initials(name?: string | null) {
  // 忽略标点与符号（备注名常带括号等），避免头像显示成「板）」
  const raw = (name ?? "").trim();
  const n = raw.replace(/[^\p{L}\p{N}\s]/gu, "").trim() || raw;
  if (!n) return "?";
  // 中文名取最后两个字（飞书风格），英文名取首字母
  if (/[\u4e00-\u9fa5]/.test(n)) return n.length > 2 ? n.slice(-2) : n;
  const parts = n.split(/\s+/);
  return (parts[0][0] + (parts[1]?.[0] ?? "")).toUpperCase();
}

export function Avatar({
  name,
  color = "#475569",
  size = 20,
  className,
}: {
  name?: string | null;
  color?: string | null;
  size?: number;
  className?: string;
}) {
  const text = initials(name);
  const label = size < 24 && text.length > 1 && /[\u4e00-\u9fa5]/.test(text) ? text.slice(-1) : text;
  const bg = resolveMorandiColor(color, name);
  return (
    <span
      title={name ?? undefined}
      className={cn("inline-flex shrink-0 select-none items-center justify-center rounded-full font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]", className)}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, size * (label.length > 1 ? 0.36 : 0.46)),
        backgroundColor: bg,
      }}
    >
      {label}
    </span>
  );
}

export function UserChip({ name, color, className }: { name?: string | null; color?: string | null; className?: string }) {
  if (!name) return <span className="text-ink-3">—</span>;
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap", className)}>
      <Avatar name={name} color={color} size={18} />
      <span>{name}</span>
    </span>
  );
}

export function AvatarStack({ users, max = 4 }: { users: { name: string; avatarColor?: string | null }[]; max?: number }) {
  const shown = users.slice(0, max);
  return (
    <span className="inline-flex items-center -space-x-1.5">
      {shown.map((u, i) => (
        <Avatar key={i} name={u.name} color={u.avatarColor} size={22} className="ring-2 ring-white" />
      ))}
      {users.length > max && (
        <span className="inline-flex size-[22px] items-center justify-center rounded-full bg-sunken font-mono text-[10px] tabular-nums text-ink-2 ring-2 ring-white">
          +{users.length - max}
        </span>
      )}
    </span>
  );
}
