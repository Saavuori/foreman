import { EventEmitter } from "node:events";
import { z, type ZodType } from "zod";
import type { Engine } from "./engine.ts";
import type { RuntimeAdapter } from "./runtime.ts";
import type { Approval, Run, RunEvent, WorkItem, WorkState } from "./schemas.ts";
import type { NotifyHub } from "./notify.ts";
import type { Store } from "./store.ts";
import type { TriggerHub } from "./triggers.ts";
import type { MockJira } from "./jira.ts";
import type { WorkHub } from "./work.ts";
import type { Vault } from "./vault.ts";
import type { BatchHub } from "./batches.ts";
import type { ConnectionHub } from "./connections.ts";
import type { FlowHub } from "./flows.ts";
import type { PowerPlatformHub } from "./powerplatform.ts";

/** Who is calling. Every capability call is attributed and audited. */
export interface Actor {
    /** `teams`: a person who answered a Teams card a flow posted; the id is their name and Entra object id. */
    kind: "user" | "mcp" | "trigger" | "system" | "teams";
    id: string;
    /** False for a view-only person or token: only viewable capabilities may be called. Absent means may edit (Foreman's own callers). */
    canEdit?: boolean;
}
export const actorLabel = (a: Actor) => `${a.kind}:${a.id}`;
/** A view-only caller. Capabilities use it to leave out what a viewer must not see, such as a webhook address. */
export const isViewer = (a: Actor) => a.canEdit === false;

export interface BusEvents {
    run: [run: Run];
    event: [event: RunEvent];
    approval: [approval: Approval];
    /** Coarse "something in this collection changed" signal for live UIs. */
    change: [entity: "agents" | "triggers" | "audit" | "work" | "notify" | "setup" | "connections" | "powerplatform"];
    /** A work item changed state. */
    work: [item: WorkItem, previous: WorkState];
    /** Something a person should hear about that has no run or ticket behind it. */
    notice: [notice: { kind: "intake_failed" | "jira_write_failed" | "custom"; severity: "info" | "success" | "warning" | "error"; title: string; text: string; path: string; dedupeKey: string }];
}
export class Bus extends EventEmitter<BusEvents> {
    constructor() {
        super();
        this.setMaxListeners(0);
    }
}

export interface Services {
    store: Store;
    bus: Bus;
    engine: Engine;
    connections: ConnectionHub;
    triggers: TriggerHub;
    work: WorkHub;
    mockJira: MockJira;
    notify: NotifyHub;
    vault: Vault;
    batches: BatchHub;
    flows: FlowHub;
    powerPlatform: PowerPlatformHub;
    runtimes: Record<string, RuntimeAdapter>;
    registry: Registry;
    /** signOutUrl: where a person signs out, when sign-in is done by the hosting platform. */
    info: { version: string; dataDir: string; baseUrl: string; startedAt: string; signOutUrl?: string };
}
export interface Ctx extends Services {
    actor: Actor;
}

export interface Capability<I extends ZodType = ZodType, O = unknown> {
    /** Dotted name, e.g. `agents.create`. The MCP tool name replaces dots with underscores. */
    name: string;
    title: string;
    description: string;
    input: I;
    /** True when the call only reads state. Read-only calls are not audited. */
    readOnly?: boolean;
    /** True when the call deletes or irreversibly changes something. */
    destructive?: boolean;
    /** Read-only, but still not for view-only callers: it reaches an outside service with Foreman's credentials, or holds a request open. */
    editorOnly?: boolean;
    /** `raw` is the caller's input before defaults were applied — needed for patch semantics. */
    handler: (ctx: Ctx, input: z.output<I>, raw: any) => Promise<O> | O;
}

export function defineCapability<I extends ZodType, O>(cap: Capability<I, O>): Capability<I, O> {
    return cap;
}

export class CapabilityError extends Error {
    constructor(
        message: string,
        readonly code: "not_found" | "invalid_input" | "conflict" | "forbidden" | "failed" = "failed",
    ) {
        super(message);
    }
}

