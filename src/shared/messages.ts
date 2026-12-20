import { CONNECTION_SHOWS, CONNECTION_SORTS, ConnectionShow, ConnectionSort } from '../core/connectionList';
import { HistoryPoint } from '../core/history';
import { ListUpdate } from '../core/listUpdate';
import { Connection, HostInfo, MetricsSample, Mount, ProcessInfo, ProcessUsage } from '../core/model';
import { MOUNT_SORTS, MountSort } from '../core/mountList';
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

export const TABS = ['processes', 'connections', 'disks'] as const;
export type TabKey = typeof TABS[number];

/** Columns of the other lists that can be hidden, in their order. */
export const CONNECTION_COLUMNS = ['protocol', 'pid', 'user'] as const;
export type ConnectionColumn = typeof CONNECTION_COLUMNS[number];
export const MOUNT_COLUMNS = ['total', 'available', 'inodes', 'read', 'write', 'type', 'source', 'options'] as const;
export type MountColumn = typeof MOUNT_COLUMNS[number];

/** How a list is shown. */
export interface ListState<S extends string, C extends string> {
    sort: S;
    descending: boolean;
    columns: C[];
}

/** How the page is arranged; kept from one opening to the next. */
export interface ViewState {
    tab: TabKey;
    connections: ListState<ConnectionSort, ConnectionColumn> & { show: ConnectionShow; closing: boolean };
    disks: ListState<MountSort, MountColumn> & { all: boolean };
    /** The rest is about the processes, and the page. */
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
    /** The lists that have no history: they stay live. Only that of the open tab is sent. */
    | { type: 'lists'; connections?: ListUpdate<Connection>; mounts?: ListUpdate<Mount> }
    /** From the menu of a row. */
    | { type: 'goToProcess'; pid: number }
    | { type: 'showConnections'; pid: number }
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

function record(aValue: unknown): Record<string, unknown> {
    return typeof aValue === 'object' && aValue !== null ? aValue as Record<string, unknown> : {};
}

function toListState<S extends string, C extends string>(
    aValue: unknown, aSorts: readonly S[], aColumns: readonly C[], aStandard: ListState<S, C>
): ListState<S, C> {
    const { sort, descending, columns } = record(aValue);
    const shown = Array.isArray(columns) ? aColumns.filter(aColumn => columns.includes(aColumn)) : aStandard.columns;
    const known = oneOf(aSorts, sort);
    // A sort that cannot be seen would look like no order at all
    const hidden = known !== undefined && aColumns.some(aColumn => (aColumn as string) === known) && !shown.some(aColumn => (aColumn as string) === known);
    return known === undefined || hidden
        ? { sort: aStandard.sort, descending: aStandard.descending, columns: shown }
        : { sort: known, descending: descending === true, columns: shown };
}

/** The kept view may come from another version: anything unknown falls back to the default. */
export function toViewState(aValue: unknown): ViewState {
    const value = record(aValue);
    const connections = record(value.connections);
    return {
        tab: oneOf(TABS, value.tab) ?? 'processes',
        connections: {
            ...toListState(value.connections, CONNECTION_SORTS, CONNECTION_COLUMNS, { sort: 'state', descending: false, columns: [...CONNECTION_COLUMNS] }),
            show: oneOf(CONNECTION_SHOWS, connections.show) ?? 'all',
            closing: connections.closing === true
        },
        disks: {
            ...toListState(value.disks, MOUNT_SORTS, MOUNT_COLUMNS,
                { sort: 'path', descending: false, columns: ['total', 'available', 'inodes', 'read', 'write', 'type', 'source'] }),
            all: record(value.disks).all === true
        },
        ...toListState(value, SORT_KEYS, OPTIONAL_COLUMNS, { sort: 'cpu', descending: true, columns: ['pid', 'user'] }),
        group: oneOf(GROUP_KEYS, value.group) ?? 'none',
        tree: value.tree === true,
        kernelThreads: value.kernelThreads === true,
        openTile: oneOf(TILES, value.openTile) ?? null,
        ghosts: oneOf(GHOST_CHOICES, value.ghosts) ?? 15
    };
}
