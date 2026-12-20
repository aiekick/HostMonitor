import { readlinkSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Connection } from '../core/model';
import { listDirectory, listDirectoryNow, readText, yieldToOthers } from './files';
import { SocketEntry, parseSockets } from './parse';

/** A socket whose process was not found is looked for again after that: most belong to other users. */
const RETRY_MS = 10_000;
const READS_BEFORE_YIELD = 2000;

interface Owner {
    pid: number | null;
    searchedAt: number;
}

/** The sockets of the machine, and the processes that hold them. */
export class SocketReader {
    /** By inode, which names a socket as long as it is open. */
    private owners = new Map<number, Owner>();

    public constructor(private readonly procRoot: string) {}

    public async read(aUsers: ReadonlyMap<number, string>): Promise<Connection[]> {
        const littleEndian = os.endianness() === 'LE';
        const tables = await Promise.all((['tcp', 'tcp6', 'udp', 'udp6'] as const).map(async aName => {
            const text = await readText(path.join(this.procRoot, 'net', aName)) ?? '';
            const udp = aName.startsWith('udp');
            return parseSockets(text, udp, littleEndian).map(aSocket => ({ protocol: udp ? 'UDP' as const : 'TCP' as const, socket: aSocket }));
        }));
        const sockets = tables.flat();
        await this.findOwners(sockets.map(aItem => aItem.socket));
        const keys = new Map<string, number>();
        return sockets.map(({ protocol, socket }) => {
            const { localAddress, localPort, remoteAddress, remotePort, state, uid, inode } = socket;
            const base = `${protocol} ${localAddress} ${localPort} ${remoteAddress} ${remotePort}`;
            // Several processes may listen on the same port (SO_REUSEPORT)
            const count = keys.get(base) ?? 0;
            keys.set(base, count + 1);
            return {
                key: count === 0 ? base : `${base} #${count}`,
                protocol: protocol,
                localAddress: localAddress,
                localPort: localPort,
                remoteAddress: remoteAddress,
                remotePort: remotePort,
                state: state,
                // A closed connection belongs to nobody; the kernel writes 0, which would read root
                user: inode === 0 ? '' : aUsers.get(uid) ?? String(uid),
                pid: this.owners.get(inode)?.pid ?? null
            };
        });
    }

    /** Going through the files of every process is long: only for the sockets not seen yet. */
    private async findOwners(aSockets: readonly SocketEntry[]): Promise<void> {
        const now = performance.now();
        const owners = new Map<number, Owner>();
        const wanted = new Set<number>();
        for (const { inode } of aSockets) {
            if (inode === 0) {
                continue;
            }
            const known = this.owners.get(inode);
            if (known && (known.pid !== null || now - known.searchedAt < RETRY_MS)) {
                owners.set(inode, known);
            } else {
                wanted.add(inode);
                owners.set(inode, { pid: null, searchedAt: now });
            }
        }
        this.owners = owners;
        if (wanted.size === 0) {
            return;
        }
        let reads = 0;
        for (const pid of (await listDirectory(this.procRoot)).filter(aName => /^\d+$/.test(aName))) {
            const folder = `${this.procRoot}/${pid}/fd`;
            for (const descriptor of listDirectoryNow(folder)) {
                if (++reads % READS_BEFORE_YIELD === 0) {
                    await yieldToOthers();
                }
                let target: string;
                try {
                    target = readlinkSync(`${folder}/${descriptor}`);
                } catch {
                    continue;
                }
                const socket = /^socket:\[(\d+)\]$/.exec(target);
                const inode = socket ? Number(socket[1]) : 0;
                // The first process wins: a child that inherits the socket comes after its parent, most often
                if (wanted.delete(inode)) {
                    owners.set(inode, { pid: Number(pid), searchedAt: now });
                    if (wanted.size === 0) {
                        return;
                    }
                }
            }
        }
    }
}
