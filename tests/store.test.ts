import * as assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { HistoryPoint } from '../src/core/history';
import { MetricsSample, ProcessSample } from '../src/core/model';
import { HistoryStore, HistoryWriter, deleteHistory, joinPoints } from '../src/store/historyStore';
import { OwnerLock } from '../src/store/ownerLock';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hmon-store-'));
after(() => fs.rmSync(folder, { recursive: true, force: true }));
let files = 0;
const newFile = (): string => path.join(folder, `private-${++files}`, 'history.db');

function metrics(aTime: number, aCpu = 10): MetricsSample {
    return {
        time: aTime, uptime: 1,
        cpu: {
            usage: aCpu, user: 1.23456, system: 0, iowait: 0, steal: 0, mhz: null, temperature: null, load: [1, 2, 3],
            cores: [{ id: 0, usage: aCpu, mhz: null, temperature: null }, { id: 2, usage: 3.4, mhz: null, temperature: null }]
        },
        memory: null, network: null, disk: null
    };
}

function process_(aPid: number, aCpu: number, aName = `job${aPid}`, aStart = 1): ProcessSample {
    return {
        info: { pid: aPid, start: aStart, ppid: 1, user: 'me', name: aName, command: `/bin/${aName} é`, kernel: false },
        usage: { pid: aPid, cpu: aCpu, rss: aPid * 1000, threads: 1, state: 'S', cpuTime: 1, ...(aCpu > 0 ? { cores: [[0, aCpu]] } : {}) }
    };
}

const HOUR = 3_600_000;

/** One sample per second from 1 s: job1 idle, job2 from 20 s to 79 s, job3 busy at 100 s only. */
function record(aStore: HistoryStore, aSeconds: number, aKeepMs = HOUR): HistoryWriter {
    const writer = new HistoryWriter(aStore, () => aKeepMs);
    for (let second = 1; second <= aSeconds; second++) {
        writer.add(metrics(second * 1000, second === 100 ? 90 : 10), [
            process_(1, 0),
            ...(second >= 20 && second < 80 ? [process_(2, 5)] : []),
            ...(second === 100 ? [process_(3, 50)] : [])
        ]);
    }
    writer.flush();
    return writer;
}

test('a recorded instant comes back whole', () => {
    const store = new HistoryStore(newFile());
    assert.equal(store.range(), null);
    assert.equal(store.snapshot(5), null);
    record(store, 130);
    assert.deepEqual(store.range(), { from: 1000, to: 130_000 });

    const at = store.snapshot(100_200);
    assert.ok(at);
    assert.equal(at.metrics.time, 100_000);
    assert.equal(at.metrics.cpu?.usage, 90);
    assert.equal(at.metrics.cpu?.user, 1.23);
    assert.deepEqual([at.previous, at.next], [99_000, 101_000]);
    assert.deepEqual(at.usages.map(aUsage => [aUsage.pid, aUsage.cpu]), [[1, 0], [3, 50]]);
    assert.deepEqual(at.usages[1].cores, [[0, 50]]);
    assert.equal(at.infos.find(aInfo => aInfo.pid === 3)?.command, '/bin/job3 é');
    // The minute before, through two chunks: job2 was busy until 79 s
    assert.equal(at.before.length, 60);
    assert.deepEqual([at.before[0].time, at.before[59].time], [40_000, 99_000]);
    assert.deepEqual(at.before.map(aFrame => aFrame.usages.length), [...Array<number>(40).fill(1), ...Array<number>(20).fill(0)]);
    assert.ok(at.infos.some(aInfo => aInfo.pid === 2));

    // The ends, and beyond
    assert.deepEqual([store.snapshot(-5)?.metrics.time, store.snapshot(-5)?.previous], [1000, null]);
    assert.deepEqual([store.snapshot(9e9)?.metrics.time, store.snapshot(9e9)?.next], [130_000, null]);
    store.close();
});

