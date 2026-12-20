import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoreGhosts } from '../src/core/coreGhosts';
import { formatBytes, formatCpuTime, formatFrequency, formatProcessCpu, formatUptime, niceRateMax } from '../src/core/format';
import { HistoryPoint, bucketMs, nearestPoint, percentOf, pushHistory } from '../src/core/history';
import { GroupRow, ListOptions, ListRow, ProcessEntry, ProcessRow, commandArguments, listProcesses } from '../src/core/processList';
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
    const push = (aTime: number): void => pushHistory(history, point(aTime), 600_000);
    push(1000);
    push(2000);
    push(616_500);
    assert.deepEqual(history.map(aPoint => aPoint.time), [2000, 616_500]);
    push(10);
    assert.deepEqual(history.map(aPoint => aPoint.time), [10]);
});

test('a long history keeps the peaks in few points', () => {
    const history: HistoryPoint[] = [];
    const day = 86_400_000;
    assert.equal(bucketMs(600_000), 0);
    for (let time = 0; time < day; time += 5000) {
        pushHistory(history, { ...point(time), cpu: time === 7_205_000 ? 99 : 1, rx: time === 7_210_000 ? 77 : 0 }, day);
    }
    assert.ok(history.length <= 601, String(history.length));
    const peak = history.filter(aPoint => aPoint.cpu === 99);
    // Its time leads to the moment of the peak
    assert.deepEqual(peak.map(aPoint => [aPoint.time, aPoint.rx]), [[7_205_000, 77]]);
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
const OPTIONS: ListOptions = { sort: 'cpu', descending: true, group: 'none', tree: false, filter: '', kernelThreads: false, folded: new Set() };

const isProcess = (aRow: ListRow): aRow is ProcessRow => aRow.kind === 'process';
const isGroup = (aRow: ListRow): aRow is GroupRow => aRow.kind === 'group';

function tree(aOptions: Partial<ListOptions>): ProcessRow[] {
    return listProcesses(ENTRIES, { ...OPTIONS, tree: true, ...aOptions }).filter(isProcess);
}

function pids(aOptions: Partial<ListOptions>): number[] {
    return listProcesses(ENTRIES, { ...OPTIONS, ...aOptions }).filter(isProcess).map(aRow => aRow.entry.info.pid);
}

/** The list as text: groups by their title, processes by their pid, indented. */
function outline(aRows: ListRow[]): string[] {
    return aRows.map(aRow => isGroup(aRow) ? `${aRow.title} ${aRow.count}` : `${'  '.repeat(aRow.depth)}${aRow.entry.info.pid}`);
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
    const rows = tree({});
    assert.deepEqual(rows.map(aRow => [aRow.entry.info.pid, aRow.depth, aRow.descendants]),
        [[1, 0, 4], [10, 1, 2], [12, 2, 0], [11, 2, 0], [20, 1, 0], [30, 0, 0]]);
});

test('tree: a folded branch keeps its count, a filter looks inside it', () => {
    const folded = new Set(['p10']);
    const rows = tree({ folded: folded });
    assert.deepEqual(rows.map(aRow => aRow.entry.info.pid), [1, 10, 20, 30]);
    assert.deepEqual([rows[1].folded, rows[1].descendants, rows[0].descendants], [true, 2, 4]);
    const filtered = tree({ folded: folded, filter: 'make' });
    assert.deepEqual(filtered.map(aRow => [aRow.entry.info.pid, aRow.matches]), [[1, false], [10, false], [11, true]]);
});

test('by user: totals, order, folding, filter', () => {
    const byUser = (aOptions: Partial<ListOptions>): ListRow[] => listProcesses(ENTRIES, { ...OPTIONS, group: 'user', ...aOptions });
    const rows = byUser({});
    assert.deepEqual(outline(rows), ['me 5', '  12', '  11', '  10', '  20', '  30', 'root 1', '  1']);
    const [me] = rows.filter(isGroup);
    assert.deepEqual([me.cpu, me.memory, me.folded], [13, 830, false]);
    // By name the users go from A, by pid too
    assert.deepEqual(outline(byUser({ sort: 'user', descending: true })).filter(aLine => !aLine.startsWith(' ')), ['root 1', 'me 5']);
    assert.deepEqual(outline(byUser({ folded: new Set(['u:me/']) })), ['me 5', 'root 1', '  1']);
    assert.deepEqual(outline(byUser({ folded: new Set(['u:me/']), filter: 'make' })), ['me 1', '  11']);
});

test('by user, as trees: a parent of another user does not hide its children', () => {
    const rows = listProcesses(ENTRIES, { ...OPTIONS, group: 'user', tree: true });
    assert.deepEqual(outline(rows), ['me 5', '  10', '    12', '    11', '  20', '  30', 'root 1', '  1']);
});

test('by core: fixed order, share of the core, one process on several', () => {
    const cores = [2, 3, 6].map(aId => ({ id: aId, usage: aId * 10, mhz: null, temperature: null }));
    const onCores = (aPid: number, aShares: [number, number][]): ProcessEntry => {
        const base = entry(aPid, 0, `job${aPid}`, 150);
        return { info: base.info, usage: { ...base.usage, cores: aShares } };
    };
    const entries = [onCores(40, [[3, 20], [2, 99]]), onCores(41, [[3, 60], [6, 0.1]]), entry(42, 0, 'idle')];
    const options: ListOptions = { ...OPTIONS, group: 'core', tree: true };
    const ghosts = new CoreGhosts();
    ghosts.update(entries, 1000, 0, null);
    const rows = listProcesses(entries, options, cores, ghosts.list());
    assert.deepEqual(outline(rows), ['Core 2 1', '  40', 'Core 3 2', '  41', '  40', 'Core 6 0']);
    assert.deepEqual(rows.filter(isProcess).map(aRow => aRow.cpu), [99, 60, 20]);
    assert.deepEqual(rows.filter(isGroup).map(aRow => [aRow.cpu, aRow.memory]), [[20, null], [30, null], [60, null]]);
    assert.equal(new Set(rows.map(aRow => aRow.key)).size, rows.length);
    assert.deepEqual(outline(listProcesses(entries, { ...options, filter: 'job41' }, cores, ghosts.list())), ['Core 3 1', '  41']);
});

test('by core: what stopped running leaves a ghost', () => {
    const cores = [{ id: 0, usage: 10, mhz: null, temperature: null }];
    const on = (aPid: number, aShare: number): ProcessEntry => {
        const base = entry(aPid, 0, `job${aPid}`, aShare);
        return { info: base.info, usage: { ...base.usage, cores: [[0, aShare]] } };
    };
    const ghosts = new CoreGhosts();
    const options: ListOptions = { ...OPTIONS, group: 'core' };
    const show = (): string[] => listProcesses([], options, cores, ghosts.list())
        .map(aRow => isGroup(aRow) ? `${aRow.count}+${aRow.past}` : `${aRow.entry.info.pid} ${aRow.cpu} ${aRow.age}`);

    ghosts.update([on(40, 50), on(41, 20)], 1000, 5000, null);
    assert.deepEqual(show(), ['2+0', '40 50 0', '41 20 0']);
    // 40 stops: it keeps its place and its last value
    ghosts.update([on(41, 30)], 3000, 5000, null);
    assert.deepEqual(show(), ['1+1', '40 50 2000', '41 30 0']);
    // Back, then gone for too long
    ghosts.update([on(40, 10), on(41, 30)], 4000, 5000, null);
    assert.deepEqual(show(), ['2+0', '41 30 0', '40 10 0']);
    ghosts.update([], 9000, 5000, null);
    assert.equal(ghosts.pastCount, 2);
    ghosts.update([], 9001, 5000, 'c:0/p41');
    assert.deepEqual(show(), ['0+1', '41 30 5001'], 'the selected row stays');
    ghosts.update([on(42, 5)], 99_000, Infinity, null);
    assert.equal(ghosts.pastCount, 1, 'until cleared');
    ghosts.clear();
    assert.deepEqual(show(), ['1+0', '42 5 0']);
    // Off: only what runs
    ghosts.update([], 100_000, 0, null);
    assert.deepEqual(show(), ['0+0']);
});

test('ghosts kept until cleared stay bounded', () => {
    const ghosts = new CoreGhosts();
    for (let time = 1; time <= 30; time++) {
        ghosts.update(Array.from({ length: 100 }, (_aValue, aIndex) => {
            const base = entry(time * 1000 + aIndex, 0, 'job', 5);
            return { info: base.info, usage: { ...base.usage, cores: [[0, 5]] } } as ProcessEntry;
        }), time, Infinity, null);
    }
    assert.equal(ghosts.list().length, 2000);
    assert.equal(ghosts.list()[0].seenAt, 11);
});

test('the arguments, without the program the name already says', () => {
    const info = (aName: string, aCommand: string): string => commandArguments({ ...entry(1, 0, aName).info, command: aCommand });
    assert.equal(info('cron', '/usr/sbin/cron -f'), '-f');
    assert.equal(info('cron', 'cron'), '');
    assert.equal(info('nginx', 'nginx: master process'), 'nginx: master process');
    assert.equal(info('kworker', ''), '');
});

test('messages and kept view from another version', () => {
    assert.ok(isPageToHostMessage({ type: 'ready' }));
    assert.ok(!isPageToHostMessage({ type: 'toString' }));
    assert.ok(!isPageToHostMessage(null));
    const standard = toViewState(undefined);
    assert.deepEqual([standard.tab, standard.sort, standard.descending, standard.group, standard.columns, standard.openTile, standard.ghosts],
        ['processes', 'cpu', true, 'none', ['pid', 'user'], null, 15]);
    // As 0.0.2 kept it
    assert.deepEqual(toViewState({ sort: 'memory', descending: false, tree: true, kernelThreads: false }),
        { ...standard, sort: 'memory', descending: false, tree: true });
    assert.deepEqual(toViewState({ sort: 'gone', group: 'gone', openTile: 'gone', ghosts: 7, columns: ['gone', 'time', 'pid'] }),
        { ...standard, columns: ['pid', 'time'] });
    // Sorted by a column that is no longer shown
    assert.deepEqual(toViewState({ sort: 'pid', descending: false, columns: [] }), { ...standard, columns: [] });
});
