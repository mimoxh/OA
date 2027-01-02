/** 产品弹窗需要的字段。弹窗是客户端组件，只传这些，不把整行连同关联数据发到浏览器 */
export type ProductFormData = {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  unit: string;
  spec: string | null;
  price: number;
  /** null：没有「查看成本价」 */
  cost: number | null;
  weight: number;
  safetyStock: number;
};

export function productFormData(p: ProductFormData): ProductFormData {
  const { id, sku, name, category, unit, spec, price, cost, weight, safetyStock } = p;
  return { id, sku, name, category, unit, spec, price, cost, weight, safetyStock };
}
