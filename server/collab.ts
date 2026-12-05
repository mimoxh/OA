import "dotenv/config";
import { createCollabServer } from "./collab-server";

const server = createCollabServer({
  port: Number(process.env.COLLAB_PORT ?? 1234),
  address: process.env.COLLAB_HOST || undefined,
  redisUrl: process.env.REDIS_URL || null,
});

server.listen();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void server.destroy().finally(() => process.exit(0));
  });
}
