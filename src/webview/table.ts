import { element, setTitle } from './dom';

/** Same height as in the style sheet. */
const ROW_HEIGHT = 26;
/** Rows drawn outside the visible part, for a scroll without blanks. */
const MARGIN_ROWS = 8;
const COLUMN_GAP = 8;
const SIDE_PADDING = 8;
/** Room the first column keeps: below, optional columns are left out, the last ones first. */
const MINIMUM_FLEXIBLE_WIDTH = 170;
/** The menu of VS Code does not tell when it closes: the list starts moving again after that at the latest. */
const MENU_TIMEOUT_MS = 20_000;

export interface TableColumn {
    key: string;
    title: string;
    /** Pixels; null: what is left, for one column. */
    width: number | null;
    number: boolean;
    /** Can be hidden. */
    optional: boolean;
    /** What a click on its title sorts by, null when it does not. */
    sort: string | null;
}

export type Cells = Record<string, HTMLElement>;

/** What a list gives to its table. C: what it adds to the cells of a row. */
export interface TableModel<R extends { key: string }, C> {
    /** Name for assistive tools, and prefix of the ids. */
    name: string;
    columns: TableColumn[];
    createRow(aCells: Cells): C;
    fillRow(aRow: R, aCells: Cells, aContent: C, aRoot: HTMLElement, aSelected: boolean): void;
    /** What the menu of VS Code needs to know of the row, null: no menu. */
    context(aRow: R): Record<string, unknown> | null;
    sortBy(aKey: string): void;
    /** The list has held still for the menu: it can move again. */
    released(): void;
    /** Whether a row folds, and is folded; null when it does not. */
    foldState?(aRow: R): boolean | null;
    toggleFold?(aRow: R): void;
    /** A click anywhere on the row folds it. */
    isHead?(aRow: R): boolean;
    /** Delete key. */
    remove?(aRow: R): void;
}

interface RowView<R, C> {
    root: HTMLElement;
    cells: Cells;
    content: C;
    row: R | null;
    context: string;
}

/**
 * The lists of the page: same look and same gestures for all. Titles that
 * sort, selection, keyboard, menu of VS Code. The table scrolls by itself,
 * under its titles. Only the rows on screen exist.
 */
export class VirtualTable<R extends { key: string }, C> {
    /** What scrolls: the titles, which stay at its top, and the rows. */
    public readonly root = element('div', 'table');
    private readonly head = element('div', 'table-head table-grid');
    private readonly rowHost = element('div', 'table-rows');
    private readonly empty = element('div', 'empty dim');
    private readonly headers = new Map<string, HTMLElement>();
    private readonly pool: RowView<R, C>[] = [];
    private rows: readonly R[] = [];
    private scrollTop = 0;
    private wanted: ReadonlySet<string> = new Set();
    private shown: ReadonlySet<string> = new Set();
    private selectedKey: string | null = null;
    private menuTimer: number | undefined;
    private menuOpen = false;
    private menuArmed = false;

    public constructor(private readonly model: TableModel<R, C>) {
        for (const { key, title, number, sort } of model.columns) {
            const cell = element('button', `head-cell ${number ? 'number' : ''} column-${key}`, title);
            cell.disabled = sort === null;
            if (sort !== null) {
                cell.addEventListener('click', () => model.sortBy(sort));
            }
            this.headers.set(key, cell);
            this.head.append(cell);
        }
        this.empty.hidden = true;
        this.rowHost.tabIndex = 0;
        this.rowHost.setAttribute('role', 'listbox');
        this.rowHost.setAttribute('aria-label', model.name);
        this.root.append(this.head, this.rowHost, this.empty);

        this.rowHost.addEventListener('click', aEvent => this.onClick(aEvent));
        this.rowHost.addEventListener('contextmenu', aEvent => this.onMenu(aEvent));
        this.rowHost.addEventListener('keydown', aEvent => this.onKey(aEvent));
        const closeMenu = (): void => this.closeMenu();
        document.addEventListener('pointermove', closeMenu);
        document.addEventListener('pointerdown', closeMenu);
        document.addEventListener('keydown', closeMenu);
        this.root.addEventListener('scroll', () => {
            this.scrollTop = this.root.scrollTop;
            this.render();
        }, { passive: true });
        new ResizeObserver(() => this.fitColumns()).observe(this.head);
        new ResizeObserver(() => this.render()).observe(this.root);
    }

    /** To call once it is in the page: out of it, an element forgets where it was scrolled to. */
    public show(): void {
        this.render();
        this.root.scrollTop = this.scrollTop;
        this.render();
    }

