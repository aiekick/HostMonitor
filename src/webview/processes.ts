import { formatBytes, formatCpuTime, formatProcessCpu } from '../core/format';
import { CoreGhosts } from '../core/coreGhosts';
import { CoreSample, ProcessInfo, ProcessUsage } from '../core/model';
import {
    GroupKey, GroupRow, ListRow, ProcessEntry, ProcessRow, SortKey, commandArguments, defaultDescending, listProcesses
} from '../core/processList';
import { Snapshot } from '../core/recording';
import { CpuMode, ProcessUpdate, UNTIL_CLEARED, ViewState } from '../shared/messages';
import { Segmented, element, setText, setTitle } from './dom';
import { Cells, ListTab, TableColumn, VirtualTable } from './table';

const TREND_POINTS = 40;
const INDENT = 16;

const STATES: Record<string, string> = {
    R: 'running', S: 'sleeping', D: 'disk wait', Z: 'zombie', T: 'stopped', t: 'traced', I: 'idle', X: 'dead', P: 'parked'
};
/** States worth noticing among hundreds of sleeping processes. */
const NOTABLE_STATES = new Set(['R', 'D', 'Z', 'T', 't']);

const COLUMNS: TableColumn[] = [
    { key: 'command', title: 'Name', width: null, number: false, optional: false, sort: 'command' },
    { key: 'cpu', title: 'CPU %', width: 76, number: true, optional: false, sort: 'cpu' },
    { key: 'trend', title: '', width: 80, number: false, optional: true, sort: null },
    { key: 'memory', title: 'Memory', width: 84, number: true, optional: false, sort: 'memory' },
    { key: 'share', title: 'Mem %', width: 62, number: true, optional: true, sort: 'memory' },
    { key: 'pid', title: 'PID', width: 76, number: true, optional: true, sort: 'pid' },
    { key: 'user', title: 'User', width: 104, number: false, optional: true, sort: 'user' },
    { key: 'threads', title: 'Threads', width: 72, number: true, optional: true, sort: 'threads' },
    { key: 'state', title: 'State', width: 82, number: false, optional: true, sort: 'state' },
    { key: 'time', title: 'CPU time', width: 88, number: true, optional: true, sort: 'time' }
];

interface TrackedProcess extends ProcessEntry {
    /** Last CPU values, the oldest first. */
    trend: number[];
}

interface RowContent {
    trend: HTMLCanvasElement;
    indent: HTMLElement;
    toggle: HTMLButtonElement;
    name: HTMLElement;
    more: HTMLElement;
    args: HTMLElement;
}

export interface ProcessTabEvents {
    viewChanged(aChange: Partial<ViewState>): void;
    terminate(aInfo: ProcessInfo): void;
}

export class ProcessTab implements ListTab {
    public readonly table: VirtualTable<ListRow, RowContent>;
    public readonly options: HTMLElement;
    private readonly processes = new Map<number, TrackedProcess>();
    private rows: ListRow[] = [];
    private view: ViewState | null = null;
    private filter = '';
    private readonly folded = new Set<string>();
    private cpuMode: CpuMode = 'core';
    private cores: CoreSample[] = [];
    private memoryTotal = 0;
    private readonly ghosts = new CoreGhosts();
    private matching = 0;
    private startsAgain = false;
    /** The past instant shown, null when live. */
    private past: Snapshot | null = null;

    private readonly group = new Segmented<GroupKey>('Group by', [
        ['none', 'None', 'One list'],
        ['user', 'User', 'The processes of each user, with their total'],
        ['core', 'Core', 'What runs on each core now; a process may be on several']
    ], aValue => this.events.viewChanged({ group: aValue }));
    private readonly treeButton = element('button', 'switch', 'Tree');
    private readonly clearButton = element('button', 'switch', 'Clear ghosts');

    public constructor(private readonly events: ProcessTabEvents) {
        this.treeButton.title = 'Each process under its parent';
        this.treeButton.addEventListener('click', () => this.events.viewChanged({ tree: this.view?.tree !== true }));
        this.clearButton.title = 'Forget the processes that no longer run on the cores';
        this.clearButton.addEventListener('click', () => {
            this.ghosts.clear();
            this.rebuild();
        });
        this.options = element('div', 'grouping',
            this.clearButton, element('span', 'dim', 'Group by'), this.group.root, this.treeButton);
        this.table = new VirtualTable<ListRow, RowContent>({
            name: 'processes',
            columns: COLUMNS,
            createRow: aCells => this.createRow(aCells),
            fillRow: (aRow, aCells, aContent, aRoot, aSelected) => aRow.kind === 'group'
                ? this.fillGroup(aRow, aCells, aContent, aRoot)
                : this.fillProcess(aRow, aCells, aContent, aRoot, aSelected),
            context: aRow => aRow.kind === 'group'
                ? null
                : { webviewSection: 'process', pid: aRow.entry.info.pid, start: aRow.entry.info.start },
            sortBy: aKey => this.sortBy(aKey as SortKey),
            released: () => this.rebuild(),
            foldState: aRow => (aRow.kind === 'group' ? aRow.count + aRow.past : aRow.descendants) > 0 ? aRow.folded : null,
            toggleFold: aRow => this.toggleFold(aRow.key),
            isHead: aRow => aRow.kind === 'group',
            remove: aRow => {
                if (aRow.kind === 'process') {
                    this.events.terminate(aRow.entry.info);
                }
            }
        });
    }

