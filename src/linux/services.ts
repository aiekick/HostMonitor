import { execFile } from 'child_process';
import * as fs from 'fs';
import { Service, ServiceScope, ServiceState } from '../core/model';
import { exists, readNumber, readText } from './files';

/** What systemd knows of a unit for free: one small request for all. */
const LIST_INTERVAL_MS = 2000;
/** Its details cost systemd some milliseconds each: asked when the state changes, and now and then. */
const DETAILS_INTERVAL_MS = 30_000;
/** Reading every unit file takes systemd half a second, and they hardly ever change. */
const FILES_INTERVAL_MS = 300_000;
const COMMAND_TIMEOUT_MS = 5000;
const DETAILS = ['Id', 'MainPID', 'ControlGroup', 'NRestarts', 'ActiveEnterTimestampMonotonic', 'InactiveEnterTimestampMonotonic', 'Result', 'ExecMainStatus', 'UnitFileState'];

export interface UnitLine {
    unit: string;
    load: string;
    active: string;
    sub: string;
    description: string;
}

/** systemctl list-units --plain --no-legend */
export function parseUnits(aText: string): UnitLine[] {
    return aText.split('\n').flatMap(aLine => {
        // Some versions keep the bullet of the failed ones
        const match = /^\s*(?:[●○×↻*]\s+)?(\S+\.service)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(aLine);
        return match ? [{ unit: match[1], load: match[2], active: match[3], sub: match[4], description: match[5].trim() }] : [];
    });
}

/** systemctl list-unit-files --plain --no-legend: "enabled", "disabled", "static"... by unit. */
export function parseUnitFiles(aText: string): Map<string, string> {
    return new Map(aText.split('\n').flatMap(aLine => {
        const match = /^\s*(\S+\.service)\s+(\S+)/.exec(aLine);
        return match ? [[match[1], match[2]] as const] : [];
    }));
}

/** systemctl show: blocks of "Name=value", one per unit. */
export function parseProperties(aText: string): Map<string, Map<string, string>> {
    const result = new Map<string, Map<string, string>>();
    for (const block of aText.split(/\n\s*\n/)) {
        const values = new Map(block.split('\n').flatMap(aLine => {
            const equal = aLine.indexOf('=');
            return equal > 0 ? [[aLine.slice(0, equal), aLine.slice(equal + 1)] as const] : [];
        }));
        const id = values.get('Id');
        if (id) {
            result.set(id, values);
        }
    }
    return result;
}

export function stateOf(aActive: string, aSub: string): ServiceState {
    switch (aActive) {
        case 'active':
        case 'reloading':
        case 'refreshing':
            return aSub === 'exited' ? 'finished' : 'running';
        case 'activating':
            return 'starting';
        case 'deactivating':
            return 'stopping';
        case 'failed':
            return 'failed';
        default:
            return 'stopped';
    }
}

/** Runs systemctl; null when it fails. */
export type SystemctlRunner = (aArguments: string[]) => Promise<string | null>;

