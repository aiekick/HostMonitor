import * as vscode from 'vscode';
import { ProcessInfo } from './core/model';
import { Monitor } from './host/monitor';
import { OutputTerminals } from './host/outputTerminal';
import { MonitorPanel } from './host/panel';
import { signalProcess } from './host/processActions';
import { Recorder } from './host/recorder';
import { StatusBar } from './host/statusBar';
import { LinuxReader } from './linux/reader';

export function activate(aContext: vscode.ExtensionContext): void {
    aContext.subscriptions.push(
        vscode.commands.registerCommand('hmon.openSettings', () =>
            vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${aContext.extension.id}`))
    );
    if (process.platform !== 'linux') {
        aContext.subscriptions.push(vscode.commands.registerCommand('hmon.open', () => {
            void vscode.window.showInformationMessage(
                'Host Monitor reads Linux machines only for now. Open a window on a Linux machine (Remote-SSH, WSL, container) and install it there.');
        }));
        return;
    }

    const output = vscode.window.createOutputChannel('Host Monitor', { log: true });
    const logged = new Set<string>();
    const log = (aMessage: string): void => {
        // The readings run every second: each problem is written once
        if (!logged.has(aMessage)) {
            logged.add(aMessage);
            output.error(aMessage);
        }
    };
    const monitor = new Monitor(new LinuxReader(undefined, log), log);
    const recorder = new Recorder(aContext.globalStorageUri.fsPath, log);
    const panel = new MonitorPanel(aContext, monitor, recorder);
    const statusBar = new StatusBar(monitor);
    const outputs = new OutputTerminals();

    /** The menu of a process gives the values of its row (data-vscode-context). */
    const onProcess = (aCommand: string, aAction: (aInfo: ProcessInfo) => unknown): vscode.Disposable =>
        vscode.commands.registerCommand(aCommand, (aRow?: { pid?: unknown; start?: unknown }) => {
            const info = typeof aRow?.pid === 'number' && typeof aRow.start === 'number' ? panel.process(aRow.pid, aRow.start) : undefined;
            if (info) {
                return aAction(info);
            }
            return vscode.window.showInformationMessage('This process has already ended.');
        });

    /** Copies a text the row gives itself. */
    const onCopy = (aCommand: string, aKey: string): vscode.Disposable =>
        vscode.commands.registerCommand(aCommand, (aRow?: Record<string, unknown>) =>
            typeof aRow?.[aKey] === 'string' ? vscode.env.clipboard.writeText(aRow[aKey]) : undefined);

    aContext.subscriptions.push(
        output,
        monitor,
        recorder,
        monitor.onDidSample(aSample => recorder.add(aSample)),
        panel,
        statusBar,
        outputs,
        vscode.commands.registerCommand('hmon.open', () => panel.open()),
        vscode.commands.registerCommand('hmon.clearHistory', () => {
            recorder.clear();
            panel.historyCleared();
        }),
        onProcess('hmon.process.showOutput', aInfo => outputs.show(aInfo)),
        onProcess('hmon.process.showConnections', aInfo => panel.showConnections(aInfo.pid)),
        vscode.commands.registerCommand('hmon.connection.goToProcess', (aRow?: { pid?: unknown }) => {
            if (typeof aRow?.pid === 'number') {
                panel.goToProcess(aRow.pid);
            }
        }),
        onCopy('hmon.connection.copyLocal', 'local'),
        onCopy('hmon.connection.copyRemote', 'remote'),
        onCopy('hmon.mount.copyPath', 'path'),
        onCopy('hmon.mount.copySource', 'source'),
        onProcess('hmon.process.terminate', aInfo => signalProcess(aInfo, 'SIGTERM')),
        onProcess('hmon.process.kill', aInfo => signalProcess(aInfo, 'SIGKILL')),
        onProcess('hmon.process.copyCommand', aInfo => vscode.env.clipboard.writeText(aInfo.command || aInfo.name)),
        onProcess('hmon.process.copyPid', aInfo => vscode.env.clipboard.writeText(String(aInfo.pid))),
        vscode.window.registerWebviewPanelSerializer(MonitorPanel.viewType, {
            deserializeWebviewPanel: async aPanel => panel.attach(aPanel)
        }),
        vscode.workspace.onDidChangeConfiguration(aEvent => {
            if (aEvent.affectsConfiguration('hmon')) {
                statusBar.recreate();
                recorder.settingsChanged();
                panel.settingsChanged();
                monitor.restart();
            }
        })
    );
    monitor.restart();
}

export function deactivate(): void {
    // Everything is disposed through the subscriptions.
}
