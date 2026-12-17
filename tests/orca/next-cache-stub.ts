/** 测试进程没有 Next 请求上下文：把 revalidatePath / revalidateTag 置为空操作，Server Action 才能跑完。须先于任何导入 next/cache 的模块加载（紧跟 ./setup-db）。 */
const nextCachePath = require.resolve("next/cache");
require.cache[nextCachePath] = {
  id: nextCachePath,
  filename: nextCachePath,
  loaded: true,
  exports: { revalidatePath: () => {}, revalidateTag: () => {} },
} as unknown as NodeJS.Module;

export {};
