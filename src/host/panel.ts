import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { ProcessInfo, ProcessSample } from '../core/model';
import { HostToPageMessage, PageToHostMessage, ProcessUpdate, isPageToHostMessage, toViewState } from '../shared/messages';
import { Monitor, MonitorSample } from './monitor';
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
    private processes = new Map<number, ProcessInfo>();
    private readonly ended = new Map<string, ProcessInfo>();
    /** What the page already knows of each process, to send only the changes. */
    private sent = new Map<number, string>();

    public constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly monitor: Monitor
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
        this.post({ type: 'settings', settings: pageSettings() });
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
        if (this.ready && this.panel?.visible && !this.paused) {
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
        this.monitor.setPerCore(view.group === 'core');
        this.sent.clear();
        this.post({
            type: 'init',
            info: info,
            settings: pageSettings(),
            view: view,
            history: this.monitor.history,
            paused: this.paused
        });
    }

    private onSample(aSample: MonitorSample): void {
        if (aSample.processes && this.ready && !this.paused && this.panel?.visible) {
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
                this.monitor.setPerCore(view.group === 'core');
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
