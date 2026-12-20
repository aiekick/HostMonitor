import { HistoryPoint } from '../core/history';
import { HostInfo, MetricsSample, ProcessInfo, ProcessUsage } from '../core/model';
import { SortKey } from '../core/processList';

export type CpuMode = 'core' | 'machine';

/** Settings the page shows or changes; the host keeps them in the user settings. */
export interface PageSettings {
    /** Seconds. */
    refreshInterval: number;
    /** Seconds. */
    chartDuration: number;
    animations: boolean;
    cpuMode: CpuMode;
}

/** How the process list is shown; kept from one opening to the next. */
export interface ViewState {
    sort: SortKey;
    descending: boolean;
    tree: boolean;
    kernelThreads: boolean;
}

export interface ProcessUpdate {
    /** New or changed since the last update. */
    infos: ProcessInfo[];
    /** Every process running: one missing here has ended. */
    usages: ProcessUsage[];
}

export type HostToPageMessage =
    | {
        type: 'init';
        info: HostInfo;
        settings: PageSettings;
        view: ViewState;
        history: HistoryPoint[];
        paused: boolean;
    }
    | { type: 'settings'; settings: PageSettings }
    | { type: 'sample'; metrics: MetricsSample; processes: ProcessUpdate };

export type PageToHostMessage =
    | { type: 'ready' }
    | { type: 'setSetting'; key: 'refreshInterval' | 'chartDuration' | 'cpuMode'; value: number | string }
    | { type: 'setView'; view: ViewState }
    | { type: 'setPaused'; paused: boolean }
    | { type: 'terminate'; pid: number; start: number };

const PAGE_MESSAGES = new Set(['ready', 'setSetting', 'setView', 'setPaused', 'terminate']);

export function isPageToHostMessage(aValue: unknown): aValue is PageToHostMessage {
    return typeof aValue === 'object' && aValue !== null && PAGE_MESSAGES.has((aValue as { type?: unknown }).type as string);
}

const SORT_KEYS = new Set<unknown>(['pid', 'user', 'cpu', 'memory', 'threads', 'state', 'time', 'command']);

/** The kept view may come from another version: anything unknown falls back to the default. */
export function toViewState(aValue: unknown): ViewState {
    const value = (typeof aValue === 'object' && aValue !== null ? aValue : {}) as Partial<ViewState>;
    const sorted = SORT_KEYS.has(value.sort);
    return {
        sort: sorted ? value.sort as SortKey : 'cpu',
        descending: sorted ? value.descending === true : true,
        tree: value.tree === true,
        kernelThreads: value.kernelThreads === true
    };
}
