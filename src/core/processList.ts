import { CoreGhost, coreRowKey } from './coreGhosts';
import { CoreSample, ProcessInfo, ProcessUsage } from './model';

export type SortKey = 'pid' | 'user' | 'cpu' | 'memory' | 'threads' | 'state' | 'time' | 'command';
export type GroupKey = 'none' | 'user' | 'core';

export interface ProcessEntry {
    info: ProcessInfo;
    usage: ProcessUsage;
}

export interface ListOptions {
    sort: SortKey;
    descending: boolean;
    group: GroupKey;
    /** Children under their parent. Not by core: a parent rarely runs on the core of its children. */
    tree: boolean;
    filter: string;
    kernelThreads: boolean;
    /** Keys of the rows whose content is folded. */
    folded: ReadonlySet<string>;
}

/** Head of the processes of a user, or of a core. */
export interface GroupRow {
    kind: 'group';
    key: string;
    title: string;
    count: number;
    /** By core: how many no longer run there, and are still shown. */
    past: number;
    cpu: number;
    /** null for a core: the memory of a process belongs to no core. */
    memory: number | null;
    folded: boolean;
}

export interface ProcessRow {
    kind: 'process';
    /** Unique in the list; the same process may be under several cores. */
    key: string;
    entry: ProcessEntry;
    /** CPU to show in this row: that of the process, or its share of the core it is under. */
    cpu: number;
    depth: number;
    /** Number of descendants listed below it, or hidden when folded. */
    descendants: number;
    folded: boolean;
    /** false: kept in the tree only as the parent of a process that matches. */
    matches: boolean;
    /** By core: ms since it last ran there, 0 while it runs. */
    age: number;
}

export type ListRow = GroupRow | ProcessRow;

type Compare = (aLeft: ProcessEntry, aRight: ProcessEntry) => number;

const COMPARE: Record<SortKey, Compare> = {
    pid: (aLeft, aRight) => aLeft.info.pid - aRight.info.pid,
    user: (aLeft, aRight) => compareText(aLeft.info.user, aRight.info.user),
    cpu: (aLeft, aRight) => aLeft.usage.cpu - aRight.usage.cpu,
    memory: (aLeft, aRight) => aLeft.usage.rss - aRight.usage.rss,
    threads: (aLeft, aRight) => aLeft.usage.threads - aRight.usage.threads,
    state: (aLeft, aRight) => compareText(aLeft.usage.state, aRight.usage.state),
    time: (aLeft, aRight) => aLeft.usage.cpuTime - aRight.usage.cpuTime,
    command: (aLeft, aRight) => compareText(aLeft.info.name.toLowerCase(), aRight.info.name.toLowerCase())
};

/** Columns that add up, and so can order the groups. */
const GROUP_VALUE: Partial<Record<SortKey, (aEntry: ProcessEntry) => number>> = {
    cpu: aEntry => aEntry.usage.cpu,
    memory: aEntry => aEntry.usage.rss,
    threads: aEntry => aEntry.usage.threads,
    time: aEntry => aEntry.usage.cpuTime
};

function compareText(aLeft: string, aRight: string): number {
    return aLeft < aRight ? -1 : aLeft > aRight ? 1 : 0;
}

function sum(aEntries: readonly ProcessEntry[], aValue: (aEntry: ProcessEntry) => number): number {
    return aEntries.reduce((aTotal, aEntry) => aTotal + aValue(aEntry), 0);
}

/** Numbers read best from the largest, names from A. */
export function defaultDescending(aKey: SortKey): boolean {
    return GROUP_VALUE[aKey] !== undefined;
}

/** The command line without the program, when the name already says it. */
export function commandArguments(aInfo: ProcessInfo): string {
    const end = aInfo.command.indexOf(' ');
    const program = end < 0 ? aInfo.command : aInfo.command.slice(0, end);
    if (program.slice(program.lastIndexOf('/') + 1) !== aInfo.name) {
        return aInfo.command;
    }
    return end < 0 ? '' : aInfo.command.slice(end + 1);
}

/** Every word of the filter must be in the pid, the user, the name or the command line. */
export function matchesFilter(aInfo: ProcessInfo, aFilter: string): boolean {
    const words = aFilter.toLowerCase().split(/\s+/).filter(aWord => aWord !== '');
    if (words.length === 0) {
        return true;
    }
    const text = `${aInfo.pid} ${aInfo.user} ${aInfo.name} ${aInfo.command}`.toLowerCase();
    return words.every(aWord => text.includes(aWord));
}

function sortEntries(aEntries: ProcessEntry[], aOptions: ListOptions): ProcessEntry[] {
    const direction = aOptions.descending ? -1 : 1;
    const compare = COMPARE[aOptions.sort];
    // Equal values: by pid, so the rows do not swap at each refresh
    return aEntries.sort((aLeft, aRight) => direction * compare(aLeft, aRight) || aLeft.info.pid - aRight.info.pid);
}

/** The rows to show, in order. To group by core: the cores of the machine, and what runs or has just run on them. */
export function listProcesses(
    aEntries: Iterable<ProcessEntry>, aOptions: ListOptions, aCores: readonly CoreSample[] = [], aGhosts: readonly CoreGhost[] = []
): ListRow[] {
    const entries = [...aEntries].filter(aEntry => aOptions.kernelThreads || !aEntry.info.kernel);
    switch (aOptions.group) {
        case 'none':
            return listEntries(sortEntries(entries, aOptions), aOptions, '', 0);
        case 'user':
            return groupByUser(sortEntries(entries, aOptions), aOptions);
        case 'core':
            return groupByCore(aOptions, aCores, aGhosts);
    }
}

