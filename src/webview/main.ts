// The monitor page. It draws what the host sends and keeps no data of its own
// beyond the charts: the host gives the whole history when the page shows again.

import { formatUptime } from '../core/format';
import { HistoryPoint, pushHistory, toHistoryPoint } from '../core/history';
import { HostToPageMessage, PageSettings, PageToHostMessage, ViewState, toViewState } from '../shared/messages';
import { ChartWindow, forgetColors } from './chart';
import { DetailPane } from './details';
import { element, setText } from './dom';
import { ProcessTable } from './processes';
import { TileBar } from './tiles';
import { ViewMenu } from './viewMenu';

declare function acquireVsCodeApi(): { postMessage(aMessage: PageToHostMessage): void };
const vscodeApi = acquireVsCodeApi();

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let settings: PageSettings = { refreshInterval: 1, chartDuration: 120, animations: true, cpuMode: 'core' };
let view: ViewState = toViewState(undefined);
let history: HistoryPoint[] = [];
let paused = false;
let sampleTime = 0;
/** When the last sample came, on the clock of this page: the machine may have another time. */
let receivedAt = 0;
/** Time at the right edge of the charts, on the clock of the machine. */
let chartEnd = 0;
let lastFrame = 0;

/** Drawing again before the charts have moved by a third of a pixel would show nothing new. */
function frameInterval(): number {
    const chartWidth = (view.openTile ? 700 : 200) * (window.devicePixelRatio || 1);
    return Math.min(250, Math.max(1000 / 30, settings.chartDuration * 1000 / chartWidth / 3));
}

// ---- page ----
const hostName = element('strong', 'host-name');
const uptime = element('span', 'dim');
const pausedAt = element('span', 'dim');
const pauseButton = element('button', 'action', 'Pause');
const tiles = new TileBar(aKey => changeView({ openTile: view.openTile === aKey ? null : aKey }));
const details = new DetailPane();
const table = new ProcessTable({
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
    table.root
);

pauseButton.title = 'Freeze the page to read it; the status bar goes on';
pauseButton.addEventListener('click', () => {
    setPaused(!paused);
    vscodeApi.postMessage({ type: 'setPaused', paused: paused });
});

function setPaused(aPaused: boolean): void {
    paused = aPaused;
    setText(pauseButton, aPaused ? 'Resume' : 'Pause');
    setText(pausedAt, aPaused && sampleTime > 0 ? `Paused at ${new Date(sampleTime).toLocaleTimeString()}` : '');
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
    table.setView(aView);
    drawCharts(false);
}

function applySettings(aSettings: PageSettings): void {
    settings = aSettings;
    menu.setSettings(aSettings);
    table.setCpuMode(aSettings.cpuMode);
    drawCharts(false);
}

// ---- charts ----
function animating(): boolean {
    return settings.animations && !reducedMotion.matches && !paused && history.length > 0;
}

function drawCharts(aAnimated: boolean): void {
    const last = history[history.length - 1];
    if (!last) {
        return;
    }
    if (!settings.animations || reducedMotion.matches || chartEnd === 0) {
        chartEnd = last.time;
    }
    const chartWindow: ChartWindow = {
        history: history,
        end: chartEnd,
        duration: settings.chartDuration * 1000,
        // The background pace (5 s) is joined too
        maxGap: Math.max(12_000, settings.refreshInterval * 3000),
        animated: aAnimated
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
            if (paused) {
                break;
            }
            pushHistory(history, toHistoryPoint(metrics));
            receivedAt = performance.now();
            sampleTime = metrics.time;
            tiles.update(metrics);
            details.update(metrics);
            table.update(processes, metrics.time, metrics.cpu?.cores ?? [], metrics.memory?.total ?? 0);
            menu.setKernelThreads(table.hasKernelThreads);
            setText(uptime, metrics.uptime === null ? '' : `up ${formatUptime(metrics.uptime)}`);
            if (!animating()) {
                drawCharts(false);
            }
            document.body.classList.add('loaded');
            break;
        }
    }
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
