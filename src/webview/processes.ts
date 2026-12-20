import { formatBytes, formatCpuTime, formatProcessCpu } from '../core/format';
import { ProcessInfo } from '../core/model';
import { ProcessEntry, ProcessRow, SortKey, defaultDescending, listProcesses } from '../core/processList';
import { CpuMode, ProcessUpdate, ViewState } from '../shared/messages';
import { element, setText, setTitle } from './dom';

/** Same height as in the style sheet. */
const ROW_HEIGHT = 24;
/** Rows drawn outside the visible part, for a scroll without blanks. */
const MARGIN_ROWS = 8;
const TREND_POINTS = 40;
/** The menu of VS Code does not tell when it closes: the list starts moving again after that at the latest. */
const MENU_TIMEOUT_MS = 20_000;

const STATES: Record<string, string> = {
    R: 'running', S: 'sleeping', D: 'disk wait', Z: 'zombie', T: 'stopped', t: 'traced', I: 'idle', X: 'dead', P: 'parked'
};
/** States worth noticing among hundreds of sleeping processes. */
const NOTABLE_STATES = new Set(['R', 'D', 'Z', 'T', 't']);

interface Column {
    key: SortKey;
    title: string;
    className: string;
}

const COLUMNS: Column[] = [
    { key: 'pid', title: 'PID', className: 'pid number' },
    { key: 'user', title: 'User', className: 'user' },
    { key: 'cpu', title: 'CPU %', className: 'cpu number' },
    { key: 'memory', title: 'Memory', className: 'memory number' },
    { key: 'threads', title: 'Threads', className: 'threads number' },
    { key: 'state', title: 'State', className: 'state' },
    { key: 'time', title: 'CPU time', className: 'time number' },
    { key: 'command', title: 'Command', className: 'command' }
];

interface TrackedProcess extends ProcessEntry {
    /** Last CPU values, the oldest first. */
    trend: number[];
}

interface RowView {
    root: HTMLElement;
    cells: Record<SortKey, HTMLElement>;
    trend: HTMLCanvasElement;
    share: HTMLElement;
    indent: HTMLElement;
    toggle: HTMLButtonElement;
    name: HTMLElement;
    args: HTMLElement;
    more: HTMLElement;
    pid: number;
    context: string;
}

export interface ProcessTableEvents {
    viewChanged(aView: ViewState): void;
    cpuModeChanged(aMode: CpuMode): void;
    terminate(aInfo: ProcessInfo): void;
}

/** Two or more buttons, one of them pressed. */
function segmented<T extends string>(aLabel: string, aChoices: [T, string, string][], aPick: (aValue: T) => void): {
    root: HTMLElement; set(aValue: T): void;
} {
    const buttons = new Map<T, HTMLButtonElement>();
    const root = element('div', 'segmented');
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', aLabel);
    for (const [value, text, title] of aChoices) {
        const button = element('button', '', text);
        button.title = title;
        button.addEventListener('click', () => aPick(value));
        buttons.set(value, button);
        root.append(button);
    }
    return {
        root: root,
        set: aValue => buttons.forEach((aButton, aKey) => aButton.setAttribute('aria-pressed', String(aKey === aValue)))
    };
}

export class ProcessTable {
    public readonly root = element('section', 'processes');
    private readonly processes = new Map<number, TrackedProcess>();
    private rows: ProcessRow[] = [];
    private view: ViewState = { sort: 'cpu', descending: true, tree: false, kernelThreads: false };
    private filter = '';
    private readonly folded = new Set<number>();
    private cpuMode: CpuMode = 'core';
    private cores = 1;
    private memoryTotal = 0;
    private selected: number | null = null;
    private menuTimer: number | undefined;
    private menuOpen = false;

