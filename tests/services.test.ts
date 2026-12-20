import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { formatAge } from '../src/core/format';
import { Service, ServiceState } from '../src/core/model';
import { ServiceOptions, listServices, serviceActions } from '../src/core/serviceList';
import { ServiceReader, parseProperties, parseUnitFiles, parseUnits, stateOf } from '../src/linux/services';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hmon-services-'));
after(() => fs.rmSync(folder, { recursive: true, force: true }));

const UNITS = `ssh.service               loaded    active       running      OpenBSD Secure Shell server
● backup@home.service     loaded    failed       failed       Nightly backup
gone.service              not-found inactive     dead         gone.service
mounts.service            loaded    active       exited       Mount all
slow.service              loaded    activating   auto-restart Slow
old.service               loaded    inactive     dead
`;

test('units, with the bullet of some versions and without a description', () => {
    const units = parseUnits(UNITS);
    assert.deepEqual(units.map(aUnit => aUnit.unit),
        ['ssh.service', 'backup@home.service', 'gone.service', 'mounts.service', 'slow.service', 'old.service']);
    assert.deepEqual(units[1], { unit: 'backup@home.service', load: 'loaded', active: 'failed', sub: 'failed', description: 'Nightly backup' });
    assert.equal(units[5].description, '');
    assert.deepEqual(units.map(aUnit => stateOf(aUnit.active, aUnit.sub)), ['running', 'failed', 'stopped', 'finished', 'starting', 'stopped']);
});

test('unit files and properties', () => {
    assert.deepEqual([...parseUnitFiles('a.service enabled enabled\nb@.service disabled -\n\n')], [['a.service', 'enabled'], ['b@.service', 'disabled']]);
    const properties = parseProperties('MainPID=12\nId=a.service\nExecStart={ path=/bin/a ; x=y }\n\nId=b.service\nResult=\n');
    assert.equal(properties.get('a.service')?.get('ExecStart'), '{ path=/bin/a ; x=y }');
    assert.equal(properties.get('b.service')?.get('Result'), '');
});

test('the services of a machine, asking systemd as little as possible', async () => {
    const cgroup = path.join(folder, 'cgroup', 'system.slice', 'ssh.service');
    fs.mkdirSync(cgroup, { recursive: true });
    const usage = (aMicroseconds: number): void => fs.writeFileSync(path.join(cgroup, 'cpu.stat'), `usage_usec ${aMicroseconds}\nuser_usec 1\n`);
    usage(1_000_000);
    fs.writeFileSync(path.join(cgroup, 'memory.current'), '5000\n');
    fs.writeFileSync(path.join(cgroup, 'memory.stat'), 'anon 1\ninactive_file 1000\n');
    const asked: string[] = [];
    let units = UNITS;
    const monotonic = Number(process.hrtime.bigint() / 1000n);
    const run = async (aArguments: string[]): Promise<string | null> => {
        if (aArguments[0] === '--user') {
            return null;
        }
        asked.push(aArguments[0]);
        switch (aArguments[0]) {
            case 'list-units':
                return units;
            case 'list-unit-files':
                return 'ssh.service enabled\nbackup@.service disabled\nspare.service disabled\nmodel@.service static\n';
            default:
                assert.ok(!aArguments.includes('old.service'));
                return `Id=ssh.service\nMainPID=261\nControlGroup=/system.slice/ssh.service\nNRestarts=2\nActiveEnterTimestampMonotonic=${monotonic - 60_000_000}\nResult=success\n\n`
                    + 'Id=backup@home.service\nMainPID=0\nControlGroup=\nResult=exit-code\nExecMainStatus=217\n';
        }
    };
    const reader = new ServiceReader(folder, run, path.join(folder, 'cgroup'));
    await reader.read();
    usage(1_050_000);
    const services = new Map((await reader.read() ?? []).map(aService => [aService.unit, aService]));
    const ssh = services.get('ssh.service');
    assert.ok(ssh && ssh.cpu !== null && ssh.cpu > 0);
    assert.deepEqual([ssh.key, ssh.state, ssh.pid, ssh.memory, ssh.restarts, ssh.enabled], ['system ssh.service', 'running', 261, 4000, 2, 'enabled']);
    assert.ok(Math.abs(Date.now() / 1000 - (ssh.since ?? 0) - 60) < 5);
    assert.deepEqual([services.get('backup@home.service')?.result, services.get('backup@home.service')?.enabled], ['exit code 217', 'disabled']);
    // Installed and not loaded: shown; a model or a mere name: not
    assert.equal(services.get('spare.service')?.state, 'stopped');
    assert.ok(!services.has('model@.service') && !services.has('gone.service'));
    // Two readings in a row: the second asked nothing
    assert.deepEqual([...asked].sort(), ['list-unit-files', 'list-units', 'show']);

    units = units.replace('active       running ', 'failed       failed  ');
    reader.forget();
    const changed = (await reader.read() ?? []).find(aService => aService.unit === 'ssh.service');
    assert.equal(changed?.state, 'failed');
});

test('no systemd, no list', async () => {
    assert.equal(await new ServiceReader(path.join(folder, 'not-there')).read(), null);
});

function service(aName: string, aState: ServiceState, aMore: Partial<Service> = {}): Service {
    return {
        key: `system ${aName}`, unit: `${aName}.service`, scope: 'system', description: `The ${aName}`, state: aState, result: '', enabled: 'enabled',
        pid: null, cpu: null, memory: null, restarts: null, since: null, ...aMore
    };
}

test('list of services: what failed first, the stopped ones on demand', () => {
    const services = [service('web', 'running', { cpu: 3, pid: 7 }), service('old', 'stopped'), service('base', 'running', { cpu: 30 }), service('job', 'failed')];
    const names = (aOptions: Partial<ServiceOptions>): string => listServices(services,
        { sort: 'state', descending: false, filter: '', show: 'all', stopped: false, ...aOptions }).map(aService => aService.unit.split('.')[0]).join(' ');
    assert.equal(names({}), 'job base web');
    assert.equal(names({ stopped: true }), 'job base web old');
    assert.equal(names({ show: 'failed', stopped: true }), 'job');
    assert.equal(names({ sort: 'cpu', descending: true }), 'base web job');
    assert.equal(names({ filter: 'pid:7' }), 'web');
    assert.equal(names({ filter: 'the running' }), 'base web');
});

test('what can be asked of a service', () => {
    const actions = (aState: ServiceState, aEnabled = 'enabled'): string =>
        Object.entries(serviceActions(service('x', aState, { enabled: aEnabled }))).filter(aEntry => aEntry[1]).map(aEntry => aEntry[0]).join(' ');
    assert.equal(actions('running'), 'stop restart');
    assert.equal(actions('finished'), 'stop restart');
    assert.equal(actions('stopped'), 'start');
    assert.equal(actions('failed'), 'start');
    assert.equal(actions('stopped', 'masked'), '');
    assert.equal(actions('stopping'), '');
});

test('ages', () => {
    assert.deepEqual([5, 125, 3700, 90_000, -3].map(formatAge), ['5 s', '2 min', '1 h 1 min', '1 d 1 h', '0 s']);
});

test('the services of this machine', { skip: !fs.existsSync('/run/systemd/system') }, async () => {
    const services = await new ServiceReader().read();
    assert.ok(services && services.length > 3);
    assert.ok(services.some(aService => aService.state === 'running' && aService.pid !== null && aService.memory !== null), JSON.stringify(services.slice(0, 3)));
    assert.equal(new Set(services.map(aService => aService.key)).size, services.length);
});
