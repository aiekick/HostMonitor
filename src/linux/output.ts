import * as fs from 'fs/promises';
import * as path from 'path';
import { forEachLimited, listDirectory, readText } from './files';
import { parseProcessStat } from './parse';

export type StreamName = 'stdout' | 'stderr';

export interface ProcessName {
    pid: number;
    name: string;
}

/** Where a process writes. Only a file and the journal can be read without taking the data from someone. */
export type OutputTarget =
    | { kind: 'file'; path: string }
    | { kind: 'journal' }
    /** readers: the programs at the other end, among those this user can see. */
    | { kind: 'pipe'; readers: ProcessName[] }
    | { kind: 'terminal'; device: string; readers: ProcessName[] }
    /** A socket does not tell its other end. */
    | { kind: 'socket'; parent: ProcessName | null }
    | { kind: 'discarded' }
    | { kind: 'closed' }
    | { kind: 'denied' }
    | { kind: 'ended' }
    | { kind: 'other'; device: string };

export interface ProcessOutput {
    stdout: OutputTarget;
    stderr: OutputTarget;
}

const MAX_PARALLEL_READS = 32;
const STREAMS: readonly [StreamName, 1 | 2][] = [['stdout', 1], ['stderr', 2]];

/** Values of some variables the process was started with. The others are not even kept: they may hold secrets. */
export function pickEnvironment(aEnviron: string, aNames: readonly string[]): Map<string, string> {
    const result = new Map<string, string>();
    for (const variable of aEnviron.split('\0')) {
        const separator = variable.indexOf('=');
        const name = variable.slice(0, separator);
        if (separator > 0 && aNames.includes(name)) {
            result.set(name, variable.slice(separator + 1));
        }
    }
    return result;
}

/** pm2 takes the output of its processes and writes it to files, whose paths it gives in their environment. */
export function pm2LogPaths(aEnvironment: ReadonlyMap<string, string>): Record<StreamName, string | null> {
    let stdout: unknown = aEnvironment.get('pm_out_log_path');
    let stderr: unknown = aEnvironment.get('pm_err_log_path');
    const cluster = aEnvironment.get('pm2_env');
    if (cluster !== undefined && stdout === undefined) {
        try {
            const values = JSON.parse(cluster) as Record<string, unknown> | null;
            stdout = values?.pm_out_log_path;
            stderr = values?.pm_err_log_path;
        } catch {
            // Not the variable of pm2
        }
    }
    const absolute = (aValue: unknown): string | null =>
        typeof aValue === 'string' && path.isAbsolute(aValue) && aValue !== '/dev/null' ? aValue : null;
    return { stdout: absolute(stdout), stderr: absolute(stderr) };
}

/** Access mode and terminal number in /proc/PID/fdinfo/N. */
export function parseFdInfo(aText: string): { reads: boolean; terminal: number | null } {
    const flags = /^flags:\s*([0-7]+)/m.exec(aText);
    const terminal = /^tty-index:\s*(\d+)/m.exec(aText);
    const O_ACCMODE = 3;
    const O_WRONLY = 1;
    return {
        reads: flags !== null && (parseInt(flags[1], 8) & O_ACCMODE) !== O_WRONLY,
        terminal: terminal ? Number(terminal[1]) : null
    };
}

export class OutputFinder {
    public constructor(private readonly procRoot = '/proc') {}

    public async find(aPid: number): Promise<ProcessOutput> {
        const folder = path.join(this.procRoot, String(aPid));
        const environment = pickEnvironment(await readText(path.join(folder, 'environ')) ?? '',
            ['JOURNAL_STREAM', 'pm_out_log_path', 'pm_err_log_path', 'pm2_env']);
        const parent = await this.parent(aPid);
        // A child of a pm2 process has the same environment, but pm2 does not write its output
        const pm2 = parent && /^PM2\b/.test(parent.name) ? pm2LogPaths(environment) : { stdout: null, stderr: null };
        const result: ProcessOutput = { stdout: { kind: 'closed' }, stderr: { kind: 'closed' } };
        for (const [name, descriptor] of STREAMS) {
            const target = await this.target(aPid, descriptor, environment.get('JOURNAL_STREAM') ?? '');
            const log = pm2[name];
            result[name] = log !== null && (target.kind === 'pipe' || target.kind === 'socket') && await isFile(log)
                ? { kind: 'file', path: log }
                : target;
        }
        return result;
    }

