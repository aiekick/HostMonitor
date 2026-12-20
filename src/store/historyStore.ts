import * as fs from 'fs';
import { Database } from 'node-sqlite3-wasm';
import * as path from 'path';
import { deflateRawSync, inflateRawSync } from 'zlib';
import { HistoryPoint, bucketMs, pushHistory, toHistoryPoint } from '../core/history';
import { MetricsSample, ProcessInfo, ProcessSample, ProcessUsage } from '../core/model';
import { ChunkWriter, Frame, RecordingRange, Snapshot, packCores, readChunk } from '../core/recording';

/** Another version starts a new file: a history of some hours is not worth a migration. */
const SCHEMA_VERSION = 1;
const SCHEMA = `
    create table point (time integer primary key, cpu real, memory real, rx real, tx real, read real, write real, cores blob);
    create table chunk (first integer primary key, last integer not null, data blob not null);
    create table process (id integer primary key, info text not null, ended integer);
    create index process_ended on process (ended);
    pragma user_version = ${SCHEMA_VERSION};`;
/** SQLite holds its lock for some milliseconds. Older, it is that of a program that was killed. */
const STALE_LOCK_MS = 10_000;
const LOCK_RETRIES = 20;
const LOCK_WAIT_MS = 15;
/** What is shown before an instant: the longest life of a ghost, and the trend of the processes. */
const BEFORE_MS = 60_000;

type Row = Record<string, number | bigint | string | Uint8Array | null>;

function isLocked(aError: unknown): boolean {
    return aError instanceof Error && /locked|busy/i.test(aError.message);
}

/** Blocks this thread: only for the few milliseconds another window writes. */
function pause(aMilliseconds: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, aMilliseconds);
}

/**
 * The past of the machine, in a SQLite file. One window writes it, any can
 * read it. SQLite is a WebAssembly module: the same on every machine.
 */
export class HistoryStore {
    private database: Database;
    private readonly inode: number;

