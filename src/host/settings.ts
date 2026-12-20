import * as vscode from 'vscode';
import { DiskOptions } from '../core/model';
import { PageSettings } from '../shared/messages';

export const STATUS_ITEMS = ['cpu', 'memory', 'temperature', 'load', 'network', 'disk'] as const;
export type StatusItemKey = typeof STATUS_ITEMS[number];

function configuration(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('hmon');
}

/** settings.json is typed by hand: a wrong value falls back to the default. */
function numberSetting(aKey: string, aDefault: number, aMinimum: number, aMaximum: number): number {
    const value = configuration().get<unknown>(aKey);
    return typeof value === 'number' && Number.isFinite(value) ? Math.min(aMaximum, Math.max(aMinimum, value)) : aDefault;
}

export function pageSettings(): PageSettings {
    return {
        refreshInterval: numberSetting('refreshInterval', 1, 0.5, 60),
        chartDuration: numberSetting('chartDuration', 120, 30, 86_400),
        animations: configuration().get<unknown>('animations') !== false,
        cpuMode: configuration().get<unknown>('processes.cpuMode') === 'machine' ? 'machine' : 'core',
        historyHours: historyHours()
    };
}

function historyHours(): number {
    return numberSetting('history.hours', 1, 0, 24);
}

/** How long the past is kept, 0 for not at all. */
export function historyMs(): number {
    return historyHours() * 3_600_000;
}

export function diskOptions(): DiskOptions {
    return {
        showVirtual: configuration().get<unknown>('disks.showVirtual') === true,
        showNetwork: configuration().get<unknown>('disks.showNetwork') === true
    };
}

export function statusItems(): StatusItemKey[] {
    const value = configuration().get<unknown>('statusBar.items');
    return Array.isArray(value) ? STATUS_ITEMS.filter(aKey => value.includes(aKey)).sort((aLeft, aRight) => value.indexOf(aLeft) - value.indexOf(aRight)) : [];
}

export function statusAlignment(): vscode.StatusBarAlignment {
    return configuration().get<unknown>('statusBar.alignment') === 'left' ? vscode.StatusBarAlignment.Left : vscode.StatusBarAlignment.Right;
}

const PAGE_KEYS = { refreshInterval: 'refreshInterval', chartDuration: 'chartDuration', cpuMode: 'processes.cpuMode', historyHours: 'history.hours' } as const;

/** A choice made in the page. Written where the setting is already set, else in the user settings. */
export async function setPageSetting(aKey: keyof typeof PAGE_KEYS, aValue: number | string): Promise<void> {
    const name = PAGE_KEYS[aKey];
    if (!name) {
        return;
    }
    const inspected = configuration().inspect(name);
    const target = inspected?.workspaceFolderValue !== undefined || inspected?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    await configuration().update(name, aValue, target);
}