    private async target(aPid: number, aDescriptor: number, aJournalStream: string): Promise<OutputTarget> {
        const link = path.join(this.procRoot, String(aPid), 'fd', String(aDescriptor));
        let destination: string;
        try {
            destination = await fs.readlink(link);
        } catch (aError) {
            const code = (aError as NodeJS.ErrnoException).code;
            if (code === 'EACCES' || code === 'EPERM') {
                return { kind: 'denied' };
            }
            return { kind: await readText(path.join(this.procRoot, String(aPid), 'stat')) === null ? 'ended' : 'closed' };
        }
        if (destination === '/dev/null') {
            return { kind: 'discarded' };
        }
        if (destination.startsWith('pipe:')) {
            return { kind: 'pipe', readers: await this.readers(aPid, destination) };
        }
        if (destination.startsWith('socket:')) {
            return await this.isJournal(link, aJournalStream)
                ? { kind: 'journal' }
                : { kind: 'socket', parent: await this.parent(aPid) };
        }
        const terminal = /^\/dev\/pts\/(\d+)/.exec(destination);
        if (terminal) {
            return { kind: 'terminal', device: destination, readers: await this.readers(aPid, destination, Number(terminal[1])) };
        }
        try {
            const stats = await fs.stat(link);
            if (stats.isFIFO()) {
                return { kind: 'pipe', readers: await this.readers(aPid, destination) };
            }
            if (stats.isFile()) {
                return { kind: 'file', path: await this.filePath(destination, link, stats) };
            }
        } catch {
            return { kind: 'denied' };
        }
        return destination.startsWith('/dev/tty') || destination === '/dev/console'
            ? { kind: 'terminal', device: destination, readers: [] }
            : { kind: 'other', device: destination };
    }

    /** The file by its name, to follow it when the logs rotate; by the process when it was deleted or is in another container. */
    private async filePath(aName: string, aLink: string, aStats: { dev: number; ino: number }): Promise<string> {
        try {
            const named = await fs.stat(aName);
            return named.dev === aStats.dev && named.ino === aStats.ino ? aName : aLink;
        } catch {
            return aLink;
        }
    }

    /** systemd writes the device and the inode of the journal's socket in the environment for that purpose. */
    private async isJournal(aLink: string, aJournalStream: string): Promise<boolean> {
        if (aJournalStream === '') {
            return false;
        }
        try {
            const stats = await fs.stat(aLink);
            return `${stats.dev}:${stats.ino}` === aJournalStream;
        } catch {
            return false;
        }
    }

    /** The other programs that read this pipe, or hold this terminal. */
    private async readers(aPid: number, aDestination: string, aTerminal: number | null = null): Promise<ProcessName[]> {
        const found: ProcessName[] = [];
        const pids = (await listDirectory(this.procRoot)).filter(aName => /^\d+$/.test(aName) && Number(aName) !== aPid);
        await forEachLimited(pids, MAX_PARALLEL_READS, async aOther => {
            const folder = path.join(this.procRoot, aOther);
            for (const descriptor of await listDirectory(path.join(folder, 'fd'))) {
                const destination = await fs.readlink(path.join(folder, 'fd', descriptor)).catch(() => '');
                if (aTerminal === null ? destination !== aDestination : !/^\/dev\/(pts\/)?ptmx$/.test(destination)) {
                    continue;
                }
                const info = parseFdInfo(await readText(path.join(folder, 'fdinfo', descriptor)) ?? '');
                if (aTerminal === null ? info.reads : info.terminal === aTerminal) {
                    const name = await this.processName(Number(aOther));
                    if (name) {
                        found.push(name);
                    }
                    return;
                }
            }
        });
        found.sort((aLeft, aRight) => aLeft.pid - aRight.pid);
        return found;
    }

    private async parent(aPid: number): Promise<ProcessName | null> {
        const stat = parseProcessStat(await readText(path.join(this.procRoot, String(aPid), 'stat')) ?? '');
        return stat && stat.ppid > 1 ? this.processName(stat.ppid) : null;
    }

    private async processName(aPid: number): Promise<ProcessName | null> {
        const stat = parseProcessStat(await readText(path.join(this.procRoot, String(aPid), 'stat')) ?? '');
        return stat && { pid: aPid, name: stat.comm };
    }
}

async function isFile(aFile: string): Promise<boolean> {
    try {
        return (await fs.stat(aFile)).isFile();
    } catch {
        return false;
    }
}

function names(aProcesses: readonly ProcessName[]): string {
    return aProcesses.map(aProcess => `${aProcess.name} (${aProcess.pid})`).join(', ');
}

/** Says where the output goes, in a sentence that follows "The output of X". */
export function describeTarget(aTarget: OutputTarget): string {
    switch (aTarget.kind) {
        case 'file':
            return `goes to ${aTarget.path}.`;
        case 'journal':
            return 'goes to the system journal.';
        case 'pipe':
            return aTarget.readers.length > 0
                ? `goes through a pipe to ${names(aTarget.readers)}. Reading it here would take it from that program.`
                : 'goes through a pipe. Reading it here would take it from the program at the other end.';
        case 'terminal':
            return aTarget.readers.length > 0
                ? `shows in the terminal ${aTarget.device}, held by ${names(aTarget.readers)}.`
                : `shows in the terminal ${aTarget.device}.`;
        case 'socket':
            return aTarget.parent
                ? `goes to another program through a socket, probably its parent ${names([aTarget.parent])}.`
                : 'goes to another program through a socket.';
        case 'discarded':
            return 'is discarded (/dev/null).';
        case 'closed':
            return 'is closed: it writes nothing.';
        case 'denied':
            return 'cannot be read by your user.';
        case 'ended':
            return 'is gone: the process has ended.';
        case 'other':
            return `goes to ${aTarget.device}.`;
    }
}
