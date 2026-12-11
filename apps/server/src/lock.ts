import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { openSync, closeSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

/**
 * One Foreman per data folder. The scheduler, the engine and SQLite all assume a single process,
 * and on a network share (Azure Files mounted with `nobrl`) SQLite's own locks are off.
 *
 * During a deploy the hosting platform starts the new container and stops the old one only once
 * the new one is healthy, so waiting for the old one would never end. Instead a newer `release`
 * (a sortable stamp the deploy sets, `FOREMAN_RELEASE`) takes the lock over; the old process sees
 * on its next heartbeat that the lock is no longer its own and stops, and the new one opens the
 * database only after that. Equal or older releases wait, so a restarted old container cannot
 * take the folder back.
 */
export interface InstanceLock {
    release(): void;
}

interface Holder {
    id: string;
    release: string;
    host: string;
    pid: number;
    heartbeatAt: number;
}

const HEARTBEAT_MS = 10_000;
const STALE_MS = 30_000;
/** Long enough for the previous holder to notice on its next heartbeat and stop. */
const TAKEOVER_MS = HEARTBEAT_MS + 5_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
    }
};

function read(path: string): Holder | undefined {
    try {
        return JSON.parse(readFileSync(path, "utf8")) as Holder;
    } catch {
        return undefined;
    }
}

/** Wait until this process holds the lock for `dataDir`, then keep it fresh. `onLost` runs if another process takes it over. */
export async function acquireInstanceLock(dataDir: string, onLost: () => void, log: (line: string) => void = console.log, options: { release?: string; takeoverMs?: number } = {}): Promise<InstanceLock> {
    const path = join(dataDir, "foreman.lock");
    const me: Holder = { id: randomUUID(), release: options.release ?? "", host: hostname(), pid: process.pid, heartbeatAt: Date.now() };
    let announced = false;
    for (;;) {
        try {
            const fd = openSync(path, "wx");
            writeFileSync(fd, JSON.stringify(me));
            closeSync(fd);
            break;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
        const holder = read(path);
        // A holder on this machine whose process is gone left the lock behind (a crash, or Ctrl+C twice): take it at once.
        const gone = !holder || Date.now() - holder.heartbeatAt > STALE_MS || (holder.host === me.host && !alive(holder.pid));
        if (gone) {
            try {
                unlinkSync(path);
            } catch {
                /* another starter removed it first; the next attempt decides */
            }
            continue;
        }
        if (me.release && (holder.release ?? "") < me.release) {
            log(`Taking over ${dataDir} from release ${holder.release || "(none)"} on ${holder.host}; waiting for it to stop…`);
            me.heartbeatAt = Date.now();
            writeFileSync(path, JSON.stringify(me));
            await sleep(options.takeoverMs ?? TAKEOVER_MS);
            // The old holder may have refreshed its heartbeat over ours just before it noticed; then take it again.
            if (read(path)?.id === me.id) break;
            continue;
        }
        if (!announced) {
            log(`Another Foreman (${holder.host}, pid ${holder.pid}) is using ${dataDir}. Waiting for it to stop…`);
            announced = true;
        }
        await sleep(2_000);
    }

    const timer = setInterval(() => {
        if (read(path)?.id !== me.id) {
            clearInterval(timer);
            onLost();
            return;
        }
        me.heartbeatAt = Date.now();
        writeFileSync(path, JSON.stringify(me));
    }, HEARTBEAT_MS);
    timer.unref();

    return {
        release() {
            clearInterval(timer);
            if (read(path)?.id === me.id) unlinkSync(path);
        },
    };
}