    public get count(): string {
        return this.filter.trim() === '' ? `${this.processes.size} processes` : `${this.matching} of ${this.processes.size}`;
    }

    public setFilter(aFilter: string): void {
        this.filter = aFilter;
        this.rebuild();
    }

    /** Name of a running process, empty when it is not known. */
    public nameOf(aPid: number): string {
        return this.processes.get(aPid)?.info.name ?? '';
    }

    /** Selects a process wherever it is in the list. */
    public goTo(aPid: number): boolean {
        this.folded.clear();
        this.rebuild();
        const row = this.rows.find(aRow => aRow.kind === 'process' && aRow.entry.info.pid === aPid);
        if (row) {
            this.table.reveal(row);
        }
        return row !== undefined;
    }

    public get hasKernelThreads(): boolean {
        return [...this.processes.values()].some(aProcess => aProcess.info.kernel);
    }

    public setView(aView: ViewState): void {
        if (aView.group === 'core') {
            this.ghosts.expire(aView.ghosts === UNTIL_CLEARED ? Infinity : aView.ghosts * 1000, this.table.selected);
        } else {
            this.ghosts.reset();
        }
        this.view = aView;
        this.group.set(aView.group);
        this.treeButton.disabled = aView.group === 'core';
        this.treeButton.setAttribute('aria-pressed', String(aView.tree && aView.group !== 'core'));
        // Grouped by user, the head of the group already names the user
        this.table.setColumns(aView.columns.filter(aColumn => aColumn !== 'user' || aView.group !== 'user'));
        this.table.setSort(aView.sort, aView.descending);
        if (this.past) {
            // The ghosts of that moment, if they were not asked for until now
            this.showPast(this.past);
        } else {
            this.rebuild();
        }
    }

    /** The live samples start again. What is shown stays until the first one, rather than an empty list. */
    public startAgain(): void {
        this.past = null;
        this.startsAgain = true;
    }

    private clear(): void {
        this.startsAgain = false;
        this.past = null;
        this.processes.clear();
        this.ghosts.reset();
    }

    /** Shows a recorded instant, with the ghosts and the trends it had. */
    public showPast(aSnapshot: Snapshot): void {
        this.clear();
        this.past = aSnapshot;
        const { metrics } = aSnapshot;
        this.cores = metrics.cpu?.cores ?? [];
        this.memoryTotal = metrics.memory?.total ?? 0;
        const infos = new Map(aSnapshot.infos.map(aInfo => [aInfo.pid, aInfo]));
        const entries = (aUsages: readonly ProcessUsage[]): ProcessEntry[] => aUsages.flatMap(aUsage => {
            const info = infos.get(aUsage.pid);
            return info ? [{ info: info, usage: aUsage }] : [];
        });
        const before = aSnapshot.before.slice(1 - TREND_POINTS).map(aFrame => new Map(aFrame.usages.map(aUsage => [aUsage.pid, aUsage.cpu])));
        for (const { info, usage } of entries(aSnapshot.usages)) {
            this.processes.set(info.pid, {
                info: info, usage: usage, trend: [...before.map(aFrame => aFrame.get(info.pid) ?? 0), usage.cpu]
            });
        }
        if (this.view?.group === 'core') {
            for (const frame of aSnapshot.before) {
                this.ghosts.update(entries(frame.usages), frame.time, this.keepMs(), this.table.selected);
            }
            this.ghosts.update(this.processes.values(), metrics.time, this.keepMs(), this.table.selected);
        }
        this.rebuild();
    }

    public setCpuMode(aMode: CpuMode): void {
        this.cpuMode = aMode;
        this.table.render();
    }

