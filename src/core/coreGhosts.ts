import { ProcessEntry } from './processList';

/** Below that, a process only passed through the core. */
const MINIMUM_CORE_SHARE = 0.5;
/** Kept until cleared, the ghosts of a busy machine would pile up for ever. */
const MAXIMUM_GHOSTS = 2000;

/** A process on a core, now or a moment ago. */
export interface CoreGhost {
    core: number;
    /** With the share of the core as CPU: the last one when it no longer runs there. */
    entry: ProcessEntry;
    /** When it was last seen running there, in ms. */
    seenAt: number;
    /** Time since then; 0 while it runs. */
    age: number;
}

/** Key of the row of a process under a core. */
export function coreRowKey(aCore: number, aPid: number): string {
    return `c:${aCore}/p${aPid}`;
}

/**
 * Processes hop from core to core, and most run for an instant: shown only
 * while they run, they are gone before they can be read. They leave a ghost.
 */
export class CoreGhosts {
    private readonly ghosts = new Map<string, CoreGhost>();
    private time = 0;

    /**
     * Takes a new sample, then drops the old ghosts.
     * aKeepMs: how long a ghost stays, Infinity until cleared. aHeld: key of a row that stays anyway.
     */
    public update(aEntries: Iterable<ProcessEntry>, aTime: number, aKeepMs: number, aHeld: string | null): void {
        this.time = aTime;
        for (const { info, usage } of aEntries) {
            for (const [core, share] of usage.cores ?? []) {
                if (share >= MINIMUM_CORE_SHARE) {
                    const key = coreRowKey(core, info.pid);
                    // Placed again at the end: the map stays in the order of the last activity
                    this.ghosts.delete(key);
                    this.ghosts.set(key, {
                        core: core, entry: { info: info, usage: { ...usage, cpu: Math.min(100, share) } }, seenAt: aTime, age: 0
                    });
                }
            }
        }
        this.expire(aKeepMs, aHeld);
    }

    public expire(aKeepMs: number, aHeld: string | null): void {
        for (const [key, ghost] of this.ghosts) {
            // Never negative: the clock of the machine may be set back
            ghost.age = Math.max(0, this.time - ghost.seenAt);
            const tooMany = this.ghosts.size > MAXIMUM_GHOSTS;
            if (ghost.age > 0 && key !== aHeld && (tooMany || ghost.age > aKeepMs)) {
                this.ghosts.delete(key);
            }
        }
    }

    /** Forgets what no longer runs. */
    public clear(): void {
        this.expire(0, null);
    }

    public reset(): void {
        this.ghosts.clear();
    }

    public list(): CoreGhost[] {
        return [...this.ghosts.values()];
    }

    public get pastCount(): number {
        return this.list().filter(aGhost => aGhost.age > 0).length;
    }
}
