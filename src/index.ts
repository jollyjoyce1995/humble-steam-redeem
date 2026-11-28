import pc from "picocolors";
import { ensureDataDirs, getDataDir } from "./config.ts";
import { createWebServer } from "./server.ts";

const port = Number.parseInt(process.env.PORT ?? "3000", 10) || 3000;
const host = process.env.HOST ?? "0.0.0.0";

ensureDataDirs();
const server = createWebServer();

server.listen(port, host, () => {
  const displayHost = host === "0.0.0.0" ? "localhost" : host;
  console.log(pc.bold(pc.cyan("\nHumble Steam Redeemer Web GUI")));
  console.log(`  URL:      ${pc.green(`http://${displayHost}:${port}`)}`);
  console.log(`  Data dir: ${pc.dim(getDataDir())}\n`);
});
