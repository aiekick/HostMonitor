import { formatAgo, formatPercent } from '../core/format';
import { HistoryPoint, pushHistory } from '../core/history';
import { RecordingRange, timelineDuration } from '../core/recording';
import { TimeChart } from './chart';
import { element, setText } from './dom';

const PLAY_TICK_MS = 250;
/** Nothing was recorded for longer than that: the reading jumps over it. */
const GAP_MS = 30_000;

/** Drawn on 16 x 16. */
const ICONS = {
    playBack: 'M12.5 3v10L4.5 8z',
    stepBack: 'M3.5 3h1.6v10H3.5zM12.5 3v10L6 8z',
    pause: 'M4 3h3v10H4zM9 3h3v10H9z',
    play: 'M3.5 3v10l8-5z',
    stepForward: 'M10.9 3h1.6v10h-1.6zM3.5 3v10L10 8z'
};

function icon(aName: keyof typeof ICONS): SVGSVGElement {
    const space = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(space, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(space, 'path');
    path.setAttribute('d', ICONS[aName]);
    svg.append(path);
    return svg;
}

/** Time of the machine, with the day when it is another one. */
export function formatMoment(aTime: number, aNow: number): string {
    const moment = new Date(aTime);
    return moment.toDateString() === new Date(aNow).toDateString() ? moment.toLocaleTimeString() : moment.toLocaleString();
}

export interface TimelineEvents {
    /** Shows the recorded instant closest to a time; the answer comes with setPast. */
    seek(aTime: number): void;
    live(): void;
}

/** The recording, as the player of a video. */
export class Timeline {
    public readonly root = element('section', 'timeline');
    private readonly backButton: HTMLButtonElement;
    private readonly playButton: HTMLButtonElement;
    private readonly previousButton: HTMLButtonElement;
    private readonly nextButton: HTMLButtonElement;
    private readonly liveButton = element('button', 'live-button', element('span', 'live-dot'), 'Live');
    private readonly speed = element('select');
    private readonly slider = element('input');
    private readonly chart: TimeChart;
    private readonly startLabel = element('span', 'dim');
    private readonly label = element('span', 'timeline-label');

    private range: RecordingRange | null = null;
    private points: HistoryPoint[] = [];
    private duration = 0;
    /** The instant shown, null when live. */
    private current: number | null = null;
    private previous: number | null = null;
    private next: number | null = null;
    private direction: -1 | 0 | 1 = 0;
    /** Where the reading is, between two samples. */
    private playhead = 0;
    private timer: number | undefined;
    private asking = false;
    /** Asked while another answer was awaited: only the last one matters. */
    private wanted: number | null = null;
    private receivedAt = 0;

    public constructor(private readonly events: TimelineEvents) {
        const button = (aIcon: keyof typeof ICONS, aTitle: string, aAction: () => void): HTMLButtonElement => {
            const made = element('button', 'player-button', icon(aIcon));
            made.title = aTitle;
            made.setAttribute('aria-label', aTitle);
            made.addEventListener('click', aAction);
            return made;
        };
        this.backButton = button('playBack', 'Play backward', () => this.play(this.direction === -1 ? 0 : -1));
        this.previousButton = button('stepBack', 'Previous sample (←)', () => this.step(-1));
        this.playButton = button('pause', 'Pause (Space)', () => this.toggle());
        this.nextButton = button('stepForward', 'Next sample (→)', () => this.step(1));
        this.speed.title = 'Speed';
        this.speed.setAttribute('aria-label', 'Speed');
        this.speed.append(...[1, 5, 20, 60].map(aSpeed => {
            const option = element('option', '', `${aSpeed}×`);
            option.value = String(aSpeed);
            return option;
        }));
        this.liveButton.title = 'Back to the present (Escape)';
        this.liveButton.addEventListener('click', () => this.goLive());
        this.slider.type = 'range';
        this.slider.setAttribute('aria-label', 'Moment shown');
        this.slider.addEventListener('input', () => {
            this.play(0);
            this.ask(Number(this.slider.value));
        });
        const track = element('div', 'timeline-track', this.slider);
        this.chart = new TimeChart(track, {
            series: [{ label: 'CPU', color: '--series-1', value: aPoint => aPoint.cpu }],
            scale: 'percent', format: formatPercent, headroom: 0.1, lineWidth: 1
        });
        this.root.setAttribute('aria-label', 'History');
        this.root.append(
            element('div', 'player', this.backButton, this.previousButton, this.playButton, this.nextButton, this.speed),
            this.startLabel, track, this.label, this.liveButton
        );
        this.root.hidden = true;
        window.setInterval(() => this.showTexts(), 1000);
    }

    public get isShown(): boolean {
        return !this.root.hidden;
    }

    /** null: nothing is recorded. aDuration: how long the past is kept, in ms. */
    public setRecording(aRecording: { range: RecordingRange; points: HistoryPoint[] } | null, aDuration: number): void {
        this.root.hidden = aRecording === null;
        this.duration = aDuration;
        this.points = aRecording?.points.slice() ?? [];
        this.stop();
        this.current = null;
        if (aRecording) {
            this.setRange(aRecording.range);
        }
        this.show();
    }

    /** A live sample: the recording grows, and loses its oldest samples. */
    public addLive(aPoint: HistoryPoint): void {
        if (!this.range) {
            return;
        }
        pushHistory(this.points, aPoint, timelineDuration({ from: this.range.from, to: aPoint.time }));
        this.setRange({ from: Math.max(this.range.from, aPoint.time - this.duration), to: aPoint.time });
        this.show();
    }

    /** The answer to seek. */
    public setPast(aTime: number, aPrevious: number | null, aNext: number | null, aRange: RecordingRange): void {
        this.asking = false;
        this.setRange(aRange);
        this.current = aTime;
        this.previous = aPrevious;
        this.next = aNext;
        if (this.wanted !== null) {
            const { wanted } = this;
            this.wanted = null;
            this.ask(wanted);
        }
        this.show();
    }

    public goLive(): void {
        this.stop();
        if (this.current !== null || this.asking) {
            this.current = null;
            this.events.live();
        }
        this.show();
    }

    /** Space, or the middle button: stops on an instant, or goes on from it. */
    public toggle(): void {
        if (this.current === null) {
            if (this.range) {
                this.ask(this.range.to);
            }
        } else {
            this.play(this.direction === 0 ? 1 : 0);
        }
    }

    public step(aDirection: -1 | 1): void {
        this.play(0);
        if (this.current === null) {
            if (aDirection === -1 && this.range) {
                this.ask(this.range.to);
            }
            return;
        }
        const target = aDirection === -1 ? this.previous : this.next;
        if (target !== null) {
            this.ask(target);
        }
    }

    public seek(aTime: number): void {
        this.play(0);
        this.ask(aTime);
    }

    private ask(aTime: number): void {
        this.playhead = aTime;
        if (this.asking) {
            this.wanted = aTime;
        } else {
            this.asking = true;
            this.events.seek(aTime);
        }
    }

    private stop(): void {
        this.direction = 0;
        this.asking = false;
        this.wanted = null;
        window.clearInterval(this.timer);
    }

    private play(aDirection: -1 | 0 | 1): void {
        if (aDirection === this.direction) {
            return;
        }
        this.direction = aDirection;
        window.clearInterval(this.timer);
        if (aDirection !== 0) {
            if (this.current === null && this.range) {
                this.ask(this.range.to);
            }
            this.playhead = this.current ?? this.playhead;
            this.timer = window.setInterval(() => this.advance(), PLAY_TICK_MS);
        }
        this.show();
    }

    private advance(): void {
        if (this.asking || this.current === null || this.direction === 0) {
            return;
        }
        const target = this.direction === 1 ? this.next : this.previous;
        if (target === null) {
            // The end of the recording is the present; its beginning is a stop
            if (this.direction === 1) {
                this.goLive();
            } else {
                this.play(0);
            }
            return;
        }
        this.playhead += this.direction * Number(this.speed.value) * PLAY_TICK_MS;
        if (Math.abs(target - this.current) > GAP_MS) {
            this.playhead = target;
        }
        // Not yet at the next sample: the one shown is still the right one
        if ((this.playhead - target) * this.direction >= 0) {
            this.ask(this.playhead);
        }
    }

    private setRange(aRange: RecordingRange): void {
        this.range = aRange;
        this.receivedAt = performance.now();
    }

    private show(): void {
        const { range } = this;
        if (!range) {
            return;
        }
        const isPast = this.current !== null;
        this.root.classList.toggle('past', isPast);
        this.slider.min = String(range.from);
        this.slider.max = String(range.to);
        if (!this.asking || this.direction !== 0) {
            this.slider.value = String(this.current ?? range.to);
        }
        const running = !isPast || this.direction !== 0;
        this.playButton.replaceChildren(icon(running ? 'pause' : 'play'));
        this.playButton.title = running ? 'Pause (Space)' : 'Play (Space)';
        this.playButton.setAttribute('aria-label', this.playButton.title);
        this.backButton.setAttribute('aria-pressed', String(this.direction === -1));
        this.previousButton.disabled = isPast && this.previous === null;
        this.nextButton.disabled = !isPast || this.next === null;
        this.liveButton.setAttribute('aria-pressed', String(!isPast));
        this.chart.draw({
            history: this.points, end: range.to, duration: Math.max(1, range.to - range.from), maxGap: Math.max(GAP_MS, this.duration / 150),
            animated: false, cursor: this.current
        });
        this.showTexts();
    }

    /** Time of the machine now, from the last one it gave. */
    private get now(): number {
        return (this.range?.to ?? 0) + performance.now() - this.receivedAt;
    }

    private showTexts(): void {
        if (!this.range || this.root.hidden) {
            return;
        }
        setText(this.startLabel, formatMoment(this.range.from, this.now));
        setText(this.label, this.describe() ?? formatMoment(this.range.to, this.now));
    }

    /** "14:32:05 · 3 min ago", null when live. */
    public describe(): string | null {
        return this.current === null ? null : `${formatMoment(this.current, this.now)} · ${formatAgo(this.now - this.current)}`;
    }
}
