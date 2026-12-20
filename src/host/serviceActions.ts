import * as fs from 'fs';
import * as vscode from 'vscode';
import { Service } from '../core/model';
import { serviceName } from '../core/serviceList';
import { canReadSystemJournal } from '../linux/services';
import { OutputTerminals } from './outputTerminal';
import { runsThisSession } from './processActions';

export type ServiceAction = 'start' | 'stop' | 'restart';

const TITLES: Record<ServiceAction, string> = { start: 'Start', stop: 'Stop', restart: 'Restart' };

function isRoot(): boolean {
    return process.getuid?.() === 0;
}

function hasSudo(): boolean {
    return (process.env.PATH ?? '').split(':').concat('/usr/bin').some(aFolder => fs.existsSync(`${aFolder}/sudo`));
}

/** Runs its arguments. After a failure the terminal waits: closed at once, it would take the reason with it. */
const RUN_AND_KEEP_ERRORS = '"$@"; code=$?; [ $code -eq 0 ] || { printf "\\nEnded with code %s. Press Enter to close." $code; read -r _; }; exit $code';

/**
 * Runs a command in a terminal VS Code shows. The password sudo may ask for
 * is typed there: it never goes through this extension. Ends with the terminal.
 * Not a task: VS Code runs those only when a folder is open.
 */
async function runInTerminal(aName: string, aCommand: string[], aAsRoot: boolean): Promise<void> {
    const command = aAsRoot && !isRoot() && hasSudo() ? ['sudo', ...aCommand] : aCommand;
    const terminal = vscode.window.createTerminal({
        name: aName,
        // The command is given as arguments: no shell reads the name of the service
        shellPath: '/bin/sh',
        shellArgs: ['-c', RUN_AND_KEEP_ERRORS, 'hmon', ...command],
        // Written above the question of the password: what it is asked for must be seen
        message: `> ${command.join(' ')}`,
        iconPath: new vscode.ThemeIcon('server-process'),
        isTransient: true
    });
    terminal.show();
    await new Promise<void>(aResolve => {
        const subscription = vscode.window.onDidCloseTerminal(aClosed => {
            if (aClosed === terminal) {
                subscription.dispose();
                aResolve();
            }
        });
    });
}

/** Asks when something stops, then starts or stops the service. Returns whether it was asked for. */
export async function changeService(aService: Service, aAction: ServiceAction): Promise<boolean> {
    const { unit, scope, pid } = aService;
    const name = serviceName(unit);
    if (aAction !== 'start') {
        const details = [aAction === 'stop' ? 'What it does for the machine stops.' : 'It stops for a moment, then starts again.'];
        if (aAction === 'stop' && /^enabled/.test(aService.enabled)) {
            details.push('It will start again with the machine.');
        }
        if (pid !== null && await runsThisSession(pid)) {
            details.push('This VS Code session runs under this service: it will be disconnected.');
        }
        if (scope === 'system' && aAction === 'stop' && /^sshd?(@.*)?$/.test(name)) {
            details.push('No new SSH connection will be accepted: you could lose access to this machine.');
        }
        if (aService.description !== '') {
            details.push(`${unit}: ${aService.description}`);
        }
        const title = TITLES[aAction];
        const answer = await vscode.window.showWarningMessage(`${title} ${name}?`, { modal: true, detail: details.join('\n\n') }, title);
        if (answer !== title) {
            return false;
        }
    }
    await runInTerminal(`${aAction} ${name}`, ['systemctl', ...(scope === 'user' ? ['--user'] : []), aAction, '--', unit], scope === 'system');
    return true;
}

/** In an editor tab; with sudo in a terminal when the journal of the system is closed to this user. */
export async function showServiceLogs(aService: Service, aTerminals: OutputTerminals): Promise<void> {
    if (aService.scope === 'user' || isRoot() || canReadSystemJournal()) {
        aTerminals.showLogs(aService);
        return;
    }
    const open = 'Open with sudo';
    const answer = await vscode.window.showInformationMessage(
        'Your user cannot read the logs of the system services. The members of the groups "adm" and "systemd-journal" can.', open);
    if (answer === open) {
        await runInTerminal(`logs of ${serviceName(aService.unit)}`, ['journalctl', '-u', aService.unit, '-n', '1000', '-f'], true);
    }
}