    /** aFile is readable by its user only: command lines can hold passwords. */
    public constructor(private readonly file: string) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        this.database = this.open();
        this.inode = fs.statSync(file).ino;
    }

    public close(): void {
        if (this.database.isOpen) {
            this.database.close();
        }
    }

    /** Whether the file is still the one that was opened. */
    public isCurrent(): boolean {
        try {
            return fs.statSync(this.file).ino === this.inode;
        } catch {
            return false;
        }
    }

    private open(): Database {
        const open = (): Database => {
            const database = new Database(this.file);
            fs.chmodSync(this.file, 0o600);
            try {
                this.database = database;
                const { user_version: version } = this.guard(() => database.get('pragma user_version')) as Row;
                if (version !== SCHEMA_VERSION) {
                    const tables = this.guard(() => database.get('select count(*) as count from sqlite_master')) as Row;
                    if (tables.count !== 0) {
                        throw new Error(`history of another version (${String(version)})`);
                    }
                    this.transaction(() => database.exec(SCHEMA));
                }
                // What is deleted is overwritten, not only forgotten
                database.exec('pragma secure_delete = on');
                return database;
            } catch (aError) {
                database.close();
                throw aError;
            }
        };
        try {
            return open();
        } catch (aError) {
            if (isLocked(aError)) {
                throw aError;
            }
            // Damaged, or of another version
            deleteHistory(this.file);
            return open();
        }
    }

    /** Runs a query again while another window holds the file. */
    private guard<T>(aQuery: () => T): T {
        for (let tries = 0; ; tries++) {
            try {
                return aQuery();
            } catch (aError) {
                if (!isLocked(aError) || tries >= LOCK_RETRIES) {
                    throw aError;
                }
                this.dropStaleLock();
                pause(LOCK_WAIT_MS);
            }
        }
    }

    private dropStaleLock(): void {
        const lock = `${this.file}.lock`;
        try {
            if (Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) {
                fs.rmdirSync(lock);
            }
        } catch {
            // Released meanwhile
        }
    }

    private transaction(aAction: () => void): void {
        this.guard(() => this.database.exec('begin immediate'));
        try {
            aAction();
            this.database.exec('commit');
        } catch (aError) {
            if (this.database.inTransaction) {
                this.database.exec('rollback');
            }
            throw aError;
        }
    }

    private all(aSql: string, aValues: (number | string)[] = []): Row[] {
        return this.guard(() => this.database.all(aSql, aValues)) as Row[];
    }

    /** First and last samples, null when nothing is recorded. */
    public range(): RecordingRange | null {
        const [row] = this.all('select min(time) as first, max(time) as last from point');
        return row.first === null ? null : { from: Number(row.first), to: Number(row.last) };
    }

    /** The points of a chart. */
    public points(aFrom: number, aTo: number): HistoryPoint[] {
        const bucket = bucketMs(aTo - aFrom);
        const where = `from point where time between ? and ?`;
        let rows: Row[];
        if (bucket === 0) {
            rows = this.all(`select * ${where} order by time`, [aFrom, aTo]);
        } else {
            // Over a long time SQLite does the sum. Of each interval, the busiest moment, then the highest values: in two queries,
            // because SQLite gives the row of a maximum only when it is alone
            const peaks = new Map(this.all(`select time / ${bucket} as slot, max(memory) as memory, max(rx) as rx, max(tx) as tx,
                max(read) as read, max(write) as write ${where} group by slot`, [aFrom, aTo]).map(aRow => [aRow.slot, aRow]));
            rows = this.all(`select time / ${bucket} as slot, time, max(coalesce(cpu, -1)), cpu, cores ${where} group by slot order by slot`,
                [aFrom, aTo]).flatMap(aRow => {
                const peak = peaks.get(aRow.slot);
                return peak ? [{ ...peak, ...aRow }] : [];
            });
        }
        const number = (aValue: Row[string]): number | null => aValue === null ? null : Number(aValue);
        return rows.map(aRow => ({
            time: Number(aRow.time), cpu: number(aRow.cpu), cores: aRow.cores instanceof Uint8Array ? [...aRow.cores] : [],
            memory: number(aRow.memory), rx: number(aRow.rx), tx: number(aRow.tx), read: number(aRow.read), write: number(aRow.write)
        }));
    }

    /** The recorded instant closest to a time, null when nothing is recorded. */
    public snapshot(aTime: number): Snapshot | null {
        const before = this.all('select max(time) as time from point where time <= ?', [aTime])[0].time;
        const after = this.all('select min(time) as time from point where time >= ?', [aTime])[0].time;
        if (before === null && after === null) {
            return null;
        }
        const time = Number(after === null || (before !== null && aTime - Number(before) <= Number(after) - aTime) ? before : after);
        const chunks = this.all('select data from chunk where first <= ? and last >= ? order by first', [time, time - BEFORE_MS]);
        const frames: Frame[] = [];
        for (const chunk of chunks) {
            for (const frame of readChunk(inflateRawSync(chunk.data as Uint8Array).toString('utf8'))) {
                if (frame.metrics.time >= time - BEFORE_MS && frame.metrics.time <= time) {
                    frames.push(frame);
                }
            }
        }
        const shown = frames.pop();
        if (!shown) {
            return null;
        }
        const infos = this.infos([shown, ...frames]);
        const named = (aId: number, aUsage: Omit<ProcessUsage, 'pid'>): ProcessUsage[] => {
            const info = infos.get(aId);
            return info ? [{ pid: info.pid, ...aUsage }] : [];
        };
        return {
            metrics: shown.metrics,
            infos: [...infos.values()],
            usages: [...shown.usages].flatMap(([aId, aUsage]) => named(aId, aUsage)),
            before: frames.map(aFrame => ({
                time: aFrame.metrics.time,
                usages: [...aFrame.usages].flatMap(([aId, aUsage]) => aUsage.cpu > 0 ? named(aId, aUsage) : [])
            })),
            previous: this.neighbor('select max(time) as time from point where time < ?', time),
            next: this.neighbor('select min(time) as time from point where time > ?', time)
        };
    }

    private neighbor(aSql: string, aTime: number): number | null {
        const { time } = this.all(aSql, [aTime])[0];
        return time === null ? null : Number(time);
    }

    /** The last description of a pid comes last: the one to show when several are in the minute. */
    private infos(aFrames: readonly Frame[]): Map<number, ProcessInfo> {
        const ids = new Set<number>(aFrames[0].usages.keys());
        for (const frame of aFrames.slice(1)) {
            frame.usages.forEach((aUsage, aId) => {
                if (aUsage.cpu > 0) {
                    ids.add(aId);
                }
            });
        }
        const list = [...ids].sort((aLeft, aRight) => aLeft - aRight);
        const result = new Map<number, ProcessInfo>();
        // The ids are numbers of this program: they can be written in the query
        for (let start = 0; start < list.length; start += 500) {
            for (const row of this.all(`select id, info from process where id in (${list.slice(start, start + 500).join(',')}) order by id`)) {
                result.set(Number(row.id), JSON.parse(String(row.info)) as ProcessInfo);
            }
        }
        return result;
    }

    /** After a stop without a goodbye, nobody has said when the processes ended. */
    public start(): number {
        this.transaction(() => this.database.exec(
            'update process set ended = coalesce((select max(time) from point), 0) where ended is null'));
        return Number(this.all('select coalesce(max(id), 0) as last from process')[0].last) + 1;
    }

    public write(aBatch: WriteBatch): void {
        this.transaction(() => {
            const point = this.database.prepare('insert or replace into point values (?, ?, ?, ?, ?, ?, ?, ?)');
            const process = this.database.prepare('insert or replace into process values (?, ?, null)');
            const ended = this.database.prepare('update process set ended = ? where id = ?');
            const chunk = this.database.prepare('insert or replace into chunk values (?, ?, ?)');
            try {
                aBatch.points.forEach(aPoint => point.run([
                    aPoint.time, aPoint.cpu, aPoint.memory, aPoint.rx, aPoint.tx, aPoint.read, aPoint.write, packCores(aPoint)]));
                aBatch.infos.forEach((aInfo, aId) => process.run([aId, aInfo]));
                aBatch.ended.forEach((aTime, aId) => ended.run([aTime, aId]));
                aBatch.chunks.forEach(aChunk => chunk.run([aChunk.from, aChunk.to, deflateRawSync(aChunk.toText())]));
            } finally {
                [point, process, ended, chunk].forEach(aStatement => aStatement.finalize());
            }
        });
    }

    /** Forgets what is older than a time. */
    public purge(aBefore: number): void {
        this.transaction(() => {
            this.database.run('delete from chunk where last < ?', [aBefore]);
            // A point without its chunk could be chosen, and show nothing
            this.database.run('delete from point where time < ? or time < coalesce((select min(first) from chunk), 0)', [aBefore]);
            this.database.run('delete from process where ended < ?', [aBefore]);
        });
    }
}

