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

/** Points a chart draws at most: over a longer time, several samples make one point. */
const MAXIMUM_POINTS = 600;
/** Up to that duration every sample is drawn. */
const FULL_DETAIL_MS = 600_000;
/** For the point that leaves the chart. */
const MARGIN_MS = 15_000;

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

/** Time one point of a chart stands for; 0: each sample is a point. */
export function bucketMs(aDuration: number): number {
    return aDuration <= FULL_DETAIL_MS ? 0 : Math.ceil(aDuration / MAXIMUM_POINTS);
}

function highest(aLeft: number | null, aRight: number | null): number | null {
    return aLeft === null ? aRight : aRight === null ? aLeft : Math.max(aLeft, aRight);
}

/** One point for two: the highest values, because a peak is what is looked for. Its time is that of the busiest processor. */
export function mergePoints(aLeft: HistoryPoint, aRight: HistoryPoint): HistoryPoint {
    const busiest = (aRight.cpu ?? -1) > (aLeft.cpu ?? -1) ? aRight : aLeft;
    return {
        time: busiest.time,
        cpu: busiest.cpu,
        cores: busiest.cores,
        memory: highest(aLeft.memory, aRight.memory),
        rx: highest(aLeft.rx, aRight.rx),
        tx: highest(aLeft.tx, aRight.tx),
        read: highest(aLeft.read, aRight.read),
        write: highest(aLeft.write, aRight.write)
    };
}

/** Adds a point to a chart of that duration (ms), and drops those that left it. A clock set back restarts the history. */
export function pushHistory(aHistory: HistoryPoint[], aPoint: HistoryPoint, aDuration: number): void {
    const last = aHistory[aHistory.length - 1];
    const bucket = bucketMs(aDuration);
    const sameBucket = last !== undefined && bucket > 0 && Math.floor(last.time / bucket) === Math.floor(aPoint.time / bucket);
    if (last && aPoint.time <= last.time && !sameBucket) {
        aHistory.length = 0;
    }
    if (last && sameBucket) {
        aHistory[aHistory.length - 1] = mergePoints(last, aPoint);
    } else {
        aHistory.push(aPoint);
    }
    const oldest = aPoint.time - aDuration - MARGIN_MS - bucket;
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
