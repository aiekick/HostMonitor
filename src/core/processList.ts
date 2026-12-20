import { ProcessInfo, ProcessUsage } from './model';

export type SortKey = 'pid' | 'user' | 'cpu' | 'memory' | 'threads' | 'state' | 'time' | 'command';

export interface ProcessEntry {
    info: ProcessInfo;
    usage: ProcessUsage;
}

export interface ListOptions {
    sort: SortKey;
    descending: boolean;
    tree: boolean;
    filter: string;
    kernelThreads: boolean;
    /** Pids whose children are folded (tree only). */
    folded: ReadonlySet<number>;
}

export interface ProcessRow {
    entry: ProcessEntry;
    depth: number;
    /** Number of descendants listed below it, or hidden when folded. */
    descendants: number;
    folded: boolean;
    /** false: kept in the tree only as the parent of a process that matches. */
    matches: boolean;
}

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

function compareText(aLeft: string, aRight: string): number {
    return aLeft < aRight ? -1 : aLeft > aRight ? 1 : 0;
}

/** Numbers read best from the largest, names from A. */
export function defaultDescending(aKey: SortKey): boolean {
    return aKey === 'cpu' || aKey === 'memory' || aKey === 'threads' || aKey === 'time';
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

/** The rows to show, in order. */
export function listProcesses(aEntries: Iterable<ProcessEntry>, aOptions: ListOptions): ProcessRow[] {
    const entries = [...aEntries].filter(aEntry => aOptions.kernelThreads || !aEntry.info.kernel);
    const direction = aOptions.descending ? -1 : 1;
    const compare = COMPARE[aOptions.sort];
    // Equal values: by pid, so the rows do not swap at each refresh
    entries.sort((aLeft, aRight) => direction * compare(aLeft, aRight) || aLeft.info.pid - aRight.info.pid);
    if (!aOptions.tree) {
        return entries
            .filter(aEntry => matchesFilter(aEntry.info, aOptions.filter))
            .map(aEntry => ({ entry: aEntry, depth: 0, descendants: 0, folded: false, matches: true }));
    }
    return buildTree(entries, aOptions);
}

function buildTree(aSorted: ProcessEntry[], aOptions: ListOptions): ProcessRow[] {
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
    const filtering = aOptions.filter.trim() !== '';
    const rows: ProcessRow[] = [];

    /** Adds the branch; returns how many processes it holds, 0 when nothing in it matches. */
    const addBranch = (aEntry: ProcessEntry, aDepth: number): number => {
        const matches = matchesFilter(aEntry.info, aOptions.filter);
        const position = rows.length;
        const row: ProcessRow = { entry: aEntry, depth: aDepth, descendants: 0, folded: false, matches: matches };
        rows.push(row);
        for (const child of children.get(aEntry.info.pid) ?? []) {
            row.descendants += addBranch(child, aDepth + 1);
        }
        if (!matches && row.descendants === 0) {
            rows.length = position;
            return 0;
        }
        // A filter looks into the folded branches too
        if (!filtering && row.descendants > 0 && aOptions.folded.has(aEntry.info.pid)) {
            row.folded = true;
            rows.length = position + 1;
        }
        return row.descendants + 1;
    };
    roots.forEach(aRoot => addBranch(aRoot, 0));
    return rows;
}
