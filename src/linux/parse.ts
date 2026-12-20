// Parsers of the kernel's text files. No file access here.

import { ConnectionState } from '../core/model';

/** Cumulated CPU time, in clock ticks. */
export interface CpuTimes {
    id: number;
    user: number;
    system: number;
    idle: number;
    iowait: number;
    steal: number;
    total: number;
}

/** /proc/stat: the whole machine (id -1), then the cores online. */
export function parseCpuTimes(aText: string): CpuTimes[] {
    const result: CpuTimes[] = [];
    for (const line of aText.split('\n')) {
        const match = /^cpu(\d*)\s+(.*)$/.exec(line);
        if (!match) {
            continue;
        }
        // guest and guest_nice (9th and 10th) are already counted in user and nice
        const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] =
            match[2].trim().split(/\s+/).map(Number);
        result.push({
            id: match[1] === '' ? -1 : Number(match[1]),
            user: user + nice,
            system: system + irq + softirq,
            idle: idle,
            iowait: iowait,
            steal: steal,
            total: user + nice + system + idle + iowait + irq + softirq + steal
        });
    }
    return result;
}

export interface CpuShares {
    usage: number;
    user: number;
    system: number;
    iowait: number;
    steal: number;
}

/** Shares of the time between two readings, in percent. */
export function cpuShares(aBefore: CpuTimes, aAfter: CpuTimes): CpuShares {
    // The kernel documents that iowait may go back, hence the clamps
    const elapsed = aAfter.total - aBefore.total;
    const share = (aPart: number): number => elapsed > 0 ? Math.min(100, Math.max(0, aPart * 100 / elapsed)) : 0;
    const user = share(aAfter.user - aBefore.user);
    const system = share(aAfter.system - aBefore.system);
    const steal = share(aAfter.steal - aBefore.steal);
    return {
        usage: Math.min(100, user + system + steal),
        user: user,
        system: system,
        iowait: share(aAfter.iowait - aBefore.iowait),
        steal: steal
    };
}

/** "key: value" files with sizes in kB (/proc/meminfo): values in bytes. */
export function parseMemInfo(aText: string): Map<string, number> {
    const result = new Map<string, number>();
    for (const line of aText.split('\n')) {
        const match = /^([^:]+):\s+(\d+)( kB)?/.exec(line);
        if (match) {
            result.set(match[1], Number(match[2]) * (match[3] ? 1024 : 1));
        }
    }
    return result;
}

export interface ByteCounters {
    received: number;
    sent: number;
}

/** /proc/net/dev: the bytes of each interface. */
export function parseNetDev(aText: string): Map<string, ByteCounters> {
    const result = new Map<string, ByteCounters>();
    for (const line of aText.split('\n')) {
        // The name may touch the first number: "eth0:123"
        const match = /^\s*([^\s:]+(?::[^\s:]+)*):\s*(\d.*)$/.exec(line);
        if (match) {
            const values = match[2].trim().split(/\s+/).map(Number);
            result.set(match[1], { received: values[0] ?? 0, sent: values[8] ?? 0 });
        }
    }
    return result;
}

export interface DiskCounters {
    /** "8:1" */
    id: string;
    name: string;
    read: number;
    written: number;
}

/** /proc/diskstats counts 512 byte sectors, whatever the disk. */
export function parseDiskStats(aText: string): DiskCounters[] {
    const result: DiskCounters[] = [];
    for (const line of aText.split('\n')) {
        const fields = line.trim().split(/\s+/);
        if (fields.length >= 10) {
            result.push({
                id: `${fields[0]}:${fields[1]}`,
                name: fields[2],
                read: Number(fields[5]) * 512,
                written: Number(fields[9]) * 512
            });
        }
    }
    return result;
}

export interface MountEntry {
    /** Device number: the same for every mount of a file system. */
    id: string;
    path: string;
    source: string;
    fsType: string;
    options: string;
    readOnly: boolean;
    virtual: boolean;
    network: boolean;
}

