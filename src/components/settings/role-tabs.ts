// 独立于 role-editor（"use client"）：服务端页面需要读取真实数组而不是客户端引用
export const ROLE_TABS = [
  { key: "apps", label: "应用与菜单" },
  { key: "actions", label: "功能动作" },
  { key: "scope", label: "数据范围" },
  { key: "members", label: "角色成员" },
] as const;
export type RoleTab = (typeof ROLE_TABS)[number]["key"];
