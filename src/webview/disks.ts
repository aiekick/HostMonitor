import { formatBytes, formatPercent, formatRate } from '../core/format';
import { ListUpdate, applyUpdate } from '../core/listUpdate';
import { Mount } from '../core/model';
import { MountSort, inodesPercent, listMounts, usedPercent } from '../core/mountList';
import { ViewState } from '../shared/messages';
import { Meter, element, setText, setTitle } from './dom';
import { Cells, ListTab, TableColumn, VirtualTable, setCutText } from './table';

const COLUMNS: TableColumn[] = [
    { key: 'path', title: 'Mounted on', width: null, number: false, optional: false, sort: 'path' },
    { key: 'percent', title: 'Space used', width: 170, number: false, optional: false, sort: 'percent' },
    { key: 'used', title: 'Used', width: 78, number: true, optional: false, sort: 'used' },
    { key: 'total', title: 'Size', width: 78, number: true, optional: true, sort: 'total' },
    { key: 'available', title: 'Available', width: 82, number: true, optional: true, sort: 'available' },
    { key: 'inodes', title: 'Inodes used', width: 92, number: true, optional: true, sort: 'inodes' },
    { key: 'read', title: 'Read', width: 86, number: true, optional: true, sort: 'read' },
    { key: 'write', title: 'Written', width: 86, number: true, optional: true, sort: 'write' },
    { key: 'type', title: 'Type', width: 82, number: false, optional: true, sort: 'type' },
    { key: 'source', title: 'Device', width: 150, number: false, optional: true, sort: 'source' },
    { key: 'options', title: 'Options', width: 190, number: false, optional: true, sort: 'options' }
];
/** Numbers read best from the largest. */
const DESCENDING_FIRST = new Set<MountSort>(['percent', 'used', 'total', 'available', 'inodes', 'read', 'write']);

interface RowContent {
    path: HTMLElement;
    readOnly: HTMLElement;
    meter: Meter;
    percent: HTMLElement;
    alert: HTMLElement;
    inodes: HTMLElement;
}

export class DiskTab implements ListTab {
    public readonly table: VirtualTable<Mount, RowContent>;
    public readonly options: HTMLElement;
    private readonly mounts = new Map<string, Mount>();
    private view: ViewState['disks'] | null = null;
    private filter = '';
    private known = false;
    private shownCount = 0;
    private readonly all = element('button', 'switch', 'All mounts');

    public constructor(aViewChanged: (aChange: Partial<ViewState['disks']>) => void) {
        this.all.title = 'Also the virtual file systems (tmpfs, proc...), and those mounted several times';
        this.all.addEventListener('click', () => aViewChanged({ all: this.view?.all !== true }));
        this.options = element('div', 'grouping', this.all);
        this.table = new VirtualTable<Mount, RowContent>({
            name: 'mounts',
            columns: COLUMNS,
            createRow: aCells => {
                const content: RowContent = {
                    path: element('span', 'cut'), readOnly: element('span', 'badge', 'read-only'), meter: new Meter('Space used'),
                    percent: element('span', 'meter-text number'), alert: element('span', 'alert-dot'), inodes: element('span')
                };
                aCells.path.append(content.path, content.readOnly);
                aCells.percent.append(content.meter.root, content.percent);
                aCells.inodes.append(content.alert, content.inodes);
                return content;
            },
            fillRow: (aRow, aCells, aContent) => this.fillRow(aRow, aCells, aContent),
            context: ({ path, source }) => ({ webviewSection: 'mount', path: path, source: source }),
            sortBy: aKey => {
                const sort = aKey as MountSort;
                aViewChanged({ sort: sort, descending: sort === this.view?.sort ? !this.view.descending : DESCENDING_FIRST.has(sort) });
            },
            released: () => this.rebuild()
        });
    }

    public get count(): string {
        return this.filter.trim() === ''
            ? `${this.shownCount} ${this.shownCount === 1 ? 'file system' : 'file systems'}`
            : `${this.shownCount} of ${this.mounts.size}`;
    }

    public setFilter(aFilter: string): void {
        this.filter = aFilter;
        this.rebuild();
    }

    public setView(aView: ViewState['disks']): void {
        this.view = aView;
        this.all.setAttribute('aria-pressed', String(aView.all));
        this.table.setColumns(aView.columns);
        this.table.setSort(aView.sort, aView.descending);
        this.rebuild();
    }

    public update(aUpdate: ListUpdate<Mount>): void {
        this.known = true;
        applyUpdate(this.mounts, aUpdate);
        if (!this.table.isHeld) {
            this.rebuild();
        }
    }

    private rebuild(): void {
        if (!this.view) {
            return;
        }
        const rows = listMounts(this.mounts.values(), { ...this.view, filter: this.filter });
        this.shownCount = rows.length;
        this.table.setRows(rows, !this.known ? '' : this.filter.trim() === '' ? 'No file system.' : 'No file system matches this filter.');
    }

    private fillRow(aMount: Mount, aCells: Cells, aContent: RowContent): void {
        const size = (aValue: number | null): string => aValue === null ? '–' : formatBytes(aValue);
        const percent = usedPercent(aMount);
        const inodes = inodesPercent(aMount);
        setCutText(aContent.path, aMount.path);
        aContent.readOnly.hidden = !aMount.readOnly;
        aContent.meter.root.hidden = percent === null;
        aContent.meter.set(percent ?? 0);
        setText(aContent.percent, percent === null ? '–' : formatPercent(percent));
        setText(aCells.used, size(aMount.used));
        setText(aCells.total, size(aMount.total));
        setText(aCells.available, size(aMount.available));
        // A full table of inodes refuses new files while there is room left
        aContent.alert.hidden = inodes === null || inodes < 80;
        aContent.alert.dataset.level = inodes !== null && inodes >= 92 ? 'critical' : 'warning';
        setText(aContent.inodes, inodes === null ? '–' : formatPercent(inodes));
        setTitle(aCells.inodes, aMount.inodes === null ? '' : `${aMount.inodesUsed ?? 0} of ${aMount.inodes} inodes`);
        setText(aCells.read, aMount.read === null ? '–' : formatRate(aMount.read));
        setText(aCells.write, aMount.write === null ? '–' : formatRate(aMount.write));
        setCutText(aCells.type, aMount.fsType);
        setCutText(aCells.source, aMount.source);
        setCutText(aCells.options, aMount.options);
    }
}