const VIRTUAL_TYPES = new Set([
    'autofs', 'binfmt_misc', 'bpf', 'cgroup', 'cgroup2', 'configfs', 'debugfs', 'devpts', 'devtmpfs', 'efivarfs',
    'fuse.gvfsd-fuse', 'fuse.lxcfs', 'fuse.portal', 'fuse.snapfuse', 'fusectl', 'hugetlbfs', 'mqueue', 'nsfs', 'proc',
    'pstore', 'ramfs', 'rpc_pipefs', 'securityfs', 'selinuxfs', 'squashfs', 'sysfs', 'tmpfs', 'tracefs'
]);
const NETWORK_TYPES = new Set([
    'afs', 'ceph', 'cifs', 'davfs', 'fuse.ceph', 'fuse.davfs2', 'fuse.glusterfs', 'fuse.rclone', 'fuse.s3fs', 'fuse.sshfs',
    'glusterfs', 'ncpfs', 'nfs', 'nfs4', 'smb3', 'smbfs'
]);
/** Files the container engines mount one by one from the host's disk. */
const CONTAINER_FILES = new Set(['/etc/hostname', '/etc/hosts', '/etc/resolv.conf']);

/** Mounted paths write a space, a tab, a line feed and a backslash in octal. */
function unescapeMountField(aField: string): string {
    return aField.replace(/\\([0-7]{3})/g, (_aMatch, aDigits: string) => String.fromCharCode(parseInt(aDigits, 8)));
}

/** /proc/self/mountinfo: every mount, in the order they were made. */
export function parseMountInfo(aText: string): MountEntry[] {
    const result: MountEntry[] = [];
    for (const line of aText.split('\n')) {
        // id parent major:minor root path options [tags] - type source options
        const separator = line.indexOf(' - ');
        if (separator < 0) {
            continue;
        }
        const left = line.slice(0, separator).split(' ');
        const [fsType, source = '', superOptions = ''] = line.slice(separator + 3).split(' ');
        // Those of the mount, then those of the file system that it does not repeat
        const options = [...new Set([...left[5].split(','), ...superOptions.split(',')])].filter(aOption => aOption !== '');
        const readOnly = left[5].split(',').includes('ro') || superOptions.split(',').includes('ro');
        result.push({
            id: left[2],
            path: unescapeMountField(left[4]),
            source: unescapeMountField(source),
            fsType: fsType,
            options: options.filter(aOption => aOption !== (readOnly ? 'rw' : 'ro')).join(','),
            readOnly: readOnly,
            virtual: VIRTUAL_TYPES.has(fsType),
            network: NETWORK_TYPES.has(fsType)
        });
    }
    return result;
}

/** One mount per file system, the shortest path: a bind mount shows the same disk again. */
export function mainMounts(aMounts: readonly MountEntry[], aShowVirtual: boolean, aShowNetwork: boolean): MountEntry[] {
    const byId = new Map<string, MountEntry>();
    for (const entry of aMounts) {
        if ((!aShowVirtual && entry.virtual) || (!aShowNetwork && entry.network) || CONTAINER_FILES.has(entry.path)) {
            continue;
        }
        const known = byId.get(entry.id);
        if (!known || entry.path.length < known.path.length) {
            byId.set(entry.id, entry);
        }
    }
    return [...byId.values()].sort((aLeft, aRight) => aLeft.path < aRight.path ? -1 : 1);
}

export interface ProcessStat {
    pid: number;
    comm: string;
    state: string;
    ppid: number;
    kernel: boolean;
    /** User and system time, in clock ticks. */
    ticks: number;
    threads: number;
    start: number;
    rssPages: number;
    /** Core it ran on last. */
    processor: number;
}

const PF_KTHREAD = 0x00200000;

