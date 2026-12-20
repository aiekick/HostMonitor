import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBytes, formatCpuTime, formatFrequency, formatProcessCpu, formatUptime, niceRateMax } from '../src/core/format';
import { HISTORY_MS, HistoryPoint, nearestPoint, percentOf, pushHistory } from '../src/core/history';
import { ListOptions, ProcessEntry, listProcesses } from '../src/core/processList';
import { isPageToHostMessage, toViewState } from '../src/shared/messages';

test('sizes keep three digits at most', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(999), '999 B');
    assert.equal(formatBytes(1000), '0.98 KB');
    assert.equal(formatBytes(9.999 * 1024), '10.0 KB');
    assert.equal(formatBytes(99.96 * 1024), '100 KB');
    assert.equal(formatBytes(1023 * 1024), '1.00 MB');
    assert.equal(formatBytes(16 * 1024 ** 3), '16.0 GB');
    assert.equal(formatBytes(-5), '0 B');
});

test('times and frequencies', () => {
    assert.equal(formatUptime(59), '0 min');
    assert.equal(formatUptime(3700), '1 h 1 min');
    assert.equal(formatUptime(2083515), '24 d 2 h');
    assert.equal(formatCpuTime(7.42), '0:07.42');
    assert.equal(formatCpuTime(59.999), '0:59.99');
    assert.equal(formatCpuTime(5025), '1h23:45');
    assert.equal(formatFrequency(800), '800 MHz');
    assert.equal(formatFrequency(3618), '3.6 GHz');
    assert.equal(formatProcessCpu(99.96), '100');
    assert.equal(formatProcessCpu(12.34), '12.3');
});

test('rate scale: 1, 2, 5 in the unit it is read in', () => {
    assert.equal(niceRateMax(0), 10 * 1024);
    assert.equal(niceRateMax(11 * 1024), 20 * 1024);
    assert.equal(niceRateMax(50 * 1024), 50 * 1024);
    assert.equal(niceRateMax(3 * 1024 ** 2), 5 * 1024 ** 2);
    for (const peak of [1, 5e4, 1e6, 7.7e8, 3e11]) {
        assert.ok(niceRateMax(peak) >= peak);
    }
});

function point(aTime: number): HistoryPoint {
    return { time: aTime, cpu: 1, cores: [], memory: 1, rx: 0, tx: 0, read: 0, write: 0 };
}

test('history: old points leave, a clock set back restarts it', () => {
    const history: HistoryPoint[] = [];
    pushHistory(history, point(1000));
    pushHistory(history, point(2000));
    pushHistory(history, point(1500 + HISTORY_MS));
    assert.deepEqual(history.map(aPoint => aPoint.time), [2000, 1500 + HISTORY_MS]);
    pushHistory(history, point(10));
    assert.deepEqual(history.map(aPoint => aPoint.time), [10]);
});

test('nearest point', () => {
    const history = [point(10), point(20), point(40)];
    assert.equal(nearestPoint([], 5), -1);
    assert.deepEqual([0, 14, 16, 29, 31, 99].map(aTime => nearestPoint(history, aTime)), [0, 0, 1, 1, 2, 2]);
});

test('percentages stay between 0 and 100', () => {
    assert.equal(percentOf(1, 0), 0);
    assert.equal(percentOf(5, 4), 100);
});

function entry(aPid: number, aParent: number, aName: string, aCpu = 0, aKernel = false): ProcessEntry {
    return {
        info: { pid: aPid, start: 1, ppid: aParent, user: aPid < 10 ? 'root' : 'me', name: aName, command: `/bin/${aName} --run`, kernel: aKernel },
        usage: { pid: aPid, cpu: aCpu, rss: aPid * 10, threads: 1, state: 'S', cpuTime: 0 }
    };
}

const ENTRIES = [
    entry(1, 0, 'init'), entry(2, 0, 'kthreadd', 0, true), entry(3, 2, 'kworker', 9, true),
    entry(10, 1, 'shell', 1), entry(11, 10, 'make', 5), entry(12, 10, 'editor', 7), entry(20, 1, 'cron'), entry(30, 99, 'orphan')
];
const OPTIONS: ListOptions = { sort: 'cpu', descending: true, tree: false, filter: '', kernelThreads: false, folded: new Set() };

function pids(aOptions: Partial<ListOptions>): number[] {
    return listProcesses(ENTRIES, { ...OPTIONS, ...aOptions }).map(aRow => aRow.entry.info.pid);
}

test('flat list: order, ties by pid, kernel threads, filter', () => {
    assert.deepEqual(pids({}), [12, 11, 10, 1, 20, 30]);
    assert.deepEqual(pids({ sort: 'command', descending: false }), [20, 12, 1, 11, 30, 10]);
    assert.equal(pids({ kernelThreads: true })[0], 3);
    assert.deepEqual(pids({ filter: 'ME make' }), [11]);
    assert.deepEqual(pids({ filter: 'root' }), [1]);
    assert.deepEqual(pids({ filter: 'nothing' }), []);
});

test('tree: children under their parent, sorted between them', () => {
    const rows = listProcesses(ENTRIES, { ...OPTIONS, tree: true });
    assert.deepEqual(rows.map(aRow => [aRow.entry.info.pid, aRow.depth, aRow.descendants]),
        [[1, 0, 4], [10, 1, 2], [12, 2, 0], [11, 2, 0], [20, 1, 0], [30, 0, 0]]);
});

test('tree: a folded branch keeps its count, a filter looks inside it', () => {
    const folded = new Set([10]);
    const rows = listProcesses(ENTRIES, { ...OPTIONS, tree: true, folded: folded });
    assert.deepEqual(rows.map(aRow => aRow.entry.info.pid), [1, 10, 20, 30]);
    assert.deepEqual([rows[1].folded, rows[1].descendants, rows[0].descendants], [true, 2, 4]);
    const filtered = listProcesses(ENTRIES, { ...OPTIONS, tree: true, folded: folded, filter: 'make' });
    assert.deepEqual(filtered.map(aRow => [aRow.entry.info.pid, aRow.matches]), [[1, false], [10, false], [11, true]]);
});

test('messages and kept view from another version', () => {
    assert.ok(isPageToHostMessage({ type: 'ready' }));
    assert.ok(!isPageToHostMessage({ type: 'toString' }));
    assert.ok(!isPageToHostMessage(null));
    assert.deepEqual(toViewState(undefined), { sort: 'cpu', descending: true, tree: false, kernelThreads: false });
    assert.deepEqual(toViewState({ sort: 'gone', descending: false, tree: true }), { sort: 'cpu', descending: true, tree: true, kernelThreads: false });
    assert.equal(toViewState({ sort: 'pid', descending: false }).descending, false);
});
