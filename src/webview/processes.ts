import { formatBytes, formatCpuTime, formatProcessCpu } from '../core/format';
import { CoreGhosts } from '../core/coreGhosts';
import { CoreSample, ProcessInfo, ProcessUsage } from '../core/model';
import {
    GroupKey, GroupRow, ListRow, ProcessEntry, ProcessRow, SortKey, commandArguments, defaultDescending, listProcesses
} from '../core/processList';
import { Snapshot } from '../core/recording';
import { CpuMode, OptionalColumn, ProcessUpdate, UNTIL_CLEARED, ViewState } from '../shared/messages';
import { Segmented, element, setText, setTitle } from './dom';

/** Same height as in the style sheet. */
const ROW_HEIGHT = 26;
/** Rows drawn outside the visible part, for a scroll without blanks. */
const MARGIN_ROWS = 8;
const TREND_POINTS = 40;
const INDENT = 16;
const NARROW_WIDTH = 620;
/** The menu of VS Code does not tell when it closes: the list starts moving again after that at the latest. */
const MENU_TIMEOUT_MS = 20_000;

const STATES: Record<string, string> = {
    R: 'running', S: 'sleeping', D: 'disk wait', Z: 'zombie', T: 'stopped', t: 'traced', I: 'idle', X: 'dead', P: 'parked'
};
/** States worth noticing among hundreds of sleeping processes. */
const NOTABLE_STATES = new Set(['R', 'D', 'Z', 'T', 't']);

type ColumnKey = SortKey | OptionalColumn;

interface Column {
    key: ColumnKey;
    title: string;
    width: string;
    number: boolean;
    /** Always shown otherwise. */
    optional: OptionalColumn | null;
    sort: SortKey | null;
}

const COLUMNS: Column[] = [
    { key: 'command', title: 'Name', width: 'minmax(0, 1fr)', number: false, optional: null, sort: 'command' },
    { key: 'cpu', title: 'CPU %', width: '76px', number: true, optional: null, sort: 'cpu' },
    { key: 'trend', title: '', width: '80px', number: false, optional: 'trend', sort: null },
    { key: 'memory', title: 'Memory', width: '84px', number: true, optional: null, sort: 'memory' },
    { key: 'share', title: 'Mem %', width: '62px', number: true, optional: 'share', sort: 'memory' },
    { key: 'pid', title: 'PID', width: '76px', number: true, optional: 'pid', sort: 'pid' },
    { key: 'user', title: 'User', width: '104px', number: false, optional: 'user', sort: 'user' },
    { key: 'threads', title: 'Threads', width: '72px', number: true, optional: 'threads', sort: 'threads' },
    { key: 'state', title: 'State', width: '82px', number: false, optional: 'state', sort: 'state' },
    { key: 'time', title: 'CPU time', width: '88px', number: true, optional: 'time', sort: 'time' }
];

interface TrackedProcess extends ProcessEntry {
    /** Last CPU values, the oldest first. */
    trend: number[];
}

interface RowView {
    root: HTMLElement;
    cells: Record<ColumnKey, HTMLElement>;
    trend: HTMLCanvasElement;
    indent: HTMLElement;
    toggle: HTMLButtonElement;
    name: HTMLElement;
    more: HTMLElement;
    args: HTMLElement;
    row: ListRow | null;
    context: string;
}

export interface ProcessTableEvents {
    viewChanged(aChange: Partial<ViewState>): void;
    terminate(aInfo: ProcessInfo): void;
}

export class ProcessTable {
    public readonly root = element('section', 'processes');
    private readonly processes = new Map<number, TrackedProcess>();
    private rows: ListRow[] = [];
    private view: ViewState | null = null;
    private filter = '';
    private readonly folded = new Set<string>();
    private cpuMode: CpuMode = 'core';
    private cores: CoreSample[] = [];
    private memoryTotal = 0;
    private readonly ghosts = new CoreGhosts();
    private selected: string | null = null;
    private menuTimer: number | undefined;
    private menuOpen = false;
    private menuArmed = false;
    private narrow = false;
    private startsAgain = false;
    /** The past instant shown, null when live. */
    private past: Snapshot | null = null;
    /** Height hidden by the bar at the bottom of the page. */
    public bottomInset = 0;