function runSystemctl(aArguments: string[]): Promise<string | null> {
    // An extension host has not always the variables of a login: without this one, the services of the user are out of reach
    const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`;
    const env = { ...process.env, LC_ALL: 'C.UTF-8', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: '', XDG_RUNTIME_DIR: runtime };
    return new Promise(aResolve => {
        execFile('systemctl', aArguments, { env: env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
            (aError, aOutput) => aResolve(aError ? null : aOutput));
    });
}

interface Details {
    pid: number | null;
    cgroup: string;
    restarts: number;
    /** Seconds since 1970. */
    since: number | null;
    result: string;
    enabled: string;
    /** State they were asked in. */
    line: string;
    askedAt: number;
}

interface Usage {
    at: number;
    microseconds: number;
}

/** The services of one systemd: that of the machine, or that of the user. */
class ScopeReader {
    private units: UnitLine[] = [];
    private listedAt = -Infinity;
    private files = new Map<string, string>();
    private filesAt = -Infinity;
    private readonly details = new Map<string, Details>();
    private readonly usages = new Map<string, Usage>();

    public constructor(
        private readonly scope: ServiceScope, private readonly run: SystemctlRunner, private readonly cgroupRoot: string
    ) {}

    /** Something was started or stopped: what is known may be wrong. */
    public forget(): void {
        this.listedAt = -Infinity;
        this.details.forEach(aDetails => {
            aDetails.askedAt = -Infinity;
        });
    }

    public async read(): Promise<Service[]> {
        const now = performance.now();
        if (now - this.filesAt > FILES_INTERVAL_MS) {
            this.filesAt = now;
            // Long, and only says what starts at boot: the list does not wait for it
            void this.systemctl(['list-unit-files', '--type=service']).then(aText => {
                this.files = parseUnitFiles(aText ?? '');
            });
        }
        if (now - this.listedAt > LIST_INTERVAL_MS) {
            const text = await this.systemctl(['list-units', '--type=service', '--all', '--full']);
            if (text !== null) {
                // Only named by others, not installed
                this.units = parseUnits(text).filter(aUnit => aUnit.load !== 'not-found' || aUnit.active !== 'inactive');
                this.listedAt = now;
            }
        }
        await this.readDetails(now);
        const services = await Promise.all(this.units.map(aUnit => this.toService(aUnit)));
        const listed = new Set(this.units.map(aUnit => aUnit.unit));
        for (const [unit, enabled] of this.files) {
            // Installed, but systemd has had no reason to load it. "name@.service" is a model, not a service
            if (!listed.has(unit) && !unit.endsWith('@.service') && enabled !== 'alias') {
                services.push(this.service(unit, '', 'stopped', null));
            }
        }
        return services;
    }

    private systemctl(aArguments: string[]): Promise<string | null> {
        return this.run([...(this.scope === 'user' ? ['--user'] : []), ...aArguments, '--no-pager', '--no-legend', '--plain']);
    }

    private async readDetails(aNow: number): Promise<void> {
        const wanted = this.units.filter(({ unit, active, sub }) => {
            const known = this.details.get(unit);
            return active !== 'inactive' && (!known || known.line !== `${active} ${sub}` || aNow - known.askedAt > DETAILS_INTERVAL_MS);
        });
        if (wanted.length === 0) {
            return;
        }
        const text = await this.run([
            ...(this.scope === 'user' ? ['--user'] : []), 'show', '--no-pager', '-p', DETAILS.join(','), '--', ...wanted.map(aUnit => aUnit.unit)
        ]);
        const blocks = parseProperties(text ?? '');
        const monotonic = Number(process.hrtime.bigint() / 1000n);
        for (const { unit, active, sub } of wanted) {
            const values = blocks.get(unit);
            const number = (aName: string): number => Number(values?.get(aName) ?? 0) || 0;
            const changedAt = number(active === 'failed' ? 'InactiveEnterTimestampMonotonic' : 'ActiveEnterTimestampMonotonic');
            const status = number('ExecMainStatus');
            const result = values?.get('Result') ?? '';
            this.details.set(unit, {
                pid: number('MainPID') || null,
                cgroup: values?.get('ControlGroup') ?? '',
                restarts: number('NRestarts'),
                // Same clock as systemd: that of the calendar may have been set since
                since: changedAt > 0 ? Math.round(Date.now() / 1000 - (monotonic - changedAt) / 1e6) : null,
                result: active !== 'failed' ? '' : result === 'exit-code' ? `exit code ${status}` : result,
                enabled: values?.get('UnitFileState') ?? '',
                line: `${active} ${sub}`,
                askedAt: aNow
            });
        }
    }

    private service(aUnit: string, aDescription: string, aState: ServiceState, aDetails: Details | null): Service {
        return {
            key: `${this.scope} ${aUnit}`,
            unit: aUnit,
            scope: this.scope,
            description: aDescription === aUnit ? '' : aDescription,
            state: aState,
            result: aDetails?.result ?? '',
            enabled: aDetails?.enabled || this.files.get(aUnit) || this.files.get(aUnit.replace(/@.+\.service$/, '@.service')) || '',
            pid: aDetails?.pid ?? null,
            cpu: null,
            memory: null,
            restarts: aDetails?.restarts ?? null,
            since: aDetails?.since ?? null
        };
    }

    private async toService({ unit, active, sub, description }: UnitLine): Promise<Service> {
        const details = active === 'inactive' ? null : this.details.get(unit) ?? null;
        const service = this.service(unit, description, stateOf(active, sub), details);
        if (details && details.cgroup !== '') {
            Object.assign(service, await this.usage(unit, `${this.cgroupRoot}${details.cgroup}`));
        } else {
            this.usages.delete(unit);
        }
        return service;
    }

    /** All the processes of the service together, from its control group: systemd is not asked. */
    private async usage(aUnit: string, aFolder: string): Promise<{ cpu: number | null; memory: number | null }> {
        const [memory, stat, cpuText] = await Promise.all([
            readNumber(`${aFolder}/memory.current`), readText(`${aFolder}/memory.stat`), readText(`${aFolder}/cpu.stat`)
        ]);
        const used = /^usage_usec (\d+)/m.exec(cpuText ?? '');
        const cache = /^inactive_file (\d+)/m.exec(stat ?? '');
        const before = this.usages.get(aUnit);
        const now = performance.now();
        let cpu: number | null = null;
        if (used) {
            const microseconds = Number(used[1]);
            this.usages.set(aUnit, { at: now, microseconds: microseconds });
            if (before && now > before.at) {
                cpu = Math.max(0, (microseconds - before.microseconds) / ((now - before.at) * 1000) * 100);
            }
        }
        // Files read once are counted, though they leave as soon as the room is needed
        return { cpu: cpu, memory: memory === null ? null : Math.max(0, memory - Number(cache?.[1] ?? 0)) };
    }
}

/** The services of the machine and of the user, null where systemd does not run. */
export class ServiceReader {
    private readonly scopes: ScopeReader[];
    private running: Promise<Service[]> | null = null;

    public constructor(
        private readonly systemdFolder = '/run/systemd/system', run: SystemctlRunner = runSystemctl, cgroupRoot = '/sys/fs/cgroup'
    ) {
        this.scopes = [new ScopeReader('system', run, cgroupRoot), new ScopeReader('user', run, cgroupRoot)];
    }

    public async read(): Promise<Service[] | null> {
        if (!await exists(this.systemdFolder)) {
            return null;
        }
        // A slow systemd is not asked twice at once
        this.running ??= Promise.all(this.scopes.map(aScope => aScope.read())).then(aLists => aLists.flat()).finally(() => {
            this.running = null;
        });
        return this.running;
    }

    public forget(): void {
        this.scopes.forEach(aScope => aScope.forget());
    }
}

/** Whether this user reads the messages of the services of the system: members of some groups only. */
export function canReadSystemJournal(aFolders = ['/var/log/journal', '/run/log/journal']): boolean {
    return aFolders.some(aFolder => {
        try {
            return fs.readdirSync(aFolder).some(aMachine => {
                try {
                    fs.accessSync(`${aFolder}/${aMachine}/system.journal`, fs.constants.R_OK);
                    return true;
                } catch {
                    return false;
                }
            });
        } catch {
            return false;
        }
    });
}