export interface CapabilityDescriptor {
    name: string;
    toolName: string;
    group: string;
    title: string;
    description: string;
    readOnly: boolean;
    destructive: boolean;
    /** May a view-only caller use it. */
    viewable: boolean;
    inputSchema: Record<string, unknown>;
}

/**
 * The single source of truth for what Foreman can do. The HTTP API, the MCP server and the UI are
 * all projections of this registry, which is what keeps them at parity.
 */
export class Registry {
    private caps = new Map<string, Capability<any, any>>();
    private services!: Services;
    private mcpSeen = false;

    bind(services: Services) {
        this.services = services;
    }

    register(...caps: Capability<any, any>[]) {
        for (const cap of caps) {
            if (this.caps.has(cap.name)) throw new Error(`Duplicate capability ${cap.name}`);
            this.caps.set(cap.name, cap);
        }
    }

    get(name: string) {
        return this.caps.get(name) ?? [...this.caps.values()].find((c) => toolName(c.name) === name);
    }

    describe(): CapabilityDescriptor[] {
        return [...this.caps.values()].map((c) => ({
            name: c.name,
            toolName: toolName(c.name),
            group: c.name.split(".")[0]!,
            title: c.title,
            description: c.description,
            readOnly: !!c.readOnly,
            destructive: !!c.destructive,
            viewable: viewable(c),
            inputSchema: z.toJSONSchema(c.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>,
        }));
    }

    async invoke(name: string, rawInput: unknown, actor: Actor): Promise<unknown> {
        const cap = this.get(name);
        if (!cap) throw new CapabilityError(`Unknown capability "${name}"`, "not_found");
        // The one place view-only access is enforced, so the UI, the API and MCP cannot drift apart.
        // Checked before the input, so a refusal does not depend on what was sent.
        if (isViewer(actor) && !viewable(cap)) {
            const error = `You have view-only access, so you cannot ${cap.title.charAt(0).toLowerCase()}${cap.title.slice(1)}. Ask a Foreman editor to do it.`;
            this.services.store.audit({ actor: actorLabel(actor), capability: cap.name, input: redact(rawInput ?? {}), ok: false, error });
            this.services.bus.emit("change", "audit");
            throw new CapabilityError(error, "forbidden");
        }
        const parsed = cap.input.safeParse(rawInput ?? {});
        if (!parsed.success) {
            throw new CapabilityError(`Invalid input for ${cap.name}: ${z.prettifyError(parsed.error)}`, "invalid_input");
        }
        const { store, bus } = this.services;
        // The getting-started checklist ticks "connect an MCP client" off the first call one makes.
        if (actor.kind === "mcp" && !this.mcpSeen) {
            this.mcpSeen = true;
            if (!store.getSetting("setup.mcpSeen")) {
                store.setSetting("setup.mcpSeen", new Date().toISOString());
                bus.emit("change", "setup");
            }
        }
        try {
            const result = await cap.handler({ ...this.services, actor }, parsed.data, rawInput ?? {});
            if (!cap.readOnly) {
                store.audit({ actor: actorLabel(actor), capability: cap.name, input: redact(parsed.data), ok: true });
                bus.emit("change", "audit");
            }
            return result;
        } catch (e) {
            if (!cap.readOnly) {
                store.audit({ actor: actorLabel(actor), capability: cap.name, input: redact(parsed.data), ok: false, error: e instanceof Error ? e.message : String(e) });
                bus.emit("change", "audit");
            }
            throw e;
        }
    }
}

const viewable = (c: Capability<any, any>) => !!c.readOnly && !c.editorOnly;

export const toolName = (capabilityName: string) => capabilityName.replace(/\./g, "_");

const SECRET_KEY = /(secret|token|password|authorization|api[-_]?key|webhook)/i;
/** Keep credentials out of the audit log. */
export function redact(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) && typeof v === "string" ? "•••" : redact(v)]));
    }
    return value;
}
