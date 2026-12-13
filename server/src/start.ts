import { buildServer } from "./index.js";

const { app, env } = buildServer();
app.listen({ port: env.port, host: env.host }).then(() => {
  console.log(`CurioNila Studio Server listening on http://${env.host}:${env.port} (DRY_RUN=${env.dryRun})`);
});