    /** Key of the selected row. */
    public get selected(): string | null {
        return this.selectedKey;
    }

    /** The menu is open: the rows must not move under it. */
    public get isHeld(): boolean {
        return this.menuOpen;
    }

    /** Optional columns to show, when there is room for them. */
    public setColumns(aKeys: readonly string[]): void {
        this.wanted = new Set(aKeys);
        this.fitColumns();
    }

    public isShown(aColumn: string): boolean {
        return this.shown.has(aColumn);
    }

    public setSort(aSort: string, aDescending: boolean): void {
        const sorted = this.model.columns.find(aColumn => aColumn.sort === aSort);
        for (const [key, header] of this.headers) {
            header.dataset.sort = key !== sorted?.key ? '' : aDescending ? 'descending' : 'ascending';
        }
    }

    /** aEmptyText: what to say when there is no row, empty while nothing is known yet. */
    public setRows(aRows: readonly R[], aEmptyText: string): void {
        this.rows = aRows;
        this.empty.hidden = aRows.length > 0 || aEmptyText === '';
        this.empty.textContent = aEmptyText;
        this.rowHost.style.height = `${aRows.length * ROW_HEIGHT}px`;
        this.render();
    }

    /** Draws the rows on screen again, with the values of now. */
    public render(): void {
        if (!this.rowHost.isConnected) {
            return;
        }
        const { scrollTop, clientHeight } = this.root;
        const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - MARGIN_ROWS);
        const last = Math.min(this.rows.length, Math.ceil((scrollTop + clientHeight) / ROW_HEIGHT) + MARGIN_ROWS);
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

    public select(aRow: R): void {
        this.selectedKey = aRow.key;
        this.rowHost.setAttribute('aria-activedescendant', this.rowId(aRow));
        // The menu key opens the menu on the list itself: it must know the row
        this.rowHost.dataset.vscodeContext = JSON.stringify(this.model.context(aRow) ?? {});
        this.render();
    }

    /** Selects a row, shows it, and gives it the keyboard. */
    public reveal(aRow: R): void {
        this.select(aRow);
        this.rowHost.focus({ preventScroll: true });
        this.scrollTo(this.rows.findIndex(aOther => aOther.key === aRow.key));
    }

    private fitColumns(): void {
        const { columns } = this.model;
        const width = this.head.clientWidth;
        const shown = columns.filter(aColumn => !aColumn.optional || this.wanted.has(aColumn.key));
        const needed = (): number => shown.reduce((aSum, aColumn) => aSum + (aColumn.width ?? MINIMUM_FLEXIBLE_WIDTH), 0)
            + (shown.length - 1) * COLUMN_GAP + 2 * SIDE_PADDING;
        // Not laid out yet: all of them, it is called again with the width
        while (width > 0 && needed() > width) {
            const last = shown.map(aColumn => aColumn.optional).lastIndexOf(true);
            if (last < 0) {
                break;
            }
            shown.splice(last, 1);
        }
        this.shown = new Set(shown.map(aColumn => aColumn.key));
        // Still too narrow: every column gives some room, rather than the first one all of it
        const tight = width > 0 && needed() > width;
        const template = shown.map(aColumn => tight
            ? `minmax(0, ${aColumn.width ?? MINIMUM_FLEXIBLE_WIDTH}fr)`
            : aColumn.width === null ? 'minmax(0, 1fr)' : `${aColumn.width}px`).join(' ');
        this.head.style.setProperty('--columns', template);
        this.rowHost.style.setProperty('--columns', template);
        this.headers.forEach((aHeader, aKey) => {
            aHeader.hidden = !this.shown.has(aKey);
        });
        this.pool.forEach(aView => this.hideCells(aView.cells));
        this.render();
    }

    private hideCells(aCells: Cells): void {
        for (const [key, cell] of Object.entries(aCells)) {
            cell.hidden = !this.shown.has(key);
        }
    }

    private createRow(): RowView<R, C> {
        const cells: Cells = {};
        const root = element('div', 'table-row table-grid');
        root.setAttribute('role', 'option');
        for (const { key, number } of this.model.columns) {
            cells[key] = element('span', `cell ${number ? 'number' : ''} column-${key}`);
            root.append(cells[key]);
        }
        this.hideCells(cells);
        return { root: root, cells: cells, content: this.model.createRow(cells), row: null, context: '' };
    }

    private rowId(aRow: R): string {
        return `${this.model.name}-${aRow.key}`;
    }