    private readonly count = element('span', 'count dim');
    private readonly search = element('input');
    private readonly group = new Segmented<GroupKey>('Group by', [
        ['none', 'None', 'One list'],
        ['user', 'User', 'The processes of each user, with their total'],
        ['core', 'Core', 'What runs on each core now; a process may be on several']
    ], aValue => this.events.viewChanged({ group: aValue }));
    private readonly treeButton = element('button', 'switch', 'Tree');
    private readonly clearButton = element('button', 'switch', 'Clear ghosts');
    private readonly head = element('div', 'table-head table-grid');
    private readonly headers = new Map<ColumnKey, HTMLElement>();
    private readonly rowHost = element('div', 'table-rows');
    private readonly empty = element('div', 'empty dim', 'No process matches this filter.');
    private readonly pool: RowView[] = [];

    public constructor(private readonly events: ProcessTableEvents) {
        this.search.type = 'search';
        this.search.placeholder = 'Filter by name, command, user or PID';
        this.search.setAttribute('aria-label', 'Filter the processes');
        this.search.addEventListener('input', () => {
            this.filter = this.search.value;
            this.rebuild();
        });
        this.treeButton.title = 'Each process under its parent';
        this.treeButton.addEventListener('click', () => this.events.viewChanged({ tree: this.view?.tree !== true }));
        this.clearButton.title = 'Forget the processes that no longer run on the cores';
        this.clearButton.addEventListener('click', () => {
            this.ghosts.clear();
            this.rebuild();
        });
        const toolbar = element('div', 'toolbar', this.search, this.count,
            element('div', 'grouping', this.clearButton, element('span', 'dim', 'Group by'), this.group.root, this.treeButton));
        for (const column of COLUMNS) {
            const { sort } = column;
            const cell = element('button', `head-cell ${column.number ? 'number' : ''} column-${column.key}`, column.title);
            cell.disabled = sort === null;
            if (sort) {
                cell.addEventListener('click', () => this.sortBy(sort));
            }
            this.headers.set(column.key, cell);
            this.head.append(cell);
        }
        this.empty.hidden = true;
        this.rowHost.tabIndex = 0;
        this.rowHost.setAttribute('role', 'listbox');
        this.rowHost.setAttribute('aria-label', 'Processes');
        this.root.append(element('div', 'sticky', toolbar, this.head), this.rowHost, this.empty);

        this.rowHost.addEventListener('click', aEvent => this.onClick(aEvent));
        this.rowHost.addEventListener('contextmenu', aEvent => this.onMenu(aEvent));
        this.rowHost.addEventListener('keydown', aEvent => this.onKey(aEvent));
        const closeMenu = (): void => this.closeMenu();
        document.addEventListener('pointermove', closeMenu);
        document.addEventListener('pointerdown', closeMenu);
        document.addEventListener('keydown', closeMenu);
        window.addEventListener('scroll', () => this.render(), { passive: true });
        window.addEventListener('resize', () => {
            if (this.view && this.narrow !== window.innerWidth < NARROW_WIDTH) {
                this.setView(this.view);
            } else {
                this.render();
            }
        });
    }

    public get hasKernelThreads(): boolean {
        return [...this.processes.values()].some(aProcess => aProcess.info.kernel);
    }