    private readonly count = element('span', 'dim');
    private readonly search = element('input');
    private readonly layout = segmented('Layout', [
        ['list', 'List', 'One flat list'],
        ['tree', 'Tree', 'Each process under its parent']
    ], aValue => this.changeView({ tree: aValue === 'tree' }));
    private readonly mode = segmented<CpuMode>('CPU percentage', [
        ['core', 'Per core', '100% is one core: a process busy on 4 cores shows 400%'],
        ['machine', 'Whole machine', '100% is all the cores together']
    ], aValue => this.events.cpuModeChanged(aValue));
    private readonly kernelBox = element('input');
    private readonly kernelLabel = element('label', 'check', this.kernelBox, 'Kernel threads');
    private readonly endButton = element('button', 'action', 'Terminate…');
    private readonly headers = new Map<SortKey, HTMLElement>();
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
        this.kernelBox.type = 'checkbox';
        this.kernelBox.addEventListener('change', () => this.changeView({ kernelThreads: this.kernelBox.checked }));
        this.endButton.title = 'Ask the selected process to end (Delete)';
        this.endButton.addEventListener('click', () => this.terminateSelected());

        const toolbar = element('div', 'toolbar',
            element('h2', '', 'Processes'), this.count, this.search, this.layout.root, this.mode.root, this.kernelLabel, this.endButton);
        const head = element('div', 'table-head table-grid');
        for (const column of COLUMNS) {
            const button = element('button', `head-cell ${column.className}`, column.title);
            button.addEventListener('click', () => this.sortBy(column.key));
            this.headers.set(column.key, button);
            head.append(button);
            if (column.key === 'cpu') {
                head.append(element('span', 'trend-cell'));
            } else if (column.key === 'memory') {
                head.append(element('span', 'head-cell share number', '%'));
            }
        }
        this.empty.hidden = true;
        this.rowHost.tabIndex = 0;
        this.rowHost.setAttribute('role', 'listbox');
        this.rowHost.setAttribute('aria-label', 'Processes');
        this.root.append(element('div', 'sticky', toolbar, head), this.rowHost, this.empty);

