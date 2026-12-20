import * as fs from 'fs/promises';
import * as path from 'path';
import {
    Connection, CpuSample, DiskOptions, DiskSample, HostInfo, MemorySample, MetricsSample, Mount, MountSample, NetworkSample, ProcessInfo,
    ProcessSample, Service, SystemReader
} from '../core/model';
import { delay, exists, forEachLimited, listDirectory, listDirectoryNow, readNumber, readSmallText, readText, realPath, yieldToOthers } from './files';
import {
    ByteCounters, CpuTimes, DiskCounters, KernelConstants, ProcessStat, cpuShares, describeCommand, parseAuxv,
    parseCpuInfo, parseCpuTimes, parseDiskStats, parseEffectiveUid, mainMounts, parseMemInfo, parseMountInfo, parseNetDev, parseOsName,
    parsePasswd, parseProcessStat
} from './parse';
import { CpuSensors } from './sensors';
import { ServiceReader } from './services';
import { SocketReader } from './sockets';
import { SpaceReader } from './space';

/** Rates need two readings: the first call waits that long between them. */
const FIRST_DELAY_MS = 250;
/** Older than that, a reading is dropped: the average since then would not show what happens now. */
const MAX_AGE_MS = 15_000;
const USERS_INTERVAL_MS = 10_000;
/** One command line in this many is read again at each refresh: a process may rewrite its own. */
const COMMAND_ROTATION = 10;
/** Reading the command line of a stuck process can block; the refresh does not wait longer. */
const COMMAND_TIMEOUT_MS = 300;
const MAX_PARALLEL_READS = 32;
const READS_BEFORE_YIELD = 200;

export interface Roots {
    proc: string;
    sys: string;
    etc: string;
}

interface Counters {
    at: number;
    cpu: CpuTimes[];
    network: Map<string, ByteCounters>;
    disks: DiskCounters[];
}

interface KnownProcess {
    info: ProcessInfo;
    comm: string;
    ticks: number;
    at: number;
    reading: boolean;
    /** CPU time of each thread at the last reading, when the cores are asked for. */
    threads: Map<number, number> | null;
}

function rate(aBefore: number | undefined, aAfter: number, aSeconds: number): number {
    // A counter that goes back was reset: an interface recreated, a disk plugged again
    return aBefore === undefined || aSeconds <= 0 ? 0 : Math.max(0, (aAfter - aBefore) / aSeconds);
}

/** Reads /proc and /sys directly: no process is started. */
export class LinuxReader implements SystemReader {
    private readonly sensors: CpuSensors;
    private constants: KernelConstants | null = null;
    private users = new Map<number, string>();
    private usersAt = -Infinity;
    private previous: Counters | null = null;
    private readonly physicalInterfaces = new Map<string, boolean>();
    private readonly physicalDisks = new Map<string, boolean>();
    private readonly coreIds = new Map<number, number | null>();
    private readonly sourceNames = new Map<string, string>();
    private readonly space = new SpaceReader();
    private readonly sockets: SocketReader;
    private readonly serviceReader = new ServiceReader();
    private mountsBefore: { at: number; disks: DiskCounters[] } | null = null;
    private known = new Map<number, KnownProcess>();
    private processesAt = -Infinity;
    private turn = 0;

    public constructor(
        private readonly roots: Roots = { proc: '/proc', sys: '/sys', etc: '/etc' },
        private readonly log: (aMessage: string) => void = () => undefined
    ) {
        this.sensors = new CpuSensors(roots.sys);
        this.sockets = new SocketReader(roots.proc);
    }

    public async info(): Promise<HostInfo> {
        const [hostname, release, kernel, cpuText, statText] = await Promise.all([
            readText(path.join(this.roots.proc, 'sys', 'kernel', 'hostname')),
            readText(path.join(this.roots.etc, 'os-release')),
            readText(path.join(this.roots.proc, 'sys', 'kernel', 'osrelease')),
            readText(path.join(this.roots.proc, 'cpuinfo')),
            readText(path.join(this.roots.proc, 'stat'))
        ]);
        return {
            hostname: hostname?.trim() ?? '',
            os: parseOsName(release ?? '') ?? 'Linux',
            kernel: kernel?.trim() ?? '',
            cpuModel: parseCpuInfo(cpuText ?? '').model ?? '',
            cores: Math.max(1, parseCpuTimes(statText ?? '').length - 1)
        };
    }