    public setView(aView: ViewState): void {
        if (aView.group === 'core') {
            this.ghosts.expire(aView.ghosts === UNTIL_CLEARED ? Infinity : aView.ghosts * 1000, this.selected);
        } else {
            this.ghosts.reset();
        }
        this.view = aView;
        this.group.set(aView.group);
        this.treeButton.disabled = aView.group === 'core';
        this.treeButton.setAttribute('aria-pressed', String(aView.tree && aView.group !== 'core'));
        // In a narrow tab the name needs the room
        this.narrow = window.innerWidth < NARROW_WIDTH;
        // Grouped by user, the head of the group already names the user
        const shown = COLUMNS.filter(aColumn => aColumn.optional === null
            || (!this.narrow && aView.columns.includes(aColumn.optional) && !(aColumn.key === 'user' && aView.group === 'user')));
        this.root.style.setProperty('--columns', shown.map(aColumn => aColumn.width).join(' '));
        for (const column of COLUMNS) {
            this.root.classList.toggle(`no-${column.key}`, !shown.includes(column));
        }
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
                this.ghosts.update(entries(frame.usages), frame.time, this.keepMs(), this.selected);
            }
            this.ghosts.update(this.processes.values(), metrics.time, this.keepMs(), this.selected);
        }
        this.rebuild();
    }

    public setCpuMode(aMode: CpuMode): void {
        this.cpuMode = aMode;
        this.render();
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
            this.ghosts.update(this.processes.values(), aTime, this.keepMs(), this.selected);
        }
        if (this.menuOpen) {
            this.render();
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
        const processRows = this.rows.filter((aRow): aRow is ProcessRow => aRow.kind === 'process');
        if (this.filter.trim() === '') {
            setText(this.count, `${this.processes.size} processes`);
        } else {
            const matching = new Set(processRows.filter(aRow => aRow.matches).map(aRow => aRow.entry.info.pid)).size;
            setText(this.count, `${matching} of ${this.processes.size}`);
        }
        const sorted = COLUMNS.find(aColumn => aColumn.sort === view.sort);
        for (const [key, header] of this.headers) {
            header.dataset.sort = key !== sorted?.key ? '' : view.descending ? 'descending' : 'ascending';
        }
        this.empty.hidden = this.rows.length > 0 || this.processes.size === 0;
        this.rowHost.style.height = `${this.rows.length * ROW_HEIGHT}px`;
        this.render();
    }

    /** Only the rows on screen exist in the page. */
    private render(): void {
        const top = this.rowHost.getBoundingClientRect().top;
        const first = Math.max(0, Math.floor(-top / ROW_HEIGHT) - MARGIN_ROWS);
        const last = Math.min(this.rows.length, Math.ceil((window.innerHeight - top) / ROW_HEIGHT) + MARGIN_ROWS);
        const count = Math.max(0, last - first);
        while (this.pool.length < count) {
            const view = this.createRow();
            this.pool.push(view);
            this.rowHost.append(view.root);
        }
        this.pool.forEach((aView, aIndex) => {
            aView.root.hidden = aIndex >= count;
            if (aIndex < count) {
                this.fillRow(aView, this.rows[first + aIndex], first + aIndex);
            }
        });
    }

    private createRow(): RowView {
        const cells = Object.fromEntries(COLUMNS.map(aColumn =>
            [aColumn.key, element('span', `cell ${aColumn.number ? 'number' : ''} column-${aColumn.key}`)])) as Record<ColumnKey, HTMLElement>;
        const trend = element('canvas', 'trend');
        const indent = element('span', 'indent');
        const toggle = element('button', 'toggle');
        toggle.tabIndex = -1;
        const name = element('span', 'name');
        const more = element('span', 'more');
        const args = element('span', 'args dim');
        cells.trend.append(trend);
        cells.command.append(indent, toggle, name, more, args);
        const root = element('div', 'table-row table-grid', ...COLUMNS.map(aColumn => cells[aColumn.key]));
        root.setAttribute('role', 'option');
        return { root: root, cells: cells, trend: trend, indent: indent, toggle: toggle, name: name, more: more, args: args, row: null, context: '' };
    }

    private fillRow(aView: RowView, aRow: ListRow, aIndex: number): void {
        const { root } = aView;
        aView.row = aRow;
        root.id = `row-${aRow.key}`;
        root.style.transform = `translateY(${aIndex * ROW_HEIGHT}px)`;
        root.classList.toggle('group', aRow.kind === 'group');
        root.classList.toggle('selected', aRow.key === this.selected);
        root.setAttribute('aria-selected', String(aRow.key === this.selected));
        if (aRow.kind === 'group') {
            this.fillGroup(aView, aRow);
        } else {
            this.fillProcess(aView, aRow);
        }
    }

    private setContext(aView: RowView, aContext: string): void {
        if (aContext !== aView.context) {
            aView.context = aContext;
            aView.root.dataset.vscodeContext = aContext;
        }
    }

    private setToggle(aView: RowView, aDepth: number, aShown: boolean, aFoldable: boolean, aFolded: boolean): void {
        aView.indent.style.width = `${aDepth * INDENT}px`;
        aView.toggle.hidden = !aShown;
        aView.toggle.style.visibility = aFoldable ? 'visible' : 'hidden';
        aView.toggle.classList.toggle('folded', aFolded);
        setTitle(aView.toggle, aFolded ? 'Unfold' : 'Fold');
    }

    private fillGroup(aView: RowView, aRow: GroupRow): void {
        const { root, cells } = aView;
        const byCore = aRow.memory === null;
        root.classList.remove('parent-only', 'ended', 'past');
        root.style.opacity = '';
        this.setContext(aView, '{}');
        this.setToggle(aView, 0, true, aRow.count + aRow.past > 0, aRow.folded);
        setText(aView.name, aRow.title);
        setText(aView.more, '');
        const past = aRow.past > 0 ? `, ${aRow.past} ${aRow.past === 1 ? 'ghost' : 'ghosts'}` : '';
        setText(aView.args, `${aRow.count} ${byCore ? 'active' : aRow.count === 1 ? 'process' : 'processes'}${past}`);
        setTitle(cells.command, '');
        setText(cells.cpu, formatProcessCpu(byCore ? aRow.cpu : this.shownCpu(aRow.cpu)));
        cells.cpu.classList.remove('dim');
        cells.cpu.style.backgroundColor = '';
        setText(cells.memory, aRow.memory === null ? '' : formatBytes(aRow.memory));
        setText(cells.share, aRow.memory === null ? '' : this.memoryShare(aRow.memory));
        for (const key of ['pid', 'user', 'threads', 'state', 'time'] as const) {
            setText(cells[key], '');
        }
        this.drawTrend(aView.trend, []);
    }

    private fillProcess(aView: RowView, aRow: ProcessRow): void {
        const { info } = aRow.entry;
        const running = this.processes.get(info.pid);
        // The ghost of an ended process must not take the figures of the one that got its pid
        const process = running?.info.start === info.start ? running : undefined;
        const usage = process?.usage ?? aRow.entry.usage;
        const { root, cells } = aView;
        const byCore = this.view?.group === 'core';
        root.classList.toggle('parent-only', !aRow.matches);
        root.classList.toggle('ended', process === undefined && aRow.age === 0);
        root.classList.toggle('past', aRow.age > 0);
        root.style.opacity = aRow.age > 0 && aRow.key !== this.selected ? this.ghostOpacity(aRow.age) : '';
        this.setContext(aView, JSON.stringify({ webviewSection: 'process', pid: info.pid, start: info.start }));
        this.setToggle(aView, aRow.depth, this.view?.tree === true && !byCore, aRow.descendants > 0, aRow.folded);
        setText(aView.name, info.name);
        const since = `${Math.max(1, Math.round(aRow.age / 1000))} s ago`;
        setText(aView.more, aRow.folded ? `+${aRow.descendants}` : aRow.age === 0 ? '' : process ? since : `ended, ${since}`);
        setText(aView.args, commandArguments(info));
        setTitle(cells.command, info.command || info.name);

        // Under a core: the share of that core. The list may be held still by the menu: elsewhere the last value is taken
        const cpu = byCore ? aRow.cpu : usage.cpu;
        setText(cells.cpu, formatProcessCpu(byCore ? cpu : this.shownCpu(cpu)));
        cells.cpu.classList.toggle('dim', cpu < 0.05 || aRow.age > 0);
        // A tint to find the busy ones without reading: light from 1%, full at one core
        cells.cpu.style.backgroundColor = cpu < 1 || aRow.age > 0
            ? ''
            : `color-mix(in srgb, var(--series-1) ${Math.round(Math.min(50, 5 + cpu * 0.45))}%, transparent)`;
        setText(cells.memory, formatBytes(usage.rss));
        setText(cells.share, this.memoryShare(usage.rss));
        setText(cells.pid, String(info.pid));
        setText(cells.user, info.user);
        setTitle(cells.user, info.user);
        setText(cells.threads, String(usage.threads));
        setText(cells.state, process ? STATES[usage.state] ?? usage.state : 'ended');
        cells.state.classList.toggle('dim', !NOTABLE_STATES.has(usage.state));
        setText(cells.time, formatCpuTime(usage.cpuTime));
        if (this.view?.columns.includes('trend')) {
            this.drawTrend(aView.trend, process?.trend ?? []);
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

    private rowAt(aTarget: EventTarget | null): ListRow | null {
        const root = aTarget instanceof Element ? aTarget.closest('.table-row') : null;
        return root ? this.pool.find(aView => aView.root === root)?.row ?? null : null;
    }

    private onClick(aEvent: MouseEvent): void {
        const row = this.rowAt(aEvent.target);
        if (!row) {
            return;
        }
        // The whole head of a group folds it: there is nothing else to do with it
        if (row.kind === 'group' || (aEvent.target instanceof Element && aEvent.target.closest('.toggle'))) {
            this.toggleFold(row.key);
            return;
        }
        this.select(row);
    }

    private toggleFold(aKey: string): void {
        if (!this.folded.delete(aKey)) {
            this.folded.add(aKey);
        }
        this.rebuild();
    }

    private select(aRow: ListRow): void {
        this.selected = aRow.key;
        this.rowHost.setAttribute('aria-activedescendant', `row-${aRow.key}`);
        // The menu key opens the menu on the list itself: it must know the row
        this.rowHost.dataset.vscodeContext = aRow.kind === 'process'
            ? JSON.stringify({ webviewSection: 'process', pid: aRow.entry.info.pid, start: aRow.entry.info.start })
            : '{}';
        this.render();
    }

    /** VS Code shows its own menu; the list holds still meanwhile. */
    private onMenu(aEvent: MouseEvent): void {
        const row = this.rowAt(aEvent.target);
        if (row?.kind === 'group') {
            return;
        }
        if (row) {
            this.select(row);
        }
        window.clearTimeout(this.menuTimer);
        // The events that open the menu must not count as those that follow its closing
        this.menuTimer = window.setTimeout(() => {
            this.menuTimer = window.setTimeout(() => this.closeMenu(), MENU_TIMEOUT_MS);
            this.menuArmed = true;
        }, 300);
        this.menuOpen = true;
        this.menuArmed = false;
    }

    private closeMenu(): void {
        if (this.menuOpen && this.menuArmed) {
            window.clearTimeout(this.menuTimer);
            this.menuOpen = false;
            this.rebuild();
        }
    }

    private onKey(aEvent: KeyboardEvent): void {
        const index = this.rows.findIndex(aRow => aRow.key === this.selected);
        const page = Math.max(1, Math.floor(window.innerHeight / ROW_HEIGHT) - 4);
        const moves: Record<string, number> = {
            ArrowDown: index + 1, ArrowUp: index < 0 ? 0 : index - 1, PageDown: index + page, PageUp: index - page,
            Home: 0, End: this.rows.length - 1
        };
        const row = this.rows[index];
        if (aEvent.key in moves && this.rows.length > 0) {
            const target = Math.min(this.rows.length - 1, Math.max(0, moves[aEvent.key]));
            this.select(this.rows[target]);
            this.scrollTo(target);
        } else if ((aEvent.key === 'ArrowLeft' || aEvent.key === 'ArrowRight') && row) {
            const foldable = row.kind === 'group' ? row.count + row.past > 0 : row.descendants > 0;
            if (foldable && row.folded === (aEvent.key === 'ArrowRight')) {
                this.toggleFold(row.key);
            }
        } else if (aEvent.key === 'Delete' && row?.kind === 'process') {
            this.events.terminate(row.entry.info);
        } else {
            return;
        }
        aEvent.preventDefault();
    }

    private scrollTo(aIndex: number): void {
        const sticky = this.root.querySelector('.sticky')?.getBoundingClientRect().height ?? 0;
        const top = this.rowHost.getBoundingClientRect().top + aIndex * ROW_HEIGHT;
        if (top < sticky) {
            window.scrollBy(0, top - sticky);
        } else if (top + ROW_HEIGHT > window.innerHeight - this.bottomInset) {
            window.scrollBy(0, top + ROW_HEIGHT - window.innerHeight + this.bottomInset);
        }
    }
}