    private fillRow(aView: RowView<R, C>, aRow: R, aIndex: number): void {
        const { root } = aView;
        const selected = aRow.key === this.selectedKey;
        aView.row = aRow;
        root.id = this.rowId(aRow);
        root.style.transform = `translateY(${aIndex * ROW_HEIGHT}px)`;
        root.classList.toggle('selected', selected);
        root.setAttribute('aria-selected', String(selected));
        const context = JSON.stringify(this.model.context(aRow) ?? {});
        if (context !== aView.context) {
            aView.context = context;
            root.dataset.vscodeContext = context;
        }
        this.model.fillRow(aRow, aView.cells, aView.content, root, selected);
    }

    private rowAt(aTarget: EventTarget | null): R | null {
        const root = aTarget instanceof Element ? aTarget.closest('.table-row') : null;
        return root ? this.pool.find(aView => aView.root === root)?.row ?? null : null;
    }

    private onClick(aEvent: MouseEvent): void {
        const row = this.rowAt(aEvent.target);
        if (!row) {
            return;
        }
        // The whole head of a group folds it: there is nothing else to do with it
        if (this.model.isHead?.(row) || (aEvent.target instanceof Element && aEvent.target.closest('.toggle'))) {
            this.model.toggleFold?.(row);
            return;
        }
        this.select(row);
    }

    /** VS Code shows its own menu; the list holds still meanwhile. */
    private onMenu(aEvent: MouseEvent): void {
        const row = this.rowAt(aEvent.target);
        if (row && this.model.context(row) === null) {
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
        if (this.menuArmed) {
            this.release();
        }
    }

    /** The menu is closed: the list moves again. */
    public release(): void {
        if (this.menuOpen) {
            window.clearTimeout(this.menuTimer);
            this.menuOpen = false;
            this.model.released();
        }
    }

    private onKey(aEvent: KeyboardEvent): void {
        const index = this.rows.findIndex(aRow => aRow.key === this.selectedKey);
        const page = Math.max(1, Math.floor(this.rowsHeight / ROW_HEIGHT) - 1);
        const moves: Record<string, number> = {
            ArrowDown: index + 1, ArrowUp: index < 0 ? 0 : index - 1, PageDown: index + page, PageUp: index - page,
            Home: 0, End: this.rows.length - 1
        };
        const row: R | undefined = this.rows[index];
        if (aEvent.key in moves && this.rows.length > 0) {
            const target = Math.min(this.rows.length - 1, Math.max(0, moves[aEvent.key]));
            this.select(this.rows[target]);
            this.scrollTo(target);
        } else if ((aEvent.key === 'ArrowLeft' || aEvent.key === 'ArrowRight') && row) {
            if (this.model.foldState?.(row) === (aEvent.key === 'ArrowRight')) {
                this.model.toggleFold?.(row);
            }
        } else if (aEvent.key === 'Delete' && row && this.model.remove) {
            this.model.remove(row);
        } else {
            return;
        }
        aEvent.preventDefault();
    }

    /** Height of the rows on screen, under the titles. */
    private get rowsHeight(): number {
        return this.root.clientHeight - this.head.offsetHeight;
    }

    private scrollTo(aIndex: number): void {
        const top = aIndex * ROW_HEIGHT;
        if (top < this.root.scrollTop) {
            this.root.scrollTop = top;
        } else if (top + ROW_HEIGHT > this.root.scrollTop + this.rowsHeight) {
            this.root.scrollTop = top + ROW_HEIGHT - this.rowsHeight;
        }
    }
}

/** A tab of the page. */
export interface ListTab {
    readonly table: Pick<VirtualTable<never, never>, 'root' | 'show' | 'release'>;
    /** Choices of this list, at the end of the toolbar. */
    readonly options: HTMLElement;
    /** "98 processes", or "3 of 98" when filtered. */
    readonly count: string;
    setFilter(aFilter: string): void;
}

/** A tint to find the busy ones without reading: light from 1%, full at one core. */
export function setLoadTint(aCell: HTMLElement, aCpu: number): void {
    aCell.style.backgroundColor = aCpu < 1
        ? ''
        : `color-mix(in srgb, var(--series-1) ${Math.round(Math.min(50, 5 + aCpu * 0.45))}%, transparent)`;
}

/** Text of a cell that may be cut: whole when pointed at. */
export function setCutText(aCell: HTMLElement, aText: string): void {
    if (aCell.textContent !== aText) {
        aCell.textContent = aText;
    }
    setTitle(aCell, aText);
}
