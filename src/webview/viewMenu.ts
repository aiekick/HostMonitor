import {
    CONNECTION_COLUMNS, ConnectionColumn, CpuMode, GHOST_CHOICES, MOUNT_COLUMNS, MountColumn, OPTIONAL_COLUMNS, OptionalColumn, PageSettings,
    SERVICE_COLUMNS, ServiceColumn, TabKey, UNTIL_CLEARED, ViewState
} from '../shared/messages';
import { Segmented, element } from './dom';

const COLUMN_NAMES: Record<OptionalColumn, string> = {
    trend: 'CPU trend', share: 'Memory %', pid: 'PID', user: 'User', threads: 'Threads', state: 'State', time: 'CPU time'
};
const CONNECTION_COLUMN_NAMES: Record<ConnectionColumn, string> = { protocol: 'Protocol', pid: 'PID', user: 'User' };
const SERVICE_COLUMN_NAMES: Record<ServiceColumn, string> = { enabled: 'At boot', since: 'Since', restarts: 'Restarts', pid: 'PID' };
const MOUNT_COLUMN_NAMES: Record<MountColumn, string> = {
    total: 'Size', available: 'Available', inodes: 'Inodes used', read: 'Read', write: 'Written', type: 'Type', source: 'Device', options: 'Options'
};

export interface ViewMenuEvents {
    viewChanged(aChange: Partial<ViewState>): void;
    settingChanged(aKey: 'chartDuration' | 'refreshInterval' | 'cpuMode' | 'historyHours', aValue: number | string): void;
}

/** A list of durations; a value set by hand in the settings is added to it. */
class DurationSelect {
    public readonly root = element('select');

    public constructor(
        aLabel: string, private readonly choices: [number, string][], aPick: (aValue: number) => void, private readonly unit = 's'
    ) {
        this.root.setAttribute('aria-label', aLabel);
        this.root.addEventListener('change', () => aPick(Number(this.root.value)));
    }

    /** aMaximum: the choices above it make no sense now. */
    public set(aValue: number, aMaximum = Infinity): void {
        const offered = this.choices.filter(([aChoice]) => aChoice <= aMaximum || aChoice === aValue);
        const choices = offered.some(([aChoice]) => aChoice === aValue)
            ? offered
            : [...offered, [aValue, `${aValue} ${this.unit}`] as [number, string]].sort((aLeft, aRight) => aLeft[0] - aRight[0]);
        this.root.replaceChildren(...choices.map(([aChoice, aText]) => {
            const option = element('option', '', aText);
            option.value = String(aChoice);
            return option;
        }));
        this.root.value = String(aValue);
    }
}

/** The columns of a list, to tick. */
class ColumnChoice<C extends string> {
    public readonly root = element('div', 'menu-columns');
    private readonly boxes = new Map<C, HTMLInputElement>();

    public constructor(private readonly columns: readonly C[], aNames: Record<C, string>, aPick: (aColumns: C[]) => void) {
        for (const column of columns) {
            const box = element('input');
            this.boxes.set(column, box);
            this.root.append(check(box, aNames[column], () => aPick(columns.filter(aColumn => this.boxes.get(aColumn)?.checked === true))));
        }
    }

    public set(aShown: readonly C[]): void {
        for (const column of this.columns) {
            (this.boxes.get(column) as HTMLInputElement).checked = aShown.includes(column);
        }
    }
}

function check(aBox: HTMLInputElement, aText: string, aChange: () => void): HTMLElement {
    aBox.type = 'checkbox';
    aBox.addEventListener('change', aChange);
    return element('label', 'check', aBox, aText);
}

/** Everything that is set once and then left alone, out of the page. */
export class ViewMenu {
    public readonly root = element('div', 'view-menu');
    private readonly button = element('button', 'action', 'View');
    private readonly panel = element('div', 'menu-panel');
    private readonly processColumns: ColumnChoice<OptionalColumn>;
    private readonly connectionColumns: ColumnChoice<ConnectionColumn>;
    private readonly mountColumns: ColumnChoice<MountColumn>;
    private readonly serviceColumns: ColumnChoice<ServiceColumn>;
    /** Choices about the processes, when their tab is open. */
    private readonly processChoices: HTMLElement;
    private view: ViewState | null = null;
    private readonly kernelBox = element('input');
    private readonly kernelLabel: HTMLElement;
    private readonly cpuMode: Segmented<CpuMode>;
    private readonly ghosts: DurationSelect;
    private readonly duration: DurationSelect;
    private readonly interval: DurationSelect;
    private readonly history: DurationSelect;

