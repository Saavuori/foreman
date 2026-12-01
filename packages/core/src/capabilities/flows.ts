import { z } from "zod";
import { FlowSettings } from "../flows.ts";
import { CapabilityError, defineCapability } from "../registry.ts";

export const flowsCapabilities = [
    defineCapability({
        name: "flows.status",
        title: "Power Automate flows",
        description:
            "How Foreman reaches Teams: through Power Automate flows it calls, never the other way round. Shows who may decide approvals from Teams (approvers), the Entra sign-in used for flows whose trigger lets in only named users (secret values are never shown), and the recent approvals and questions sent to Teams with their state: waiting (Foreman is checking the flow for an answer), decided, settled (decided elsewhere first), refused (someone not on the approver list, or no answer text), timed_out or failed (with the reason).",
        readOnly: true,
        input: z.object({ limit: z.number().int().min(1).max(200).default(30) }),
        handler: (ctx, { limit }) => {
            const channels = new Map(ctx.notify.listChannels().map((c) => [c.id, c.name]));
            return { ...ctx.flows.settings(), asks: ctx.flows.listAsks(limit).map((a) => ({ ...a, channelName: channels.get(a.channelId) ?? a.channelId, summary: ctx.store.getApproval(a.approvalId)?.summary ?? null })) };
        },
    }),
    defineCapability({
        name: "flows.configure",
        title: "Configure Power Automate flows",
        description:
            "approvers: Entra object ids of the people who may decide from Teams (empty lets anyone who can see the card). tenantId, clientId, secretName: an Entra app registration Foreman signs in as, for flow channels and flow connections marked entra (the flow's trigger set to \"Specific users in my tenant\" with this app's object id). Store the client secret first with secrets.set.",
        input: FlowSettings.partial(),
        handler: (ctx, _input, raw) => {
            try {
                return ctx.flows.configure(Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([k]) => k in FlowSettings.shape)));
            } catch (e) {
                throw new CapabilityError(e instanceof Error ? e.message : String(e), "invalid_input");
            }
        },
    }),
    defineCapability({
        name: "mockflows.create",
        title: "Make a practice flow",
        description:
            "Practice only: a flow in the built-in mock Power Automate, so channels and flow connections can be tried without a tenant. kind \"teams\" posts Foreman's cards to the Teams preview (channel names the preview channel) and waits for a button press on approvals and questions; kind \"action\" is a flow agents call, answering with reply (default: an echo of its input), after delaySeconds if given. entra makes it accept only Foreman's Entra sign-in. Returns the flow's address — use it as a channel's webhookUrl, or store it with secrets.set for a flow connection.",
        input: z.object({ name: z.string().min(1).max(80), kind: z.enum(["teams", "action"]).default("teams"), channel: z.string().max(80).optional(), entra: z.boolean().default(false), reply: z.unknown().optional(), delaySeconds: z.number().int().min(0).max(600).default(0) }),
        handler: (ctx, input) => {
            const { flow, url } = ctx.flows.mock.create(input);
            return { id: flow.id, name: flow.name, kind: flow.kind, channel: flow.kind === "teams" ? flow.channel : undefined, webhookUrl: url };
        },
    }),
    defineCapability({
        name: "mockflows.list",
        title: "Practice flows",
        description: "Practice only: the flows in the built-in mock Power Automate and their most recent calls (with the input an agent sent to an action flow).",
        readOnly: true,
        input: z.object({}),
        handler: (ctx) => ctx.flows.mock.list(),
    }),
    defineCapability({
        name: "mockteams.respond",
        title: "Answer a card in mock Teams",
        description:
            "Practice only: press Approve, Deny or Send answer on a card a practice flow is waiting on in the Teams preview, as a named Teams user. Like Power Automate, the card is replaced and the flow's Response carries the answer; Foreman picks it up on its next check and records the decision as that Teams user. action is approve, deny or answer (answer needs the text).",
        input: z.object({ messageId: z.string(), action: z.enum(["approve", "deny", "answer"]), answer: z.string().max(4000).optional(), userName: z.string().min(1).max(80).default("Mock Approver"), aadObjectId: z.string().default("6f1c1a51-0000-4000-8000-00000000a001") }),
        handler: (ctx, { messageId, action, answer, userName, aadObjectId }) => {
            try {
                return ctx.flows.mock.respond(messageId, action, answer, { name: userName, aadObjectId });
            } catch (e) {
                throw new CapabilityError(e instanceof Error ? e.message : String(e), "conflict");
            }
        },
    }),
];
