// The monitor page. It draws what the host sends and keeps no data of its own
// beyond the charts: the host gives the whole history when the page shows again.

import { formatUptime } from '../core/format';
import { HistoryPoint, pushHistory, toHistoryPoint } from '../core/history';
import { RecordingRange, Snapshot } from '../core/recording';
import { HostToPageMessage, PageSettings, PageToHostMessage, ViewState, toViewState } from '../shared/messages';
import { ChartWindow, forgetColors } from './chart';
import { DetailPane } from './details';
import { element, setText } from './dom';
import { Lists } from './lists';
import { setBottomInset } from './table';
import { TileBar } from './tiles';
import { Timeline } from './timeline';
import { ViewMenu } from './viewMenu';

declare function acquireVsCodeApi(): { postMessage(aMessage: PageToHostMessage): void };
const vscodeApi = acquireVsCodeApi();

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let settings: PageSettings = { refreshInterval: 1, chartDuration: 120, animations: true, cpuMode: 'core', historyHours: 0 };
let view: ViewState = toViewState(undefined);
let history: HistoryPoint[] = [];
let paused = false;
let sampleTime = 0;
/** When the last sample came, on the clock of this page: the machine may have another time. */
let receivedAt = 0;
/** Time at the right edge of the charts, on the clock of the machine. */
let chartEnd = 0;
let lastFrame = 0;
/** A past instant is shown, or asked for. */
let past = false;
let cursor: number | null = null;
let askingHistory = false;

/** Drawing again before the charts have moved by a third of a pixel would show nothing new. */
function frameInterval(): number {
    const chartWidth = (view.openTile ? 700 : 200) * (window.devicePixelRatio || 1);
    return Math.min(1000, Math.max(1000 / 30, settings.chartDuration * 1000 / chartWidth / 3));
}

// ---- page ----
const hostName = element('strong', 'host-name');
const uptime = element('span', 'dim');
const pausedAt = element('span', 'dim');
const pauseButton = element('button', 'action', 'Pause');
const tiles = new TileBar(aKey => changeView({ openTile: view.openTile === aKey ? null : aKey }));
const timeline = new Timeline({
    seek: aTime => {
        past = true;
        vscodeApi.postMessage({ type: 'seek', time: aTime });
    },
    live: () => vscodeApi.postMessage({ type: 'live' })
});
const details = new DetailPane(aTime => timeline.seek(aTime));
const lists = new Lists({
    viewChanged: changeView,
    terminate: aInfo => vscodeApi.postMessage({ type: 'terminate', pid: aInfo.pid, start: aInfo.start })
});
const menu = new ViewMenu({
    viewChanged: changeView,
    settingChanged: (aKey, aValue) => vscodeApi.postMessage({ type: 'setSetting', key: aKey, value: aValue })
});
const app = document.getElementById('app') as HTMLElement;
app.append(
    element('header', '', element('div', 'host', hostName, uptime), element('div', 'controls', pausedAt, pauseButton, menu.root)),
    tiles.root,
    details.root,
    lists.root,
    timeline.root
);

pauseButton.title = 'Freeze the page to read it; the status bar goes on';
pauseButton.addEventListener('click', () => {
    setPaused(!paused);
    vscodeApi.postMessage({ type: 'setPaused', paused: paused });
});

/** Where the page is in time, beside the name of the machine. */
function showMoment(): void {
    const moment = past ? timeline.describe() : null;
    setText(pausedAt, moment ?? (paused && sampleTime > 0 ? `Paused at ${new Date(sampleTime).toLocaleTimeString()}` : ''));
    document.body.classList.toggle('past', moment !== null);
    lists.setPast(moment !== null);
}
window.setInterval(showMoment, 1000);

function setPaused(aPaused: boolean): void {
    paused = aPaused;
    setText(pauseButton, aPaused ? 'Resume' : 'Pause');
    showMoment();
}

/** Every choice about the page comes here: it is applied everywhere, and kept by the host. */
function changeView(aChange: Partial<ViewState>): void {
    applyView(toViewState({ ...view, ...aChange }));
    vscodeApi.postMessage({ type: 'setView', view: view });
}

function applyView(aView: ViewState): void {
    view = aView;
    tiles.setOpen(aView.openTile);
    details.setOpen(aView.openTile);
    menu.setView(aView);
    lists.setView(aView);
    lists.setPast(past);
    drawCharts(false);
}

function applySettings(aSettings: PageSettings): void {
    settings = aSettings;
    menu.setSettings(aSettings);
    lists.processes.setCpuMode(aSettings.cpuMode);
    drawCharts(false);
}

// ---- charts ----
function animating(): boolean {
    return settings.animations && !reducedMotion.matches && !paused && !past && history.length > 0;
}

function drawCharts(aAnimated: boolean): void {
    const last = history[history.length - 1];
    if (!last) {
        return;
    }
    if (!past && (!settings.animations || reducedMotion.matches || chartEnd === 0)) {
        chartEnd = last.time;
    }
    const chartWindow: ChartWindow = {
        history: history,
        end: chartEnd,
        duration: settings.chartDuration * 1000,
        // The background pace (5 s) is joined too
        maxGap: Math.max(12_000, settings.refreshInterval * 3000, settings.chartDuration * 5),
        animated: aAnimated,
        cursor: cursor
    };
    tiles.draw(chartWindow);
    details.draw(chartWindow);
}

/**
 * The charts stay one refresh behind: the next point is then always known when
 * it enters, and the scroll is steady even when the samples come unevenly.
 */