/** aPrefix: makes the keys of a group its own. */
function listEntries(aSorted: readonly ProcessEntry[], aOptions: ListOptions, aPrefix: string, aDepth: number): ProcessRow[] {
    if (aOptions.tree) {
        return buildTree(aSorted, aOptions, aPrefix, aDepth);
    }
    return aSorted
        .filter(aEntry => matchesFilter(aEntry.info, aOptions.filter))
        .map(aEntry => processRow(aEntry, aPrefix, aDepth));
}

function processRow(aEntry: ProcessEntry, aPrefix: string, aDepth: number): ProcessRow {
    return {
        kind: 'process', key: `${aPrefix}p${aEntry.info.pid}`, entry: aEntry, cpu: aEntry.usage.cpu,
        depth: aDepth, descendants: 0, folded: false, matches: true, age: 0
    };
}

function isFiltering(aOptions: ListOptions): boolean {
    return aOptions.filter.trim() !== '';
}

function groupByUser(aSorted: readonly ProcessEntry[], aOptions: ListOptions): ListRow[] {
    const users = new Map<string, ProcessEntry[]>();
    for (const entry of aSorted) {
        const members = users.get(entry.info.user);
        if (members) {
            members.push(entry);
        } else {
            users.set(entry.info.user, [entry]);
        }
    }
    const groups = [...users].map(([aUser, aMembers]) => {
        const matching = aMembers.filter(aEntry => matchesFilter(aEntry.info, aOptions.filter));
        const value = GROUP_VALUE[aOptions.sort];
        return { user: aUser, members: aMembers, matching: matching, value: value ? sum(matching, value) : 0 };
    }).filter(aGroup => aGroup.matching.length > 0);
    const direction = aOptions.descending ? -1 : 1;
    const titleDirection = aOptions.sort === 'user' ? direction : 1;
    groups.sort((aLeft, aRight) => direction * (aLeft.value - aRight.value) || titleDirection * compareText(aLeft.user, aRight.user));

    return groups.flatMap(aGroup => {
        const key = `u:${aGroup.user}/`;
        const folded = !isFiltering(aOptions) && aOptions.folded.has(key);
        const head: GroupRow = {
            kind: 'group',
            key: key,
            title: aGroup.user || 'unknown',
            count: aGroup.matching.length,
            past: 0,
            cpu: sum(aGroup.matching, aEntry => aEntry.usage.cpu),
            memory: sum(aGroup.matching, aEntry => aEntry.usage.rss),
            folded: folded
        };
        return folded ? [head] : [head, ...listEntries(aGroup.members, aOptions, key, 1)];
    });
}

/** Cores keep their order: they are places, and a place that moves cannot be followed. */
function groupByCore(aOptions: ListOptions, aCores: readonly CoreSample[], aGhosts: readonly CoreGhost[]): ListRow[] {
    const shown = aGhosts.filter(({ entry }) =>
        (aOptions.kernelThreads || !entry.info.kernel) && matchesFilter(entry.info, aOptions.filter));
    return aCores.flatMap(aCore => {
        const key = `c:${aCore.id}/`;
        const ghosts = shown.filter(aGhost => aGhost.core === aCore.id);
        if (isFiltering(aOptions) && ghosts.length === 0) {
            return [];
        }
        const folded = !isFiltering(aOptions) && aOptions.folded.has(key);
        const past = ghosts.filter(aGhost => aGhost.age > 0).length;
        const head: GroupRow = {
            kind: 'group', key: key, title: `Core ${aCore.id}`, count: ghosts.length - past, past: past,
            cpu: aCore.usage, memory: null, folded: folded
        };
        if (folded) {
            return [head];
        }
        // A ghost keeps its last value, hence its place among the others
        const ages = new Map(ghosts.map(aGhost => [aGhost.entry, aGhost.age]));
        return [head, ...sortEntries(ghosts.map(aGhost => aGhost.entry), aOptions).map(aEntry => ({
            ...processRow(aEntry, key, 1), key: coreRowKey(aCore.id, aEntry.info.pid), age: ages.get(aEntry) ?? 0
        }))];
    });
}

function buildTree(aSorted: readonly ProcessEntry[], aOptions: ListOptions, aPrefix: string, aDepth: number): ProcessRow[] {
    const pids = new Set(aSorted.map(aEntry => aEntry.info.pid));
    const children = new Map<number, ProcessEntry[]>();
    const roots: ProcessEntry[] = [];
    for (const entry of aSorted) {
        const parent = entry.info.ppid;
        if (!pids.has(parent) || parent === entry.info.pid) {
            roots.push(entry);
        } else {
            const siblings = children.get(parent);
            if (siblings) {
                siblings.push(entry);
            } else {
                children.set(parent, [entry]);
            }
        }
    }
    const rows: ProcessRow[] = [];

    /** Adds the branch; returns how many processes it holds, 0 when nothing in it matches. */
    const addBranch = (aEntry: ProcessEntry, aLevel: number): number => {
        const position = rows.length;
        const row = processRow(aEntry, aPrefix, aLevel);
        row.matches = matchesFilter(aEntry.info, aOptions.filter);
        rows.push(row);
        for (const child of children.get(aEntry.info.pid) ?? []) {
            row.descendants += addBranch(child, aLevel + 1);
        }
        if (!row.matches && row.descendants === 0) {
            rows.length = position;
            return 0;
        }
        // A filter looks into the folded branches too
        if (!isFiltering(aOptions) && row.descendants > 0 && aOptions.folded.has(row.key)) {
            row.folded = true;
            rows.length = position + 1;
        }
        return row.descendants + 1;
    };
    roots.forEach(aRoot => addBranch(aRoot, aDepth));
    return rows;
}
