import { formatBytes, formatFrequency, formatPercent, formatRate, formatTemperature } from '../core/format';
import { percentOf } from '../core/history';
import { CpuSample, DiskSample, MemorySample, MetricsSample, NetworkSample } from '../core/model';
import { ChartWindow, TimeChart } from './chart';
import { Meter, alertLevel, element, matchChildren, setText, setTitle } from './dom';

/** Title, main figure and chart behind them. */
abstract class Card {
    public readonly root: HTMLElement;
    protected readonly head = element('div', 'card-head');
    protected readonly body = element('div', 'card-body');
    protected readonly value = element('span', 'card-value');
    private readonly missing = element('div', 'dim', 'Not available on this machine.');

    protected constructor(aTitle: string, aClass: string) {
        this.head.append(element('h2', '', aTitle), this.value);
        this.missing.hidden = true;
        this.root = element('section', `card ${aClass}`, this.head, this.body, this.missing);
    }

    protected available(aAvailable: boolean): void {
        this.body.hidden = !aAvailable;
        this.missing.hidden = aAvailable;
        if (!aAvailable) {
            setText(this.value, '–');
        }
    }

    public abstract update(aMetrics: MetricsSample): void;
    public abstract draw(aWindow: ChartWindow): void;
}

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

interface CoreView {
    root: HTMLElement;
    chart: TimeChart;
    name: HTMLElement;
    usage: HTMLElement;
    detail: HTMLElement;
}

/** Above this number the core tiles are smaller, and the card takes the whole width. */
const MANY_CORES = 16;

export class CpuCard extends Card {
    private readonly facts = new Facts();
    private readonly chart: TimeChart;
    private readonly coreHost = element('div', 'cores');
    private readonly cores: CoreView[] = [];
    private stolen = false;
    private coresDrawnAt = 0;

    public constructor() {
        super('CPU', 'cpu');
        const overview = element('div', 'overview', this.head, this.facts.root);
        this.body.append(this.coreHost);
        this.root.prepend(overview);
        this.chart = new TimeChart(overview, {
            series: [{ label: 'CPU', color: '--series-1', value: aPoint => aPoint.cpu }],
            scale: 'percent',
            format: formatPercent,
            headroom: 0.3,
            lineWidth: 2
        });
    }

    public update(aMetrics: MetricsSample): void {
        const { cpu } = aMetrics;
        this.available(cpu !== null);
        this.facts.root.hidden = cpu === null;
        if (cpu) {
            this.show(cpu);
        }
    }

    public draw(aWindow: ChartWindow): void {
        this.chart.draw(aWindow);
        // Many small charts are drawn once per sample: they are not worth an animation
        const lastTime = aWindow.history[aWindow.history.length - 1]?.time ?? 0;
        if (!aWindow.animated || this.cores.length <= MANY_CORES || lastTime !== this.coresDrawnAt) {
            this.coresDrawnAt = lastTime;
            this.cores.forEach(aCore => aCore.chart.draw(aWindow));
        }
    }

    private show(aCpu: CpuSample): void {
        setText(this.value, formatPercent(aCpu.usage));
        this.facts.set('user', formatPercent(aCpu.user));
        this.facts.set('system', formatPercent(aCpu.system));
        this.facts.set('iowait', formatPercent(aCpu.iowait), 'Idle, waiting for a disk');
        // Only virtual machines know it; once seen it stays, so the line does not move
        this.stolen ||= aCpu.steal >= 0.5;
        this.facts.set('steal', this.stolen ? formatPercent(aCpu.steal) : null, 'Taken by the hypervisor for other machines');
        this.facts.set('load', aCpu.load.map(aLoad => aLoad.toFixed(2)).join('  '), 'Load average over 1, 5 and 15 minutes');
        this.facts.set('frequency', aCpu.mhz === null ? null : formatFrequency(aCpu.mhz), 'Average of the cores');
        this.facts.set('temperature', aCpu.temperature === null ? null : formatTemperature(aCpu.temperature));
        this.root.classList.toggle('many-cores', aCpu.cores.length > MANY_CORES);
        for (const removed of this.cores.slice(aCpu.cores.length)) {
            removed.chart.dispose();
        }
        matchChildren(this.coreHost, this.cores, aCpu.cores.length, () => this.createCore(this.cores.length));
        aCpu.cores.forEach((aCore, aIndex) => {
            const view = this.cores[aIndex];
            setText(view.name, `Core ${aCore.id}`);
            setText(view.usage, formatPercent(aCore.usage));
            const details = [];
            if (aCore.mhz !== null) {
                details.push(formatFrequency(aCore.mhz));
            }
            if (aCore.temperature !== null) {
                details.push(formatTemperature(aCore.temperature));
            }
            setText(view.detail, details.join(' · '));
        });
    }

    private createCore(aIndex: number): CoreView {
        const name = element('span', 'dim');
        const usage = element('span', 'core-usage');
        const detail = element('div', 'core-detail dim');
        const root = element('div', 'core', element('div', 'core-head', name, usage), detail);
        const chart = new TimeChart(root, {
            series: [{ label: 'core', color: '--series-1', value: aPoint => aPoint.cores[aIndex] ?? null }],
            scale: 'percent',
            format: formatPercent,
            headroom: 0.42,
            lineWidth: 1.5
        });
        return { root: root, chart: chart, name: name, usage: usage, detail: detail };
    }
}

export class MemoryCard extends Card {
    private readonly chart: TimeChart;
    private readonly summary = element('div', 'summary');
    private readonly parts = {
        used: this.part('used'),
        cache: this.part('cache'),
        free: this.part('free')
    };
    private readonly swapText = element('span', 'row-value');
    private readonly swapMeter = new Meter('Swap used');
    private readonly swap = element('div', 'row', element('div', 'row-head', element('span', '', 'Swap'), this.swapText), this.swapMeter.root);

