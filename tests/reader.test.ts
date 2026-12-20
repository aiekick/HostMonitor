import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { LinuxReader, Roots } from '../src/linux/reader';

const DISKS = { showVirtual: false, showNetwork: false };
const folders: string[] = [];
after(() => folders.forEach(aFolder => fs.rmSync(aFolder, { recursive: true, force: true })));

/** A small machine made of files: two hyper-threaded cores, a bridge over an ethernet card, one disk. */
class FakeMachine {
    public readonly roots: Roots;

    public constructor() {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmon-test-'));
        folders.push(root);
        this.roots = { proc: path.join(root, 'proc'), sys: path.join(root, 'sys'), etc: path.join(root, 'etc') };
        this.write('proc/cpuinfo', 'processor\t: 0\nmodel name\t: Test CPU\ncpu MHz\t\t: 1000\ncore id\t\t: 0\n\nprocessor\t: 1\ncpu MHz\t\t: 2000\ncore id\t\t: 1\n');
        this.write('proc/loadavg', '0.50 0.40 0.30 1/100 1234\n');
        this.write('proc/uptime', '1000.50 1.0\n');
        this.write('proc/meminfo', 'MemTotal: 1000 kB\nMemFree: 200 kB\nMemAvailable: 500 kB\nBuffers: 50 kB\nCached: 300 kB\nShmem: 100 kB\nSReclaimable: 50 kB\nSwapTotal: 100 kB\nSwapFree: 60 kB\n');
        this.write('proc/self/mountinfo', `22 1 8:2 / ${root} rw - ext4 /dev/sda2 rw\n`);
        this.write('sys/class/net/eth0/device/x', '');
        this.write('sys/class/hwmon/hwmon0/name', 'acpitz\n');
        this.write('sys/class/hwmon/hwmon0/temp1_input', '99000\n');
        this.write('sys/class/hwmon/hwmon1/name', 'coretemp\n');
        this.write('sys/class/hwmon/hwmon1/temp1_input', '50000\n');
        this.write('sys/class/hwmon/hwmon1/temp1_label', 'Package id 0\n');
        this.write('sys/class/hwmon/hwmon1/temp2_input', '41000\n');
        this.write('sys/class/hwmon/hwmon1/temp2_label', 'Core 0\n');
        this.write('etc/passwd', 'me:x:1000:1000::/:/bin/sh\n');
        this.write('etc/os-release', 'PRETTY_NAME="Test OS"\n');
        this.counters(0);
    }

    public write(aName: string, aText: string): void {
        const file = path.join(path.dirname(this.roots.proc), aName);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, aText);
    }

    public counters(aStep: number): void {
        this.write('proc/stat', `cpu ${50 * aStep} 0 0 ${150 * aStep} 0 0 0 0\ncpu0 ${50 * aStep} 0 0 ${50 * aStep} 0 0 0 0\ncpu1 0 0 0 ${100 * aStep} 0 0 0 0\n`);
        const bytes = 1_000_000 * aStep;
        this.write('proc/net/dev', `lo: ${bytes} 0 0 0 0 0 0 0 ${bytes} 0\neth0: ${1 + bytes} 0 0 0 0 0 0 0 ${2 * bytes} 0\nbr0: ${1 + bytes} 0 0 0 0 0 0 0 ${2 * bytes} 0\n`);
        this.write('proc/diskstats', `8 0 sda 1 0 ${9000 * aStep} 0 1 0 0 0 0 0 0\n8 2 sda2 1 0 ${1000 * aStep} 0 1 0 0 0 0 0 0\n`);
    }

    public process(aPid: number, aTicks: number, aStart = 5): void {
        this.write(`proc/${aPid}/stat`, `${aPid} (tool) S 1 1 1 0 -1 0 0 0 0 0 ${aTicks} 0 0 0 20 0 3 0 ${aStart} 1000 10 0 0`);
        this.write(`proc/${aPid}/status`, 'Name:\ttool\nUid:\t1000\t1000\t1000\t1000\n');
        this.write(`proc/${aPid}/cmdline`, '/usr/bin/tool\0--fast\0');
    }
}