    /** aTime: that of the sample, on the clock of the machine. */
    public update(aUpdate: ProcessUpdate, aTime: number, aCores: CoreSample[], aMemoryTotal: number): void {
        if (this.startsAgain) {
            this.clear();
        }
        this.cores = aCores;
        this.memoryTotal = aMemoryTotal;
        const infos = new Map(aUpdate.infos.map(aInfo => [aInfo.pid, aInfo]));
        const running = new Set<number>();
        for (const usage of aUpdate.usages) {
            const known = this.processes.get(usage.pid);
            const info = infos.get(usage.pid) ?? known?.info;
            if (!info) {
                continue;
            }
            running.add(usage.pid);
            // The same pid with another start is another process
            const trend = known && known.info.start === info.start ? known.trend : [];
            trend.push(usage.cpu);
            if (trend.length > TREND_POINTS) {
                trend.shift();
            }
            this.processes.set(usage.pid, { info: info, usage: usage, trend: trend });
        }
        for (const pid of this.processes.keys()) {
            if (!running.has(pid)) {
                this.processes.delete(pid);
                // Another process may get this pid: it must not start folded
                for (const key of this.folded) {
                    if (key.endsWith(`p${pid}`)) {
                        this.folded.delete(key);
                    }
                }
            }
        }
        if (this.view?.group === 'core') {
            this.ghosts.update(this.processes.values(), aTime, this.keepMs(), this.table.selected);
        }
        if (this.table.isHeld) {
            this.table.render();
        } else {
            this.rebuild();
        }
    }

    private keepMs(): number {
        const seconds = this.view?.ghosts ?? 0;
        return seconds === UNTIL_CLEARED ? Infinity : seconds * 1000;
    }

    private sortBy(aKey: SortKey): void {
        if (this.view) {
            this.events.viewChanged({ sort: aKey, descending: aKey === this.view.sort ? !this.view.descending : defaultDescending(aKey) });
        }
    }

    private rebuild(): void {
        const { view } = this;
        if (!view) {
            return;
        }
        this.rows = listProcesses(this.processes.values(), { ...view, filter: this.filter, folded: this.folded }, this.cores, this.ghosts.list());
        this.clearButton.hidden = view.group !== 'core' || view.ghosts !== UNTIL_CLEARED || this.ghosts.pastCount === 0;
        this.matching = new Set(this.rows.flatMap(aRow => aRow.kind === 'process' && aRow.matches ? [aRow.entry.info.pid] : [])).size;
        this.table.setRows(this.rows, this.processes.size === 0 ? '' : 'No process matches this filter.');
    }

    private createRow(aCells: Cells): RowContent {
        const content: RowContent = {
            trend: element('canvas', 'trend'), indent: element('span', 'indent'), toggle: element('button', 'toggle'),
            name: element('span', 'name'), more: element('span', 'more'), args: element('span', 'args dim')
        };
        content.toggle.tabIndex = -1;
        aCells.trend.append(content.trend);
        aCells.command.append(content.indent, content.toggle, content.name, content.more, content.args);
        return content;
    }

    private setToggle(aContent: RowContent, aDepth: number, aShown: boolean, aFoldable: boolean, aFolded: boolean): void {
        aContent.indent.style.width = `${aDepth * INDENT}px`;
        aContent.toggle.hidden = !aShown;
        aContent.toggle.style.visibility = aFoldable ? 'visible' : 'hidden';
        aContent.toggle.classList.toggle('folded', aFolded);
        setTitle(aContent.toggle, aFolded ? 'Unfold' : 'Fold');
    }

    private fillGroup(aRow: GroupRow, aCells: Cells, aContent: RowContent, aRoot: HTMLElement): void {
        const byCore = aRow.memory === null;
        aRoot.classList.add('group');
        aRoot.classList.remove('parent-only', 'ended', 'past');
        aRoot.style.opacity = '';
        this.setToggle(aContent, 0, true, aRow.count + aRow.past > 0, aRow.folded);
        setText(aContent.name, aRow.title);
        setText(aContent.more, '');
        const past = aRow.past > 0 ? `, ${aRow.past} ${aRow.past === 1 ? 'ghost' : 'ghosts'}` : '';
        setText(aContent.args, `${aRow.count} ${byCore ? 'active' : aRow.count === 1 ? 'process' : 'processes'}${past}`);
        setTitle(aCells.command, '');
        setText(aCells.cpu, formatProcessCpu(byCore ? aRow.cpu : this.shownCpu(aRow.cpu)));
        aCells.cpu.classList.remove('dim');
        aCells.cpu.style.backgroundColor = '';
        setText(aCells.memory, aRow.memory === null ? '' : formatBytes(aRow.memory));
        setText(aCells.share, aRow.memory === null ? '' : this.memoryShare(aRow.memory));
        for (const key of ['pid', 'user', 'threads', 'state', 'time'] as const) {
            setText(aCells[key], '');
        }
        this.drawTrend(aContent.trend, []);
    }

