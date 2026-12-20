// The monitor page. It draws what the host sends and keeps no data of its own
// beyond the charts: the host gives the whole history when the page shows again.

import { formatUptime } from '../core/format';
import { HistoryPoint, pushHistory, toHistoryPoint } from '../core/history';
import { HostToPageMessage, PageSettings, PageToHostMessage } from '../shared/messages';
import { CpuCard, DiskCard, MemoryCard, NetworkCard } from './cards';
import { ChartWindow, forgetColors } from './chart';
import { element, setText } from './dom';
import { ProcessTable } from './processes';

declare function acquireVsCodeApi(): { postMessage(aMessage: PageToHostMessage): void };
const vscodeApi = acquireVsCodeApi();

/** Drawing again before the charts have moved by a third of a pixel would show nothing new. */
function frameInterval(): number {
    const chartWidth = 450 * (window.devicePixelRatio || 1);
    return Math.min(250, Math.max(1000 / 30, settings.chartDuration * 1000 / chartWidth / 3));
}

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let settings: PageSettings = { refreshInterval: 1, chartDuration: 120, animations: true, cpuMode: 'core' };
let history: HistoryPoint[] = [];
let paused = false;
/** When the last sample came, on the clock of this page: the machine may have another time. */
let receivedAt = 0;
/** Time at the right edge of the charts, on the clock of the machine. */
let chartEnd = 0;
let lastFrame = 0;

// ---- header ----
const hostName = element('strong', 'host-name');
const hostDetail = element('span', 'dim');
const updated = element('span', 'updated dim');
const pauseButton = element('button', 'action', 'Pause');

/** A list of durations; a value set by hand in the settings is added to it. */
function durationSelect(aLabel: string, aChoices: [number, string][], aKey: 'chartDuration' | 'refreshInterval'): {
    root: HTMLElement; set(aValue: number): void;
} {
    const select = element('select');
    select.addEventListener('change', () => vscodeApi.postMessage({ type: 'setSetting', key: aKey, value: Number(select.value) }));
    return {
        root: element('label', 'field', element('span', 'dim', aLabel), select),
        set: aValue => {
            const choices = aChoices.some(([aChoice]) => aChoice === aValue)
                ? aChoices
                : [...aChoices, [aValue, `${aValue} s`] as [number, string]].sort((aLeft, aRight) => aLeft[0] - aRight[0]);
            select.replaceChildren(...choices.map(([aChoice, aText]) => {
                const option = element('option', '', aText);
                option.value = String(aChoice);
                return option;
            }));
            select.value = String(aValue);
        }
    };
}
const spanSelect = durationSelect('Charts', [[60, '1 min'], [120, '2 min'], [300, '5 min'], [600, '10 min']], 'chartDuration');
const intervalSelect = durationSelect('Refresh', [[0.5, '0.5 s'], [1, '1 s'], [2, '2 s'], [5, '5 s'], [10, '10 s']], 'refreshInterval');

pauseButton.addEventListener('click', () => {
    setPaused(!paused);
    vscodeApi.postMessage({ type: 'setPaused', paused: paused });
});

// ---- content ----
const cards = [new CpuCard(), new MemoryCard(), new NetworkCard(), new DiskCard()];
const table = new ProcessTable({
    viewChanged: aView => vscodeApi.postMessage({ type: 'setView', view: aView }),
    cpuModeChanged: aMode => vscodeApi.postMessage({ type: 'setSetting', key: 'cpuMode', value: aMode }),
    terminate: aInfo => vscodeApi.postMessage({ type: 'terminate', pid: aInfo.pid, start: aInfo.start })
});
const app = document.getElementById('app') as HTMLElement;
app.append(
    element('header', '', element('div', 'host', hostName, hostDetail),
        element('div', 'controls', updated, spanSelect.root, intervalSelect.root, pauseButton)),
    element('div', 'cards', ...cards.map(aCard => aCard.root)),
    table.root
);

function setPaused(aPaused: boolean): void {
    paused = aPaused;
    setText(pauseButton, aPaused ? 'Resume' : 'Pause');
    document.body.classList.toggle('paused', aPaused);
}

function applySettings(aSettings: PageSettings): void {
    settings = aSettings;
    spanSelect.set(aSettings.chartDuration);
    intervalSelect.set(aSettings.refreshInterval);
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
    const view: ChartWindow = {
        history: history,
        end: chartEnd,
        duration: settings.chartDuration * 1000,
        // The background pace (5 s) is joined too
        maxGap: Math.max(12_000, settings.refreshInterval * 3000),
        animated: aAnimated
    };
    cards.forEach(aCard => aCard.draw(view));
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
            setPaused(message.paused);
            setText(hostName, info.hostname || 'Host Monitor');
            hostDetail.dataset.machine = [info.os, info.kernel && `kernel ${info.kernel}`, info.cpuModel].filter(aPart => aPart).join(' · ');
            setText(hostDetail, hostDetail.dataset.machine);
            table.initialize(message.view, message.settings.cpuMode);
            applySettings(message.settings);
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
            cards.forEach(aCard => aCard.update(metrics));
            table.update(processes, metrics.cpu?.cores.length ?? 1, metrics.memory?.total ?? 0);
            setText(updated, new Date(metrics.time).toLocaleTimeString());
            setText(hostDetail, [hostDetail.dataset.machine, metrics.uptime === null ? '' : `up ${formatUptime(metrics.uptime)}`]
                .filter(aPart => aPart).join(' · '));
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
