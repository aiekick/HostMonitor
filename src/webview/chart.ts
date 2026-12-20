import { niceRateMax } from '../core/format';
import { HistoryPoint, nearestPoint } from '../core/history';
import { element } from './dom';

export interface Series {
    label: string;
    /** CSS variable of the page. */
    color: string;
    value(aPoint: HistoryPoint): number | null;
}

export interface ChartOptions {
    series: Series[];
    /** Percentages go from 0 to 100; rates follow the highest value shown. */
    scale: 'percent' | 'rate';
    format(aValue: number): string;
    /** Part of the height left empty above the highest value. */
    headroom: number;
    lineWidth: number;
    /** Called with the time of the sample that is clicked. */
    pick?(aTime: number): void;
}

/** What every chart of the page shows: the same points over the same time. */
export interface ChartWindow {
    history: readonly HistoryPoint[];
    /** Time at the right edge. */
    end: number;
    duration: number;
    /** Two points further apart are not joined: nothing was measured in between. */
    maxGap: number;
    animated: boolean;
    /** The instant the page shows, when it is a past one. */
    cursor: number | null;
}

interface Position {
    x: number;
    y: number;
}

const colors = new Map<string, string>();

/** Canvas needs resolved colors; they are read once per theme. */
function resolveColor(aVariable: string): string {
    let color = colors.get(aVariable);
    if (color === undefined) {
        color = getComputedStyle(document.body).getPropertyValue(aVariable).trim() || '#3794ff';
        colors.set(aVariable, color);
    }
    return color;
}

export function forgetColors(): void {
    colors.clear();
}

/** The one tooltip of the page. */
class Tooltip {
    private readonly root = element('div', 'tooltip');

    public show(aTime: number, aRows: { color: string; label: string; value: string }[], aHint: string, aX: number, aY: number): void {
        if (!this.root.isConnected) {
            document.body.append(this.root);
        }
        this.root.replaceChildren(
            element('div', 'tooltip-time', new Date(aTime).toLocaleTimeString()),
            ...aRows.map(aRow => {
                const key = element('span', 'tooltip-key');
                key.style.background = aRow.color;
                return element('div', 'tooltip-row', key, element('strong', '', aRow.value), element('span', 'dim', aRow.label));
            }),
            ...(aHint === '' ? [] : [element('div', 'tooltip-hint dim', aHint)])
        );
        this.root.hidden = false;
        const { width, height } = this.root.getBoundingClientRect();
        const left = aX + 14 + width > window.innerWidth ? aX - 14 - width : aX + 14;
        this.root.style.left = `${Math.max(4, left)}px`;
        this.root.style.top = `${Math.max(4, Math.min(aY + 14, window.innerHeight - height - 4))}px`;
    }

    public hide(): void {
        this.root.hidden = true;
    }
}

const tooltip = new Tooltip();

/** Curve through every point that never goes above or below them (monotone cubic). */
function traceSmooth(aContext: CanvasRenderingContext2D, aPoints: readonly Position[]): void {
    const count = aPoints.length;
    aContext.moveTo(aPoints[0].x, aPoints[0].y);
    if (count === 1) {
        aContext.lineTo(aPoints[0].x + 0.5, aPoints[0].y);
        return;
    }
    const slopes: number[] = [];
    for (let index = 0; index < count - 1; index++) {
        slopes.push((aPoints[index + 1].y - aPoints[index].y) / Math.max(0.001, aPoints[index + 1].x - aPoints[index].x));
    }
    const tangent = (aIndex: number): number => {
        if (aIndex === 0) {
            return slopes[0];
        }
        if (aIndex === count - 1) {
            return slopes[count - 2];
        }
        const before = slopes[aIndex - 1];
        const after = slopes[aIndex];
        // Flat on a peak; elsewhere the harmonic mean, which cannot overshoot
        return before * after <= 0 ? 0 : 2 * before * after / (before + after);
    };
    let current = tangent(0);
    for (let index = 0; index < count - 1; index++) {
        const from = aPoints[index];
        const to = aPoints[index + 1];
        const next = tangent(index + 1);
        const third = (to.x - from.x) / 3;
        aContext.bezierCurveTo(from.x + third, from.y + current * third, to.x - third, to.y - next * third, to.x, to.y);
        current = next;
    }
}