    private fillProcess(aRow: ProcessRow, aCells: Cells, aContent: RowContent, aRoot: HTMLElement, aSelected: boolean): void {
        const { info } = aRow.entry;
        const running = this.processes.get(info.pid);
        // The ghost of an ended process must not take the figures of the one that got its pid
        const process = running?.info.start === info.start ? running : undefined;
        const usage = process?.usage ?? aRow.entry.usage;
        const byCore = this.view?.group === 'core';
        aRoot.classList.remove('group');
        aRoot.classList.toggle('parent-only', !aRow.matches);
        aRoot.classList.toggle('ended', process === undefined && aRow.age === 0);
        aRoot.classList.toggle('past', aRow.age > 0);
        aRoot.style.opacity = aRow.age > 0 && !aSelected ? this.ghostOpacity(aRow.age) : '';
        this.setToggle(aContent, aRow.depth, this.view?.tree === true && !byCore, aRow.descendants > 0, aRow.folded);
        setText(aContent.name, info.name);
        const since = `${Math.max(1, Math.round(aRow.age / 1000))} s ago`;
        setText(aContent.more, aRow.folded ? `+${aRow.descendants}` : aRow.age === 0 ? '' : process ? since : `ended, ${since}`);
        setText(aContent.args, commandArguments(info));
        setTitle(aCells.command, info.command || info.name);

        // Under a core: the share of that core. The list may be held still by the menu: elsewhere the last value is taken
        const cpu = byCore ? aRow.cpu : usage.cpu;
        setText(aCells.cpu, formatProcessCpu(byCore ? cpu : this.shownCpu(cpu)));
        aCells.cpu.classList.toggle('dim', cpu < 0.05 || aRow.age > 0);
        // A tint to find the busy ones without reading: light from 1%, full at one core
        aCells.cpu.style.backgroundColor = cpu < 1 || aRow.age > 0
            ? ''
            : `color-mix(in srgb, var(--series-1) ${Math.round(Math.min(50, 5 + cpu * 0.45))}%, transparent)`;
        setText(aCells.memory, formatBytes(usage.rss));
        setText(aCells.share, this.memoryShare(usage.rss));
        setText(aCells.pid, String(info.pid));
        setText(aCells.user, info.user);
        setTitle(aCells.user, info.user);
        setText(aCells.threads, String(usage.threads));
        setText(aCells.state, process ? STATES[usage.state] ?? usage.state : 'ended');
        aCells.state.classList.toggle('dim', !NOTABLE_STATES.has(usage.state));
        setText(aCells.time, formatCpuTime(usage.cpuTime));
        if (this.table.isShown('trend')) {
            this.drawTrend(aContent.trend, process?.trend ?? []);
        }
    }

    /** A ghost fades until it goes. Kept until cleared, it stays as it is. */
    private ghostOpacity(aAge: number): string {
        const keep = this.keepMs();
        return Number.isFinite(keep) && keep > 0 ? Math.max(0.35, 0.75 - 0.4 * aAge / keep).toFixed(2) : '0.6';
    }

    private memoryShare(aBytes: number): string {
        return this.memoryTotal > 0 ? (aBytes * 100 / this.memoryTotal).toFixed(1) : '';
    }

    private shownCpu(aCpu: number): number {
        return this.cpuMode === 'machine' ? aCpu / Math.max(1, this.cores.length) : aCpu;
    }

    /** The shape of the last values; the figure next to it gives the scale. */
    private drawTrend(aCanvas: HTMLCanvasElement, aValues: readonly number[]): void {
        const ratio = window.devicePixelRatio || 1;
        const width = 64;
        const height = 16;
        if (aCanvas.width !== Math.round(width * ratio)) {
            aCanvas.width = Math.round(width * ratio);
            aCanvas.height = Math.round(height * ratio);
        }
        const context = aCanvas.getContext('2d');
        if (!context) {
            return;
        }
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
        context.clearRect(0, 0, width, height);
        const peak = Math.max(...aValues, 0);
        if (peak < 0.05) {
            return;
        }
        // A process that barely works must not look busy
        const top = Math.max(10, peak);
        const step = width / (TREND_POINTS - 1);
        const start = width - (aValues.length - 1) * step;
        context.beginPath();
        aValues.forEach((aValue, aIndex) => {
            context.lineTo(start + aIndex * step, height - 1 - aValue / top * (height - 2));
        });
        const style = getComputedStyle(aCanvas);
        context.strokeStyle = style.color;
        context.lineWidth = 1.25;
        context.lineJoin = 'round';
        context.stroke();
        context.lineTo(width, height);
        context.lineTo(start, height);
        context.globalAlpha = 0.18;
        context.fillStyle = style.color;
        context.fill();
        context.globalAlpha = 1;
    }

    private toggleFold(aKey: string): void {
        if (!this.folded.delete(aKey)) {
            this.folded.add(aKey);
        }
        this.rebuild();
    }
}
