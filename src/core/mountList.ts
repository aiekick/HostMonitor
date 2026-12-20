import { percentOf } from './history';
import { Mount } from './model';
import { SortValue, matchesWords, sortRows } from './sorting';

export const MOUNT_SORTS = ['path', 'percent', 'used', 'total', 'available', 'inodes', 'read', 'write', 'type', 'source', 'options'] as const;
export type MountSort = typeof MOUNT_SORTS[number];

export interface MountOptions {
    sort: MountSort;
    descending: boolean;
    filter: string;
    /** Also the virtual ones, and those that show a file system again. */
    all: boolean;
}

/** As df: the space kept for root is neither used nor available. */
export function usedPercent(aMount: { used: number | null; available: number | null }): number | null {
    return aMount.used === null || aMount.available === null ? null : percentOf(aMount.used, aMount.used + aMount.available);
}

export function inodesPercent(aMount: Mount): number | null {
    return aMount.inodes === null || aMount.inodesUsed === null ? null : percentOf(aMount.inodesUsed, aMount.inodes);
}

export function listMounts(aMounts: Iterable<Mount>, aOptions: MountOptions): Mount[] {
    const rows = [...aMounts].filter(aMount => (aOptions.all || !aMount.secondary)
        && matchesWords(aOptions.filter, `${aMount.path} ${aMount.source} ${aMount.fsType} ${aMount.options}`, null));
    return sortRows(rows, aMount => sortValue(aMount, aOptions.sort), aOptions.descending, aMount => `${aMount.path} ${aMount.key}`);
}

function sortValue(aMount: Mount, aSort: MountSort): SortValue {
    switch (aSort) {
        case 'percent':
            return usedPercent(aMount);
        case 'inodes':
            return inodesPercent(aMount);
        case 'type':
            return aMount.fsType;
        default:
            return aMount[aSort];
    }
}