    public constructor() {
        super('Memory', 'memory');
        const bar = element('div', 'stack', this.parts.used.bar, this.parts.cache.bar, this.parts.free.bar);
        const legend = element('div', 'legend', this.parts.used.legend, this.parts.cache.legend, this.parts.free.legend);
        this.body.append(this.summary, bar, legend, this.swap);
        this.chart = new TimeChart(this.root, {
            series: [{ label: 'used', color: '--series-1', value: aPoint => aPoint.memory }],
            scale: 'percent',
            format: formatPercent,
            headroom: 0.45,
            lineWidth: 2
        });
    }

    public update(aMetrics: MetricsSample): void {
        this.available(aMetrics.memory !== null);
        if (aMetrics.memory) {
            this.show(aMetrics.memory);
        }
    }

    public draw(aWindow: ChartWindow): void {
        this.chart.draw(aWindow);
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
        const used = percentOf(aMemory.used, aMemory.total);
        setText(this.value, formatPercent(used));
        setText(this.summary, `${formatBytes(aMemory.used)} of ${formatBytes(aMemory.total)}, ${formatBytes(aMemory.available)} available`);
        this.parts.used.bar.dataset.level = alertLevel(used);
        this.parts.used.swatch.dataset.level = alertLevel(used);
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
        this.values = [element('span', 'rate-value'), element('span', 'rate-value')];
        const rate = (aLabel: string, aIndex: 0 | 1): HTMLElement => element('div', 'rate',
            element('span', 'rate-label', element('span', `swatch series-${aIndex + 1}`), element('span', 'dim', aLabel)), this.values[aIndex]);
        this.root = element('div', 'rates', rate(aFirst, 0), rate(aSecond, 1));
    }

    public set(aFirst: number, aSecond: number): void {
        setText(this.values[0], formatRate(aFirst));
        setText(this.values[1], formatRate(aSecond));
    }
}

interface InterfaceView {
    root: HTMLElement;
    name: HTMLElement;
    value: HTMLElement;
}

export class NetworkCard extends Card {
    private readonly chart: TimeChart;
    private readonly rates = new RatePair('received', 'sent');
    private readonly list = element('div', 'rows');
    private readonly interfaces: InterfaceView[] = [];

    public constructor() {
        super('Network', 'network');
        this.body.append(this.rates.root, this.list);
        this.value.classList.add('scale');
        this.chart = new TimeChart(this.root, {
            series: [
                { label: 'received', color: '--series-1', value: aPoint => aPoint.rx },
                { label: 'sent', color: '--series-2', value: aPoint => aPoint.tx }
            ],
            scale: 'rate',
            format: formatRate,
            headroom: 0.45,
            lineWidth: 2
        });
    }

    public update(aMetrics: MetricsSample): void {
        this.available(aMetrics.network !== null);
        if (aMetrics.network) {
            this.show(aMetrics.network);
        }
    }

    public draw(aWindow: ChartWindow): void {
        this.chart.draw(aWindow);
        setText(this.value, `scale ${formatRate(this.chart.maximum)}`);
    }

    private show(aNetwork: NetworkSample): void {
        this.rates.set(aNetwork.rx, aNetwork.tx);
        matchChildren(this.list, this.interfaces, aNetwork.interfaces.length, () => {
            const name = element('span', 'row-name');
            const value = element('span', 'row-value');
            return { root: element('div', 'row', element('div', 'row-head', name, value)), name: name, value: value };
        });
        aNetwork.interfaces.forEach((aInterface, aIndex) => {
            const view = this.interfaces[aIndex];
            setText(view.name, aInterface.name);
            setText(view.value, `↓ ${formatRate(aInterface.rx)}  ↑ ${formatRate(aInterface.tx)}`);
        });
    }
}

interface MountView {
    root: HTMLElement;
    name: HTMLElement;
    value: HTMLElement;
    meter: Meter;
}

export class DiskCard extends Card {
    private readonly chart: TimeChart;
    private readonly rates = new RatePair('read', 'written');
    private readonly list = element('div', 'rows');
    private readonly mounts: MountView[] = [];

    public constructor() {
        super('Disks', 'disks');
        this.body.append(this.rates.root, this.list);
        this.value.classList.add('scale');
        this.chart = new TimeChart(this.root, {
            series: [
                { label: 'read', color: '--series-1', value: aPoint => aPoint.read },
                { label: 'written', color: '--series-2', value: aPoint => aPoint.write }
            ],
            scale: 'rate',
            format: formatRate,
            headroom: 0.45,
            lineWidth: 2
        });
    }

    public update(aMetrics: MetricsSample): void {
        this.available(aMetrics.disk !== null);
        if (aMetrics.disk) {
            this.show(aMetrics.disk);
        }
    }

    public draw(aWindow: ChartWindow): void {
        this.chart.draw(aWindow);
        setText(this.value, `scale ${formatRate(this.chart.maximum)}`);
    }

    private show(aDisk: DiskSample): void {
        this.rates.set(aDisk.read, aDisk.write);
        matchChildren(this.list, this.mounts, aDisk.mounts.length, () => {
            const name = element('span', 'row-name');
            const value = element('span', 'row-value');
            const meter = new Meter('Space used');
            return { root: element('div', 'row', element('div', 'row-head', name, value), meter.root), name: name, value: value, meter: meter };
        });
        aDisk.mounts.forEach((aMount, aIndex) => {
            const view = this.mounts[aIndex];
            // As df: the space kept for root is neither used nor available
            const used = percentOf(aMount.used, aMount.used + aMount.available);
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
