import * as fs from 'fs';
import { readSmallText } from '../linux/files';
import { parseProcessStat } from '../linux/parse';

/** Start time of a process, null when it does not run. With the pid, it names it without doubt. */
function startOf(aPid: number): number | null {
    return parseProcessStat(readSmallText(`/proc/${aPid}/stat`) ?? '')?.start ?? null;
}

/** Several windows may look at the same machine: one records. The others take over when it is gone. */
export class OwnerLock {
    private owned = false;

    public constructor(private readonly file: string, private readonly pid = process.pid) {}

    public get isOwned(): boolean {
        return this.owned;
    }

    /** true when this window records, now or already. */
    public acquire(): boolean {
        if (this.owned) {
            return true;
        }
        const mine = `${this.pid} ${startOf(this.pid) ?? 0}`;
        for (let tries = 0; tries < 2; tries++) {
            try {
                fs.writeFileSync(this.file, mine, { flag: 'wx', mode: 0o600 });
                this.owned = true;
                return true;
            } catch (aError) {
                if ((aError as NodeJS.ErrnoException).code !== 'EEXIST') {
                    throw aError;
                }
            }
            const owner = readSmallText(this.file) ?? '';
            const [pid, start] = owner.split(' ').map(Number);
            if (owner === mine) {
                this.owned = true;
                return true;
            }
            if (pid > 0 && startOf(pid) === start) {
                return false;
            }
            this.removeAbandoned(owner);
        }
        return false;
    }

    /** Two windows may find it abandoned at once: the rename is won by one, who checks what it took. */
    private removeAbandoned(aOwner: string): void {
        const taken = `${this.file}.${this.pid}`;
        try {
            fs.renameSync(this.file, taken);
            if (fs.readFileSync(taken, 'utf8') !== aOwner) {
                // Already taken over: given back
                fs.linkSync(taken, this.file);
            }
        } catch {
            // The other window was faster
        }
        fs.rmSync(taken, { force: true });
    }

    public release(): void {
        if (this.owned) {
            this.owned = false;
            fs.rmSync(this.file, { force: true });
        }
    }
}
