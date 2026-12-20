import * as vscode from 'vscode';
import { HistoryPoint, pushHistory, toHistoryPoint } from '../core/history';
import { Connection, HostInfo, MetricsSample, Mount, ProcessSample, Service, SystemReader } from '../core/model';
import { diskOptions, historyMs, pageSettings, statusItems } from './settings';

/** Pace when no page is visible: for the status bar and the recording. */
const BACKGROUND_INTERVAL_MS = 5000;
/** Kept in memory, for the charts without a recording. */
const MEMORY_MS = 600_000;

export interface MonitorSample {
    metrics: MetricsSample;
    /** null when nothing needs them. */
    processes: ProcessSample[] | null;
    /** null when their tab is not open. */
    connections: Connection[] | null;
    mounts: Mount[] | null;
    /** 'missing': this machine has none to show. */
    services: Service[] | 'missing' | null;
}

/** What the visible page shows, besides the machine and its processes. */
export interface PageNeeds {
    perCore: boolean;
    connections: boolean;
    mounts: boolean;
    services: boolean;
}

/**
 * Reads the machine at the pace someone looks at it: the refresh interval
 * for a visible page, slower for the status bar or the recording, not at all otherwise.
 */
export class Monitor implements vscode.Disposable {
    public readonly history: HistoryPoint[] = [];
    private readonly sampled = new vscode.EventEmitter<MonitorSample>();
    public readonly onDidSample = this.sampled.event;
    private hostInfo: Promise<HostInfo> | null = null;
    private watched = false;
    private needs: PageNeeds = { perCore: false, connections: false, mounts: false, services: false };
    private timer: NodeJS.Timeout | undefined;
    private reading = false;
    private disposed = false;
    private lastError = '';

    public constructor(
        private readonly reader: SystemReader,
        private readonly log: (aMessage: string) => void
    ) {}

    public info(): Promise<HostInfo> {
        return this.hostInfo ??= this.reader.info();
    }

    /** A visible page shows everything, processes included. */
    public setWatched(aWatched: boolean): void {
        if (aWatched !== this.watched) {
            this.watched = aWatched;
            this.restart();
        }
    }

    /** Nothing is read that the page does not show. */
    public setNeeds(aNeeds: PageNeeds): void {
        if (JSON.stringify(aNeeds) !== JSON.stringify(this.needs)) {
            this.needs = aNeeds;
            if (this.watched) {
                this.restart();
            }
        }
    }

    /** A service was started or stopped from the page. */
    public servicesChanged(): void {
        this.reader.forgetServices();
        this.restart();
    }

    /** Reads now, then at the pace of the current settings. */
    public restart(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        if (!this.reading) {
            void this.tick();
        }
    }

    public dispose(): void {
        this.disposed = true;
        clearTimeout(this.timer);
        this.sampled.dispose();
    }

    private interval(): number | null {
        if (this.watched) {
            return pageSettings().refreshInterval * 1000;
        }
        return statusItems().length > 0 || historyMs() > 0 ? Math.max(BACKGROUND_INTERVAL_MS, pageSettings().refreshInterval * 1000) : null;
    }

    private async tick(): Promise<void> {
        if (this.disposed || this.interval() === null) {
            return;
        }
        // One reading at a time: on a machine too busy to answer, they must not pile up
        this.reading = true;
        const startedAt = performance.now();
        const watched = this.watched;
        const recording = historyMs() > 0;
        try {
            const { perCore } = this.needs;
            const [metrics, processes, connections, mounts, services] = await Promise.all([
                this.reader.metrics(diskOptions()),
                watched || recording ? this.reader.processes(perCore || recording) : null,
                watched && this.needs.connections ? this.reader.connections() : null,
                watched && this.needs.mounts ? this.reader.mounts() : null,
                watched && this.needs.services ? this.reader.services().then(aServices => aServices ?? 'missing' as const) : null
            ]);
            if (!this.disposed) {
                pushHistory(this.history, toHistoryPoint(metrics), MEMORY_MS);
                this.sampled.fire({ metrics: metrics, processes: processes, connections: connections, mounts: mounts, services: services });
            }
        } catch (aError) {
            this.report(aError instanceof Error ? aError.stack ?? aError.message : String(aError));
        }
        this.reading = false;
        const interval = this.interval();
        if (!this.disposed && interval !== null) {
            // Opened during a slow reading: read again at once
            const wait = this.watched && !watched ? 0 : Math.max(50, interval - (performance.now() - startedAt));
            this.timer = setTimeout(() => void this.tick(), wait);
        }
    }

    /** The same error at each refresh is written once. */
    private report(aMessage: string): void {
        if (aMessage !== this.lastError) {
            this.lastError = aMessage;
            this.log(aMessage);
        }
    }
}
