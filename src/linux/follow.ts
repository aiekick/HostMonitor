import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import { StringDecoder } from 'string_decoder';

/** What was already written is shown from here. */
const INITIAL_BYTES = 64 * 1024;
/** A program that writes faster than that is shown with holes rather than late. */
const MAX_BYTES_PER_TURN = 512 * 1024;
const POLL_MS = 300;

export interface FollowEvents {
    /** Output of the process, as it wrote it. */
    data(aText: string): void;
    /** Something to say about the output itself. */
    notice(aText: string): void;
}

export interface Follower {
    /** Reads what is left, then stops. */
    finish(): Promise<void>;
    /** Stops at once. */
    dispose(): void;
}

/**
 * Follows a file as it grows, like tail -F: also when it is emptied, or
 * replaced by another of the same name. The process is not involved.
 */
export class FileFollower implements Follower {
    private handle: fs.FileHandle | null = null;
    private inode = 0;
    private position = 0;
    private decoder = new StringDecoder('utf8');
    private timer: NodeJS.Timeout | undefined;
    private stopped = false;
    private turn: Promise<void>;
    private lastError = '';

    public constructor(private readonly file: string, private readonly events: FollowEvents) {
        this.turn = this.start();
    }

    public async finish(): Promise<void> {
        clearTimeout(this.timer);
        await this.turn;
        clearTimeout(this.timer);
        if (!this.stopped) {
            await this.read().catch(() => undefined);
        }
        this.dispose();
    }

    public dispose(): void {
        this.stopped = true;
        clearTimeout(this.timer);
        // After the read in progress, if any
        void this.turn.then(() => this.close());
    }

    private async close(): Promise<void> {
        const handle = this.handle;
        this.handle = null;
        await handle?.close().catch(() => undefined);
    }

    private async start(): Promise<void> {
        try {
            await this.open();
            const size = (await this.handle?.stat())?.size ?? 0;
            if (size > INITIAL_BYTES) {
                await this.skipTo(size - INITIAL_BYTES);
            }
            await this.read();
        } catch (aError) {
            this.report(aError);
        }
        this.schedule();
    }

    private schedule(): void {
        if (!this.stopped) {
            this.timer = setTimeout(() => {
                this.turn = this.poll();
            }, POLL_MS);
        }
    }

    private async poll(): Promise<void> {
        try {
            await this.read();
            // Between two files of a rotation the name is missing: the old one is kept until the new one comes
            const named = await fs.stat(this.file).catch(() => null);
            if (named && named.ino !== this.inode) {
                // Rotated: the rest of the old file was read just above
                await this.close();
                await this.open();
                this.events.notice('the file was replaced, following the new one');
                await this.read();
            }
            this.lastError = '';
        } catch (aError) {
            this.report(aError);
        }
        this.schedule();
    }

    private async open(): Promise<void> {
        this.handle = await fs.open(this.file, 'r');
        this.inode = (await this.handle.stat()).ino;
        this.position = 0;
        this.decoder = new StringDecoder('utf8');
    }

    private async read(): Promise<void> {
        if (!this.handle) {
            await this.open();
        }
        const handle = this.handle;
        if (!handle) {
            return;
        }
        const { size } = await handle.stat();
        if (size < this.position) {
            this.events.notice('the file was emptied');
            this.position = 0;
        }
        if (size - this.position > MAX_BYTES_PER_TURN) {
            const from = this.position;
            await this.skipTo(size - INITIAL_BYTES);
            this.events.notice(`too fast to show, ${Math.round((this.position - from) / 1024)} KB skipped`);
        }
        const buffer = Buffer.allocUnsafe(64 * 1024);
        // Up to the size seen above: a file that keeps growing must not hold the loop
        while (!this.stopped && this.position < size) {
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - this.position), this.position);
            if (bytesRead === 0) {
                break;
            }
            this.position += bytesRead;
            const text = this.decoder.write(buffer.subarray(0, bytesRead));
            if (text !== '' && !this.stopped) {
                this.events.data(text);
            }
        }
    }

    /** Goes to the first whole line after a position. */
    private async skipTo(aPosition: number): Promise<void> {
        const buffer = Buffer.allocUnsafe(4096);
        const { bytesRead } = await (this.handle as fs.FileHandle).read(buffer, 0, buffer.length, aPosition);
        const end = buffer.subarray(0, bytesRead).indexOf(10);
        this.position = aPosition + (end < 0 ? 0 : end + 1);
        this.decoder = new StringDecoder('utf8');
    }

    private report(aError: unknown): void {
        const message = aError instanceof Error ? aError.message : String(aError);
        if (message !== this.lastError && !this.stopped) {
            this.lastError = message;
            this.events.notice(message);
        }
    }
}

/** What a process writes to the journal, as it wrote it. -b: the same pid before the last boot was another process. */
export function journalOfProcess(aPid: number): string[] {
    return ['-b', '-o', 'cat', `_PID=${aPid}`];
}

/** The messages of a service, and those of systemd about it. */
export function journalOfService(aUnit: string, aOfUser: boolean): string[] {
    return [...(aOfUser ? ['--user'] : []), '-u', aUnit];
}

/** Follows messages of the systemd journal, with journalctl: the journal has no other reader. */
export class JournalFollower implements Follower {
    private readonly child;
    private stopped = false;

    public constructor(aSelection: readonly string[], private readonly events: FollowEvents) {
        this.child = spawn('journalctl', ['-f', '-n', '1000', ...aSelection], { stdio: ['ignore', 'pipe', 'pipe'] });
        this.child.stdout.setEncoding('utf8').on('data', (aText: string) => this.emit(() => this.events.data(aText)));
        this.child.stderr.setEncoding('utf8').on('data', (aText: string) => this.emit(() => this.events.notice(aText.trim())));
        this.child.on('error', aError => this.emit(() => this.events.notice(`journalctl: ${aError.message}`)));
    }

    public async finish(): Promise<void> {
        // The journal receives the last lines a little after the end of the process
        await new Promise(aResolve => setTimeout(aResolve, 500));
        this.dispose();
    }

    public dispose(): void {
        this.stopped = true;
        this.child.kill();
    }

    private emit(aAction: () => void): void {
        if (!this.stopped) {
            aAction();
        }
    }
}
