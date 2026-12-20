import * as vscode from 'vscode';
import { ProcessInfo, Service } from './core/model';
import { Monitor } from './host/monitor';
import { OutputTerminals } from './host/outputTerminal';
import { MonitorPanel } from './host/panel';
import { signalProcess } from './host/processActions';
import { ServiceAction, changeService, showServiceLogs } from './host/serviceActions';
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

    /** A command of the menu of a row. */
    const onRow = <T>(aCommand: string, aAction: (aRow: T | undefined) => unknown): vscode.Disposable =>
        vscode.commands.registerCommand(aCommand, (aRow?: T) => {
            panel.menuClosed();
            return aAction(aRow);
        });

    /** The menu of a process gives the values of its row (data-vscode-context). */
    const onProcess = (aCommand: string, aAction: (aInfo: ProcessInfo) => unknown): vscode.Disposable =>
        onRow(aCommand, (aRow?: { pid?: unknown; start?: unknown }) => {
            const info = typeof aRow?.pid === 'number' && typeof aRow.start === 'number' ? panel.process(aRow.pid, aRow.start) : undefined;
            if (info) {
                return aAction(info);
            }
            return vscode.window.showInformationMessage('This process has already ended.');
        });

    const onService = (aCommand: string, aAction: (aService: Service) => unknown): vscode.Disposable =>
        onRow(aCommand, (aRow?: { service?: unknown }) => {
            const service = typeof aRow?.service === 'string' ? panel.service(aRow.service) : undefined;
            return service && aAction(service);
        });
    const changes = (aAction: ServiceAction) => async (aService: Service): Promise<void> => {
        if (await changeService(aService, aAction)) {
            monitor.servicesChanged();
        }
    };

    /** Copies a text the row gives itself. */
    const onCopy = (aCommand: string, aKey: string): vscode.Disposable =>
        onRow(aCommand, (aRow?: Record<string, unknown>) =>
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
        onService('hmon.service.showLogs', aService => showServiceLogs(aService, outputs)),
        onService('hmon.service.start', changes('start')),
        onService('hmon.service.stop', changes('stop')),
        onService('hmon.service.restart', changes('restart')),
        onCopy('hmon.service.copyName', 'name'),
        onRow('hmon.goToProcess', (aRow?: { pid?: unknown }) => {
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
