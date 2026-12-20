import { ConnectionRow, ConnectionShow, ConnectionSort, formatEndpoint, isExposed, listConnections } from '../core/connectionList';
import { ListUpdate, applyUpdate } from '../core/listUpdate';
import { Connection } from '../core/model';
import { ViewState } from '../shared/messages';
import { Segmented, element, setText, setTitle } from './dom';
import { Cells, ListTab, TableColumn, VirtualTable, setCutText } from './table';

const COLUMNS: TableColumn[] = [
    { key: 'process', title: 'Process', width: null, number: false, optional: false, sort: 'process' },
    { key: 'local', title: 'Local address', width: 250, number: false, optional: false, sort: 'local' },
    { key: 'remote', title: 'Remote address', width: 210, number: false, optional: false, sort: 'remote' },
    { key: 'state', title: 'State', width: 96, number: false, optional: false, sort: 'state' },
    { key: 'protocol', title: 'Protocol', width: 76, number: false, optional: true, sort: 'protocol' },
    { key: 'pid', title: 'PID', width: 76, number: true, optional: true, sort: 'pid' },
    { key: 'user', title: 'User', width: 104, number: false, optional: true, sort: 'user' }
];

interface RowContent {
    address: HTMLElement;
    exposed: HTMLElement;
}

export interface ConnectionTabEvents {
    viewChanged(aChange: Partial<ViewState['connections']>): void;
    processName(aPid: number): string;
}

export class ConnectionTab implements ListTab {
    public readonly table: VirtualTable<ConnectionRow, RowContent>;
    public readonly options: HTMLElement;
    private readonly connections = new Map<string, Connection>();
    private view: ViewState['connections'] | null = null;
    private filter = '';
    private known = false;
    private shownCount = 0;
    private readonly show: Segmented<ConnectionShow>;
    private readonly closing = element('button', 'switch', 'Closing');

    public constructor(private readonly events: ConnectionTabEvents) {
        this.show = new Segmented<ConnectionShow>('Show', [
            ['all', 'All', 'Every connection'],
            ['listening', 'Listening', 'The ports that wait for connections'],
            ['connected', 'Connected', 'The connections in use']
        ], aValue => events.viewChanged({ show: aValue }));
        this.closing.title = 'Also the connections being closed. The kernel keeps them for a minute, without their process';
        this.closing.addEventListener('click', () => events.viewChanged({ closing: this.view?.closing !== true }));
        this.options = element('div', 'grouping', element('span', 'dim', 'Show'), this.show.root, this.closing);
        this.table = new VirtualTable<ConnectionRow, RowContent>({
            name: 'connections',
            columns: COLUMNS,
            createRow: aCells => {
                const content = { address: element('span', 'cut'), exposed: element('span', 'badge', 'network') };
                content.exposed.title = 'Other machines can try to connect to this port, unless a firewall stops them';
                aCells.local.append(content.address, content.exposed);
                return content;
            },
            fillRow: (aRow, aCells, aContent) => this.fillRow(aRow, aCells, aContent),
            context: ({ connection }) => ({
                webviewSection: 'connection',
                local: formatEndpoint(connection.localAddress, connection.localPort),
                remote: formatEndpoint(connection.remoteAddress, connection.remotePort),
                hasRemote: connection.remoteAddress !== '',
                hasProcess: connection.pid !== null,
                pid: connection.pid
            }),
            sortBy: aKey => {
                const sort = aKey as ConnectionSort;
                events.viewChanged({ sort: sort, descending: sort === this.view?.sort && !this.view.descending });
            },
            released: () => this.rebuild()
        });
    }

    public get count(): string {
        return this.filter.trim() === '' ? `${this.shownCount} connections` : `${this.shownCount} of ${this.connections.size}`;
    }

    public setFilter(aFilter: string): void {
        this.filter = aFilter;
        this.rebuild();
    }

    public setView(aView: ViewState['connections']): void {
        this.view = aView;
        this.show.set(aView.show);
        this.closing.disabled = aView.show !== 'all';
        this.closing.setAttribute('aria-pressed', String(aView.closing && aView.show === 'all'));
        this.table.setColumns(aView.columns);
        this.table.setSort(aView.sort, aView.descending);
        this.rebuild();
    }

    public update(aUpdate: ListUpdate<Connection>): void {
        this.known = true;
        applyUpdate(this.connections, aUpdate);
        if (!this.table.isHeld) {
            this.rebuild();
        }
    }

    private rebuild(): void {
        if (!this.view) {
            return;
        }
        const rows = listConnections(this.connections.values(), { ...this.view, filter: this.filter }, this.events.processName);
        this.shownCount = rows.length;
        this.table.setRows(rows, !this.known ? '' : this.filter.trim() === '' ? 'No connection.' : 'No connection matches this filter.');
    }

    private fillRow({ connection, process }: ConnectionRow, aCells: Cells, aContent: RowContent): void {
        setText(aCells.process, process || (connection.state === 'closing' ? '–' : connection.user === '' ? '–' : `process of ${connection.user}`));
        aCells.process.classList.toggle('dim', process === '');
        setTitle(aCells.process, process === '' && connection.state !== 'closing' ? 'Linux only names the processes of your user' : '');
        setCutText(aContent.address, formatEndpoint(connection.localAddress, connection.localPort));
        aContent.exposed.hidden = !isExposed(connection);
        setCutText(aCells.remote, formatEndpoint(connection.remoteAddress, connection.remotePort) || '–');
        setText(aCells.state, connection.state);
        aCells.state.classList.toggle('dim', connection.state === 'closing');
        setText(aCells.protocol, connection.protocol);
        setText(aCells.pid, connection.pid === null ? '' : String(connection.pid));
        setCutText(aCells.user, connection.user);
    }
}
