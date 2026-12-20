import { formatAge, formatBytes } from '../core/format';
import { ListUpdate, applyUpdate } from '../core/listUpdate';
import { Service, ServiceState } from '../core/model';
import { ServiceShow, ServiceSort, listServices, serviceActions, serviceName } from '../core/serviceList';
import { ViewState } from '../shared/messages';
import { Segmented, element, setText, setTitle } from './dom';
import { Cells, ListTab, TableColumn, VirtualTable, setCutText, setLoadTint } from './table';

const COLUMNS: TableColumn[] = [
    { key: 'service', title: 'Service', width: null, number: false, optional: false, sort: 'service' },
    { key: 'state', title: 'State', width: 150, number: false, optional: false, sort: 'state' },
    { key: 'cpu', title: 'CPU %', width: 76, number: true, optional: false, sort: 'cpu' },
    { key: 'memory', title: 'Memory', width: 84, number: true, optional: false, sort: 'memory' },
    { key: 'since', title: 'Since', width: 92, number: true, optional: true, sort: 'since' },
    { key: 'enabled', title: 'At boot', width: 112, number: false, optional: true, sort: 'enabled' },
    { key: 'pid', title: 'PID', width: 76, number: true, optional: true, sort: 'pid' },
    { key: 'restarts', title: 'Restarts', width: 76, number: true, optional: true, sort: 'restarts' }
];
/** Numbers read best from the largest. */
const DESCENDING_FIRST = new Set<ServiceSort>(['cpu', 'memory', 'restarts', 'since']);
const ALERTS: Partial<Record<ServiceState, 'warning' | 'critical'>> = { failed: 'critical', starting: 'warning', stopping: 'warning' };
const AT_BOOT: Record<string, string> = {
    enabled: 'Started with the machine', disabled: 'Not started with the machine', static: 'Started by another unit',
    masked: 'Cannot be started: an administrator has masked it', generated: 'Made by systemd from an old script or a table',
    indirect: 'Started through another unit', transient: 'Made by a program, until the next boot'
};

interface RowContent {
    name: HTMLElement;
    ofUser: HTMLElement;
    description: HTMLElement;
    alert: HTMLElement;
    state: HTMLElement;
}

export interface ServiceTabEvents {
    viewChanged(aChange: Partial<ViewState['services']>): void;
    /** As for the processes: of one core, or of the machine. */
    formatCpu(aCpu: number): string;
}

export class ServiceTab implements ListTab {
    public readonly table: VirtualTable<Service, RowContent>;
    public readonly options: HTMLElement;
    private readonly services = new Map<string, Service>();
    private view: ViewState['services'] | null = null;
    private filter = '';
    private known = false;
    private missing = false;
    private shownCount = 0;
    /** Time of the machine, in seconds. */
    private now = 0;
    private readonly show: Segmented<ServiceShow>;
    private readonly stopped = element('button', 'switch', 'Stopped');

    public constructor(private readonly events: ServiceTabEvents) {
        this.show = new Segmented<ServiceShow>('Show', [
            ['all', 'All', 'Those that run, have run or have failed'],
            ['running', 'Running', 'Those that run now'],
            ['failed', 'Failed', 'Those that ended with an error']
        ], aValue => events.viewChanged({ show: aValue }));
        this.stopped.title = 'Also the services that are installed, and do not run';
        this.stopped.addEventListener('click', () => events.viewChanged({ stopped: this.view?.stopped !== true }));
        this.options = element('div', 'grouping', element('span', 'dim', 'Show'), this.show.root, this.stopped);
        this.table = new VirtualTable<Service, RowContent>({
            name: 'services',
            columns: COLUMNS,
            createRow: aCells => {
                const content: RowContent = {
                    name: element('span', 'name'), ofUser: element('span', 'badge', 'user'), description: element('span', 'cut dim'),
                    alert: element('span', 'alert-dot'), state: element('span')
                };
                content.ofUser.title = 'Run by the systemd of your user, not by that of the machine';
                aCells.service.append(content.name, content.ofUser, content.description);
                aCells.state.append(content.alert, content.state);
                return content;
            },
            fillRow: (aRow, aCells, aContent) => this.fillRow(aRow, aCells, aContent),
            context: aRow => {
                const { start, stop, restart } = serviceActions(aRow);
                return {
                    webviewSection: 'service', service: aRow.key, name: aRow.unit, hasProcess: aRow.pid !== null, pid: aRow.pid,
                    canStart: start, canStop: stop, canRestart: restart
                };
            },
            sortBy: aKey => {
                const sort = aKey as ServiceSort;
                events.viewChanged({ sort: sort, descending: sort === this.view?.sort ? !this.view.descending : DESCENDING_FIRST.has(sort) });
            },
            released: () => this.rebuild()
        });
    }

