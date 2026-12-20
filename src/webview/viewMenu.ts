import { CpuMode, OPTIONAL_COLUMNS, OptionalColumn, PageSettings, GHOST_CHOICES, UNTIL_CLEARED, ViewState } from '../shared/messages';
import { Segmented, element } from './dom';

const COLUMN_NAMES: Record<OptionalColumn, string> = {
    trend: 'CPU trend', share: 'Memory %', pid: 'PID', user: 'User', threads: 'Threads', state: 'State', time: 'CPU time'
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

/** Everything that is set once and then left alone, out of the page. */
export class ViewMenu {
    public readonly root = element('div', 'view-menu');
    private readonly button = element('button', 'action', 'View');
    private readonly panel = element('div', 'menu-panel');
    private readonly columns = new Map<OptionalColumn, HTMLInputElement>();
    private readonly kernelBox = element('input');
    private readonly kernelLabel: HTMLElement;
    private readonly cpuMode: Segmented<CpuMode>;
    private readonly ghosts: DurationSelect;
    private readonly duration: DurationSelect;
    private readonly interval: DurationSelect;
    private readonly history: DurationSelect;

    public constructor(aEvents: ViewMenuEvents) {
        const check = (aBox: HTMLInputElement, aText: string, aChange: () => void): HTMLElement => {
            aBox.type = 'checkbox';
            aBox.addEventListener('change', aChange);
            return element('label', 'check', aBox, aText);
        };
        const columns = OPTIONAL_COLUMNS.map(aColumn => {
            const box = element('input');
            this.columns.set(aColumn, box);
            return check(box, COLUMN_NAMES[aColumn], () => aEvents.viewChanged({
                columns: OPTIONAL_COLUMNS.filter(aKey => this.columns.get(aKey)?.checked === true)
            }));
        });
        this.kernelLabel = check(this.kernelBox, 'Kernel threads', () => aEvents.viewChanged({ kernelThreads: this.kernelBox.checked }));
        this.cpuMode = new Segmented<CpuMode>('CPU percentage', [
            ['core', 'One core', '100% is one core: a process busy on 4 cores shows 400%'],
            ['machine', 'All cores', '100% is the whole machine']
        ], aValue => aEvents.settingChanged('cpuMode', aValue));
        this.ghosts = new DurationSelect('By core, how long a process that stopped running stays shown',
            [[0, 'Off'], [5, '5 s'], [15, '15 s'], [60, '1 min'], [UNTIL_CLEARED, 'Until cleared']],
            aValue => aEvents.viewChanged({ ghosts: GHOST_CHOICES.find(aChoice => aChoice === aValue) }));
        this.duration = new DurationSelect('Time span of the charts',
            [[60, '1 min'], [120, '2 min'], [300, '5 min'], [600, '10 min'], [3600, '1 h'], [21_600, '6 h'], [86_400, '24 h']], aValue => aEvents.settingChanged('chartDuration', aValue));
        this.interval = new DurationSelect('Refresh interval',
            [[0.5, '0.5 s'], [1, '1 s'], [2, '2 s'], [5, '5 s'], [10, '10 s']], aValue => aEvents.settingChanged('refreshInterval', aValue));
        this.history = new DurationSelect('How long the past is kept',
            [[0, 'Off'], [0.25, '15 min'], [1, '1 h'], [6, '6 h'], [24, '24 h']], aValue => aEvents.settingChanged('historyHours', aValue), 'h');
        const line = (aText: string, aControl: HTMLElement): HTMLElement => element('div', 'menu-line', element('span', '', aText), aControl);
        this.panel.append(
            element('div', 'menu-title dim', 'Columns'),
            element('div', 'menu-columns', ...columns),
            element('div', 'menu-title dim', 'Processes'),
            this.kernelLabel,
            line('100% of CPU is', this.cpuMode.root),
            line('By core, keep ghosts', this.ghosts.root),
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
        this.columns.forEach((aBox, aColumn) => {
            aBox.checked = aView.columns.includes(aColumn);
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
