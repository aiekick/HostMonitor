import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { ListSender } from '../core/listUpdate';
import { Connection, Mount, ProcessInfo, ProcessSample, Service } from '../core/model';
import { timelineDuration } from '../core/recording';
import { HostToPageMessage, PageToHostMessage, ProcessUpdate, ViewState, isPageToHostMessage, toViewState } from '../shared/messages';
import { Monitor, MonitorSample } from './monitor';
import { Recorder } from './recorder';
import { signalProcess } from './processActions';
import { pageSettings, setPageSetting } from './settings';

const VIEW_STATE_KEY = 'hmon.view';
/** As many as the ghosts the page may show. */
const MAXIMUM_ENDED = 2000;

/** The editor tab. There is one at most: opening it again shows it. */
export class MonitorPanel implements vscode.Disposable {
    public static readonly viewType = 'hmon.monitor';
    private panel: vscode.WebviewPanel | undefined;
    private disposables: vscode.Disposable[] = [];
    private ready = false;
    private paused = false;
    /** A past instant is shown. */
    private past = false;
    private chartDuration = 0;
    private historyHours = 0;
    private hasTimeline = false;
    private processes = new Map<number, ProcessInfo>();
    private readonly connections = new ListSender<Connection>();
    private readonly mounts = new ListSender<Mount>();
    private readonly services = new ListSender<Service>();
    private knownServices: readonly Service[] = [];
    private readonly ended = new Map<string, ProcessInfo>();
    /** What the page already knows of each process, to send only the changes. */
    private sent = new Map<number, string>();