    public constructor(aEvents: ViewMenuEvents) {
        this.processColumns = new ColumnChoice(OPTIONAL_COLUMNS, COLUMN_NAMES, aColumns => aEvents.viewChanged({ columns: aColumns }));
        this.connectionColumns = new ColumnChoice(CONNECTION_COLUMNS, CONNECTION_COLUMN_NAMES,
            aColumns => this.view && aEvents.viewChanged({ connections: { ...this.view.connections, columns: aColumns } }));
        this.mountColumns = new ColumnChoice(MOUNT_COLUMNS, MOUNT_COLUMN_NAMES,
            aColumns => this.view && aEvents.viewChanged({ disks: { ...this.view.disks, columns: aColumns } }));
        this.serviceColumns = new ColumnChoice(SERVICE_COLUMNS, SERVICE_COLUMN_NAMES,
            aColumns => this.view && aEvents.viewChanged({ services: { ...this.view.services, columns: aColumns } }));
        this.kernelLabel = check(this.kernelBox, 'Kernel threads', () => aEvents.viewChanged({ kernelThreads: this.kernelBox.checked }));
        this.cpuMode = new Segmented<CpuMode>('CPU percentage', [
            ['core', 'One core', '100% is one core: a process busy on 4 cores shows 400%'],
            ['machine', 'All cores', '100% is the whole machine']
        ], aValue => aEvents.settingChanged('cpuMode', aValue));
        this.ghosts = new DurationSelect('By core, how long a process that stopped running stays shown',
            [[0, 'Off'], [5, '5 s'], [15, '15 s'], [60, '1 min'], [UNTIL_CLEARED, 'Until cleared']],
            aValue => aEvents.viewChanged({ ghosts: GHOST_CHOICES.find(aChoice => aChoice === aValue) }));
        this.duration = new DurationSelect('Time span of the charts',
            [[60, '1 min'], [120, '2 min'], [300, '5 min'], [600, '10 min'], [3600, '1 h'], [21_600, '6 h'], [86_400, '24 h']],
            aValue => aEvents.settingChanged('chartDuration', aValue));
        this.interval = new DurationSelect('Refresh interval',
            [[0.5, '0.5 s'], [1, '1 s'], [2, '2 s'], [5, '5 s'], [10, '10 s']], aValue => aEvents.settingChanged('refreshInterval', aValue));
        this.history = new DurationSelect('How long the past is kept',
            [[0, 'Off'], [0.25, '15 min'], [1, '1 h'], [6, '6 h'], [24, '24 h']], aValue => aEvents.settingChanged('historyHours', aValue), 'h');
        const line = (aText: string, aControl: HTMLElement): HTMLElement => element('div', 'menu-line', element('span', '', aText), aControl);
        this.processChoices = element('div', '',
            element('div', 'menu-title dim', 'Processes'),
            this.kernelLabel,
            line('100% of CPU is', this.cpuMode.root),
            line('By core, keep ghosts', this.ghosts.root)
        );
        this.panel.append(
            element('div', 'menu-title dim', 'Columns'),
            this.processColumns.root, this.serviceColumns.root, this.connectionColumns.root, this.mountColumns.root,
            this.processChoices,
            element('div', 'menu-title dim', 'Page'),
            line('Charts show', this.duration.root),
            line('Refresh every', this.interval.root),
            line('Keep history', this.history.root)
        );
        this.root.append(this.button, this.panel);
        this.setOpen(false);

        this.button.addEventListener('click', () => this.setOpen(this.panel.hidden));
        document.addEventListener('pointerdown', aEvent => {
            if (aEvent.target instanceof Node && !this.root.contains(aEvent.target)) {
                this.setOpen(false);
            }
        });
        this.root.addEventListener('keydown', aEvent => {
            if (aEvent.key === 'Escape' && !this.panel.hidden) {
                this.setOpen(false);
                this.button.focus();
            }
        });
    }

    public setView(aView: ViewState): void {
        this.view = aView;
        this.processColumns.set(aView.columns);
        this.connectionColumns.set(aView.connections.columns);
        this.mountColumns.set(aView.disks.columns);
        this.serviceColumns.set(aView.services.columns);
        const ofTab: [TabKey, HTMLElement][] = [
            ['processes', this.processColumns.root], ['processes', this.processChoices],
            ['connections', this.connectionColumns.root], ['disks', this.mountColumns.root],
            ['services', this.serviceColumns.root]
        ];
        ofTab.forEach(([aTab, aPart]) => {
            aPart.hidden = aTab !== aView.tab;
        });
        this.kernelBox.checked = aView.kernelThreads;
        this.ghosts.set(aView.ghosts);
    }

    public setSettings(aSettings: PageSettings): void {
        this.cpuMode.set(aSettings.cpuMode);
        this.duration.set(aSettings.chartDuration, Math.max(600, aSettings.historyHours * 3600));
        this.history.set(aSettings.historyHours);
        this.interval.set(aSettings.refreshInterval);
    }

    /** A container sees no kernel thread: nothing to offer there. */
    public setKernelThreads(aAny: boolean): void {
        this.kernelLabel.hidden = !aAny;
    }

    private setOpen(aOpen: boolean): void {
        this.panel.hidden = !aOpen;
        this.button.setAttribute('aria-expanded', String(aOpen));
    }
}
