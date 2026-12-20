import { MetricsSample } from './model';

/** One position of the charts. null: not measured then, the line is cut. */
export interface HistoryPoint {
    time: number;
    cpu: number | null;
    cores: number[];
    memory: number | null;
    rx: number | null;
    tx: number | null;
    read: number | null;
    write: number | null;
}

/** The longest chart duration, plus a margin for the point that leaves the chart. */
export const HISTORY_MS = 600_000 + 15_000;

export function percentOf(aPart: number, aTotal: number): number {
    return aTotal > 0 ? Math.min(100, Math.max(0, aPart * 100 / aTotal)) : 0;
}

export function toHistoryPoint(aSample: MetricsSample): HistoryPoint {
    return {
        time: aSample.time,
        cpu: aSample.cpu?.usage ?? null,
        cores: aSample.cpu?.cores.map(aCore => aCore.usage) ?? [],
        memory: aSample.memory ? percentOf(aSample.memory.used, aSample.memory.total) : null,
        rx: aSample.network?.rx ?? null,
        tx: aSample.network?.tx ?? null,
        read: aSample.disk?.read ?? null,
        write: aSample.disk?.write ?? null
    };
}

/** Adds a point and drops those that left the longest chart. A clock set back restarts the history. */
export function pushHistory(aHistory: HistoryPoint[], aPoint: HistoryPoint): void {
    const last = aHistory[aHistory.length - 1];
    if (last && aPoint.time <= last.time) {
        aHistory.length = 0;
    }
    aHistory.push(aPoint);
    const oldest = aPoint.time - HISTORY_MS;
    let expired = 0;
    while (aHistory[expired].time < oldest) {
        expired++;
    }
    if (expired > 0) {
        aHistory.splice(0, expired);
    }
}

/** Index of the point closest to a time, -1 without points. */
export function nearestPoint(aHistory: readonly HistoryPoint[], aTime: number): number {
    let low = 0;
    let high = aHistory.length - 1;
    if (high < 0) {
        return -1;
    }
    while (low < high) {
        const middle = (low + high) >> 1;
        if (aHistory[middle].time < aTime) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    if (low > 0 && aTime - aHistory[low - 1].time < aHistory[low].time - aTime) {
        return low - 1;
    }
    return low;
}
