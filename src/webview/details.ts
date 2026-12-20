import { formatBytes, formatFrequency, formatPercent, formatRate, formatTemperature } from '../core/format';
import { percentOf } from '../core/history';
import { CpuSample, DiskSample, MemorySample, MetricsSample, NetworkSample } from '../core/model';
import { TileKey } from '../shared/messages';
import { ChartWindow, TimeChart } from './chart';
import { Meter, alertLevel, element, matchChildren, setText, setTitle } from './dom';
import { RESOURCES, mountPercent } from './tiles';

/** A line of "label value" pairs. */
class Facts {
    public readonly root = element('div', 'facts');
    private readonly values = new Map<string, { root: HTMLElement; value: HTMLElement }>();

    public set(aLabel: string, aValue: string | null, aTitle = ''): void {
        let fact = this.values.get(aLabel);
        if (!fact) {
            if (aValue === null) {
                return;
            }
            const value = element('span', 'fact-value');
            fact = { root: element('span', 'fact', element('span', 'dim', aLabel), value), value: value };
            this.values.set(aLabel, fact);
            this.root.append(fact.root);
        }
        fact.root.hidden = aValue === null;
        setText(fact.value, aValue ?? '');
        setTitle(fact.root, aTitle);
    }
}

/** What opens under a tile: the chart in large, with its figures, and the list of the parts. */
abstract class Detail {
    public readonly root: HTMLElement;
    protected readonly head = element('div', 'plot-head');
    protected readonly side = element('div', 'side');
    private readonly chart: TimeChart;
    private readonly scale = element('span', 'plot-scale dim');

    protected constructor(private readonly key: TileKey, aPick: (aTime: number) => void) {
        const { title, series, scale, format } = RESOURCES[key];
        const plot = element('div', 'plot', this.head, this.scale);
        this.root = element('section', `detail detail-${key}`, plot, this.side);
        this.root.setAttribute('aria-label', title);
        this.chart = new TimeChart(plot, { series: series, scale: scale, format: format, headroom: 0.3, lineWidth: 2, pick: aPick });
    }

    public abstract update(aMetrics: MetricsSample): void;

    public setPickable(aPickable: boolean): void {
        this.chart.setPickable(aPickable);
    }

    public draw(aWindow: ChartWindow): void {
        this.chart.draw(aWindow);
        setText(this.scale, this.chart.maximum > 0 ? `top of the chart: ${RESOURCES[this.key].format(this.chart.maximum)}` : '');
    }
}

interface CoreView {
    root: HTMLElement;
    chart: TimeChart;
    meter: Meter;
    name: HTMLElement;
    usage: HTMLElement;
    frequency: HTMLElement;
    temperature: HTMLElement;
}

/** From this number on, the cores go under the chart, on the whole width. */
const MANY_CORES = 9;
/** More small charts than that are drawn once per sample: they are not worth an animation. */
const ANIMATED_CORES = 16;

class CpuDetail extends Detail {
    private readonly facts = new Facts();
    private readonly cores: CoreView[] = [];
    private readonly list = element('div', 'cores');
    private stolen = false;
    private coresDrawnAt = 0;

    public constructor(aPick: (aTime: number) => void) {
        super('cpu', aPick);
        this.head.append(this.facts.root);
        this.side.append(this.list);
    }

    public update(aMetrics: MetricsSample): void {
        if (aMetrics.cpu) {
            this.show(aMetrics.cpu);
        }
    }

    public override draw(aWindow: ChartWindow): void {
        super.draw(aWindow);
        const lastTime = aWindow.history[aWindow.history.length - 1]?.time ?? 0;
        if (!aWindow.animated || this.cores.length <= ANIMATED_CORES || lastTime !== this.coresDrawnAt) {
            this.coresDrawnAt = lastTime;
            this.cores.forEach(aCore => aCore.chart.draw(aWindow));
        }
    }

