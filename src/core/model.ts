// What a system reader gives, whatever the OS. Sizes are bytes, rates are
// bytes per second, usages are percentages (0..100 for the whole machine).

export interface HostInfo {
    hostname: string;
    os: string;
    kernel: string;
    cpuModel: string;
    cores: number;
}

export interface CoreSample {
    id: number;
    usage: number;
    mhz: number | null;
    temperature: number | null;
}

export interface CpuSample {
    usage: number;
    user: number;
    system: number;
    iowait: number;
    steal: number;
    mhz: number | null;
    temperature: number | null;
    load: [number, number, number];
    cores: CoreSample[];
}

export interface MemorySample {
    total: number;
    used: number;
    cache: number;
    free: number;
    available: number;
    swapTotal: number;
    swapUsed: number;
}

export interface InterfaceSample {
    name: string;
    rx: number;
    tx: number;
}

export interface NetworkSample {
    rx: number;
    tx: number;
    interfaces: InterfaceSample[];
}

export interface MountSample {
    path: string;
    source: string;
    fsType: string;
    total: number;
    used: number;
    /** What an ordinary user can still write. */
    available: number;
    /** null: no counter for this file system. */
    read: number | null;
    write: number | null;
}

export interface DiskSample {
    read: number;
    write: number;
    mounts: MountSample[];
}

/** A part that could not be read is null: the others still show. */
export interface MetricsSample {
    /** Clock of the monitored machine, in ms. */
    time: number;
    uptime: number | null;
    cpu: CpuSample | null;
    memory: MemorySample | null;
    network: NetworkSample | null;
    disk: DiskSample | null;
}

/** What rarely changes in a process: sent to the page only when new or changed. */
export interface ProcessInfo {
    pid: number;
    /** Start time in clock ticks: with the pid, identifies the process. */
    start: number;
    ppid: number;
    user: string;
    name: string;
    command: string;
    kernel: boolean;
}

export interface ProcessUsage {
    pid: number;
    /** 100 is one core. */
    cpu: number;
    rss: number;
    threads: number;
    state: string;
    /** CPU time used since the start, in seconds. */
    cpuTime: number;
    /** Where that CPU went: core and share of it (100 is the whole core). Only when asked for, and when not idle. */
    cores?: [number, number][];
}

export interface ProcessSample {
    info: ProcessInfo;
    usage: ProcessUsage;
}

export type ConnectionState = 'listening' | 'connected' | 'connecting' | 'closing';

/** A socket of the machine, as ss lists them. */
export interface Connection {
    /** Unique among those open at the same time. */
    key: string;
    protocol: 'TCP' | 'UDP';
    localAddress: string;
    localPort: number;
    /** Empty while listening. */
    remoteAddress: string;
    remotePort: number;
    state: ConnectionState;
    user: string;
    /** null: the process of another user, or a connection that has none left. */
    pid: number | null;
}

/** One mount, as df lists them. */
export interface Mount {
    /** Unique: several file systems can be mounted on the same folder. */
    key: string;
    path: string;
    source: string;
    fsType: string;
    options: string;
    readOnly: boolean;
    /** Virtual, or the same file system as another mount. */
    secondary: boolean;
    /** null: unknown, or a file system without a size. */
    total: number | null;
    used: number | null;
    available: number | null;
    inodes: number | null;
    inodesUsed: number | null;
    read: number | null;
    write: number | null;
}

export interface DiskOptions {
    showVirtual: boolean;
    showNetwork: boolean;
}

/** One implementation per OS; nothing else knows where the numbers come from. */
export interface SystemReader {
    info(): Promise<HostInfo>;
    metrics(aDisks: DiskOptions): Promise<MetricsSample>;
    /** aPerCore: also tells on which cores each process ran, which costs a reading per thread. */
    processes(aPerCore: boolean): Promise<ProcessSample[]>;
    connections(): Promise<Connection[]>;
    mounts(): Promise<Mount[]>;
}