        this.rowHost.addEventListener('click', aEvent => this.onClick(aEvent));
        this.rowHost.addEventListener('contextmenu', aEvent => this.onMenu(aEvent));
        this.rowHost.addEventListener('keydown', aEvent => this.onKey(aEvent));
        const closeMenu = (): void => this.closeMenu();
        document.addEventListener('pointermove', closeMenu);
        document.addEventListener('pointerdown', closeMenu);
        document.addEventListener('keydown', closeMenu);
        window.addEventListener('scroll', () => this.render(), { passive: true });
        window.addEventListener('resize', () => this.render());
    }

    public initialize(aView: ViewState, aCpuMode: CpuMode): void {
        this.view = { ...aView };
        this.setCpuMode(aCpuMode);
        this.rebuild();
    }

    public setCpuMode(aMode: CpuMode): void {
        this.cpuMode = aMode;
        this.mode.set(aMode);
        this.render();
    }

    public update(aUpdate: ProcessUpdate, aCores: number, aMemoryTotal: number): void {
        this.cores = Math.max(1, aCores);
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
                this.folded.delete(pid);
            }
        }
        if (this.menuOpen) {
            this.render();
        } else {
            this.rebuild();
        }
    }

    private changeView(aChange: Partial<ViewState>): void {
        this.view = { ...this.view, ...aChange };
        this.events.viewChanged(this.view);
        this.rebuild();
    }

    private sortBy(aKey: SortKey): void {
        this.changeView({ sort: aKey, descending: aKey === this.view.sort ? !this.view.descending : defaultDescending(aKey) });
    }

    private rebuild(): void {
        this.rows = listProcesses(this.processes.values(), { ...this.view, filter: this.filter, folded: this.folded });
        this.layout.set(this.view.tree ? 'tree' : 'list');
        this.kernelBox.checked = this.view.kernelThreads;
        let threads = 0;
        let runningCount = 0;
        let kernelCount = 0;
        for (const { info, usage } of this.processes.values()) {
            threads += usage.threads;
            runningCount += usage.state === 'R' ? 1 : 0;
            kernelCount += info.kernel ? 1 : 0;
        }
        // A container sees no kernel thread: nothing to offer
        this.kernelLabel.hidden = kernelCount === 0;
        const matching = this.rows.filter(aRow => aRow.matches).length;
        setText(this.count, this.filter.trim() === ''
            ? `${this.processes.size} processes, ${threads} threads, ${runningCount} running`
            : `${matching} of ${this.processes.size} processes`);
        for (const [key, header] of this.headers) {
            header.dataset.sort = key !== this.view.sort ? '' : this.view.descending ? 'descending' : 'ascending';
        }
        this.empty.hidden = this.rows.length > 0 || this.processes.size === 0;
        this.rowHost.style.height = `${this.rows.length * ROW_HEIGHT}px`;
        if (this.selected !== null && !this.processes.has(this.selected)) {
            this.selected = null;
        }
        this.endButton.disabled = this.selected === null;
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
        const cells = Object.fromEntries(COLUMNS.map(aColumn => [aColumn.key, element('span', `cell ${aColumn.className}`)])) as
            Record<SortKey, HTMLElement>;
        const trend = element('canvas', 'trend');
        const share = element('span', 'cell share number dim');
        const indent = element('span', 'indent');
        const toggle = element('button', 'toggle');
        toggle.tabIndex = -1;
        const name = element('span', 'name');
        const args = element('span', 'args dim');
        const more = element('span', 'more');
        cells.command.append(indent, toggle, name, more, args);
        const root = element('div', 'table-row table-grid');
        root.setAttribute('role', 'option');
        for (const column of COLUMNS) {
            root.append(cells[column.key]);
            if (column.key === 'cpu') {
                root.append(element('span', 'trend-cell', trend));
            } else if (column.key === 'memory') {
                root.append(share);
            }
        }
        return {
            root: root, cells: cells, trend: trend, share: share, indent: indent, toggle: toggle, name: name, args: args, more: more,
            pid: -1, context: ''
        };
    }

    private fillRow(aView: RowView, aRow: ProcessRow, aIndex: number): void {
        const { info } = aRow.entry;
        const process = this.processes.get(info.pid);
        const usage = process?.usage ?? aRow.entry.usage;
        const { root, cells } = aView;
        aView.pid = info.pid;
        root.id = `process-${info.pid}`;
        root.style.transform = `translateY(${aIndex * ROW_HEIGHT}px)`;
        root.classList.toggle('odd', aIndex % 2 === 1);
        root.classList.toggle('selected', info.pid === this.selected);
        root.classList.toggle('parent-only', !aRow.matches);
        root.classList.toggle('ended', process === undefined);
        root.setAttribute('aria-selected', String(info.pid === this.selected));
        const context = JSON.stringify({ webviewSection: 'process', pid: info.pid, start: info.start });
        if (context !== aView.context) {
            aView.context = context;
            root.dataset.vscodeContext = context;
        }
        setText(cells.pid, String(info.pid));
        setText(cells.user, info.user);
        setTitle(cells.user, info.user);
        setText(cells.cpu, formatProcessCpu(this.shownCpu(usage.cpu)));
        cells.cpu.classList.toggle('dim', usage.cpu < 0.05);
        setText(cells.memory, formatBytes(usage.rss));
        setText(aView.share, this.memoryTotal > 0 ? (usage.rss * 100 / this.memoryTotal).toFixed(1) : '');
        setText(cells.threads, String(usage.threads));
        setText(cells.state, process ? STATES[usage.state] ?? usage.state : 'ended');
        cells.state.classList.toggle('dim', !NOTABLE_STATES.has(usage.state));
        setText(cells.time, formatCpuTime(usage.cpuTime));
        aView.indent.style.width = `${aRow.depth * 16}px`;
        aView.toggle.hidden = !this.view.tree;
        aView.toggle.style.visibility = aRow.descendants > 0 ? 'visible' : 'hidden';
        aView.toggle.classList.toggle('folded', aRow.folded);
        setTitle(aView.toggle, aRow.folded ? 'Show its children' : 'Hide its children');
        setText(aView.name, info.name);
        setText(aView.more, aRow.folded ? `+${aRow.descendants}` : '');
        setText(aView.args, info.command);
        setTitle(cells.command, info.command || info.name);
        this.drawTrend(aView.trend, process?.trend ?? []);
    }

    private shownCpu(aCpu: number): number {
        return this.cpuMode === 'machine' ? aCpu / this.cores : aCpu;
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

    private rowAt(aTarget: EventTarget | null): RowView | undefined {
        const root = aTarget instanceof Element ? aTarget.closest('.table-row') : null;
        return root ? this.pool.find(aView => aView.root === root) : undefined;
    }

    private onClick(aEvent: MouseEvent): void {
        const view = this.rowAt(aEvent.target);
        if (!view) {
            return;
        }
        if (aEvent.target instanceof Element && aEvent.target.closest('.toggle')) {
            this.toggleFold(view.pid);
            return;
        }
        this.select(view.pid);
    }

    private toggleFold(aPid: number): void {
        if (!this.folded.delete(aPid)) {
            this.folded.add(aPid);
        }
        this.rebuild();
    }

    private select(aPid: number): void {
        this.selected = aPid;
        this.endButton.disabled = false;
        this.rowHost.setAttribute('aria-activedescendant', `process-${aPid}`);
        const info = this.processes.get(aPid)?.info;
        // The menu key opens the menu on the list itself: it must know the row
        this.rowHost.dataset.vscodeContext = info
            ? JSON.stringify({ webviewSection: 'process', pid: info.pid, start: info.start })
            : '{}';
        this.render();
    }

    /** VS Code shows its own menu; the list holds still meanwhile. */
    private onMenu(aEvent: MouseEvent): void {
        const view = this.rowAt(aEvent.target);
        if (view) {
            this.select(view.pid);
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

    private menuArmed = false;

    private closeMenu(): void {
        if (this.menuOpen && this.menuArmed) {
            window.clearTimeout(this.menuTimer);
            this.menuOpen = false;
            this.rebuild();
        }
    }

    private onKey(aEvent: KeyboardEvent): void {
        const index = this.rows.findIndex(aRow => aRow.entry.info.pid === this.selected);
        const page = Math.max(1, Math.floor(window.innerHeight / ROW_HEIGHT) - 4);
        const moves: Record<string, number> = {
            ArrowDown: index + 1, ArrowUp: index < 0 ? 0 : index - 1, PageDown: index + page, PageUp: index - page,
            Home: 0, End: this.rows.length - 1
        };
        if (aEvent.key in moves && this.rows.length > 0) {
            const target = Math.min(this.rows.length - 1, Math.max(0, moves[aEvent.key]));
            this.select(this.rows[target].entry.info.pid);
            this.scrollTo(target);
        } else if ((aEvent.key === 'ArrowLeft' || aEvent.key === 'ArrowRight') && this.view.tree && index >= 0) {
            const row = this.rows[index];
            if (row.descendants > 0 && row.folded === (aEvent.key === 'ArrowRight')) {
                this.toggleFold(row.entry.info.pid);
            }
        } else if (aEvent.key === 'Delete') {
            this.terminateSelected();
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
        } else if (top + ROW_HEIGHT > window.innerHeight) {
            window.scrollBy(0, top + ROW_HEIGHT - window.innerHeight);
        }
    }

    private terminateSelected(): void {
        const process = this.selected === null ? undefined : this.processes.get(this.selected);
        if (process) {
            this.events.terminate(process.info);
        }
    }
}
