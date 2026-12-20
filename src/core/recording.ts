import { HistoryPoint } from './history';
import { MetricsSample, ProcessInfo, ProcessSample, ProcessUsage } from './model';

// A recording is a list of chunks of one minute at most. The first sample of a
// chunk is whole, the others only hold what changed: an idle machine costs
// little, and a chunk can be read, or deleted, without the others.

export const CHUNK_MS = 60_000;

/** id of the process description, then its values. */
type UsageRow = [id: number, cpu: number, rss: number, threads: number, state: string, cpuTime: number, cores?: [number, number][]];

interface RecordedSample {
    metrics: MetricsSample;
    /** New or changed since the sample before. */
    changed: UsageRow[];
    gone: number[];
}

/** A whole instant, as it was recorded. */
export interface Frame {
    metrics: MetricsSample;
    /** By id of description. */
    usages: ReadonlyMap<number, Omit<ProcessUsage, 'pid'>>;
}

/** What the page shows of a past instant. */
export interface Snapshot {
    metrics: MetricsSample;
    /** Every process named below. */
    infos: ProcessInfo[];
    usages: ProcessUsage[];
    /** The busy processes of the moments before, the oldest first: for the ghosts and the trends. */
    before: { time: number; usages: ProcessUsage[] }[];
    /** Samples next to this one, null at the ends of the recording. */
    previous: number | null;
    next: number | null;
}

/** What the timeline spans. */
export interface RecordingRange {
    from: number;
    to: number;
}

/** Time the curve of the timeline is drawn for: all that is recorded, in full detail while it is short. */
export function timelineDuration(aRange: RecordingRange): number {
    return Math.max(600_000, aRange.to - aRange.from);
}

/** Shorter figures, to the precision that shows. */
function round(aValue: number): number {
    return Number.isInteger(aValue) ? aValue : Math.abs(aValue) >= 1000 ? Math.round(aValue) : Math.round(aValue * 100) / 100;
}

function roundAll(_aKey: string, aValue: unknown): unknown {
    return typeof aValue === 'number' ? round(aValue) : aValue;
}

export class ChunkWriter {
    private readonly samples: string[] = [];
    private previous = new Map<number, string>();
    private first = 0;
    private last = 0;

    public get from(): number {
        return this.first;
    }

    public get to(): number {
        return this.last;
    }

    /** aIds: id of the description of each process, in the order of the samples. */
    public add(aMetrics: MetricsSample, aProcesses: readonly ProcessSample[], aIds: readonly number[]): void {
        const rows = new Map<number, string>();
        const changed: string[] = [];
        aProcesses.forEach(({ usage }, aIndex) => {
            const row: UsageRow = [aIds[aIndex], usage.cpu, usage.rss, usage.threads, usage.state, usage.cpuTime];
            if (usage.cores) {
                row.push(usage.cores);
            }
            const text = JSON.stringify(row, roundAll);
            rows.set(aIds[aIndex], text);
            if (this.previous.get(aIds[aIndex]) !== text) {
                changed.push(text);
            }
        });
        const gone = [...this.previous.keys()].filter(aId => !rows.has(aId));
        this.samples.push(
            `{"metrics":${JSON.stringify(aMetrics, roundAll)},"changed":[${changed.join(',')}],"gone":${JSON.stringify(gone)}}`);
        this.previous = rows;
        this.first ||= aMetrics.time;
        this.last = aMetrics.time;
    }

    public isFull(aTime: number): boolean {
        // Also when the clock was set back: a chunk goes forward
        return this.samples.length > 0 && (aTime - this.first >= CHUNK_MS || aTime <= this.last);
    }

    public toText(): string {
        return `[${this.samples.join(',')}]`;
    }
}

/** The instants of a chunk, in order. */
export function* readChunk(aText: string): Generator<Frame> {
    const usages = new Map<number, Omit<ProcessUsage, 'pid'>>();
    for (const sample of JSON.parse(aText) as RecordedSample[]) {
        sample.gone.forEach(aId => usages.delete(aId));
        for (const [id, cpu, rss, threads, state, cpuTime, cores] of sample.changed) {
            usages.set(id, { cpu: cpu, rss: rss, threads: threads, state: state, cpuTime: cpuTime, ...(cores ? { cores: cores } : {}) });
        }
        yield { metrics: sample.metrics, usages: new Map(usages) };
    }
}

/** Cores as one byte each: thousands of points are kept. */
export function packCores(aPoint: HistoryPoint): Uint8Array {
    return Uint8Array.from(aPoint.cores, aUsage => Math.round(Math.min(100, Math.max(0, aUsage))));
}