    public constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly monitor: Monitor,
        private readonly recorder: Recorder
    ) {}

    public open(): void {
        if (this.panel) {
            this.panel.reveal();
            return;
        }
        this.attach(vscode.window.createWebviewPanel(MonitorPanel.viewType, 'hmon', vscode.ViewColumn.Active, { retainContextWhenHidden: true }));
    }

    /** Takes a new tab, or the one VS Code brings back after a reload of the window. */
    public attach(aPanel: vscode.WebviewPanel): void {
        const replaced = this.panel;
        if (replaced) {
            this.detach();
            replaced.dispose();
        }
        this.panel = aPanel;
        const medias = vscode.Uri.joinPath(this.context.extensionUri, 'medias');
        aPanel.iconPath = {
            light: vscode.Uri.joinPath(medias, 'tab-light.svg'),
            dark: vscode.Uri.joinPath(medias, 'tab-dark.svg')
        };
        aPanel.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'out', 'webview')]
        };
        this.disposables.push(
            aPanel.onDidDispose(() => {
                if (this.panel === aPanel) {
                    this.detach();
                }
            }),
            aPanel.onDidChangeViewState(() => this.onVisibility()),
            aPanel.webview.onDidReceiveMessage(aMessage => {
                if (isPageToHostMessage(aMessage)) {
                    void this.onMessage(aMessage);
                }
            }),
            this.monitor.onDidSample(aSample => this.onSample(aSample))
        );
        aPanel.webview.html = this.html(aPanel.webview);
    }

    public dispose(): void {
        this.panel?.dispose();
    }

    public settingsChanged(): void {
        const settings = pageSettings();
        this.post({ type: 'settings', settings: settings });
        // Longer charts need older points, and the timeline follows the recording
        if (settings.chartDuration !== this.chartDuration || settings.historyHours !== this.historyHours) {
            if (this.past && settings.historyHours > 0) {
                this.chartDuration = settings.chartDuration;
            } else if (!this.paused) {
                void this.initialize();
            }
        }
    }

    /** The recording was deleted. */
    public historyCleared(): void {
        if (this.ready && !this.paused) {
            void this.initialize();
        }
    }

    /** Also one that ended while the page still shows it. */
    public process(aPid: number, aStart: number): ProcessInfo | undefined {
        const running = this.processes.get(aPid);
        return running?.start === aStart ? running : this.ended.get(`${aPid}:${aStart}`);
    }

    private detach(): void {
        this.panel = undefined;
        this.ready = false;
        this.paused = false;
        this.past = false;
        this.processes.clear();
        this.ended.clear();
        this.sent.clear();
        this.disposables.forEach(aDisposable => aDisposable.dispose());
        this.disposables = [];
        this.monitor.setWatched(false);
    }

    private post(aMessage: HostToPageMessage): void {
        if (this.ready) {
            void this.panel?.webview.postMessage(aMessage);
        }
    }

    /** Hidden, the page receives nothing: it gets the whole history when it shows again. */
    private onVisibility(): void {
        if (this.ready && this.panel?.visible && !this.paused && !this.past) {
            void this.initialize();
        }
        this.updateWatch();
    }

    private updateWatch(): void {
        this.monitor.setWatched(this.ready && !this.paused && this.panel?.visible === true);
    }

    private async initialize(): Promise<void> {
        const info = await this.monitor.info();
        const view = toViewState(this.context.globalState.get(VIEW_STATE_KEY));
        this.setNeeds(view);
        const settings = pageSettings();
        this.chartDuration = settings.chartDuration;
        this.historyHours = settings.historyHours;
        this.past = false;
        this.sent.clear();
        const range = this.recorder.range();
        this.hasTimeline = range !== null;
        const now = Math.max(range?.to ?? 0, this.monitor.history[this.monitor.history.length - 1]?.time ?? 0);
        this.post({
            type: 'init',
            info: info,
            settings: settings,
            view: view,
            history: this.recorder.points(now, settings.chartDuration * 1000, this.monitor.history),
            paused: this.paused,
            timeline: range && { range: range, points: this.recorder.points(now, timelineDuration(range), this.monitor.history) }
        });
    }

    private setNeeds(aView: ViewState): void {
        // The page keeps its lists, but they were not kept up to date
        this.connections.reset();
        this.mounts.reset();
        this.services.reset();
        this.monitor.setNeeds({
            perCore: aView.tab === 'processes' && aView.group === 'core',
            connections: aView.tab === 'connections',
            mounts: aView.tab === 'disks',
            services: aView.tab === 'services'
        });
    }

    /** VS Code tells nobody when a menu closes, but a command of it was just run. */
    public menuClosed(): void {
        this.post({ type: 'menuClosed' });
    }

    /** From the menu of another list. */
    public goToProcess(aPid: number): void {
        this.post({ type: 'goToProcess', pid: aPid });
    }

    /** A service of the list: the commands only run on those this side has read. */
    public service(aKey: string): Service | undefined {
        return this.knownServices.find(aService => aService.key === aKey);
    }

    public showConnections(aPid: number): void {
        this.post({ type: 'showConnections', pid: aPid });
    }

    private onSample(aSample: MonitorSample): void {
        if (!this.hasTimeline && this.ready && !this.paused && this.recorder.range()) {
            // The first sample has just been recorded
            void this.initialize();
        }
        const { connections, mounts, services } = aSample;
        if (services && services !== 'missing') {
            this.knownServices = services;
        }
        // Also while a past instant is shown: these lists have no past
        if ((connections || mounts || services) && this.ready && !this.paused && this.panel?.visible) {
            this.post({
                type: 'lists',
                time: aSample.metrics.time,
                ...(connections ? { connections: this.connections.update(connections) } : {}),
                ...(mounts ? { mounts: this.mounts.update(mounts) } : {}),
                ...(services === 'missing' ? { servicesMissing: true } : services ? { services: this.services.update(services) } : {})
            });
        }
        if (aSample.processes && this.ready && !this.paused && !this.past && this.panel?.visible) {
            this.post({ type: 'sample', metrics: aSample.metrics, processes: this.changes(aSample.processes) });
        }
    }

    private changes(aSamples: readonly ProcessSample[]): ProcessUpdate {
        const infos: ProcessInfo[] = [];
        const sent = new Map<number, string>();
        const before = this.processes;
        this.processes = new Map();
        for (const { info } of aSamples) {
            const signature = JSON.stringify(info);
            if (this.sent.get(info.pid) !== signature) {
                infos.push(info);
            }
            sent.set(info.pid, signature);
            this.processes.set(info.pid, { ...info });
        }
        this.sent = sent;
        for (const [pid, info] of before) {
            if (this.processes.get(pid)?.start !== info.start) {
                this.ended.set(`${pid}:${info.start}`, info);
            }
        }
        // The oldest go first
        for (const key of this.ended.keys()) {
            if (this.ended.size <= MAXIMUM_ENDED) {
                break;
            }
            this.ended.delete(key);
        }
        return { infos: infos, usages: aSamples.map(aSample => aSample.usage) };
    }

    private async onMessage(aMessage: PageToHostMessage): Promise<void> {
        switch (aMessage.type) {
            case 'ready':
                this.ready = true;
                await this.initialize();
                this.updateWatch();
                break;
            case 'setSetting':
                await setPageSetting(aMessage.key, aMessage.value);
                break;
            case 'setView': {
                const view = toViewState(aMessage.view);
                this.setNeeds(view);
                await this.context.globalState.update(VIEW_STATE_KEY, view);
                break;
            }
            case 'setPaused':
                this.paused = aMessage.paused === true;
                if (!this.paused) {
                    await this.initialize();
                }
                this.updateWatch();
                break;
            case 'seek': {
                this.past = true;
                const snapshot = this.recorder.snapshot(Number(aMessage.time));
                // The menu works on what is shown
                snapshot?.infos.forEach(aInfo => this.ended.set(`${aInfo.pid}:${aInfo.start}`, aInfo));
                this.post({ type: 'snapshot', snapshot: snapshot, range: this.recorder.range() });
                break;
            }
            case 'live':
                await this.initialize();
                break;
            case 'getHistory': {
                const end = Number(aMessage.end);
                this.post({ type: 'history', end: end, points: this.recorder.points(end, pageSettings().chartDuration * 1000, this.monitor.history) });
                break;
            }
            case 'terminate': {
                const info = this.process(aMessage.pid, aMessage.start);
                if (info) {
                    await signalProcess(info, 'SIGTERM');
                }
                break;
            }
        }
    }

    private html(aWebview: vscode.Webview): string {
        const root = vscode.Uri.joinPath(this.context.extensionUri, 'out', 'webview');
        const script = aWebview.asWebviewUri(vscode.Uri.joinPath(root, 'main.js'));
        const style = aWebview.asWebviewUri(vscode.Uri.joinPath(root, 'webview.css'));
        const nonce = crypto.randomBytes(16).toString('base64');
        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy"
          content="default-src 'none'; style-src ${aWebview.cspSource}; script-src 'nonce-${nonce}';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link href="${style}" rel="stylesheet">
    <title>Host Monitor</title>
</head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
    <div id="app"></div>
    <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
    }
}
