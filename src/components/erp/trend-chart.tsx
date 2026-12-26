"use client";

import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatMoney } from "@/lib/format";

export type TrendSeries = { key: string; name: string; color: string };

function axisMoney(v: number) {
  if (Math.abs(v) >= 10000) return `${Math.round(v / 1000) / 10}万`;
  return String(v);
}

export function TrendChart({
  data,
  series,
  height = 260,
}: {
  data: ({ label: string } & Record<string, number | string>)[];
  series: TrendSeries[];
  height?: number;
}) {
  return (
    <div style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barGap={4}>
          <CartesianGrid stroke="var(--line)" vertical={false} />
          <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={12} stroke="var(--ink-3)" />
          <YAxis tickLine={false} axisLine={false} fontSize={12} stroke="var(--ink-4)" width={52} tickFormatter={axisMoney} />
          <Tooltip
            cursor={{ fill: "var(--surface-hover)" }}
            formatter={(v) => formatMoney(Number(v))}
            contentStyle={{ borderRadius: 6, border: "1px solid var(--line)", fontSize: 12, boxShadow: "var(--shadow-card)" }}
          />
          <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12, paddingTop: 4 }} />
          {series.map((s) => (
            <Bar key={s.key} dataKey={s.key} name={s.name} fill={s.color} radius={[3, 3, 0, 0]} maxBarSize={26} />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
