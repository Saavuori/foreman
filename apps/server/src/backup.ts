import { mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

/**
 * Daily copies of the database. Taken inside the Foreman process on purpose: on Azure Files the
 * share is mounted without byte-range locks, so another process reading the file while Foreman
 * writes could copy a torn database. `VACUUM INTO` on Foreman's own connection is consistent.
 *
 * Copies go to `<dataDir>/backup` (the newest `keep` are kept). With `containerUrl` each copy is
 * also uploaded to Azure Blob Storage with the app's managed identity, and the local copy removed.
 */
export interface BackupOptions {
    db: DatabaseSync;
    dataDir: string;
    /** Blob container address, e.g. https://stforeman.blob.core.windows.net/backups */
    containerUrl?: string;
    /** Client id of a user-assigned managed identity; omit for a system-assigned one. */
    clientId?: string;
    /** Hour of the day (UTC) to take the copy. */
    hourUtc?: number;
    keep?: number;
    log?: (line: string) => void;
}

const DAY = 24 * 60 * 60 * 1000;

/** Token for Azure Storage from the managed identity endpoint Container Apps and App Service provide. */
async function storageToken(clientId?: string): Promise<string> {
    const endpoint = process.env.IDENTITY_ENDPOINT;
    const secret = process.env.IDENTITY_HEADER;
    if (!endpoint || !secret) throw new Error("No managed identity here (IDENTITY_ENDPOINT is not set)");
    const url = new URL(endpoint);
    url.searchParams.set("resource", "https://storage.azure.com/");
    url.searchParams.set("api-version", "2019-08-01");
    if (clientId) url.searchParams.set("client_id", clientId);
    const res = await fetch(url, { headers: { "X-IDENTITY-HEADER": secret } });
    if (!res.ok) throw new Error(`Managed identity refused a storage token (${res.status})`);
    return ((await res.json()) as { access_token: string }).access_token;
}

async function upload(containerUrl: string, name: string, file: string, clientId?: string) {
    const token = await storageToken(clientId);
    const res = await fetch(`${containerUrl.replace(/\/$/, "")}/${encodeURIComponent(name)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "x-ms-version": "2023-11-03", "x-ms-blob-type": "BlockBlob", "content-type": "application/vnd.sqlite3" },
        body: readFileSync(file),
    });
    if (!res.ok) throw new Error(`Blob storage refused the upload (${res.status}): ${(await res.text()).slice(0, 200)}`);
}

/** Take one copy now. Returns the file name. */
export async function backupNow(options: BackupOptions): Promise<string> {
    const dir = join(options.dataDir, "backup");
    mkdirSync(dir, { recursive: true });
    const name = `foreman-${new Date().toISOString().replace(/[:.]/g, "-")}.db`;
    const file = join(dir, name);
    options.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    if (options.containerUrl) {
        await upload(options.containerUrl, name, file, options.clientId);
        unlinkSync(file);
    }
    const copies = readdirSync(dir).filter((f) => /^foreman-.*\.db$/.test(f)).sort();
    for (const old of copies.slice(0, Math.max(0, copies.length - (options.keep ?? 7)))) unlinkSync(join(dir, old));
    return name;
}

/** Take a copy every day at `hourUtc`. Returns a function that stops it. */
export function startBackups(options: BackupOptions): () => void {
    const log = options.log ?? console.log;
    const hour = options.hourUtc ?? 2;
    const now = new Date();
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour);
    const wait = (next > now.getTime() ? next : next + DAY) - now.getTime();
    let interval: ReturnType<typeof setInterval> | undefined;
    const take = () =>
        backupNow(options).then(
            (name) => log(`Backup ${name} ${options.containerUrl ? "uploaded" : "written to the data folder"}`),
            (e) => log(`Backup failed: ${e instanceof Error ? e.message : e}`),
        );
    const first = setTimeout(() => {
        void take();
        interval = setInterval(take, DAY);
        interval.unref();
    }, wait);
    first.unref();
    return () => {
        clearTimeout(first);
        clearInterval(interval);
    };
}