    public get count(): string {
        if (this.missing) {
            return '';
        }
        return this.filter.trim() === '' ? `${this.shownCount} services` : `${this.shownCount} of ${this.services.size}`;
    }

    public setFilter(aFilter: string): void {
        this.filter = aFilter;
        this.rebuild();
    }

    public setView(aView: ViewState['services']): void {
        this.view = aView;
        this.show.set(aView.show);
        this.stopped.disabled = aView.show !== 'all';
        this.stopped.setAttribute('aria-pressed', String(aView.stopped && aView.show === 'all'));
        this.table.setColumns(aView.columns);
        this.table.setSort(aView.sort, aView.descending);
        this.rebuild();
    }

    /** aNow: time of the machine, in ms. */
    public setTime(aNow: number): void {
        this.now = aNow / 1000;
    }

    /** null: systemd does not run on this machine. */
    public update(aUpdate: ListUpdate<Service> | null): void {
        this.known = true;
        this.missing = aUpdate === null;
        if (aUpdate) {
            applyUpdate(this.services, aUpdate);
        } else {
            this.services.clear();
        }
        if (!this.table.isHeld) {
            this.rebuild();
        }
    }

    private rebuild(): void {
        if (!this.view) {
            return;
        }
        const rows = listServices(this.services.values(), { ...this.view, filter: this.filter });
        this.shownCount = rows.length;
        this.table.setRows(rows, this.emptyText());
    }

    private emptyText(): string {
        if (!this.known) {
            return '';
        }
        if (this.missing) {
            return 'systemd does not run on this machine: its services are not known.';
        }
        if (this.filter.trim() !== '') {
            return 'No service matches this filter.';
        }
        return this.view?.show === 'failed' ? 'No service has failed.' : 'No service.';
    }

    private fillRow(aService: Service, aCells: Cells, aContent: RowContent): void {
        const { state, result, enabled, cpu, memory, since } = aService;
        setText(aContent.name, serviceName(aService.unit));
        aContent.ofUser.hidden = aService.scope !== 'user';
        setText(aContent.description, aService.description);
        setTitle(aCells.service, [aService.unit, aService.description].filter(aText => aText !== '').join('\n'));
        const alert = ALERTS[state];
        aContent.alert.hidden = alert === undefined;
        aContent.alert.dataset.level = alert ?? 'normal';
        setText(aContent.state, result === '' ? state : `${state} (${result})`);
        aContent.state.classList.toggle('dim', state === 'stopped' || state === 'finished');
        setTitle(aCells.state, state === 'finished' ? 'It did its work, and ended well' : '');
        setText(aCells.cpu, cpu === null ? '' : this.events.formatCpu(cpu));
        aCells.cpu.classList.toggle('dim', (cpu ?? 0) < 0.05);
        setLoadTint(aCells.cpu, cpu ?? 0);
        setText(aCells.memory, memory === null ? '' : formatBytes(memory));
        setText(aCells.since, since === null || this.now === 0 ? '' : formatAge(this.now - since));
        setTitle(aCells.since, since === null ? '' : new Date(since * 1000).toLocaleString());
        setCutText(aCells.enabled, enabled);
        setTitle(aCells.enabled, AT_BOOT[enabled] ?? '');
        setText(aCells.pid, aService.pid === null ? '' : String(aService.pid));
        setText(aCells.restarts, aService.restarts ? String(aService.restarts) : '');
    }
}
