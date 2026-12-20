import { formatBytes, formatPercent, formatRate, formatTemperature } from '../core/format';
import { percentOf } from '../core/history';
import { MetricsSample, MountSample } from '../core/model';
import { TILES, TileKey } from '../shared/messages';
import { ChartOptions, ChartWindow, Series, TimeChart } from './chart';
import { AlertLevel, alertLevel, element, setText } from './dom';

const PERCENT = { scale: 'percent', format: formatPercent } as const;
const RATE = { scale: 'rate', format: formatRate } as const;

/** What each tile and its details draw: the same curves, in the same colors. */
export const RESOURCES: Record<TileKey, { title: string; series: Series[]; scale: ChartOptions['scale']; format: ChartOptions['format'] }> = {
    cpu: { title: 'CPU', ...PERCENT, series: [{ label: 'CPU', color: '--series-1', value: aPoint => aPoint.cpu }] },
    memory: { title: 'Memory', ...PERCENT, series: [{ label: 'used', color: '--series-1', value: aPoint => aPoint.memory }] },
    network: {
        title: 'Network', ...RATE, series: [
            { label: 'received', color: '--series-1', value: aPoint => aPoint.rx },
            { label: 'sent', color: '--series-2', value: aPoint => aPoint.tx }
        ]
    },
    disks: {
        title: 'Disks', ...RATE, series: [
            { label: 'read', color: '--series-1', value: aPoint => aPoint.read },
            { label: 'written', color: '--series-2', value: aPoint => aPoint.write }
        ]
    }
};

/** As df: the space kept for root is neither used nor available. */
export function mountPercent(aMount: MountSample): number {
    return percentOf(aMount.used, aMount.used + aMount.available);
}

interface Summary {
    value: string;
    detail: string;
    level: AlertLevel;
}

const SUMMARY: Record<TileKey, (aMetrics: MetricsSample) => Summary | null> = {
    cpu: ({ cpu }) => cpu && {
        value: formatPercent(cpu.usage),
        detail: [`load ${cpu.load[0].toFixed(2)}`, ...(cpu.temperature === null ? [] : [formatTemperature(cpu.temperature)])].join(' · '),
        // A busy processor does its job: only a full memory or disk is a problem
        level: 'normal'
    },
    memory: ({ memory }) => memory && {
        value: formatPercent(percentOf(memory.used, memory.total)),
        detail: `${formatBytes(memory.used)} of ${formatBytes(memory.total)}`,
        level: alertLevel(percentOf(memory.used, memory.total))
    },
    network: ({ network }) => network && { value: `↓ ${formatRate(network.rx)}`, detail: `↑ ${formatRate(network.tx)}`, level: 'normal' },
    disks: ({ disk }) => {
        if (!disk) {
            return null;
        }
        const fullest = disk.mounts.reduce<MountSample | null>(
            (aFullest, aMount) => aFullest && mountPercent(aFullest) >= mountPercent(aMount) ? aFullest : aMount, null);
        return {
            value: formatRate(disk.read + disk.write),
            detail: fullest ? `${fullest.path} ${formatPercent(mountPercent(fullest))} full` : 'read and written',
            level: fullest ? alertLevel(mountPercent(fullest)) : 'normal'
        };
    }
};

class Tile {
    public readonly root = element('button', 'tile');
    private readonly value = element('span', 'tile-value', '–');
    private readonly alert = element('span', 'alert-dot');
    private readonly detail = element('span');
    private readonly chart: TimeChart;

    public constructor(private readonly key: TileKey, aToggle: () => void) {
        const { title, series, scale, format } = RESOURCES[key];
        const chartHost = element('span', 'tile-chart');
        this.root.append(
            element('span', 'tile-text', element('span', 'tile-title dim', title), this.value,
                element('span', 'tile-detail dim', this.alert, this.detail)),
            chartHost
        );
        this.root.addEventListener('click', aToggle);
        this.chart = new TimeChart(chartHost, { series: series, scale: scale, format: format, headroom: 0.12, lineWidth: 1.5 });
    }

    public update(aMetrics: MetricsSample): void {
        const summary = SUMMARY[this.key](aMetrics);
        setText(this.value, summary?.value ?? '–');
        setText(this.detail, summary?.detail ?? 'not available');
        this.alert.hidden = !summary || summary.level === 'normal';
        this.alert.dataset.level = summary?.level ?? 'normal';
    }

    public draw(aWindow: ChartWindow): void {
        this.chart.draw(aWindow);
    }

    public setOpen(aOpen: boolean): void {
        this.root.setAttribute('aria-expanded', String(aOpen));
        this.root.title = aOpen ? 'Hide the details' : 'Show the details';
    }
}

/** The state of the machine in one line. */
export class TileBar {
    public readonly root = element('div', 'tiles');
    private readonly tiles: [TileKey, Tile][];

    public constructor(aToggle: (aKey: TileKey) => void) {
        this.tiles = TILES.map(aKey => [aKey, new Tile(aKey, () => aToggle(aKey))]);
        this.root.append(...this.tiles.map(([, aTile]) => aTile.root));
    }

    public update(aMetrics: MetricsSample): void {
        this.tiles.forEach(([, aTile]) => aTile.update(aMetrics));
    }

    public draw(aWindow: ChartWindow): void {
        this.tiles.forEach(([, aTile]) => aTile.draw(aWindow));
    }

    public setOpen(aOpen: TileKey | null): void {
        this.tiles.forEach(([aKey, aTile]) => aTile.setOpen(aKey === aOpen));
    }
}
