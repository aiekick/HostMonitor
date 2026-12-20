import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    cpuShares, describeCommand, mainMounts, parseAddress, parseAuxv, parseCpuInfo, parseCpuTimes, parseDiskStats, parseEffectiveUid, parseMemInfo,
    parseMountInfo, parseNetDev, parseOsName, parsePasswd, parseProcessStat, parseSockets
} from '../src/linux/parse';

test('cpu times: guest time is not counted twice, the numbers of the cores are kept', () => {
    const times = parseCpuTimes('cpu  100 10 50 800 40 5 5 20 30 3\ncpu2 1 2 3 4 5 6 7 8 0 0\ncpu6 1 1 1 1 1 1 1 1\nintr 5 4\n');
    assert.deepEqual(times.map(aTimes => aTimes.id), [-1, 2, 6]);
    assert.deepEqual(times[0], { id: -1, user: 110, system: 60, idle: 800, iowait: 40, steal: 20, total: 1030 });
});

test('cpu shares between two readings', () => {
    const [before] = parseCpuTimes('cpu 0 0 0 0 0 0 0 0');
    const [after] = parseCpuTimes('cpu 30 0 20 40 10 0 0 0');
    assert.deepEqual(cpuShares(before, after), { usage: 50, user: 30, system: 20, iowait: 10, steal: 0 });
    assert.equal(cpuShares(after, after).usage, 0);
    // iowait going back must not give a negative share
    const [back] = parseCpuTimes('cpu 40 0 20 50 5 0 0 0');
    assert.equal(cpuShares(after, back).iowait, 0);
});

test('meminfo gives bytes', () => {
    const values = parseMemInfo('MemTotal:       16 kB\nActive(anon):    2 kB\nHugePages_Total:       3\n');
    assert.equal(values.get('MemTotal'), 16384);
    assert.equal(values.get('Active(anon)'), 2048);
    assert.equal(values.get('HugePages_Total'), 3);
});

test('interfaces: headers skipped, name touching the number, alias', () => {
    const counters = parseNetDev([
        'Inter-|   Receive                            |  Transmit',
        ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets',
        '    lo: 10 1 0 0 0 0 0 0 20 1 0 0 0 0 0 0',
        '  eth0:123 1 0 0 0 0 0 0 456 1 0 0 0 0 0 0',
        'eth0:1: 7 1 0 0 0 0 0 0 8 1 0 0 0 0 0 0'
    ].join('\n'));
    assert.deepEqual([...counters], [
        ['lo', { received: 10, sent: 20 }], ['eth0', { received: 123, sent: 456 }], ['eth0:1', { received: 7, sent: 8 }]
    ]);
});

test('disk counters are 512 byte sectors', () => {
    assert.deepEqual(parseDiskStats('   8       1 sda1 5 0 10 1 6 0 20 1 0 1 1\n\n'),
        [{ id: '8:1', name: 'sda1', read: 5120, written: 10240 }]);
});

const MOUNTS = [
    '22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw',
    '23 22 0:5 / /proc rw - proc proc rw',
    '24 22 0:30 / /run rw - tmpfs tmpfs rw',
    '25 22 8:2 /srv /srv rw - ext4 /dev/sda2 rw',
    '26 22 8:17 / /mnt/my\\040disk rw shared:3 master:1 - xfs /dev/sdb1 rw',
    '27 22 0:40 / /mnt/nas rw - nfs4 nas:/share rw',
    '28 22 8:3 /x /etc/hosts rw - ext4 /dev/sda3 rw'
].join('\n');

test('mounts: one per file system, virtual and network ones on demand', () => {
    const paths = (aVirtual: boolean, aNetwork: boolean): string[] => mainMounts(parseMountInfo(MOUNTS), aVirtual, aNetwork).map(aMount => aMount.path);
    assert.deepEqual(paths(false, false), ['/', '/mnt/my disk']);
    assert.deepEqual(paths(false, true), ['/', '/mnt/my disk', '/mnt/nas']);
    assert.deepEqual(paths(true, false), ['/', '/mnt/my disk', '/proc', '/run']);
});

function statLine(aComm: string, aFlags = 0): string {
    return `42 (${aComm}) S 7 1 1 0 -1 ${aFlags} 0 0 0 0 150 50 0 0 20 0 9 0 98765 1000000 256 18446744073709551615 1 1`;
}

test('process stat: spaces and parentheses in the name', () => {
    assert.deepEqual(parseProcessStat(statLine('a) b (c')), {
        pid: 42, comm: 'a) b (c', state: 'S', ppid: 7, kernel: false, ticks: 200, threads: 9, start: 98765, rssPages: 256, processor: -1
    });
    assert.equal(parseProcessStat(statLine('kworker', 0x00200040))?.kernel, true);
    assert.equal(parseProcessStat(''), null);
    assert.equal(parseProcessStat('42 (cut'), null);
});

test('process name and command line', () => {
    assert.deepEqual(describeCommand('cron', '/usr/sbin/cron\0-f\0'), { name: 'cron', command: '/usr/sbin/cron -f' });
    // Cut by the kernel at 15 bytes
    assert.equal(describeCommand('systemd-journal', '/usr/lib/systemd/systemd-journald\0').name, 'systemd-journald');
    // Title written by the program
    assert.equal(describeCommand('node /srv/websi', 'node /srv/website/server.ts\0\0\0\0').name, 'node');
    assert.equal(describeCommand('MainThread', '/opt/node\0a.js\0').name, 'node');
    assert.deepEqual(describeCommand('nginx', 'nginx: master process /usr/sbin/nginx\0'),
        { name: 'nginx', command: 'nginx: master process /usr/sbin/nginx' });
    // Zombie or kernel thread
    assert.deepEqual(describeCommand('kthreadd', ''), { name: 'kthreadd', command: '' });
});

