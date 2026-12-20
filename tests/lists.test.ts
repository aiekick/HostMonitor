import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectionOptions, isExposed, listConnections } from '../src/core/connectionList';
import { ListSender, applyUpdate } from '../src/core/listUpdate';
import { Connection, ConnectionState, Mount } from '../src/core/model';
import { MountOptions, listMounts } from '../src/core/mountList';
import { matchesWords, sortRows } from '../src/core/sorting';
import { toViewState } from '../src/shared/messages';

function connection(aPort: number, aState: ConnectionState, aPid: number | null, aLocal = '0.0.0.0', aRemote = ''): Connection {
    return {
        key: `${aPort} ${aState} ${aRemote}`, protocol: 'TCP', localAddress: aLocal, localPort: aPort, remoteAddress: aRemote,
        remotePort: aRemote === '' ? 0 : 50_000, state: aState, user: 'me', pid: aPid
    };
}

const CONNECTIONS = [
    connection(443, 'connected', 7, '10.0.0.1', '10.0.0.20'), connection(443, 'connected', 7, '10.0.0.1', '10.0.0.3'),
    connection(5432, 'listening', null, '127.0.0.1'), connection(443, 'listening', 7), connection(80, 'listening', 7, '::'),
    connection(443, 'closing', null, '10.0.0.1', '10.0.0.9')
];
const SHOWN: ConnectionOptions = { sort: 'state', descending: false, filter: '', show: 'all', closing: false };

function ports(aOptions: Partial<ConnectionOptions>): string[] {
    return listConnections(CONNECTIONS, { ...SHOWN, ...aOptions }, aPid => `proc${aPid}`)
        .map(aRow => `${aRow.connection.localPort}${aRow.connection.remoteAddress && ` ${aRow.connection.remoteAddress}`}`);
}

test('connections: listening first, by port; those being closed on demand', () => {
    assert.deepEqual(ports({}), ['80', '443', '5432', '443 10.0.0.3', '443 10.0.0.20']);
    assert.equal(ports({ closing: true }).length, 6);
    assert.deepEqual(ports({ show: 'listening' }), ['80', '443', '5432']);
    assert.deepEqual(ports({ show: 'connected', closing: true }), ['443 10.0.0.3', '443 10.0.0.20']);
    // Addresses by their numbers, not letter by letter; those without one stay last
    assert.deepEqual(ports({ sort: 'remote' }).slice(0, 2), ['443 10.0.0.3', '443 10.0.0.20']);
    assert.deepEqual(ports({ sort: 'remote', descending: true }).slice(0, 3), ['443 10.0.0.20', '443 10.0.0.3', '80']);
    assert.equal(ports({ sort: 'process' }).pop(), '5432');
});

test('connections: filter by process, port, address and pid', () => {
    assert.deepEqual(ports({ filter: ':5432' }), ['5432']);
    assert.equal(ports({ filter: 'proc7' }).length, 4);
    assert.deepEqual(ports({ filter: 'pid:7 listening' }), ['80', '443']);
    assert.deepEqual(ports({ filter: 'pid:5432' }), []);
    assert.ok(matchesWords('  ', 'anything', null));
});

test('ports open to the other machines', () => {
    assert.deepEqual(['0.0.0.0', '::', '192.168.1.2', '127.0.0.1', '127.0.1.1', '::1'].map(aAddress => isExposed(connection(1, 'listening', null, aAddress))),
        [true, true, true, false, false, false]);
    assert.ok(!isExposed(CONNECTIONS[0]));
});

function mount(aPath: string, aUsed: number | null, aSecondary = false): Mount {
    return {
        key: aPath, path: aPath, source: '/dev/x', fsType: aUsed === null ? 'proc' : 'ext4', options: 'rw', readOnly: false, secondary: aSecondary,
        total: aUsed === null ? null : 100, used: aUsed, available: aUsed === null ? null : 100 - aUsed, inodes: null, inodesUsed: null,
        read: null, write: null
    };
}

test('mounts: the main ones, then all; without a size, last', () => {
    const mounts = [mount('/proc', null, true), mount('/home', 80), mount('/', 20), mount('/srv', 20, true)];
    const paths = (aOptions: Partial<MountOptions>): string[] =>
        listMounts(mounts, { sort: 'path', descending: false, filter: '', all: false, ...aOptions }).map(aMount => aMount.path);
    assert.deepEqual(paths({}), ['/', '/home']);
    assert.deepEqual(paths({ all: true, sort: 'percent', descending: true }), ['/home', '/', '/srv', '/proc']);
    assert.deepEqual(paths({ all: true, sort: 'percent' }), ['/', '/srv', '/home', '/proc']);
    assert.deepEqual(paths({ all: true, filter: 'proc' }), ['/proc']);
});

test('sort: equal rows keep their order in both directions', () => {
    const rows = ['b', 'a', 'c'];
    assert.deepEqual(sortRows([...rows], () => 1, false, aRow => aRow), ['a', 'b', 'c']);
    assert.deepEqual(sortRows([...rows], () => 1, true, aRow => aRow), ['a', 'b', 'c']);
});

test('only what changes in a list is sent', () => {
    const sender = new ListSender<{ key: string; value: number }>();
    const page = new Map<string, { key: string; value: number }>([['old', { key: 'old', value: 0 }]]);
    const send = (...aValues: [string, number][]): number => {
        const update = sender.update(aValues.map(([aKey, aValue]) => ({ key: aKey, value: aValue })));
        applyUpdate(page, update);
        return update.changed.length;
    };
    assert.equal(send(['a', 1], ['b', 1]), 2);
    assert.deepEqual([...page.keys()], ['a', 'b']);
    assert.equal(send(['a', 1], ['b', 2], ['c', 3]), 2);
    assert.equal(send(['c', 3]), 0);
    assert.deepEqual([...page.values()], [{ key: 'c', value: 3 }]);
    sender.reset();
    assert.equal(send(['c', 3]), 1);
});

test('kept view of the tabs', () => {
    const view = toViewState({ tab: 'connections', connections: { sort: 'user', columns: ['pid'], show: 'listening', closing: 1 }, disks: { sort: 'gone' } });
    assert.equal(view.tab, 'connections');
    // Sorted by a hidden column: back to the standard order
    assert.deepEqual(view.connections, { sort: 'state', descending: false, columns: ['pid'], show: 'listening', closing: false });
    assert.equal(view.disks.sort, 'path');
    assert.ok(!view.disks.columns.includes('options'));
});