function frame(aNow: number): void {
    requestAnimationFrame(frame);
    const elapsed = aNow - lastFrame;
    if (elapsed < frameInterval() - 2) {
        return;
    }
    lastFrame = aNow;
    const last = history[history.length - 1];
    if (!last || !animating()) {
        return;
    }
    const interval = settings.refreshInterval * 1000;
    const target = Math.min(last.time, last.time + (aNow - receivedAt) - interval);
    const drift = target - (chartEnd + elapsed);
    chartEnd = Math.abs(drift) > 2 * interval + 500 ? target : Math.min(last.time, chartEnd + elapsed + drift * 0.08);
    drawCharts(true);
}

// ---- messages ----
window.addEventListener('message', (aEvent: MessageEvent<HostToPageMessage>) => {
    const message = aEvent.data;
    switch (message.type) {
        case 'init': {
            const { info } = message;
            history = message.history.slice();
            receivedAt = performance.now();
            chartEnd = 0;
            past = false;
            cursor = null;
            lists.processes.startAgain();
            timeline.setRecording(message.timeline, message.settings.historyHours * 3_600_000);
            details.setPickable(timeline.isShown);
            setBottomInset(timeline.root.offsetHeight);
            // The player has its own pause
            pauseButton.hidden = timeline.isShown;
            document.body.classList.toggle('recording', timeline.isShown);
            sampleTime = history[history.length - 1]?.time ?? 0;
            setPaused(message.paused);
            setText(hostName, info.hostname || 'Host Monitor');
            hostName.title = [info.os, info.kernel && `kernel ${info.kernel}`, info.cpuModel].filter(aPart => aPart).join('\n');
            applySettings(message.settings);
            applyView(message.view);
            break;
        }
        case 'settings':
            applySettings(message.settings);
            break;
        case 'sample': {
            const { metrics, processes } = message;
            if (paused || past) {
                break;
            }
            const point = toHistoryPoint(metrics);
            pushHistory(history, point, settings.chartDuration * 1000);
            timeline.addLive(point);
            receivedAt = performance.now();
            sampleTime = metrics.time;
            tiles.update(metrics);
            details.update(metrics);
            lists.processes.update(processes, metrics.time, metrics.cpu?.cores ?? [], metrics.memory?.total ?? 0);
            lists.showCount();
            menu.setKernelThreads(lists.processes.hasKernelThreads);
            setText(uptime, metrics.uptime === null ? '' : `up ${formatUptime(metrics.uptime)}`);
            if (!animating()) {
                drawCharts(false);
            }
            document.body.classList.add('loaded');
            break;
        }
        case 'lists':
            if (!paused) {
                lists.updateLists(message.connections, message.mounts);
            }
            break;
        case 'goToProcess':
            lists.goToProcess(message.pid);
            break;
        case 'showConnections':
            lists.showConnections(message.pid);
            break;
        case 'snapshot':
            // Back to the present before the answer came: too late
            if (!past) {
                break;
            }
            if (message.snapshot && message.range) {
                showSnapshot(message.snapshot, message.range);
            } else {
                timeline.goLive();
            }
            break;
        case 'history':
            askingHistory = false;
            if (past) {
                history = message.points;
                chartEnd = message.end;
                drawCharts(false);
                followCursor(history[history.length - 1]?.time ?? message.end);
            }
            break;
    }
});

function showSnapshot(aSnapshot: Snapshot, aRange: RecordingRange): void {
    const { metrics } = aSnapshot;
    cursor = metrics.time;
    timeline.setPast(metrics.time, aSnapshot.previous, aSnapshot.next, aRange);
    tiles.update(metrics);
    details.update(metrics);
    lists.processes.showPast(aSnapshot);
    lists.showCount();
    setText(uptime, metrics.uptime === null ? '' : `up ${formatUptime(metrics.uptime)}`);
    showMoment();
    followCursor(aRange.to);
    drawCharts(false);
}

/** Out of the charts, the moment shown takes them with it. */
function followCursor(aLast: number): void {
    const duration = settings.chartDuration * 1000;
    if (cursor !== null && !askingHistory && (cursor > chartEnd || cursor < chartEnd - duration)) {
        askingHistory = true;
        vscodeApi.postMessage({ type: 'getHistory', end: Math.min(aLast, Math.round(cursor + duration / 2)) });
    }
}

document.addEventListener('keydown', aEvent => {
    const { target } = aEvent;
    if (!timeline.isShown || aEvent.ctrlKey || aEvent.metaKey || aEvent.altKey) {
        return;
    }
    const onSlider = target instanceof HTMLInputElement && target.type === 'range';
    // Elsewhere these keys write, choose or fold, and the space bar presses a button
    const taken = aEvent.key === ' ' ? 'input, select, button, .table-rows' : 'input, select, .table-rows';
    if (!onSlider && aEvent.key !== 'Escape' && target instanceof Element && target.closest(taken)) {
        return;
    }
    if (aEvent.key === 'ArrowLeft' || aEvent.key === 'ArrowRight') {
        timeline.step(aEvent.key === 'ArrowLeft' ? -1 : 1);
    } else if (aEvent.key === ' ') {
        timeline.toggle();
    } else if (aEvent.key === 'Escape' && past) {
        timeline.goLive();
    } else {
        return;
    }
    aEvent.preventDefault();
});

// VS Code changes the classes and the variables of the page with the theme
new MutationObserver(() => {
    forgetColors();
    drawCharts(false);
}).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'], subtree: false });
new MutationObserver(aChanges => {
    if (aChanges.some(aChange => aChange.attributeName === 'data-vscode-theme-id' || aChange.attributeName === 'data-vscode-theme-kind')) {
        forgetColors();
        drawCharts(false);
    }
}).observe(document.body, { attributes: true });

requestAnimationFrame(frame);
vscodeApi.postMessage({ type: 'ready' });
