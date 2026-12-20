import { closeSync, openSync, readSync, readdirSync } from 'fs';
import * as fs from 'fs/promises';

/** null when the file cannot be read: a process that ended, a sensor missing, no permission. */
export async function readText(aFile: string): Promise<string | null> {
    try {
        return await fs.readFile(aFile, 'utf8');
    } catch {
        return null;
    }
}

const buffer = Buffer.allocUnsafe(16 * 1024);

/**
 * Same, at once and ten times cheaper: for the small files of /proc read at each refresh.
 * Never for a file that can block (cmdline of a stuck process) or go past the buffer.
 */
export function readSmallText(aFile: string): string | null {
    let descriptor: number;
    try {
        descriptor = openSync(aFile, 'r');
    } catch {
        return null;
    }
    try {
        return buffer.toString('utf8', 0, readSync(descriptor, buffer, 0, buffer.length, 0));
    } catch {
        return null;
    } finally {
        closeSync(descriptor);
    }
}

/** Lets the other work of the extension host go on. */
export function yieldToOthers(): Promise<void> {
    return new Promise(aResolve => setImmediate(aResolve));
}

export async function readNumber(aFile: string): Promise<number | null> {
    const text = (await readText(aFile))?.trim() ?? '';
    return /^-?\d+$/.test(text) ? Number(text) : null;
}

export async function listDirectory(aFolder: string): Promise<string[]> {
    try {
        return (await fs.readdir(aFolder)).sort();
    } catch {
        return [];
    }
}

/** Same, at once: for the folders of /proc. */
export function listDirectoryNow(aFolder: string): string[] {
    try {
        return readdirSync(aFolder);
    } catch {
        return [];
    }
}

export async function exists(aFile: string): Promise<boolean> {
    try {
        await fs.access(aFile);
        return true;
    } catch {
        return false;
    }
}

export async function realPath(aFile: string): Promise<string | null> {
    try {
        return await fs.realpath(aFile);
    } catch {
        return null;
    }
}

export function delay(aMilliseconds: number): Promise<void> {
    return new Promise(aResolve => setTimeout(aResolve, aMilliseconds));
}

/** Runs the tasks a few at a time, in order of arrival. */
export async function forEachLimited<T>(aItems: readonly T[], aLimit: number, aTask: (aItem: T) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < aItems.length) {
            await aTask(aItems[next++]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(aLimit, aItems.length) }, worker));
}
