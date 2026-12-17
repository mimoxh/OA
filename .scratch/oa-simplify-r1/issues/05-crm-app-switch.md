# 05: CRM 客户 / 商机详情页按应用开关隐藏依赖业务套件的部分

**What to build:** ERP、财务、TMS 停用后，CRM 客户详情页和商机详情页不再露出这些模块的页签、统计、入口和数据；直接打开停用模块的页签地址时回到概览；四个应用都启用时与现在完全一样。规格见 `../spec.md` 的 Implementation Decisions 第 7 条。

**Blocked by:** None (can start immediately；验收测试明确写入开关，不依赖 04 的默认值)

**Status:** ready-for-agent

验收测试：`tests/simplify-r1/spec-05-crm-app-switch.test.ts`（标 `todo: "#05 …"` 的用例；没标 todo 的「启用时照旧」用例现在就通过，实现后也必须保持通过）。

- [ ] 客户详情页：ERP 停用时，隐藏销售订单页签、累计订单金额统计和新建销售订单入口，也不查订单数据；财务停用时，隐藏应收账款页签和未结应收统计；TMS 停用时，隐藏运输页签。
- [ ] 客户详情页：停用模块的 `?tab=orders`、`?tab=receivables`、`?tab=transport` 回到概览。
- [ ] 商机详情页：ERP 停用时不显示关联销售订单区块（转销售单按钮已经按 ERP 开关控制，保持）。
- [ ] 参照原型 `2bc8546`；与原型不同的地方在汇报里说明。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
