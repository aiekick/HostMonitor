import * as vscode from 'vscode';
import { formatBytes, formatPercent, formatRate, formatTemperature, formatUptime } from '../core/format';
import { percentOf } from '../core/history';
import { MetricsSample } from '../core/model';
import { Monitor } from './monitor';
import { StatusItemKey, statusAlignment, statusItems } from './settings';

/** Keeps the width while the digits change, so the rest of the status bar does not move. */
function pad(aText: string, aWidth: number): string {
    return aText.padStart(aWidth, '\u2007');
}

const ITEM_TEXT: Record<StatusItemKey, (aMetrics: MetricsSample) => string | null> = {
    cpu: aMetrics => aMetrics.cpu && `$(pulse) ${pad(formatPercent(aMetrics.cpu.usage), 4)}`,
    memory: aMetrics => aMetrics.memory && `$(server) ${pad(formatPercent(percentOf(aMetrics.memory.used, aMetrics.memory.total)), 4)}`,
    temperature: aMetrics => aMetrics.cpu?.temperature != null ? `$(flame) ${formatTemperature(aMetrics.cpu.temperature)}` : null,
    load: aMetrics => aMetrics.cpu && `$(dashboard) ${aMetrics.cpu.load[0].toFixed(2)}`,
    network: aMetrics => aMetrics.network
        && `$(arrow-down) ${pad(formatRate(aMetrics.network.rx), 9)} $(arrow-up) ${pad(formatRate(aMetrics.network.tx), 9)}`,
    disk: aMetrics => aMetrics.disk && `$(database) ${pad(formatRate(aMetrics.disk.read + aMetrics.disk.write), 9)}`
};

export class StatusBar implements vscode.Disposable {
    private item: vscode.StatusBarItem | null = null;
    private last: MetricsSample | null = null;
    private hostname = '';
    private readonly subscription: vscode.Disposable;

    public constructor(monitor: Monitor) {
        this.subscription = monitor.onDidSample(aSample => {
            this.last = aSample.metrics;
            this.update();
        });
        void monitor.info().then(aInfo => {
            this.hostname = aInfo.hostname;
            this.update();
        });
    }

    public dispose(): void {
        this.subscription.dispose();
        this.item?.dispose();
    }

    /** The side of an item is fixed at its creation: a change of settings makes a new one. */
    public recreate(): void {
        this.item?.dispose();
        this.item = null;
        this.update();
    }

    private update(): void {
        const metrics = this.last;
        const texts = metrics ? statusItems().map(aKey => ITEM_TEXT[aKey](metrics)).filter(aText => aText !== null) : [];
        if (!metrics || texts.length === 0) {
            this.item?.hide();
            return;
        }
        if (!this.item) {
            this.item = vscode.window.createStatusBarItem('hmon', statusAlignment(), 0);
            this.item.name = 'Host Monitor';
            this.item.command = 'hmon.open';
        }
        this.item.text = texts.join('  ');
        this.item.tooltip = this.tooltip(metrics);
        this.item.show();
    }

    private tooltip(aMetrics: MetricsSample): vscode.MarkdownString {
        const rows: string[] = [];
        const { cpu, memory, network, disk, uptime } = aMetrics;
        if (cpu) {
            const temperature = cpu.temperature === null ? '' : `, ${formatTemperature(cpu.temperature)}`;
            rows.push(`| CPU | ${formatPercent(cpu.usage)}${temperature} |`);
            rows.push(`| Load | ${cpu.load.map(aLoad => aLoad.toFixed(2)).join(', ')} |`);
        }
        if (memory) {
            rows.push(`| Memory | ${formatBytes(memory.used)} of ${formatBytes(memory.total)} |`);
        }
        if (network) {
            rows.push(`| Network | ↓ ${formatRate(network.rx)}, ↑ ${formatRate(network.tx)} |`);
        }
        if (disk) {
            rows.push(`| Disks | read ${formatRate(disk.read)}, write ${formatRate(disk.write)} |`);
        }
        if (uptime !== null) {
            rows.push(`| Up | ${formatUptime(uptime)} |`);
        }
        const text = new vscode.MarkdownString();
        text.appendMarkdown('**');
        text.appendText(this.hostname || 'Host Monitor');
        text.appendMarkdown(`**\n\n| | |\n|---|---|\n${rows.join('\n')}`);
        return text;
    }
}