/** /proc/PID/stat. The name is between parentheses and may itself hold spaces and parentheses. */
export function parseProcessStat(aText: string): ProcessStat | null {
    const open = aText.indexOf('(');
    const close = aText.lastIndexOf(')');
    if (open < 0 || close < open) {
        return null;
    }
    // fields[0] is the third field of the proc(5) page
    const fields = aText.slice(close + 2).trim().split(' ');
    if (fields.length < 22) {
        return null;
    }
    return {
        pid: Number(aText.slice(0, open)),
        comm: aText.slice(open + 1, close),
        state: fields[0],
        ppid: Number(fields[1]),
        kernel: (Number(fields[6]) & PF_KTHREAD) !== 0,
        ticks: Number(fields[11]) + Number(fields[12]),
        threads: Number(fields[17]),
        start: Number(fields[19]),
        rssPages: Math.max(0, Number(fields[21])),
        processor: Number(fields[36] ?? -1)
    };
}

/** Name and command line to show. The kernel cuts the name to 15 bytes; the first argument may give it whole. */
export function describeCommand(aComm: string, aCmdline: string): { name: string; command: string } {
    // Some programs rewrite their arguments and leave a tail of zeros
    const args = aCmdline.replace(/\0+$/, '').split('\0');
    const command = args.join(' ').trim();
    if (command === '') {
        return { name: aComm, command: '' };
    }
    const base = args[0].slice(args[0].lastIndexOf('/') + 1);
    if (aComm.includes(' ') && command.startsWith(aComm)) {
        // A title set by the program itself (node's process.title): its first word is the name
        const first = command.split(' ', 1)[0];
        return { name: first.slice(first.lastIndexOf('/') + 1) || aComm, command: command };
    }
    if (/^(node-)?MainThread$/.test(aComm)) {
        // Recent versions of Node name their main thread, which hides the program
        return { name: base || aComm, command: command };
    }
    const whole = aComm.length >= 15 && base.startsWith(aComm) && !base.includes(' ');
    return { name: whole ? base : aComm, command: command };
}

/** Effective user of /proc/PID/status, the one whose rights the process has. */
export function parseEffectiveUid(aText: string): number | null {
    const match = /^Uid:\s+\d+\s+(\d+)/m.exec(aText);
    return match ? Number(match[1]) : null;
}

export function parsePasswd(aText: string): Map<number, string> {
    const result = new Map<number, string>();
    for (const line of aText.split('\n')) {
        const fields = line.split(':');
        // The first name wins when several share an uid, as getpwuid does
        if (fields.length >= 3 && /^\d+$/.test(fields[2]) && !result.has(Number(fields[2]))) {
            result.set(Number(fields[2]), fields[0]);
        }
    }
    return result;
}