    public async metrics(aDisks: DiskOptions): Promise<MetricsSample> {
        let before = this.previous;
        if (!before || performance.now() - before.at > MAX_AGE_MS) {
            before = await this.readCounters();
            await delay(FIRST_DELAY_MS);
        }
        const after = await this.readCounters();
        this.previous = after;
        const first = before;
        const [uptime, cpu, memory, network, disk] = await Promise.all([
            readText(path.join(this.roots.proc, 'uptime')),
            this.part('cpu', () => this.cpu(first, after)),
            this.part('memory', () => this.memory()),
            this.part('network', () => this.network(first, after)),
            this.part('disks', () => this.disk(first, after, aDisks))
        ]);
        return {
            time: Date.now(),
            uptime: uptime ? Number(uptime.split(' ')[0]) : null,
            cpu: cpu,
            memory: memory,
            network: network,
            disk: disk
        };
    }

    public async processes(aPerCore: boolean): Promise<ProcessSample[]> {
        if (performance.now() - this.processesAt > MAX_AGE_MS) {
            await this.readProcesses(aPerCore);
            await delay(FIRST_DELAY_MS);
        }
        return this.readProcesses(aPerCore);
    }

    /** A part that fails is logged and left out; the others still show. */
    private async part<T>(aName: string, aRead: () => Promise<T | null>): Promise<T | null> {
        try {
            return await aRead();
        } catch (aError) {
            this.log(`${aName}: ${aError instanceof Error ? aError.message : String(aError)}`);
            return null;
        }
    }

    private async readCounters(): Promise<Counters> {
        const [cpu, network, disks] = await Promise.all([
            readText(path.join(this.roots.proc, 'stat')),
            readText(path.join(this.roots.proc, 'net', 'dev')),
            readText(path.join(this.roots.proc, 'diskstats'))
        ]);
        return {
            at: performance.now(),
            cpu: parseCpuTimes(cpu ?? ''),
            network: parseNetDev(network ?? ''),
            disks: parseDiskStats(disks ?? '')
        };
    }

    private async cpu(aBefore: Counters, aAfter: Counters): Promise<CpuSample | null> {
        const machine = aAfter.cpu.find(aTimes => aTimes.id === -1);
        const machineBefore = aBefore.cpu.find(aTimes => aTimes.id === -1);
        if (!machine || !machineBefore) {
            return null;
        }
        const cores = aAfter.cpu.filter(aTimes => aTimes.id !== -1);
        const [temperatures, loadText, cpuText, frequencies] = await Promise.all([
            this.sensors.read(),
            readText(path.join(this.roots.proc, 'loadavg')),
            readText(path.join(this.roots.proc, 'cpuinfo')),
            Promise.all(cores.map(aCore => readNumber(this.cpuFile(aCore.id, 'cpufreq', 'scaling_cur_freq'))))
        ]);
        const described = parseCpuInfo(cpuText ?? '').cores;
        await Promise.all(cores.map(async (aCore, aIndex) => {
            if (!this.coreIds.has(aCore.id)) {
                const core = await readNumber(this.cpuFile(aCore.id, 'topology', 'core_id'));
                this.coreIds.set(aCore.id, core ?? described[aIndex]?.core ?? null);
            }
        }));
        const samples = cores.map((aCore, aIndex) => {
            const before = aBefore.cpu.find(aTimes => aTimes.id === aCore.id);
            const kilohertz = frequencies[aIndex];
            const physical = this.coreIds.get(aCore.id) ?? null;
            return {
                id: aCore.id,
                usage: before ? cpuShares(before, aCore).usage : 0,
                mhz: kilohertz !== null ? kilohertz / 1000 : described[aIndex]?.mhz ?? null,
                temperature: physical === null ? null : temperatures.cores.get(physical) ?? null
            };
        });
        const known = samples.flatMap(aSample => aSample.mhz === null ? [] : [aSample.mhz]);
        const load = (loadText ?? '').split(' ').slice(0, 3).map(Number);
        return {
            ...cpuShares(machineBefore, machine),
            mhz: known.length > 0 ? known.reduce((aSum, aMhz) => aSum + aMhz, 0) / known.length : null,
            temperature: temperatures.package,
            load: [load[0] || 0, load[1] || 0, load[2] || 0],
            cores: samples
        };
    }