test('a whole machine, from its files', async () => {
    const machine = new FakeMachine();
    const reader = new LinuxReader(machine.roots);
    await reader.metrics(DISKS);
    machine.counters(1);
    const { cpu, memory, network, disk, uptime } = await reader.metrics(DISKS);
    assert.equal(uptime, 1000.5);
    assert.ok(cpu && memory && network && disk);
    assert.equal(cpu.usage, 25);
    assert.deepEqual(cpu.load, [0.5, 0.4, 0.3]);
    assert.equal(cpu.temperature, 50);
    assert.deepEqual(cpu.cores, [
        { id: 0, usage: 50, mhz: 1000, temperature: 41 }, { id: 1, usage: 0, mhz: 2000, temperature: null }
    ]);
    const kb = 1024;
    assert.deepEqual(memory, {
        total: 1000 * kb, used: 500 * kb, cache: 300 * kb, free: 200 * kb, available: 500 * kb, swapTotal: 100 * kb, swapUsed: 40 * kb
    });
    // The bridge passes through eth0: listed, not added
    assert.deepEqual(network.interfaces.map(aInterface => aInterface.name), ['eth0', 'br0']);
    assert.equal(network.rx, network.interfaces[0].rx);
    assert.ok(network.rx > 0 && Math.abs(network.tx / network.rx - 2) < 1e-6);
    // The partition, not the whole disk on top of it
    assert.equal(disk.mounts.length, 1);
    assert.ok(disk.read > 0);
    assert.equal(disk.read, disk.mounts[0].read);
});

test('a missing file leaves out its part only', async () => {
    const machine = new FakeMachine();
    fs.rmSync(path.join(machine.roots.proc, 'meminfo'));
    const metrics = await new LinuxReader(machine.roots).metrics(DISKS);
    assert.equal(metrics.memory, null);
    assert.ok(metrics.cpu);
});

test('processes: usage, user, command, and a pid used again', async () => {
    const machine = new FakeMachine();
    machine.process(100, 1000);
    const reader = new LinuxReader(machine.roots);
    const [first] = await reader.processes(false);
    assert.deepEqual(first.info, {
        pid: 100, start: 5, ppid: 1, user: 'me', name: 'tool', command: '/usr/bin/tool --fast', kernel: false
    });
    assert.deepEqual([first.usage.cpu, first.usage.threads, first.usage.cpuTime], [0, 3, 10]);
    machine.process(100, 1010);
    const [busy] = await reader.processes(false);
    assert.ok(busy.usage.cpu > 0);
    // Another process took the pid: it was born since, and has used its whole time since
    machine.process(100, 20, 99);
    const [other] = await reader.processes(false);
    assert.ok(other.usage.cpu > 0);
    assert.equal(other.info.start, 99);
    fs.rmSync(path.join(machine.roots.proc, '100'), { recursive: true });
    assert.deepEqual(await reader.processes(false), []);
});

