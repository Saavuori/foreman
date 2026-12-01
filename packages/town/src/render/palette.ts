/** Agent colors: handed out in spawn order so neighbours rarely clash. The orchestrator is always ink. */

export const INK = 0x2b2a3a;

const PALETTE = [0x5aa9e6, 0xf08a3c, 0x8c6bc4, 0x4fb07a, 0xe2533f, 0xf2c14e, 0x3cc6c0, 0xf06aa8, 0x7a8be0, 0xa3c94a];

export class AgentColors {
    private assigned = new Map<string, number>();
    private next = 0;

    constructor(private orchestratorId?: string) {}

    setOrchestrator(id: string): void {
        this.orchestratorId = id;
    }

    of(agentId: string): number {
        if (agentId === this.orchestratorId) return INK;
        let c = this.assigned.get(agentId);
        if (c === undefined) {
            c = PALETTE[this.next++ % PALETTE.length]!;
            this.assigned.set(agentId, c);
        }
        return c;
    }
}