    private cpuFile(aCpu: number, ...aNames: string[]): string {
        return path.join(this.roots.sys, 'devices', 'system', 'cpu', `cpu${aCpu}`, ...aNames);
    }

    private async memory(): Promise<MemorySample | null> {
        const values = parseMemInfo(await readText(path.join(this.roots.proc, 'meminfo')) ?? '');
        const value = (aName: string): number => values.get(aName) ?? 0;
        const total = value('MemTotal');
        if (total === 0) {
            return null;
        }
        const free = value('MemFree');
        // As htop: the shared memory is in Cached but cannot be dropped, so it counts as used
        const cache = Math.max(0, value('Buffers') + value('Cached') + value('SReclaimable') - value('Shmem'));
        const used = Math.max(0, total - free - cache);
        return {
            total: total,
            used: used,
            cache: Math.min(cache, total - free),
            free: free,
            available: values.get('MemAvailable') ?? free + cache,
            swapTotal: value('SwapTotal'),
            swapUsed: Math.max(0, value('SwapTotal') - value('SwapFree') - value('SwapCached'))
        };
    }

    private async network(aBefore: Counters, aAfter: Counters): Promise<NetworkSample> {
        const seconds = (aAfter.at - aBefore.at) / 1000;
        const interfaces = [...aAfter.network].filter(([aName]) => aName !== 'lo').map(([aName, aCounters]) => ({
            name: aName,
            rx: rate(aBefore.network.get(aName)?.received, aCounters.received, seconds),
            tx: rate(aBefore.network.get(aName)?.sent, aCounters.sent, seconds),
            used: aCounters.received + aCounters.sent > 0
        }));
        // Bridges, tunnels and containers pass through the physical interfaces: adding them would count twice.
        // In a container no interface is physical, and all count.
        const physical: typeof interfaces = [];
        for (const item of interfaces) {
            if (await this.isPhysical(this.physicalInterfaces, 'net', item.name)) {
                physical.push(item);
            }
        }
        const counted = physical.length > 0 ? physical : interfaces;
        return {
            rx: counted.reduce((aSum, aItem) => aSum + aItem.rx, 0),
            tx: counted.reduce((aSum, aItem) => aSum + aItem.tx, 0),
            interfaces: interfaces.filter(aItem => aItem.used).map(({ name, rx, tx }) => ({ name, rx, tx }))
        };
    }