/** Values over time, drawn behind the content of its host. */
export class TimeChart {
    private readonly canvas = element('canvas', 'chart');
    private readonly observer: ResizeObserver;
    private window: ChartWindow | null = null;
    private width = 0;
    private height = 0;
    private top = 0;
    private targetTop = 0;
    private pickable = false;
    private pointer: { x: number; clientX: number; clientY: number } | null = null;

    public constructor(private readonly host: HTMLElement, private readonly options: ChartOptions) {
        host.prepend(this.canvas);
        this.canvas.setAttribute('aria-hidden', 'true');
        this.observer = new ResizeObserver(() => this.resize());
        this.observer.observe(host);
        host.addEventListener('pointermove', aEvent => {
            this.pointer = { x: aEvent.clientX - this.canvas.getBoundingClientRect().left, clientX: aEvent.clientX, clientY: aEvent.clientY };
            this.redraw();
        });
        host.addEventListener('click', aEvent => {
            const point = this.pointAt(aEvent.clientX - this.canvas.getBoundingClientRect().left);
            if (point && this.pickable) {
                options.pick?.(point.time);
            }
        });
        host.addEventListener('pointerleave', () => {
            this.pointer = null;
            tooltip.hide();
            this.redraw();
        });
    }

    /** Whether a click does something now: without a recording there is nowhere to go. */
    public setPickable(aPickable: boolean): void {
        this.pickable = aPickable && this.options.pick !== undefined;
        this.host.classList.toggle('pickable', this.pickable);
    }

    public dispose(): void {
        this.observer.disconnect();
        if (this.pointer) {
            tooltip.hide();
        }
    }

    /** Highest value of the scale, for a label: where it goes, not the steps in between. */
    public get maximum(): number {
        return this.targetTop;
    }

    public draw(aWindow: ChartWindow): void {
        this.window = aWindow;
        this.redraw();
    }

    private resize(): void {
        const ratio = window.devicePixelRatio || 1;
        this.width = this.host.clientWidth;
        this.height = this.host.clientHeight;
        this.canvas.width = Math.round(this.width * ratio);
        this.canvas.height = Math.round(this.height * ratio);
        this.redraw();
    }

    private redraw(): void {
        const context = this.canvas.getContext('2d');
        const view = this.window;
        if (!context || !view || this.width === 0) {
            return;
        }
        const ratio = window.devicePixelRatio || 1;
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
        context.clearRect(0, 0, this.width, this.height);
        const start = view.end - view.duration;
        this.updateScale(view, start);
        const toX = (aTime: number): number => (aTime - start) / view.duration * this.width;
        const base = this.height;
        const plotHeight = this.height * (1 - this.options.headroom);
        const toY = (aValue: number): number =>
            base - Math.min(1, aValue / this.top) * plotHeight - this.options.lineWidth / 2;

        for (const series of this.options.series) {
            const color = resolveColor(series.color);
            for (const points of this.segments(view, start, series, toX, toY)) {
                context.beginPath();
                traceSmooth(context, points);
                context.lineWidth = this.options.lineWidth;
                context.lineJoin = 'round';
                context.lineCap = 'round';
                context.strokeStyle = color;
                context.globalAlpha = 0.6;
                context.stroke();
                context.lineTo(points[points.length - 1].x, base);
                context.lineTo(points[0].x, base);
                context.closePath();
                context.globalAlpha = 0.13;
                context.fillStyle = color;
                context.fill();
                context.globalAlpha = 1;
            }
        }
        if (view.cursor !== null && view.cursor >= start && view.cursor <= view.end) {
            const x = Math.min(this.width - 1, Math.max(1, toX(view.cursor)));
            context.fillStyle = resolveColor('--cursor');
            context.fillRect(x - 1, 0, 2, this.height);
        }
        this.drawPointer(context, toX, toY);
    }

