/** Next 服务启动时调用一次。只有开启了更新检查才加载数据库等模块，开发与桌面端不受影响 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { updateCheckIntervalMs } = await import("@/lib/update/config");
  if (!updateCheckIntervalMs()) return;
  try {
    await (await import("@/lib/update/service")).startUpdateSchedule();
  } catch (e) {
    console.error("[update] 定时检查没有启动，不影响使用：", e);
  }
}
