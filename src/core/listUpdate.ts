/** What changed in a list since the last time: most rows stay the same from one second to the next. */
export interface ListUpdate<T> {
    /** The rows known so far are forgotten. */
    reset: boolean;
    changed: T[];
    gone: string[];
}

export class ListSender<T extends { key: string }> {
    private sent: Map<string, string> | null = null;

    /** The other side has nothing: the next update is whole. */
    public reset(): void {
        this.sent = null;
    }

    public update(aRows: readonly T[]): ListUpdate<T> {
        const before = this.sent;
        const now = new Map(aRows.map(aRow => [aRow.key, JSON.stringify(aRow)]));
        this.sent = now;
        return {
            reset: before === null,
            changed: aRows.filter(aRow => before?.get(aRow.key) !== now.get(aRow.key)),
            gone: before ? [...before.keys()].filter(aKey => !now.has(aKey)) : []
        };
    }
}

export function applyUpdate<T extends { key: string }>(aRows: Map<string, T>, aUpdate: ListUpdate<T>): void {
    if (aUpdate.reset) {
        aRows.clear();
    }
    aUpdate.gone.forEach(aKey => aRows.delete(aKey));
    aUpdate.changed.forEach(aRow => aRows.set(aRow.key, aRow));
}