    /** The sample under a position, if there is one close enough. */
    private pointAt(aX: number): HistoryPoint | null {
        const view = this.window;
        if (!view || this.width === 0) {
            return null;
        }
        const time = view.end - view.duration + aX / this.width * view.duration;
        const point = view.history[nearestPoint(view.history, time)];
        const reach = Math.max(12 / this.width * view.duration, view.maxGap);
        // Further: the history does not go back that far, or nothing was measured
        return point && point.time >= view.end - view.duration - reach && Math.abs(point.time - time) <= reach ? point : null;
    }

    private updateScale(aView: ChartWindow, aStart: number): void {
        if (this.options.scale === 'percent') {
            this.top = 100;
            return;
        }
        let peak = 0;
        for (const point of aView.history) {
            if (point.time >= aStart) {
                for (const series of this.options.series) {
                    peak = Math.max(peak, series.value(point) ?? 0);
                }
            }
        }
        const target = niceRateMax(peak);
        this.targetTop = target;
        // The scale glides to its new value
        this.top = aView.animated && this.top > 0 && Math.abs(target - this.top) > target * 0.005
            ? this.top + (target - this.top) * 0.18
            : target;
    }

    /** Runs of points to join, with one more on each side so the line reaches the edges. */
    private segments(
        aView: ChartWindow, aStart: number, aSeries: Series, aToX: (aTime: number) => number, aToY: (aValue: number) => number
    ): Position[][] {
        const result: Position[][] = [];
        let run: Position[] = [];
        let lastTime = 0;
        const { history } = aView;
        for (let index = 0; index < history.length; index++) {
            if (index + 1 < history.length && history[index + 1].time < aStart) {
                continue;
            }
            const point = history[index];
            const value = aSeries.value(point);
            if (run.length > 0 && (value === null || point.time - lastTime > aView.maxGap)) {
                result.push(run);
                run = [];
            }
            if (value !== null) {
                run.push({ x: aToX(point.time), y: aToY(value) });
                lastTime = point.time;
            }
        }
        if (run.length > 0) {
            result.push(run);
        }
        return result;
    }

    private drawPointer(
        aContext: CanvasRenderingContext2D,
        aToX: (aTime: number) => number, aToY: (aValue: number) => number
    ): void {
        if (!this.pointer) {
            return;
        }
        const point = this.pointAt(this.pointer.x);
        if (!point) {
            tooltip.hide();
            return;
        }
        const x = aToX(point.time);
        aContext.strokeStyle = resolveColor('--ink-dim');
        aContext.globalAlpha = 0.6;
        aContext.lineWidth = 1;
        aContext.beginPath();
        aContext.moveTo(Math.round(x) + 0.5, 0);
        aContext.lineTo(Math.round(x) + 0.5, this.height);
        aContext.stroke();
        aContext.globalAlpha = 1;
        const rows: { color: string; label: string; value: string }[] = [];
        for (const series of this.options.series) {
            const value = series.value(point);
            if (value === null) {
                continue;
            }
            const color = resolveColor(series.color);
            rows.push({ color: color, label: series.label, value: this.options.format(value) });
            aContext.beginPath();
            aContext.arc(x, aToY(value), 4, 0, 2 * Math.PI);
            aContext.fillStyle = color;
            aContext.fill();
            aContext.lineWidth = 2;
            aContext.strokeStyle = resolveColor('--surface');
            aContext.stroke();
        }
        tooltip.show(point.time, rows, this.pickable ? 'Click to go to this moment' : '', this.pointer.clientX, this.pointer.clientY);
    }
}