export interface WriteBatch {
    points: HistoryPoint[];
    /** Descriptions to add, as text, by id. */
    infos: Map<number, string>;
    /** When the processes were no longer there, by id. */
    ended: Map<number, number>;
    /** The chunk in progress is written again each time, longer. */
    chunks: ChunkWriter[];
}

/** Deletes a recording and all that goes with it. */
export function deleteHistory(aFile: string): void {
    for (const name of [aFile, `${aFile}-journal`, `${aFile}.lock`]) {
        fs.rmSync(name, { recursive: true, force: true });
    }
}

const FLUSH_MS = 10_000;
const PURGE_MS = 60_000;
/** Without a disk to write to, minutes are kept in memory, not hours. */
const MAXIMUM_WAITING_CHUNKS = 10;

/** Gathers the samples and writes them now and then. */
export class HistoryWriter {
    private nextId: number;
    private readonly ids = new Map<number, { id: number; text: string }>();
    private chunk = new ChunkWriter();
    private waiting: WriteBatch = { points: [], infos: new Map(), ended: new Map(), chunks: [] };
    private flushedAt = -Infinity;
    private purgedAt = -Infinity;

    /** aKeepMs is asked each time: it is a setting. */
    public constructor(private readonly store: HistoryStore, private readonly keepMs: () => number) {
        this.nextId = store.start();
    }

    public add(aMetrics: MetricsSample, aProcesses: readonly ProcessSample[]): void {
        const { time } = aMetrics;
        if (this.chunk.isFull(time)) {
            this.waiting.chunks.push(this.chunk);
            this.chunk = new ChunkWriter();
        }
        const running = new Set<number>();
        const ids = aProcesses.map(({ info }) => {
            running.add(info.pid);
            const text = JSON.stringify(info);
            const known = this.ids.get(info.pid);
            if (known?.text === text) {
                return known.id;
            }
            if (known) {
                this.waiting.ended.set(known.id, time);
            }
            const id = this.nextId++;
            this.ids.set(info.pid, { id: id, text: text });
            this.waiting.infos.set(id, text);
            return id;
        });
        for (const [pid, { id }] of this.ids) {
            if (!running.has(pid)) {
                this.ids.delete(pid);
                this.waiting.ended.set(id, time);
            }
        }
        this.chunk.add(aMetrics, aProcesses, ids);
        this.waiting.points.push(toHistoryPoint(aMetrics));
        if (performance.now() - this.flushedAt >= FLUSH_MS) {
            this.flush();
        }
    }

    /** Throws when the file cannot be written; what waits is kept for the next time. */
    public flush(): void {
        this.flushedAt = performance.now();
        if (this.waiting.points.length === 0) {
            return;
        }
        if (this.waiting.chunks.length > MAXIMUM_WAITING_CHUNKS) {
            this.waiting.chunks.splice(0, this.waiting.chunks.length - MAXIMUM_WAITING_CHUNKS);
            const oldest = this.waiting.chunks[0].from;
            this.waiting.points = this.waiting.points.filter(aPoint => aPoint.time >= oldest);
        }
        this.store.write({ ...this.waiting, chunks: [...this.waiting.chunks, this.chunk] });
        this.waiting = { points: [], infos: new Map(), ended: new Map(), chunks: [] };
        if (performance.now() - this.purgedAt >= PURGE_MS) {
            this.purgedAt = performance.now();
            this.store.purge(this.chunk.to - this.keepMs());
        }
    }
}

/** The points of a chart from the file, then those of the memory that are not in it yet. */
export function joinPoints(aStored: readonly HistoryPoint[], aRecent: readonly HistoryPoint[], aDuration: number): HistoryPoint[] {
    const result: HistoryPoint[] = [];
    const last = aStored[aStored.length - 1]?.time ?? -Infinity;
    for (const point of [...aStored, ...aRecent.filter(aPoint => aPoint.time > last)]) {
        pushHistory(result, point, aDuration);
    }
    return result;
}
