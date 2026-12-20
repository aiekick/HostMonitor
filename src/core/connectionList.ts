import { Connection, ConnectionState } from './model';
import { SortValue, matchesWords, sortRows } from './sorting';

export const CONNECTION_SORTS = ['process', 'protocol', 'local', 'remote', 'state', 'pid', 'user'] as const;
export type ConnectionSort = typeof CONNECTION_SORTS[number];
export const CONNECTION_SHOWS = ['all', 'listening', 'connected'] as const;
export type ConnectionShow = typeof CONNECTION_SHOWS[number];

export interface ConnectionRow {
    key: string;
    connection: Connection;
    /** Name of the process, empty when it is not known. */
    process: string;
}

export interface ConnectionOptions {
    sort: ConnectionSort;
    descending: boolean;
    filter: string;
    show: ConnectionShow;
    /** Also those being closed: numerous, and without a process. */
    closing: boolean;
}

/** What waits for connections first, it is what matters most. */
const STATE_ORDER: Record<ConnectionState, number> = { listening: 0, connected: 1, connecting: 2, closing: 3 };

/** "[::1]:80", as in an URL. */
export function formatEndpoint(aAddress: string, aPort: number): string {
    return aAddress === '' ? '' : `${aAddress.includes(':') ? `[${aAddress}]` : aAddress}:${aPort}`;
}

/** Waits for connections from other machines, not only from this one. A firewall may still stop them. */
export function isExposed(aConnection: Connection): boolean {
    return aConnection.state === 'listening' && !/^(127\.|::1$)/.test(aConnection.localAddress);
}

export function listConnections(
    aConnections: Iterable<Connection>, aOptions: ConnectionOptions, aProcessName: (aPid: number) => string
): ConnectionRow[] {
    const rows: ConnectionRow[] = [];
    for (const connection of aConnections) {
        const { state, pid } = connection;
        if ((aOptions.show === 'listening' && state !== 'listening') || (aOptions.show === 'connected' && state !== 'connected')
            || (state === 'closing' && !aOptions.closing)) {
            continue;
        }
        const row = { key: connection.key, connection: connection, process: pid === null ? '' : aProcessName(pid) };
        if (matchesWords(aOptions.filter, describe(row), pid)) {
            rows.push(row);
        }
    }
    return sortRows(rows, aRow => sortValue(aRow, aOptions.sort), aOptions.descending,
        ({ connection }) => `${String(connection.localPort).padStart(5, '0')} ${connection.remoteAddress} ${connection.key}`);
}

function describe({ connection, process }: ConnectionRow): string {
    const { protocol, localAddress, localPort, remoteAddress, remotePort, state, user, pid } = connection;
    return [process, protocol, formatEndpoint(localAddress, localPort), formatEndpoint(remoteAddress, remotePort), state, user, pid ?? ''].join(' ');
}

function sortValue({ connection, process }: ConnectionRow, aSort: ConnectionSort): SortValue {
    switch (aSort) {
        case 'process':
            return process || null;
        case 'protocol':
            return connection.protocol;
        case 'local':
            return connection.localPort;
        case 'remote':
            return connection.remoteAddress === '' ? null : `${connection.remoteAddress} ${connection.remotePort}`;
        case 'state':
            return STATE_ORDER[connection.state];
        case 'pid':
            return connection.pid;
        case 'user':
            return connection.user || null;
    }
}
