export type SortValue = string | number | null;

/** Sorts rows by a value; what has none goes last, in both directions. aTie orders equal values, always the same way. */
export function sortRows<T>(aRows: T[], aValue: (aRow: T) => SortValue, aDescending: boolean, aTie: (aRow: T) => SortValue): T[] {
    const direction = aDescending ? -1 : 1;
    const compare = (aLeft: SortValue, aRight: SortValue): number => {
        if (aLeft === aRight) {
            return 0;
        }
        return typeof aLeft === 'string' && typeof aRight === 'string'
            ? aLeft.localeCompare(aRight, 'en', { numeric: true, sensitivity: 'base' })
            : (aLeft as number) - (aRight as number);
    };
    return aRows.sort((aLeft, aRight) => {
        const left = aValue(aLeft);
        const right = aValue(aRight);
        if (left === null || right === null) {
            return left === right ? compare(aTie(aLeft), aTie(aRight)) : left === null ? 1 : -1;
        }
        return direction * compare(left, right) || compare(aTie(aLeft), aTie(aRight));
    });
}

/** Every word must be in the text. "pid:123" names one process, and not a port or a size. */
export function matchesWords(aFilter: string, aText: string, aPid: number | null): boolean {
    const text = aText.toLowerCase();
    return aFilter.toLowerCase().split(/\s+/).every(aWord => {
        const pid = /^pid:(\d+)$/.exec(aWord);
        return pid ? Number(pid[1]) === aPid : text.includes(aWord);
    });
}
