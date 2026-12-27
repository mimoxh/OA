/** 违反唯一约束（Prisma P2002）。只看错误码，不引入 Prisma 运行时 */
export function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}
