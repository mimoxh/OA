import { customerList } from "./customers";
import type { ListDef } from "./define";
import { inventoryList } from "./inventory";
import { invoiceList } from "./invoices";
import { salesList } from "./sales";

export const LISTS: readonly ListDef[] = [customerList, salesList, invoiceList, inventoryList];

export const listById = (id: string): ListDef | undefined => LISTS.find((l) => l.id === id);