    private show(aCpu: CpuSample): void {
        this.facts.set('user', formatPercent(aCpu.user));
        this.facts.set('system', formatPercent(aCpu.system));
        this.facts.set('iowait', formatPercent(aCpu.iowait), 'Idle, waiting for a disk');
        // Only virtual machines know it; once seen it stays, so the line does not move
        this.stolen ||= aCpu.steal >= 0.5;
        this.facts.set('steal', this.stolen ? formatPercent(aCpu.steal) : null, 'Taken by the hypervisor for other machines');
        this.facts.set('load', aCpu.load.map(aLoad => aLoad.toFixed(2)).join('  '), 'Load average over 1, 5 and 15 minutes');
        this.facts.set('frequency', aCpu.mhz === null ? null : formatFrequency(aCpu.mhz), 'Average of the cores');
        this.root.classList.toggle('wide-side', aCpu.cores.length >= MANY_CORES);
        for (const removed of this.cores.slice(aCpu.cores.length)) {
            removed.chart.dispose();
        }
        matchChildren(this.list, this.cores, aCpu.cores.length, () => this.createCore(this.cores.length));
        aCpu.cores.forEach((aCore, aIndex) => {
            const view = this.cores[aIndex];
            setText(view.name, `Core ${aCore.id}`);
            view.meter.set(aCore.usage, 'normal');
            setText(view.usage, formatPercent(aCore.usage));
            setText(view.frequency, aCore.mhz === null ? '' : formatFrequency(aCore.mhz));
            setText(view.temperature, aCore.temperature === null ? '' : formatTemperature(aCore.temperature));
        });
    }

    private createCore(aIndex: number): CoreView {
        const name = element('span');
        const meter = new Meter('Usage');
        const usage = element('span', 'number fact-value');
        const trend = element('span', 'core-trend');
        const frequency = element('span', 'number dim');
        const temperature = element('span', 'number dim');
        const chart = new TimeChart(trend, {
            series: [{ label: 'core', color: '--series-1', value: aPoint => aPoint.cores[aIndex] ?? null }],
            scale: 'percent', format: formatPercent, headroom: 0.05, lineWidth: 1.25
        });
        return {
            root: element('div', 'core', name, meter.root, usage, trend, frequency, temperature),
            chart: chart, meter: meter, name: name, usage: usage, frequency: frequency, temperature: temperature
        };
    }
}

class MemoryDetail extends Detail {
    private readonly summary = element('div');
    private readonly parts = { used: this.part('used'), cache: this.part('cache'), free: this.part('free') };
    private readonly swapText = element('span', 'row-value');
    private readonly swapMeter = new Meter('Swap used');
    private readonly swap = element('div', 'row', element('div', 'row-head', element('span', '', 'Swap'), this.swapText), this.swapMeter.root);

    public constructor(aPick: (aTime: number) => void) {
        super('memory', aPick);
        this.head.append(this.summary);
        this.side.append(
            element('div', 'stack', this.parts.used.bar, this.parts.cache.bar, this.parts.free.bar),
            element('div', 'legend', this.parts.used.legend, this.parts.cache.legend, this.parts.free.legend),
            this.swap
        );
    }

    public update(aMetrics: MetricsSample): void {
        if (aMetrics.memory) {
            this.show(aMetrics.memory);
        }
    }

    private part(aName: string): { bar: HTMLElement; swatch: HTMLElement; legend: HTMLElement; text: HTMLElement } {
        const text = element('span', 'fact-value');
        const swatch = element('span', `swatch ${aName}`);
        return {
            bar: element('div', `stack-part ${aName}`),
            swatch: swatch,
            legend: element('span', 'fact', swatch, element('span', 'dim', aName), text),
            text: text
        };
    }

    private show(aMemory: MemorySample): void {
        setText(this.summary, `${formatBytes(aMemory.used)} used, ${formatBytes(aMemory.available)} available`);
        const level = alertLevel(percentOf(aMemory.used, aMemory.total));
        this.parts.used.bar.dataset.level = level;
        this.parts.used.swatch.dataset.level = level;
        for (const name of ['used', 'cache', 'free'] as const) {
            this.parts[name].bar.style.flexGrow = String(aMemory[name] / aMemory.total);
            setText(this.parts[name].text, formatBytes(aMemory[name]));
        }
        this.swap.hidden = aMemory.swapTotal === 0;
        this.swapMeter.set(percentOf(aMemory.swapUsed, aMemory.swapTotal));
        setText(this.swapText, `${formatBytes(aMemory.swapUsed)} of ${formatBytes(aMemory.swapTotal)}`);
    }
}

/** Two opposite rates: received and sent, read and written. */
class RatePair {
    public readonly root: HTMLElement;
    private readonly values: [HTMLElement, HTMLElement];

    public constructor(aFirst: string, aSecond: string) {
        this.values = [element('span', 'fact-value'), element('span', 'fact-value')];
        const rate = (aLabel: string, aIndex: 0 | 1): HTMLElement => element('span', 'fact',
            element('span', `swatch series-${aIndex + 1}`), element('span', 'dim', aLabel), this.values[aIndex]);
        this.root = element('div', 'facts', rate(aFirst, 0), rate(aSecond, 1));
    }