test('cores: each thread gives its time to the core it ran on', async () => {
    const machine = new FakeMachine();
    const stat = (aId: number, aTicks: number, aThreads: number, aCore: number): string =>
        `${aId} (tool) R 1 1 1 0 -1 0 0 0 0 0 ${aTicks} 0 0 0 20 0 ${aThreads} 0 5 1000 10 0 0 0 0 0 0 0 0 0 0 0 0 0 17 ${aCore} 0`;
    const threads = (aFirst: number, aSecond: number): void => {
        machine.write('proc/100/stat', stat(100, aFirst + aSecond, 2, 0));
        machine.write('proc/100/task/100/stat', stat(100, aFirst, 2, 0));
        machine.write('proc/100/task/101/stat', stat(101, aSecond, 2, 1));
        machine.write('proc/200/stat', stat(200, aFirst, 1, 1));
    };
    threads(10, 10);
    const reader = new LinuxReader(machine.roots);
    await reader.processes(true);
    threads(20, 20);
    await reader.processes(true);
    threads(30, 50);
    const samples = await reader.processes(true);
    const shares = new Map(samples.find(aSample => aSample.info.pid === 100)?.usage.cores);
    assert.deepEqual([...shares.keys()].sort(), [0, 1]);
    assert.ok(Math.abs((shares.get(1) ?? 0) / (shares.get(0) ?? 1) - 3) < 1e-6);
    assert.equal(samples.find(aSample => aSample.info.pid === 200)?.usage.cores?.[0][0], 1);
    // Idle, or not asked for: nothing to say
    assert.equal((await reader.processes(true))[0].usage.cores, undefined);
    threads(40, 60);
    assert.equal((await reader.processes(false))[0].usage.cores, undefined);
});

test('mounts: every one of them, the repeated ones marked', async () => {
    const machine = new FakeMachine();
    const root = path.dirname(machine.roots.proc);
    machine.write('proc/self/mountinfo', [
        `22 1 8:2 / ${root} rw - ext4 /dev/sda2 rw`, `23 22 8:2 /etc ${root}/etc ro - ext4 /dev/sda2 rw`,
        '24 22 0:5 / /proc rw - proc proc rw', '25 22 9:9 / /not/there rw - ext4 /dev/gone rw'
    ].join('\n'));
    const reader = new LinuxReader(machine.roots);
    await reader.mounts();
    machine.counters(1);
    const mounts = await reader.mounts();
    assert.deepEqual(mounts.map(aMount => [aMount.secondary, aMount.readOnly, aMount.total !== null]),
        [[false, false, true], [true, true, true], [true, false, false], [false, false, false]]);
    assert.ok((mounts[0].read ?? 0) > 0);
    assert.equal(mounts[3].read, null);
    assert.ok(mounts[0].inodes === null || (mounts[0].inodesUsed ?? 0) > 0);
    assert.equal(new Set(mounts.map(aMount => aMount.key)).size, 4);
});

test('connections of this machine, with their process', { skip: process.platform !== 'linux' }, async () => {
    const server = net.createServer();
    await new Promise<void>(aResolve => server.listen(0, '127.0.0.1', aResolve));
    const { port } = server.address() as net.AddressInfo;
    const client = net.connect(port, '127.0.0.1');
    await new Promise(aResolve => client.on('connect', aResolve));
    const connections = await new LinuxReader().connections();
    client.destroy();
    server.close();
    const mine = connections.filter(aConnection => aConnection.localPort === port || aConnection.remotePort === port);
    assert.deepEqual(mine.map(aConnection => aConnection.state).sort(), ['connected', 'connected', 'listening']);
    assert.ok(mine.every(aConnection => aConnection.pid === process.pid && aConnection.user !== ''), JSON.stringify(mine));
    assert.equal(new Set(connections.map(aConnection => aConnection.key)).size, connections.length);
});

test('this machine', { skip: process.platform !== 'linux' }, async () => {
    const reader = new LinuxReader();
    const [info, metrics, processes] = await Promise.all([reader.info(), reader.metrics(DISKS), reader.processes(false)]);
    assert.ok(info.hostname !== '' && info.cores > 0);
    assert.ok(metrics.cpu && metrics.cpu.usage >= 0 && metrics.cpu.usage <= 100);
    assert.ok(metrics.memory);
    const { used, cache, free, total } = metrics.memory;
    assert.ok(Math.abs(used + cache + free - total) < 1);
    const self = processes.find(aProcess => aProcess.info.pid === process.pid);
    assert.ok(self && self.info.command !== '' && self.info.user !== '');
    // Same size as Node reads itself, within a margin: it changes meanwhile
    assert.ok(Math.abs(self.usage.rss / process.memoryUsage.rss() - 1) < 0.3);
});
