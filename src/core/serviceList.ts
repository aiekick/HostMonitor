import { Service, ServiceState } from './model';
import { SortValue, matchesWords, sortRows } from './sorting';

export const SERVICE_SORTS = ['service', 'state', 'cpu', 'memory', 'enabled', 'since', 'restarts', 'pid'] as const;
export type ServiceSort = typeof SERVICE_SORTS[number];
export const SERVICE_SHOWS = ['all', 'running', 'failed'] as const;
export type ServiceShow = typeof SERVICE_SHOWS[number];

export interface ServiceOptions {
    sort: ServiceSort;
    descending: boolean;
    filter: string;
    show: ServiceShow;
    /** Also those that do not run: most of them, on any machine. */
    stopped: boolean;
}

/** What needs a look first. */
const STATE_ORDER: Record<ServiceState, number> = { failed: 0, starting: 1, stopping: 2, running: 3, finished: 4, stopped: 5 };

/** "nginx", without what all of them share. */
export function serviceName(aUnit: string): string {
    return aUnit.replace(/\.service$/, '');
}

export function listServices(aServices: Iterable<Service>, aOptions: ServiceOptions): Service[] {
    const rows = [...aServices].filter(aService =>
        (aOptions.show === 'all' ? aOptions.stopped || aService.state !== 'stopped' : aService.state === aOptions.show)
        && matchesWords(aOptions.filter, [aService.unit, aService.description, aService.state, aService.enabled, aService.pid ?? ''].join(' '), aService.pid));
    return sortRows(rows, aService => sortValue(aService, aOptions.sort), aOptions.descending, aService => `${aService.unit} ${aService.scope}`);
}

function sortValue(aService: Service, aSort: ServiceSort): SortValue {
    switch (aSort) {
        case 'service':
            return aService.unit;
        case 'state':
            return STATE_ORDER[aService.state];
        case 'enabled':
            return aService.enabled || null;
        default:
            return aService[aSort];
    }
}

/** What can be asked of a service now. */
export function serviceActions(aService: Service): { start: boolean; stop: boolean; restart: boolean } {
    const masked = aService.enabled.startsWith('masked');
    const on = aService.state === 'running' || aService.state === 'finished' || aService.state === 'starting';
    return { start: !masked && (aService.state === 'stopped' || aService.state === 'failed'), stop: on, restart: !masked && on };
}