    public set(aFirst: number, aSecond: number): void {
        setText(this.values[0], formatRate(aFirst));
        setText(this.values[1], formatRate(aSecond));
    }
}

interface RowView {
    root: HTMLElement;
    name: HTMLElement;
    value: HTMLElement;
    meter: Meter;
}

function createRow(aMeterLabel: string): RowView {
    const name = element('span', 'row-name');
    const value = element('span', 'row-value');
    const meter = new Meter(aMeterLabel);
    return { root: element('div', 'row', element('div', 'row-head', name, value), meter.root), name: name, value: value, meter: meter };
}

class NetworkDetail extends Detail {
    private readonly rates = new RatePair('received', 'sent');
    private readonly interfaces: RowView[] = [];

    public constructor(aPick: (aTime: number) => void) {
        super('network', aPick);
        this.head.append(this.rates.root);
    }

    public update(aMetrics: MetricsSample): void {
        if (aMetrics.network) {
            this.show(aMetrics.network);
        }
    }

    private show(aNetwork: NetworkSample): void {
        this.rates.set(aNetwork.rx, aNetwork.tx);
        matchChildren(this.side, this.interfaces, aNetwork.interfaces.length, () => {
            const row = createRow('');
            // The speed of a link is rarely known: there is nothing to fill
            row.meter.root.hidden = true;
            return row;
        });
        aNetwork.interfaces.forEach((aInterface, aIndex) => {
            const view = this.interfaces[aIndex];
            setText(view.name, aInterface.name);
            setText(view.value, `↓ ${formatRate(aInterface.rx)}  ↑ ${formatRate(aInterface.tx)}`);
        });
    }
}

class DiskDetail extends Detail {
    private readonly rates = new RatePair('read', 'written');
    private readonly mounts: RowView[] = [];

    public constructor(aPick: (aTime: number) => void) {
        super('disks', aPick);
        this.head.append(this.rates.root);
    }

    public update(aMetrics: MetricsSample): void {
        if (aMetrics.disk) {
            this.show(aMetrics.disk);
        }
    }

    private show(aDisk: DiskSample): void {
        this.rates.set(aDisk.read, aDisk.write);
        matchChildren(this.side, this.mounts, aDisk.mounts.length, () => createRow('Space used'));
        aDisk.mounts.forEach((aMount, aIndex) => {
            const view = this.mounts[aIndex];
            const used = mountPercent(aMount);
            setText(view.name, aMount.path);
            setText(view.value, `${formatBytes(aMount.used)} of ${formatBytes(aMount.total)} · ${formatPercent(used)}`);
            view.meter.set(used);
            const rates = aMount.read === null || aMount.write === null
                ? ''
                : `\nread ${formatRate(aMount.read)}, written ${formatRate(aMount.write)}`;
            setTitle(view.root, `${aMount.source} (${aMount.fsType})\n${formatBytes(aMount.available)} available${rates}`);
        });
    }
}

/** The details of one tile at a time, the others are not even updated. */
export class DetailPane {
    public readonly root = element('div', 'details');
    private readonly details: Record<TileKey, Detail>;
    private open: TileKey | null = null;
    private last: MetricsSample | null = null;

    /** aPick: a moment is clicked on a chart. */
    public constructor(aPick: (aTime: number) => void) {
        this.details = {
            cpu: new CpuDetail(aPick), memory: new MemoryDetail(aPick), network: new NetworkDetail(aPick), disks: new DiskDetail(aPick)
        };
        this.root.hidden = true;
    }

    public setPickable(aPickable: boolean): void {
        Object.values(this.details).forEach(aDetail => aDetail.setPickable(aPickable));
    }

    public setOpen(aOpen: TileKey | null): void {
        this.open = aOpen;
        this.root.hidden = aOpen === null;
        this.root.replaceChildren(...(aOpen ? [this.details[aOpen].root] : []));
        if (this.last) {
            this.update(this.last);
        }
    }

    public update(aMetrics: MetricsSample): void {
        this.last = aMetrics;
        if (this.open) {
            this.details[this.open].update(aMetrics);
        }
    }

    public draw(aWindow: ChartWindow): void {
        if (this.open) {
            this.details[this.open].draw(aWindow);
        }
    }
}