export function parseOsName(aText: string): string | null {
    const match = /^PRETTY_NAME=(.*)$/m.exec(aText);
    return match ? match[1].trim().replace(/^(["'])(.*)\1$/, '$2') : null;
}

export interface CpuInfoEntry {
    core: number | null;
    mhz: number | null;
}

/** /proc/cpuinfo, in the order of the processors: their numbers are not those of /proc/stat in an LXC container. */
export function parseCpuInfo(aText: string): { model: string | null; cores: CpuInfoEntry[] } {
    const cores: CpuInfoEntry[] = [];
    const modelMatch = /^(?:model name|Model|Hardware|cpu model)\s*:\s*(.+)$/m.exec(aText);
    for (const block of aText.split(/\n\s*\n/)) {
        if (!/^processor\s*:/m.test(block)) {
            continue;
        }
        const core = /^core id\s*:\s*(\d+)/m.exec(block);
        const mhz = /^cpu MHz\s*:\s*([\d.]+)/m.exec(block);
        cores.push({ core: core ? Number(core[1]) : null, mhz: mhz ? Number(mhz[1]) : null });
    }
    return { model: modelMatch ? modelMatch[1].trim() : null, cores: cores };
}

export interface KernelConstants {
    pageSize: number;
    ticksPerSecond: number;
}

/** /proc/self/auxv: pairs of machine words, the only place that gives both constants without a C call. */
export function parseAuxv(aData: Uint8Array, aWordSize: 4 | 8): KernelConstants {
    const AT_PAGESZ = 6;
    const AT_CLKTCK = 17;
    const result: KernelConstants = { pageSize: 4096, ticksPerSecond: 100 };
    const view = new DataView(aData.buffer, aData.byteOffset, aData.byteLength);
    const word = (aOffset: number): number =>
        aWordSize === 8 ? Number(view.getBigUint64(aOffset, true)) : view.getUint32(aOffset, true);
    for (let offset = 0; offset + 2 * aWordSize <= view.byteLength; offset += 2 * aWordSize) {
        const value = word(offset + aWordSize);
        if (word(offset) === AT_PAGESZ && value > 0) {
            result.pageSize = value;
        } else if (word(offset) === AT_CLKTCK && value > 0) {
            result.ticksPerSecond = value;
        }
    }
    return result;
}

export interface SocketEntry {
    localAddress: string;
    localPort: number;
    remoteAddress: string;
    remotePort: number;
    state: ConnectionState;
    uid: number;
    /** 0: no longer held by a process. */
    inode: number;
}

/** IPv4 of 8 digits, IPv6 of 32: words of 4 bytes, in the order of the processor. */
export function parseAddress(aHex: string, aLittleEndian: boolean): string {
    const bytes: number[] = [];
    for (let word = 0; word < aHex.length; word += 8) {
        const digits = aHex.slice(word, word + 8).match(/../g) ?? [];
        const values = digits.map(aDigits => parseInt(aDigits, 16));
        bytes.push(...(aLittleEndian ? values.reverse() : values));
    }
    if (bytes.length === 4) {
        return bytes.join('.');
    }
    const groups = Array.from({ length: 8 }, (_aValue, aIndex) => bytes[2 * aIndex] * 256 + bytes[2 * aIndex + 1]);
    // An IPv4 connection through an IPv6 socket
    if (groups.slice(0, 5).every(aGroup => aGroup === 0) && groups[5] === 0xffff) {
        return bytes.slice(12).join('.');
    }
    const text = groups.map(aGroup => aGroup.toString(16)).join(':');
    // The longest run of zeros is written "::"
    const runs = text.match(/(?:^|:)0(?::0)+(?=:|$)/g) ?? [];
    const longest = runs.reduce((aLongest, aRun) => aRun.replace(/:/g, '').length > aLongest.replace(/:/g, '').length ? aRun : aLongest, '');
    return longest === '' ? text : text.replace(longest, ':').replace(/^:(?!:)/, '::').replace(/([^:]):$/, '$1::').replace(/^$|^:$/, '::');
}

const TCP_STATES: Record<string, ConnectionState> = {
    '01': 'connected', '02': 'connecting', '03': 'connecting', '04': 'closing', '05': 'closing', '06': 'closing', '07': 'closing',
    '08': 'closing', '09': 'closing', '0A': 'listening', '0B': 'closing', '0C': 'connecting'
};

/** /proc/net/tcp, tcp6, udp and udp6. */
export function parseSockets(aText: string, aUdp: boolean, aLittleEndian: boolean): SocketEntry[] {
    const result: SocketEntry[] = [];
    for (const line of aText.split('\n')) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 10 || !/^\d+:$/.test(fields[0])) {
            continue;
        }
        const [localAddress, localPort] = fields[1].split(':');
        const [remoteAddress, remotePort] = fields[2].split(':');
        const remote = parseInt(remotePort, 16);
        // UDP has no connection: a socket without a peer waits for anyone
        const state = aUdp ? (remote === 0 ? 'listening' : 'connected') : TCP_STATES[fields[3]] ?? 'closing';
        result.push({
            localAddress: parseAddress(localAddress, aLittleEndian),
            localPort: parseInt(localPort, 16),
            remoteAddress: state === 'listening' ? '' : parseAddress(remoteAddress, aLittleEndian),
            remotePort: state === 'listening' ? 0 : remote,
            state: state,
            uid: Number(fields[7]),
            inode: Number(fields[9])
        });
    }
    return result;
}
