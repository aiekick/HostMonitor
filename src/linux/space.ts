import * as fs from 'fs/promises';
import { delay } from './files';
import { MountEntry } from './parse';

/** Disk space moves slowly, and asking for it can wake a disk up. */
const INTERVAL_MS = 10_000;
/** The others do not wait longer for a file system that does not answer. */
const TIMEOUT_MS = 300;
/** Not asked for that long: forgotten. */
const FORGET_MS = 60_000;

export interface Space {
    total: number;
    used: number;
    available: number;
    inodes: number;
    inodesUsed: number;
}

interface Answer {
    /** null: refused, or never answered. */
    space: Space | null;
    askedAt: number;
    wantedAt: number;
    pending: boolean;
}

/** Space of the mounted file systems. */
export class SpaceReader {
    private readonly answers = new Map<string, Answer>();

    public async read(aEntries: readonly MountEntry[]): Promise<ReadonlyMap<string, Space>> {
        const now = performance.now();
        const requests: Promise<void>[] = [];
        const network: string[] = [];
        for (const { path, network: distant } of aEntries) {
            const answer = this.answers.get(path) ?? { space: null, askedAt: -Infinity, wantedAt: now, pending: false };
            this.answers.set(path, answer);
            answer.wantedAt = now;
            if (!answer.pending && now - answer.askedAt > INTERVAL_MS) {
                if (distant) {
                    network.push(path);
                } else {
                    requests.push(this.ask(path, answer));
                }
            }
        }
        requests.push(this.askInTurn(network));
        for (const [path, { wantedAt, pending }] of this.answers) {
            if (!pending && now - wantedAt > FORGET_MS) {
                this.answers.delete(path);
            }
        }
        await Promise.race([Promise.all(requests), delay(TIMEOUT_MS)]);
        return new Map([...this.answers].flatMap(([aPath, { space }]) => space ? [[aPath, space] as const] : []));
    }

    private inTurn = false;

    /**
     * A lost network server never answers, and holds one of the few threads
     * Node reads files with. One at a time, it can only hold one.
     */
    private async askInTurn(aPaths: readonly string[]): Promise<void> {
        if (this.inTurn || aPaths.length === 0) {
            return;
        }
        this.inTurn = true;
        for (const path of aPaths) {
            const answer = this.answers.get(path);
            if (answer) {
                await this.ask(path, answer);
            }
        }
        this.inTurn = false;
    }

    private async ask(aPath: string, aAnswer: Answer): Promise<void> {
        aAnswer.pending = true;
        aAnswer.askedAt = performance.now();
        try {
            const stats = await fs.statfs(aPath);
            aAnswer.space = {
                total: stats.blocks * stats.bsize,
                used: (stats.blocks - stats.bfree) * stats.bsize,
                available: stats.bavail * stats.bsize,
                inodes: stats.files,
                inodesUsed: stats.files - stats.ffree
            };
        } catch {
            aAnswer.space = null;
        } finally {
            aAnswer.pending = false;
        }
    }
}
