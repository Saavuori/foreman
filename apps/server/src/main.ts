import { execSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { CopilotRuntime } from "@foreman/runtime-copilot";
import { buildApp } from "./app.ts";
import type { AuthMode } from "./auth.ts";
import { startBackups } from "./backup.ts";
import { startDemo } from "./demo.ts";
import { acquireInstanceLock } from "./lock.ts";

// Demo mode keeps everything in memory and feeds itself work; nothing is written to the data folder.
const demo = process.argv.includes("--demo") || process.env.FOREMAN_DEMO === "1";

const host = process.env.FOREMAN_HOST ?? "127.0.0.1";
const port = Number(process.env.FOREMAN_PORT ?? 4517);
const token = process.env.FOREMAN_TOKEN || undefined;
const viewToken = process.env.FOREMAN_VIEW_TOKEN || undefined;
const auth = (process.env.FOREMAN_AUTH || (token || viewToken ? "token" : "none")) as AuthMode;
const mocks = process.env.FOREMAN_MOCKS !== "0";
const sqliteJournal = process.env.FOREMAN_SQLITE_JOURNAL === "delete" ? "delete" : "wal";
const dataDir = resolve(process.env.FOREMAN_DATA_DIR ?? resolve(import.meta.dirname, "../../../data"));
const baseUrl = process.env.FOREMAN_BASE_URL ?? `http://${host === "0.0.0.0" ? "localhost" : host}:${port}`;

if (!["none", "token", "easyauth"].includes(auth)) {
    console.error(`FOREMAN_AUTH must be none, token or easyauth, not "${auth}".`);
    process.exit(1);
}
if (auth === "token" && !token && !viewToken) {
    console.error("FOREMAN_AUTH=token needs FOREMAN_TOKEN (and optionally FOREMAN_VIEW_TOKEN).");
    process.exit(1);
}
const loopback = ["127.0.0.1", "localhost", "::1"].includes(host);
if (!loopback && auth === "none") {
    // The API can start agents with shell access; never expose it unauthenticated.
    console.error(`Refusing to listen on ${host} without FOREMAN_TOKEN or FOREMAN_AUTH=easyauth. Set one or bind to 127.0.0.1.`);
    process.exit(1);
}
if (auth === "easyauth") {
    // The sign-in headers are trusted as they arrive, which is only safe behind the platform's sign-in.
    console.warn("FOREMAN_AUTH=easyauth: people are identified by X-MS-CLIENT-PRINCIPAL headers. This port must be reachable only through Azure Container Apps (or App Service) ingress with built-in authentication on.");
}
// Copilot keeps many small files per run; on a network share they belong on local disk instead.
const workDir = process.env.FOREMAN_WORK_DIR ? resolve(process.env.FOREMAN_WORK_DIR) : dataDir;

// A fresh checkout has no built web app, which would leave the browser with nothing to show.
const root = resolve(import.meta.dirname, "../../..");
// `npm run dev` serves the UI from Vite instead, so it needs no build.
if (process.env.npm_lifecycle_event !== "dev" && !existsSync(resolve(root, "apps/web/dist/index.html"))) {
    console.log("Building the web app (first start only)…");
    execSync("npm run build", { cwd: root, stdio: "inherit" });
}

// One Foreman per data folder: a deploy starts the new container before the old one has stopped.
const lock = demo
    ? undefined
    : await (async () => {
          mkdirSync(dataDir, { recursive: true });
          // Stop at once rather than shut down cleanly: the newer Foreman is about to open the database.
          return acquireInstanceLock(
              dataDir,
              () => {
                  console.error("A newer Foreman took over this data folder. Stopping.");
                  process.exit(1);
              },
              console.log,
              { release: process.env.FOREMAN_RELEASE || undefined },
          );
      })();

const { app, foreman } = await buildApp({
    dataDir,
    baseUrl,
    token,
    viewToken,
    auth,
    mocks,
    sqliteJournal,
    logger: process.env.FOREMAN_LOG === "1",
    runtimes: [new CopilotRuntime({ dataDir: workDir, gitHubToken: process.env.FOREMAN_GITHUB_TOKEN || undefined })],
    concurrency: Number(process.env.FOREMAN_CONCURRENCY ?? 4),
    secretKey: process.env.FOREMAN_SECRET_KEY || undefined,
    memory: demo,
});
foreman.start();
// Daily copies of the database: to blob storage with FOREMAN_BACKUP_URL, or only into the data folder with FOREMAN_BACKUP=1.
const backupUrl = process.env.FOREMAN_BACKUP_URL || undefined;
const stopBackups =
    !demo && (backupUrl || process.env.FOREMAN_BACKUP === "1")
        ? startBackups({ db: foreman.store.db, dataDir, containerUrl: backupUrl, clientId: process.env.FOREMAN_BACKUP_CLIENT_ID || process.env.AZURE_CLIENT_ID || undefined, hourUtc: Number(process.env.FOREMAN_BACKUP_HOUR ?? 2) })
        : undefined;
const stopDemo = demo ? startDemo(foreman) : undefined;
await app.listen({ host, port });
console.log(`Foreman  ${baseUrl}${auth === "easyauth" ? "  (sign-in by the hosting platform)" : ""}\nMCP      ${baseUrl}/mcp${token || viewToken ? "  (bearer token required)" : ""}\nData     ${demo ? "in memory (demo mode: sample agents and a live feed of mock work)" : dataDir}`);

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, async () => {
        if (closing) return;
        closing = true;
        stopDemo?.();
        stopBackups?.();
        await app.close();
        await foreman.stop();
        lock?.release();
        process.exit(0);
    });
}