test('a pid used again, a command that changes', () => {
    const store = new HistoryStore(newFile());
    const writer = new HistoryWriter(store, () => HOUR);
    writer.add(metrics(1000), [process_(7, 1, 'old')]);
    writer.add(metrics(2000), [process_(7, 1, 'renamed')]);
    writer.add(metrics(3000), [process_(7, 1, 'other', 99)]);
    writer.flush();
    const name = (aTime: number): string | undefined => {
        const at = store.snapshot(aTime);
        // The last description of the pid is the one of that instant
        return at?.infos.filter(aInfo => aInfo.pid === 7).pop()?.name;
    };
    assert.deepEqual([name(1000), name(2000), name(3000)], ['old', 'renamed', 'other']);
    store.close();
});

test('old samples go, with the processes only they knew', () => {
    const file = newFile();
    const store = new HistoryStore(file);
    const writer = record(store, 300, 150_000);
    store.purge(writer ? 300_000 - 150_000 : 0);
    const range = store.range();
    assert.ok(range && range.from > 80_000 && range.from <= 150_000, JSON.stringify(range));
    // Whatever is left can be shown
    assert.equal(store.snapshot(range.from)?.metrics.time, range.from);
    store.purge(300_000);
    assert.ok(!fs.readFileSync(file).includes('job3'), 'the deleted command lines are erased from the file');
    assert.ok(fs.readFileSync(file).includes('job1'));
    store.close();
});

test('points of a chart: all of them, or the peaks of a long time', () => {
    const store = new HistoryStore(newFile());
    record(store, 130);
    const points = store.points(50_000, 120_000);
    assert.equal(points.length, 71);
    assert.deepEqual(points[50], { time: 100_000, cpu: 90, cores: [90, 3], memory: null, rx: null, tx: null, read: null, write: null });
    const long = store.points(0, 24 * HOUR);
    assert.equal(long.length, 1);
    assert.deepEqual([long[0].time, long[0].cpu], [100_000, 90]);
    const recent: HistoryPoint[] = [129_000, 130_000, 131_000].map(aTime => ({ ...points[0], time: aTime }));
    assert.deepEqual(joinPoints(store.points(128_000, 130_000), recent, 600_000).map(aPoint => aPoint.time), [128_000, 129_000, 130_000, 131_000]);
    store.close();
});

test('the file is private, and survives its window', () => {
    const file = newFile();
    const first = new HistoryStore(file);
    record(first, 10);
    first.close();
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
    const second = new HistoryStore(file);
    const writer = new HistoryWriter(second, () => HOUR);
    writer.add(metrics(11_000), [process_(1, 0, 'again')]);
    writer.flush();
    assert.equal(second.snapshot(5000)?.infos[0].name, 'job1');
    assert.equal(second.snapshot(11_000)?.infos.pop()?.name, 'again');
    second.close();
    deleteHistory(file);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test('a damaged file, or one of another version, starts again', () => {
    const file = newFile();
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'this is not a database, but it is long enough to be read as one'.repeat(40));
    const store = new HistoryStore(file);
    record(store, 5);
    assert.deepEqual(store.range(), { from: 1000, to: 5000 });
    store.close();
});

test('a window killed while it writes does not lock the others out', { skip: process.platform !== 'linux' }, () => {
    const file = newFile();
    const store = new HistoryStore(file);
    record(store, 5);
    const script = `const { Database } = require('node-sqlite3-wasm'); const d = new Database(${JSON.stringify(file)});
        d.exec('begin immediate'); d.exec('delete from point'); process.kill(process.pid, 'SIGKILL');`;
    spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..', '..') });
    assert.ok(fs.existsSync(`${file}.lock`));
    // Fresh, the lock may be that of a window at work
    assert.throws(() => store.range(), /locked/);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    assert.deepEqual(store.range(), { from: 1000, to: 5000 });
    store.close();
});

test('one window records, another takes over', { skip: process.platform !== 'linux' }, async () => {
    const file = path.join(folder, 'owner');
    const child = spawn('sleep', ['30']);
    const other = new OwnerLock(file, child.pid);
    const mine = new OwnerLock(file);
    assert.equal(other.acquire(), true);
    assert.equal(mine.acquire(), false);
    const ended = new Promise(aResolve => child.on('exit', aResolve));
    child.kill('SIGKILL');
    await ended;
    assert.equal(mine.acquire(), true);
    assert.equal(mine.acquire(), true);
    mine.release();
    assert.ok(!fs.existsSync(file));
});
