import * as vscode from 'vscode';
import { ProcessInfo, Service } from '../core/model';
import { serviceName } from '../core/serviceList';
import { FileFollower, FollowEvents, Follower, JournalFollower, journalOfProcess, journalOfService } from '../linux/follow';
import { readText } from '../linux/files';
import { OutputFinder, OutputTarget, ProcessOutput, describeTarget } from '../linux/output';
import { parseProcessStat } from '../linux/parse';

const ALIVE_INTERVAL_MS = 1000;

async function isRunning(aInfo: ProcessInfo): Promise<boolean> {
    const stat = parseProcessStat(await readText(`/proc/${aInfo.pid}/stat`) ?? '');
    // A zombie has written all it had to
    return stat !== null && stat.start === aInfo.start && stat.state !== 'Z';
}

function canFollow(aTarget: OutputTarget): boolean {
    return aTarget.kind === 'file' || aTarget.kind === 'journal';
}

function sameTarget(aLeft: OutputTarget, aRight: OutputTarget): boolean {
    return JSON.stringify(aLeft) === JSON.stringify(aRight);
}

/** A read-only terminal: VS Code gives it the colors, the search and the links. */
abstract class FollowView implements vscode.Pseudoterminal {
    private readonly written = new vscode.EventEmitter<string>();
    public readonly onDidWrite = this.written.event;
    protected readonly followers: Follower[] = [];
    protected closed = false;
    private atLineStart = true;

    public abstract open(): void;

    public close(): void {
        this.closed = true;
        this.followers.forEach(aFollower => aFollower.dispose());
        this.written.dispose();
    }

    protected write(aText: string): void {
        if (this.closed || aText === '') {
            return;
        }
        this.atLineStart = aText.endsWith('\n');
        this.written.fire(aText.replace(/\r?\n/g, '\r\n'));
    }

    protected notice(aText: string): void {
        this.write(`${this.atLineStart ? '' : '\n'}\x1b[0;2m${aText}\x1b[0m\n`);
    }
}

/** The messages of a service. They go on when it restarts. */
class ServiceLogView extends FollowView {
    public constructor(private readonly service: Service) {
        super();
    }

    public open(): void {
        this.notice(`The last messages of ${this.service.unit}, then the new ones.`);
        this.followers.push(new JournalFollower(journalOfService(this.service.unit, this.service.scope === 'user'), {
            data: aText => this.write(aText),
            notice: aText => this.notice(aText)
        }));
    }
}

/** What a process writes. */
class OutputView extends FollowView {
    private timer: NodeJS.Timeout | undefined;
    /** Stream written last, when the two go to different places. */
    private current = '';

    public constructor(private readonly info: ProcessInfo, private readonly output: ProcessOutput) {
        super();
    }

    public open(): void {
        const { stdout, stderr } = this.output;
        if (sameTarget(stdout, stderr)) {
            this.notice(`The output of ${this.info.name} (${this.info.pid}) ${describeTarget(stdout)}`);
            this.follow(stdout, '');
        } else {
            this.notice(`The output of ${this.info.name} (${this.info.pid}) ${describeTarget(stdout)}`);
            this.notice(`Its error output ${describeTarget(stderr)}`);
            const both = canFollow(stdout) && canFollow(stderr);
            this.follow(stdout, both ? 'output' : '');
            this.follow(stderr, both ? 'error output' : '');
        }
        this.watch();
    }

    public override close(): void {
        clearTimeout(this.timer);
        super.close();
    }

    private follow(aTarget: OutputTarget, aLabel: string): void {
        const events: FollowEvents = {
            data: aText => {
                if (aLabel !== this.current) {
                    this.current = aLabel;
                    this.notice(`── ${aLabel} ──`);
                }
                this.write(aText);
            },
            notice: aText => this.notice(aText)
        };
        if (aTarget.kind === 'file') {
            this.followers.push(new FileFollower(aTarget.path, events));
        } else if (aTarget.kind === 'journal') {
            this.followers.push(new JournalFollower(journalOfProcess(this.info.pid), events));
        }
    }

    /** The end of the process ends the reading, not the tab: its last lines are often the useful ones. */
    private watch(): void {
        this.timer = setTimeout(() => void (async () => {
            if (await isRunning(this.info)) {
                if (!this.closed) {
                    this.watch();
                }
                return;
            }
            await Promise.all(this.followers.map(aFollower => aFollower.finish()));
            this.notice('The process has ended.');
        })(), ALIVE_INTERVAL_MS);
    }
}

/** Shows what processes and services write, each in an editor tab. */
export class OutputTerminals implements vscode.Disposable {
    private readonly finder = new OutputFinder();
    private readonly terminals = new Map<string, vscode.Terminal>();
    private readonly subscription = vscode.window.onDidCloseTerminal(aTerminal => {
        for (const [key, terminal] of this.terminals) {
            if (terminal === aTerminal) {
                this.terminals.delete(key);
            }
        }
    });

    public dispose(): void {
        this.subscription.dispose();
        this.terminals.forEach(aTerminal => aTerminal.dispose());
    }

    public async show(aInfo: ProcessInfo): Promise<void> {
        const key = `${aInfo.pid}:${aInfo.start}`;
        const known = this.terminals.get(key);
        if (known) {
            known.show();
            return;
        }
        const label = `${aInfo.name} (${aInfo.pid})`;
        if (aInfo.kernel) {
            void vscode.window.showInformationMessage(`${label} is a kernel thread: it has no output.`);
            return;
        }
        if (!await isRunning(aInfo)) {
            void vscode.window.showInformationMessage(`${label} has already ended.`);
            return;
        }
        const output = await this.finder.find(aInfo.pid);
        if (!canFollow(output.stdout) && !canFollow(output.stderr)) {
            void vscode.window.showInformationMessage(explain(aInfo, output));
            return;
        }
        // Two quick clicks: the first one has made it meanwhile
        const made = this.terminals.get(key);
        if (made) {
            made.show();
            return;
        }
        this.create(key, label, new OutputView(aInfo, output));
    }

    /** The journal of a service, when this user may read it. */
    public showLogs(aService: Service): void {
        const known = this.terminals.get(aService.key);
        if (known) {
            known.show();
        } else {
            this.create(aService.key, `${serviceName(aService.unit)} logs`, new ServiceLogView(aService));
        }
    }

    private create(aKey: string, aName: string, aView: FollowView): void {
        const terminal = vscode.window.createTerminal({
            name: aName,
            pty: aView,
            iconPath: new vscode.ThemeIcon('output'),
            location: vscode.TerminalLocation.Editor,
            isTransient: true
        });
        this.terminals.set(aKey, terminal);
        terminal.show();
    }
}

/** Nothing can be shown: where the output goes instead. */
function explain(aInfo: ProcessInfo, aOutput: ProcessOutput): string {
    const label = `${aInfo.name} (${aInfo.pid})`;
    if (aOutput.stdout.kind === 'denied') {
        return `${label} belongs to ${aInfo.user}: your user cannot see its output.`;
    }
    const first = `The output of ${label} ${describeTarget(aOutput.stdout)}`;
    return sameTarget(aOutput.stdout, aOutput.stderr) ? first : `${first} Its error output ${describeTarget(aOutput.stderr)}`;
}
