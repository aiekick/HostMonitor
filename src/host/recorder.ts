import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HistoryPoint } from '../core/history';
import { RecordingRange, Snapshot } from '../core/recording';
import { HistoryStore, HistoryWriter, deleteHistory, joinPoints } from '../store/historyStore';
import { OwnerLock } from '../store/ownerLock';
import { MonitorSample } from './monitor';
import { historyMs } from './settings';

/** How often a window that only reads looks whether the one that records is gone. */
const TAKE_OVER_MS = 10_000;

/** Records the machine, when no other window does, and reads the recording. */
export class Recorder {
    private readonly file: string;
    private readonly owner: OwnerLock;
    private store: HistoryStore | null = null;
    private writer: HistoryWriter | null = null;
    private askedAt = -Infinity;

    /** aFolder: that of the extension, on the machine. A home may be shared by several machines: each has its file. */
    public constructor(aFolder: string, private readonly log: (aMessage: string) => void) {
        const machine = os.hostname().replace(/[^\w.-]/g, '_') || 'machine';
        this.file = path.join(aFolder, 'history', `${machine}.db`);
        this.owner = new OwnerLock(path.join(aFolder, 'history', `${machine}.owner`));
    }

    public get enabled(): boolean {
        return historyMs() > 0;
    }

    public add(aSample: MonitorSample): void {
        if (!this.enabled || !aSample.processes) {
            return;
        }
        const { metrics, processes } = aSample;
        this.attempt(() => {
            if (this.store && !this.store.isCurrent()) {
                // Deleted by another window: what is written there would be lost
                this.close();
                this.askedAt = -Infinity;
            }
            if (!this.writer) {
                if (performance.now() - this.askedAt < TAKE_OVER_MS) {
                    return;
                }
                this.askedAt = performance.now();
                fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
                if (!this.owner.acquire()) {
                    return;
                }
                this.writer = new HistoryWriter(this.open(), historyMs);
            }
            this.writer.add(metrics, processes);
        }, undefined);
    }

    public range(): RecordingRange | null {
        return this.read(aStore => aStore.range(), null);
    }

    /** Points of a chart that ends at a time; aRecent: those of the memory, for the end. */
    public points(aEnd: number, aDuration: number, aRecent: readonly HistoryPoint[]): HistoryPoint[] {
        const stored = this.read(aStore => aStore.points(aEnd - aDuration, aEnd), []);
        return joinPoints(stored, aRecent.filter(aPoint => aPoint.time >= aEnd - aDuration && aPoint.time <= aEnd), aDuration);
    }

    public snapshot(aTime: number): Snapshot | null {
        return this.read(aStore => aStore.snapshot(aTime), null);
    }

    /** Deletes what is recorded; the recording goes on from now, when it is enabled. */
    public clear(): void {
        this.attempt(() => {
            this.close();
            deleteHistory(this.file);
            this.askedAt = -Infinity;
        }, undefined);
    }

    /** The setting has changed: without history, nothing is left on the disk. */
    public settingsChanged(): void {
        if (!this.enabled && fs.existsSync(this.file)) {
            this.clear();
        }
    }

    public dispose(): void {
        this.attempt(() => this.writer?.flush(), undefined);
        this.close();
    }

    private open(): HistoryStore {
        return this.store ??= new HistoryStore(this.file);
    }

    private close(): void {
        this.writer = null;
        this.store?.close();
        this.store = null;
        this.owner.release();
    }

    private read<T>(aRead: (aStore: HistoryStore) => T, aNothing: T): T {
        if (!this.enabled) {
            return aNothing;
        }
        return this.attempt(() => {
            // What waits to be written is part of the past too
            this.writer?.flush();
            // Another window may have deleted the file this one holds
            if (this.store && !this.writer) {
                this.store.close();
                this.store = null;
            }
            return this.store || fs.existsSync(this.file) ? aRead(this.open()) : aNothing;
        }, aNothing);
    }

    /** The history must never stop the monitor. */
    private attempt<T>(aAction: () => T, aNothing: T): T {
        try {
            return aAction();
        } catch (aError) {
            this.log(`history: ${aError instanceof Error ? aError.message : String(aError)}`);
            return aNothing;
        }
    }
}