    private async isPhysical(aCache: Map<string, boolean>, aClass: string, aName: string): Promise<boolean> {
        let physical = aCache.get(aName);
        if (physical === undefined) {
            // diskstats writes "cciss/c0d0", sysfs "cciss!c0d0"
            physical = await exists(path.join(this.roots.sys, 'class', aClass, aName.replace(/\//g, '!'), 'device'));
            aCache.set(aName, physical);
        }
        return physical;
    }

    private async disk(aBefore: Counters, aAfter: Counters, aOptions: DiskOptions): Promise<DiskSample> {
        const seconds = (aAfter.at - aBefore.at) / 1000;
        const before = new Map(aBefore.disks.map(aDisk => [aDisk.id, aDisk]));
        const rates = (aDisk: DiskCounters): { read: number; write: number } => ({
            read: rate(before.get(aDisk.id)?.read, aDisk.read, seconds),
            write: rate(before.get(aDisk.id)?.written, aDisk.written, seconds)
        });
        const text = await readText(path.join(this.roots.proc, 'self', 'mountinfo')) ?? '';
        const entries = mainMounts(parseMountInfo(text), aOptions.showVirtual, aOptions.showNetwork);
        const spaces = await this.space.read(entries);

        const mounts: MountSample[] = [];
        const counted = new Map<string, DiskCounters>();
        for (const entry of entries) {
            const space = spaces.get(entry.path);
            if (!space || space.total === 0) {
                continue;
            }
            const device = aAfter.disks.find(aDisk => aDisk.id === entry.id) ?? await this.deviceOfSource(entry.source, aAfter.disks);
            if (device) {
                counted.set(device.id, device);
            }
            mounts.push({
                path: entry.path,
                source: entry.source,
                fsType: entry.fsType,
                total: space.total,
                used: space.used,
                available: space.available,
                ...(device ? rates(device) : { read: null, write: null })
            });
        }
        // The total is that of the mounted disks: partitions, volumes and raid would count the same bytes again
        if (counted.size === 0) {
            for (const disk of aAfter.disks) {
                if (await this.isPhysical(this.physicalDisks, 'block', disk.name) && /^(?!sr|fd)/.test(disk.name)) {
                    counted.set(disk.id, disk);
                }
            }
        }
        let read = 0;
        let write = 0;
        for (const disk of counted.values()) {
            const diskRates = rates(disk);
            read += diskRates.read;
            write += diskRates.write;
        }
        return { read: read, write: write, mounts: mounts };
    }

    /** btrfs mounts have a device number of their own: the disk is found by its name. */
    private async deviceOfSource(aSource: string, aDisks: readonly DiskCounters[]): Promise<DiskCounters | undefined> {
        if (!aSource.startsWith('/dev/')) {
            return undefined;
        }
        let name = this.sourceNames.get(aSource);
        if (name === undefined) {
            name = path.basename(await realPath(aSource) ?? aSource);
            this.sourceNames.set(aSource, name);
        }
        return aDisks.find(aDisk => aDisk.name === name);
    }

    public async connections(): Promise<Connection[]> {
        await this.refreshUsers();
        return this.sockets.read(this.users);
    }

    public async mounts(): Promise<Mount[]> {
        const [text, stats] = await Promise.all([
            readText(path.join(this.roots.proc, 'self', 'mountinfo')), readText(path.join(this.roots.proc, 'diskstats'))
        ]);
        const now = { at: performance.now(), disks: parseDiskStats(stats ?? '') };
        const before = this.mountsBefore && now.at - this.mountsBefore.at <= MAX_AGE_MS ? this.mountsBefore : null;
        this.mountsBefore = now;
        const entries = parseMountInfo(text ?? '');
        const main = new Set(mainMounts(entries, false, true));
        const spaces = await this.space.read(entries);
        return Promise.all(entries.map(async (aEntry, aIndex) => {
            const space = spaces.get(aEntry.path);
            const sized = space !== undefined && space.total > 0;
            const device = now.disks.find(aDisk => aDisk.id === aEntry.id) ?? await this.deviceOfSource(aEntry.source, now.disks);
            const old = before?.disks.find(aDisk => aDisk.id === device?.id);
            const seconds = before ? (now.at - before.at) / 1000 : 0;
            return {
                key: `${aIndex} ${aEntry.path}`,
                path: aEntry.path,
                source: aEntry.source,
                fsType: aEntry.fsType,
                options: aEntry.options,
                readOnly: aEntry.readOnly,
                secondary: !main.has(aEntry),
                total: sized ? space.total : null,
                used: sized ? space.used : null,
                available: sized ? space.available : null,
                // btrfs and others make inodes as needed, and say 0
                inodes: space && space.inodes > 0 ? space.inodes : null,
                inodesUsed: space && space.inodes > 0 ? space.inodesUsed : null,
                read: device ? rate(old?.read, device.read, seconds) : null,
                write: device ? rate(old?.written, device.written, seconds) : null
            };
        }));
    }

    public services(): Promise<Service[] | null> {
        return this.serviceReader.read();
    }

    public forgetServices(): void {
        this.serviceReader.forget();
    }

    private async refreshUsers(): Promise<void> {
        if (performance.now() - this.usersAt > USERS_INTERVAL_MS) {
            this.usersAt = performance.now();
            this.users = parsePasswd(await readText(path.join(this.roots.etc, 'passwd')) ?? '');
        }
    }

    private async readProcesses(aPerCore: boolean): Promise<ProcessSample[]> {
        const constants = this.constants ??= await this.readConstants();
        await this.refreshUsers();
        this.turn++;
        const stats: { stat: ProcessStat; at: number }[] = [];
        const pids = (await listDirectory(this.roots.proc)).filter(aName => /^\d+$/.test(aName));
        for (let index = 0; index < pids.length; index++) {
            if (index % READS_BEFORE_YIELD === READS_BEFORE_YIELD - 1) {
                await yieldToOthers();
            }
            const text = readSmallText(`${this.roots.proc}/${pids[index]}/stat`);
            const stat = text ? parseProcessStat(text) : null;
            if (stat) {
                stats.push({ stat: stat, at: performance.now() });
            }
        }

        const known = new Map<number, KnownProcess>();
        // Not there at the last reading: born since, and all its CPU was used since
        const lastReading = this.known.size > 0 ? this.processesAt : null;
        const samples: ProcessSample[] = [];
        const toDescribe: KnownProcess[] = [];
        for (const { stat, at } of stats) {
            const before = this.known.get(stat.pid);
            const same = before && before.info.start === stat.start ? before : null;
            const process: KnownProcess = same ?? {
                info: {
                    pid: stat.pid, start: stat.start, ppid: stat.ppid, user: '', name: stat.comm, command: '', kernel: stat.kernel
                },
                comm: '',
                ticks: lastReading === null ? stat.ticks : 0,
                at: lastReading ?? at,
                reading: false,
                threads: null
            };
            const seconds = (at - process.at) / 1000;
            const toPercent = (aTicks: number): number =>
                seconds > 0 ? Math.max(0, aTicks) / constants.ticksPerSecond / seconds * 100 : 0;
            const cpu = toPercent(stat.ticks - process.ticks);
            const cores = aPerCore && cpu > 0 ? this.coresOf(stat, process).map(([aCore, aTicks]): [number, number] => [aCore, toPercent(aTicks)]) : [];
            if (!aPerCore) {
                process.threads = null;
            }
            if (process.comm !== stat.comm || stat.pid % COMMAND_ROTATION === this.turn % COMMAND_ROTATION) {
                toDescribe.push(process);
            }
            process.comm = stat.comm;
            process.info.ppid = stat.ppid;
            process.ticks = stat.ticks;
            process.at = at;
            known.set(stat.pid, process);
            samples.push({
                info: process.info,
                usage: {
                    pid: stat.pid,
                    cpu: cpu,
                    rss: stat.rssPages * constants.pageSize,
                    threads: stat.threads,
                    state: stat.state,
                    cpuTime: stat.ticks / constants.ticksPerSecond,
                    ...(cores.length > 0 ? { cores: cores } : {})
                }
            });
        }
        this.known = known;
        this.processesAt = performance.now();
        await Promise.race([
            forEachLimited(toDescribe, MAX_PARALLEL_READS, aProcess => this.describe(aProcess)),
            delay(COMMAND_TIMEOUT_MS)
        ]);
        return samples;
    }

    /**
     * CPU time used on each core since the last reading, in clock ticks. The
     * kernel only tells the last core of a thread: its whole time is given to it.
     */
    private coresOf(aStat: ProcessStat, aProcess: KnownProcess): [number, number][] {
        const used = aStat.ticks - aProcess.ticks;
        if (aStat.threads <= 1) {
            aProcess.threads = null;
            return [[aStat.processor, used]];
        }
        const before = aProcess.threads;
        const threads = new Map<number, number>();
        const cores = new Map<number, number>();
        const folder = `${this.roots.proc}/${aStat.pid}/task`;
        for (const name of listDirectoryNow(folder)) {
            const text = readSmallText(`${folder}/${name}/stat`);
            const thread = text ? parseProcessStat(text) : null;
            if (!thread) {
                continue;
            }
            threads.set(thread.pid, thread.ticks);
            // A thread born since the last reading has used all its time since
            const ticks = thread.ticks - (before?.get(thread.pid) ?? 0);
            if (ticks > 0) {
                cores.set(thread.processor, (cores.get(thread.processor) ?? 0) + ticks);
            }
        }
        aProcess.threads = threads;
        // First reading of these threads: what each has just used is not known yet
        return before ? [...cores] : [[aStat.processor, used]];
    }

    /** User, name and command line. A read still blocked is not started again. */
    private async describe(aProcess: KnownProcess): Promise<void> {
        if (aProcess.reading) {
            return;
        }
        aProcess.reading = true;
        const folder = path.join(this.roots.proc, String(aProcess.info.pid));
        const status = await readText(path.join(folder, 'status'));
        const uid = status === null ? null : parseEffectiveUid(status);
        if (uid !== null) {
            aProcess.info.user = this.users.get(uid) ?? String(uid);
        }
        const cmdline = aProcess.info.kernel ? '' : await readText(path.join(folder, 'cmdline'));
        if (cmdline !== null) {
            Object.assign(aProcess.info, describeCommand(aProcess.comm, cmdline));
        }
        aProcess.reading = false;
    }

    private async readConstants(): Promise<KernelConstants> {
        try {
            const data = await fs.readFile(path.join(this.roots.proc, 'self', 'auxv'));
            return parseAuxv(data, ['arm', 'ia32', 'mips', 'mipsel'].includes(process.arch) ? 4 : 8);
        } catch {
            return { pageSize: 4096, ticksPerSecond: 100 };
        }
    }
}