test('users and system files', () => {
    assert.equal(parseEffectiveUid('Name:\tsudo\nUid:\t1000\t0\t0\t0\n'), 0);
    assert.equal(parseEffectiveUid('Name:\tx\n'), null);
    const users = parsePasswd('root:x:0:0:root:/root:/bin/sh\ntoor:x:0:0::/:/bin/sh\n# note\nme:x:1000:1000::/home/me:/bin/sh');
    assert.deepEqual([...users], [[0, 'root'], [1000, 'me']]);
    assert.equal(parseOsName('NAME=x\nPRETTY_NAME="Debian GNU/Linux 13 (trixie)"\n'), 'Debian GNU/Linux 13 (trixie)');
    assert.equal(parseOsName('NAME=x\n'), null);
});

test('cpuinfo of a PC and of an ARM board', () => {
    const pc = parseCpuInfo('processor\t: 0\nmodel name\t: Xeon\ncpu MHz\t\t: 3658.980\ncore id\t\t: 2\n\nprocessor\t: 1\ncpu MHz\t\t: 800.5\ncore id\t\t: 3\n\n');
    assert.deepEqual(pc, { model: 'Xeon', cores: [{ core: 2, mhz: 3658.98 }, { core: 3, mhz: 800.5 }] });
    const arm = parseCpuInfo('processor\t: 0\nBogoMIPS\t: 108.00\n\nHardware\t: BCM2835\nModel\t\t: Raspberry Pi 4\n');
    assert.equal(arm.cores.length, 1);
    assert.deepEqual(arm.cores[0], { core: null, mhz: null });
    assert.equal(arm.model, 'BCM2835');
});

test('auxv in 64 and 32 bit words', () => {
    const wide = new BigUint64Array([6n, 16384n, 17n, 250n, 0n, 0n]);
    assert.deepEqual(parseAuxv(new Uint8Array(wide.buffer), 8), { pageSize: 16384, ticksPerSecond: 250 });
    const narrow = new Uint32Array([17, 100, 6, 4096, 0, 0]);
    assert.deepEqual(parseAuxv(new Uint8Array(narrow.buffer), 4), { pageSize: 4096, ticksPerSecond: 100 });
    assert.deepEqual(parseAuxv(new Uint8Array(3), 8), { pageSize: 4096, ticksPerSecond: 100 });
});

test('mount options: those of the mount and of the file system, read-only from either', () => {
    const [plain, frozen] = parseMountInfo([
        '22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw,errors=remount-ro',
        '23 1 8:3 / /mnt/usb rw,nosuid - vfat /dev/sdb1 ro,utf8'
    ].join('\n'));
    assert.deepEqual([plain.options, plain.readOnly], ['rw,relatime,errors=remount-ro', false]);
    assert.deepEqual([frozen.options, frozen.readOnly], ['nosuid,ro,utf8', true]);
});

test('addresses of sockets', () => {
    const little = (aHex: string): string => parseAddress(aHex, true);
    assert.equal(little('0100007F'), '127.0.0.1');
    assert.equal(parseAddress('7F000001', false), '127.0.0.1');
    assert.equal(little('00000000000000000000000000000000'), '::');
    assert.equal(little('00000000000000000000000001000000'), '::1');
    assert.equal(little('B80D0120000000000000000001000000'), '2001:db8::1');
    // Two runs of zeros: only the longest is shortened
    assert.equal(little('B80D0120000000000100000000000000'), '2001:db8::1:0:0');
    assert.equal(little('B80D0120000000000000000000000000'), '2001:db8::');
    assert.equal(little('000080FE00000000FF5D8B02B2A1C3FE'), 'fe80::28b:5dff:fec3:a1b2');
    // IPv4 through an IPv6 socket
    assert.equal(little('0000000000000000FFFF00000A01A8C0'), '192.168.1.10');
});

test('sockets of the kernel', () => {
    const text = [
        '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
        '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0',
        '   1: 0A01A8C0:01BB 0B01A8C0:C350 01 00000000:00000000 00:00000000 00000000     0        0 777 1 0 20 4 30 10 -1',
        '   2: 0A01A8C0:01BB 0B01A8C0:C351 06 00000000:00000000 03:00000000 00000000     0        0 0 3 0',
        ''
    ].join('\n');
    const sockets = parseSockets(text, false, true);
    assert.deepEqual(sockets[0], {
        localAddress: '127.0.0.1', localPort: 8080, remoteAddress: '', remotePort: 0, state: 'listening', uid: 1000, inode: 12345
    });
    assert.deepEqual(sockets.map(aSocket => aSocket.state), ['listening', 'connected', 'closing']);
    assert.deepEqual([sockets[1].remoteAddress, sockets[1].remotePort], ['192.168.1.11', 50000]);
    assert.equal(parseSockets(text.replace(' 0A ', ' 07 '), true, true)[0].state, 'listening');
});
