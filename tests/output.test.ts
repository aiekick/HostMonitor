import * as assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { FileFollower, FollowEvents } from '../src/linux/follow';
import { OutputFinder, describeTarget, parseFdInfo, pickEnvironment, pm2LogPaths } from '../src/linux/output';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hmon-output-'));
const children: ChildProcess[] = [];
after(() => {
    children.forEach(aChild => aChild.kill('SIGKILL'));
    fs.rmSync(folder, { recursive: true, force: true });
});
const linux = { skip: process.platform !== 'linux' };
const wait = (aMs: number): Promise<void> => new Promise(aResolve => setTimeout(aResolve, aMs));

async function until(aCondition: () => boolean): Promise<void> {
    for (let tries = 0; tries < 60 && !aCondition(); tries++) {
        await wait(50);
    }
    assert.ok(aCondition(), aCondition.toString());
}

test('only the named variables are kept', () => {
    const picked = pickEnvironment('SECRET=x\0pm_out_log_path=/a=b\0EMPTY=\0\0junk\0', ['pm_out_log_path', 'EMPTY']);
    assert.deepEqual([...picked], [['pm_out_log_path', '/a=b'], ['EMPTY', '']]);
});

test('pm2 log files, in fork and cluster modes', () => {
    assert.deepEqual(pm2LogPaths(new Map([['pm_out_log_path', '/l/out.log'], ['pm_err_log_path', '/l/err.log']])),
        { stdout: '/l/out.log', stderr: '/l/err.log' });
    assert.deepEqual(pm2LogPaths(new Map([['pm2_env', '{"pm_out_log_path":"/l/o","pm_err_log_path":"/dev/null"}']])),
        { stdout: '/l/o', stderr: null });
    const nothing = { stdout: null, stderr: null };
    for (const value of ['not json', 'null', '{"pm_out_log_path":5}', '{"pm_out_log_path":"relative"}']) {
        assert.deepEqual(pm2LogPaths(new Map([['pm2_env', value]])), nothing);
    }
});

test('access mode and terminal of a descriptor', () => {
    assert.deepEqual(parseFdInfo('pos:\t0\nflags:\t02000000\n'), { reads: true, terminal: null });
    assert.deepEqual(parseFdInfo('pos:\t0\nflags:\t02000001\n'), { reads: false, terminal: null });
    assert.deepEqual(parseFdInfo('flags:\t02100002\ntty-index:\t10\n'), { reads: true, terminal: 10 });
    assert.deepEqual(parseFdInfo(''), { reads: false, terminal: null });
});

test('where real processes write', linux, async () => {
    const finder = new OutputFinder();
    const log = path.join(folder, 'out.log');
    const descriptor = fs.openSync(log, 'a');
    const toFile = spawn('sleep', ['30'], { stdio: ['ignore', descriptor, 'ignore'] });
    fs.closeSync(descriptor);
    const toNode = spawn('sleep', ['30'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const shell = spawn('sh', ['-c', 'sleep 30 | cat; true'], { stdio: 'ignore' });
    children.push(toFile, toNode, shell);
    await wait(200);

    const file = await finder.find(toFile.pid as number);
    assert.deepEqual(file, { stdout: { kind: 'file', path: log }, stderr: { kind: 'discarded' } });
    // Deleted: still there for the process, reached through it
    fs.rmSync(log);
    const deleted = (await finder.find(toFile.pid as number)).stdout;
    assert.deepEqual(deleted, { kind: 'file', path: `/proc/${toFile.pid}/fd/1` });

    // Node makes its pipes with sockets
    const socket = (await finder.find(toNode.pid as number)).stdout;
    assert.ok(socket.kind === 'socket' && socket.parent?.pid === process.pid);

    const readChildren = fs.readFileSync(`/proc/${shell.pid}/task/${shell.pid}/children`, 'utf8').trim().split(' ').map(Number);
    const comm = (aPid: number): string => fs.readFileSync(`/proc/${aPid}/comm`, 'utf8').trim();
    const sleeper = readChildren.find(aPid => comm(aPid) === 'sleep') as number;
    const reader = readChildren.find(aPid => comm(aPid) === 'cat') as number;
    const pipe = (await finder.find(sleeper)).stdout;
    assert.deepEqual(pipe, { kind: 'pipe', readers: [{ pid: reader, name: 'cat' }] });
    assert.match(describeTarget(pipe), new RegExp(`cat \\(${reader}\\)`));

    toNode.kill('SIGKILL');
    await until(() => !fs.existsSync(`/proc/${toNode.pid}`));
    assert.equal((await finder.find(toNode.pid as number)).stdout.kind, 'ended');
});

class Recorder implements FollowEvents {
    public text = '';
    public notices: string[] = [];
    public data(aText: string): void {
        this.text += aText;
    }
    public notice(aText: string): void {
        this.notices.push(aText);
    }
}

test('follows a file: past, growth, emptied, replaced, end', linux, async () => {
    const file = path.join(folder, 'app.log');
    fs.writeFileSync(file, 'before\n');
    const seen = new Recorder();
    const follower = new FileFollower(file, seen);
    await until(() => seen.text === 'before\n');
    // A character cut between two writes
    const euro = Buffer.from('€\n');
    fs.appendFileSync(file, euro.subarray(0, 2));
    await wait(400);
    fs.appendFileSync(file, euro.subarray(2));
    await until(() => seen.text === 'before\n€\n');

    fs.truncateSync(file);
    await until(() => seen.notices.length === 1);
    fs.appendFileSync(file, 'again\n');
    await until(() => seen.text.endsWith('again\n'));

    fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(`${file}.1`, 'last of the old\n');
    await wait(700);
    fs.writeFileSync(file, 'first of the new\n');
    await until(() => seen.text.endsWith('last of the old\nfirst of the new\n'));
    assert.equal(seen.notices.length, 2);

    fs.appendFileSync(file, 'goodbye');
    await follower.finish();
    assert.ok(seen.text.endsWith('goodbye'));
    fs.appendFileSync(file, 'too late');
    await wait(400);
    assert.ok(seen.text.endsWith('goodbye'));
});

test('a long file starts near its end, on a whole line', linux, async () => {
    const file = path.join(folder, 'long.log');
    const lines = Array.from({ length: 20_000 }, (_aValue, aIndex) => `line ${aIndex}`);
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const seen = new Recorder();
    const follower = new FileFollower(file, seen);
    await until(() => seen.text.endsWith('line 19999\n'));
    assert.match(seen.text, /^line \d+\n/);
    assert.ok(seen.text.length <= 64 * 1024);
    // A flood: the end is shown, and the hole is said
    fs.appendFileSync(file, `${'x'.repeat(79)}\n`.repeat(20_000) + 'end\n');
    await until(() => seen.text.endsWith('end\n'));
    assert.match(seen.notices[0], /skipped/);
    follower.dispose();
});
