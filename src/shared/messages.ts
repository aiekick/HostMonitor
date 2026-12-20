import { HistoryPoint } from '../core/history';
import { HostInfo, MetricsSample, ProcessInfo, ProcessUsage } from '../core/model';
import { GroupKey, SortKey } from '../core/processList';
import { RecordingRange, Snapshot } from '../core/recording';

export type CpuMode = 'core' | 'machine';

/** Settings the page shows or changes; the host keeps them in the user settings. */
export interface PageSettings {
    /** Seconds. */
    refreshInterval: number;
    /** Seconds. */
    chartDuration: number;
    animations: boolean;
    cpuMode: CpuMode;
    /** 0: nothing is recorded. */
    historyHours: number;
}

/** Columns that can be hidden, in their order. The name, the CPU and the memory always show. */
export const OPTIONAL_COLUMNS = ['trend', 'share', 'pid', 'user', 'threads', 'state', 'time'] as const;
export type OptionalColumn = typeof OPTIONAL_COLUMNS[number];

export const TILES = ['cpu', 'memory', 'network', 'disks'] as const;
export type TileKey = typeof TILES[number];

/** By core, seconds a process that stopped running stays shown: not at all, for a while, until cleared. */
export const GHOST_CHOICES = [0, 5, 15, 60, -1] as const;
export type GhostChoice = typeof GHOST_CHOICES[number];
export const UNTIL_CLEARED = -1;

/** How the page is arranged; kept from one opening to the next. */
export interface ViewState {
    sort: SortKey;
    descending: boolean;
    group: GroupKey;
    tree: boolean;
    kernelThreads: boolean;
    columns: OptionalColumn[];
    /** The tile whose details are shown. */
    openTile: TileKey | null;
    ghosts: GhostChoice;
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
        /** What the timeline shows, null when nothing is recorded. */
        timeline: { range: RecordingRange; points: HistoryPoint[] } | null;
    }
    | { type: 'settings'; settings: PageSettings }
    | { type: 'sample'; metrics: MetricsSample; processes: ProcessUpdate }
    /** Answer to 'seek'. range: the recording goes on meanwhile. */
    | { type: 'snapshot'; snapshot: Snapshot | null; range: RecordingRange | null }
    /** Answer to 'getHistory'. */
    | { type: 'history'; end: number; points: HistoryPoint[] };

export type PageToHostMessage =
    | { type: 'ready' }
    | { type: 'setSetting'; key: 'refreshInterval' | 'chartDuration' | 'cpuMode' | 'historyHours'; value: number | string }
    | { type: 'setView'; view: ViewState }
    | { type: 'setPaused'; paused: boolean }
    /** Shows a past instant; the live samples stop until 'live'. */
    | { type: 'seek'; time: number }
    | { type: 'live' }
    /** Points of the charts up to a time. */
    | { type: 'getHistory'; end: number }
    | { type: 'terminate'; pid: number; start: number };

const PAGE_MESSAGES = new Set(['ready', 'setSetting', 'setView', 'setPaused', 'seek', 'live', 'getHistory', 'terminate']);

export function isPageToHostMessage(aValue: unknown): aValue is PageToHostMessage {
    return typeof aValue === 'object' && aValue !== null && PAGE_MESSAGES.has((aValue as { type?: unknown }).type as string);
}

const SORT_KEYS: readonly SortKey[] = ['pid', 'user', 'cpu', 'memory', 'threads', 'state', 'time', 'command'];
const GROUP_KEYS: readonly GroupKey[] = ['none', 'user', 'core'];

function oneOf<T>(aAllowed: readonly T[], aValue: unknown): T | undefined {
    return aAllowed.find(aItem => aItem === aValue);
}

/** The kept view may come from another version: anything unknown falls back to the default. */
export function toViewState(aValue: unknown): ViewState {
    const value = (typeof aValue === 'object' && aValue !== null ? aValue : {}) as Partial<Record<keyof ViewState, unknown>>;
    const { columns } = value;
    const view: ViewState = {
        sort: oneOf(SORT_KEYS, value.sort) ?? 'cpu',
        descending: value.descending === true,
        group: oneOf(GROUP_KEYS, value.group) ?? 'none',
        tree: value.tree === true,
        kernelThreads: value.kernelThreads === true,
        columns: Array.isArray(columns) ? OPTIONAL_COLUMNS.filter(aColumn => columns.includes(aColumn)) : ['pid', 'user'],
        openTile: oneOf(TILES, value.openTile) ?? null,
        ghosts: oneOf(GHOST_CHOICES, value.ghosts) ?? 15
    };
    // A sort that cannot be seen would look like no order at all
    const hidden = oneOf<string>(OPTIONAL_COLUMNS, view.sort) !== undefined && !view.columns.some(aColumn => aColumn === view.sort);
    if (hidden || oneOf(SORT_KEYS, value.sort) === undefined) {
        view.sort = 'cpu';
        view.descending = true;
    }
    return view;
}
