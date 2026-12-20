import { ListUpdate } from '../core/listUpdate';
import { Connection, Mount } from '../core/model';
import { TABS, TabKey, ViewState } from '../shared/messages';
import { ConnectionTab } from './connections';
import { DiskTab } from './disks';
import { element, setText } from './dom';
import { ProcessTab, ProcessTabEvents } from './processes';
import { ListTab } from './table';

const TITLES: Record<TabKey, string> = { processes: 'Processes', connections: 'Connections', disks: 'Disks' };

/** The lists of the page, one per tab, under one filter. */
export class Lists {
    public readonly root = element('section', 'lists');
    public readonly processes: ProcessTab;
    private readonly connections: ConnectionTab;
    private readonly disks: DiskTab;
    private readonly tabs: Record<TabKey, ListTab>;
    private readonly buttons = new Map<TabKey, HTMLButtonElement>();
    private readonly search = element('input');
    private readonly count = element('span', 'count dim');
    private readonly note = element('span', 'live-note', 'Live: the history only holds the processes');
    private readonly toolbar = element('div', 'toolbar');
    private readonly sticky = element('div', 'sticky');
    private open: TabKey | null = null;
    private view: ViewState | null = null;

    public constructor(private readonly events: ProcessTabEvents) {
        this.processes = new ProcessTab(events);
        this.connections = new ConnectionTab({
            viewChanged: aChange => this.view && events.viewChanged({ connections: { ...this.view.connections, ...aChange } }),
            processName: aPid => this.processes.nameOf(aPid)
        });
        this.disks = new DiskTab(aChange => this.view && events.viewChanged({ disks: { ...this.view.disks, ...aChange } }));
        this.tabs = { processes: this.processes, connections: this.connections, disks: this.disks };

        const bar = element('div', 'tabs');
        bar.setAttribute('role', 'tablist');
        for (const key of TABS) {
            const button = element('button', 'tab', TITLES[key]);
            button.setAttribute('role', 'tab');
            button.addEventListener('click', () => events.viewChanged({ tab: key }));
            this.buttons.set(key, button);
            bar.append(button);
        }
        bar.addEventListener('keydown', aEvent => this.onKey(aEvent));
        this.search.type = 'search';
        this.search.setAttribute('aria-label', 'Filter the list');
        this.search.addEventListener('input', () => this.applyFilter());
        this.sticky.append(this.toolbar);
        this.note.hidden = true;
        this.root.append(bar, this.sticky);
    }

    public setView(aView: ViewState): void {
        this.view = aView;
        this.processes.setView(aView);
        this.connections.setView(aView.connections);
        this.disks.setView(aView.disks);
        if (this.open !== aView.tab) {
            this.open = aView.tab;
            const tab = this.tabs[aView.tab];
            this.search.placeholder = aView.tab === 'processes'
                ? 'Filter by name, command, user or PID'
                : aView.tab === 'connections' ? 'Filter by process, address, port or user' : 'Filter by path, device or type';
            this.toolbar.replaceChildren(this.search, this.count, this.note, tab.options);
            this.sticky.replaceChildren(this.toolbar, tab.table.head);
            this.root.querySelector('.table-body')?.remove();
            this.root.append(tab.table.body);
            this.buttons.forEach((aButton, aKey) => {
                aButton.setAttribute('aria-selected', String(aKey === aView.tab));
                aButton.tabIndex = aKey === aView.tab ? 0 : -1;
            });
            tab.table.render();
        }
        this.showCount();
    }

    /** aPast: the page shows a past instant. */
    public setPast(aPast: boolean): void {
        this.note.hidden = !aPast || this.open === 'processes';
    }

    public updateLists(aConnections: ListUpdate<Connection> | undefined, aMounts: ListUpdate<Mount> | undefined): void {
        if (aConnections) {
            this.connections.update(aConnections);
        }
        if (aMounts) {
            this.disks.update(aMounts);
        }
        this.showCount();
    }

    public showCount(): void {
        if (this.open) {
            setText(this.count, this.tabs[this.open].count);
        }
    }

    public goToProcess(aPid: number): void {
        this.events.viewChanged({ tab: 'processes' });
        // The filter that found the connection may hide the process
        if (!this.processes.goTo(aPid)) {
            this.setFilter('');
            this.processes.goTo(aPid);
        }
    }

    public showConnections(aPid: number): void {
        this.events.viewChanged({ tab: 'connections' });
        this.setFilter(`pid:${aPid}`);
    }

    private setFilter(aFilter: string): void {
        this.search.value = aFilter;
        this.applyFilter();
    }

    private applyFilter(): void {
        Object.values(this.tabs).forEach(aTab => aTab.setFilter(this.search.value));
        this.showCount();
    }

    private onKey(aEvent: KeyboardEvent): void {
        const step = aEvent.key === 'ArrowRight' ? 1 : aEvent.key === 'ArrowLeft' ? -1 : 0;
        if (step !== 0 && this.open) {
            const next = TABS[(TABS.indexOf(this.open) + step + TABS.length) % TABS.length];
            this.events.viewChanged({ tab: next });
            this.buttons.get(next)?.focus();
            aEvent.preventDefault();
            aEvent.stopPropagation();
        }
    }
}
