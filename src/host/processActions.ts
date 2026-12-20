import * as fs from 'fs/promises';
import * as vscode from 'vscode';
import { ProcessInfo } from '../core/model';
import { parseProcessStat } from '../linux/parse';

export type Signal = 'SIGTERM' | 'SIGKILL';

async function readStat(aPid: number): Promise<ReturnType<typeof parseProcessStat>> {
    try {
        return parseProcessStat(await fs.readFile(`/proc/${aPid}/stat`, 'utf8'));
    } catch {
        return null;
    }
}

/** The extension host or one of its parents: ending it closes this VS Code session. */
export async function runsThisSession(aPid: number): Promise<boolean> {
    let pid = process.pid;
    // The depth is bounded in case the parents change while they are followed
    for (let depth = 0; depth < 64 && pid > 1; depth++) {
        if (pid === aPid) {
            return true;
        }
        pid = (await readStat(pid))?.ppid ?? 0;
    }
    return aPid === 1;
}

/** Asks, then sends the signal. */
export async function signalProcess(aInfo: ProcessInfo, aSignal: Signal): Promise<void> {
    const { pid, start, name } = aInfo;
    const label = `${name} (${pid})`;
    const hasEnded = async (): Promise<boolean> => (await readStat(pid))?.start !== start;
    if (await hasEnded()) {
        void vscode.window.showInformationMessage(`${label} has already ended.`);
        return;
    }
    const details = [
        aSignal === 'SIGTERM'
            ? 'The process is asked to end (SIGTERM). It can save its work, or ignore the request.'
            : 'The process is ended at once (SIGKILL). What it has not saved is lost.'
    ];
    if (await runsThisSession(pid)) {
        details.push('This VS Code session runs under this process: ending it disconnects the window.');
    }
    details.push(`${aInfo.user}: ${aInfo.command || name}`.slice(0, 300));
    const action = aSignal === 'SIGTERM' ? 'Terminate' : 'Kill';
    const answer = await vscode.window.showWarningMessage(`${action} ${label}?`, { modal: true, detail: details.join('\n\n') }, action);
    if (answer !== action) {
        return;
    }
    // It may have ended while the question was shown, and its pid been given to another
    if (await hasEnded()) {
        void vscode.window.showInformationMessage(`${label} has already ended.`);
        return;
    }
    try {
        process.kill(pid, aSignal);
    } catch (aError) {
        const code = (aError as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') {
            void vscode.window.showInformationMessage(`${label} has already ended.`);
        } else if (code === 'EPERM') {
            void vscode.window.showErrorMessage(`${label} belongs to ${aInfo.user}: you are not allowed to end it.`);
        } else {
            void vscode.window.showErrorMessage(`${label}: ${aError instanceof Error ? aError.message : String(aError)}`);
        }
    }
}
