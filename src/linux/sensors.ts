import * as path from 'path';
import { listDirectory, readNumber, readText } from './files';

interface Sensor {
    file: string;
    label: string;
}

export interface CpuTemperatures {
    package: number | null;
    /** By physical core. */
    cores: Map<number, number>;
}

/** CPU drivers of hwmon, the most precise first. */
const CPU_DRIVERS = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'cpu-thermal'];
const PACKAGE_LABEL = /^(Package id \d+|Tdie|Tctl)$/;
/** Sensors do not move: they are looked for again now and then, for a driver loaded later. */
const SCAN_INTERVAL_MS = 60_000;

export class CpuSensors {
    private sensors: Sensor[] = [];
    private scannedAt = -Infinity;

    public constructor(private readonly sysRoot: string) {}

    public async read(): Promise<CpuTemperatures> {
        if (performance.now() - this.scannedAt > SCAN_INTERVAL_MS) {
            this.scannedAt = performance.now();
            this.sensors = await this.scan();
        }
        const result: CpuTemperatures = { package: null, cores: new Map() };
        const values = await Promise.all(this.sensors.map(aSensor => readNumber(aSensor.file)));
        let hottest: number | null = null;
        this.sensors.forEach((aSensor, aIndex) => {
            const value = values[aIndex];
            if (value === null) {
                return;
            }
            const celsius = value / 1000;
            hottest = hottest === null ? celsius : Math.max(hottest, celsius);
            const core = /^Core (\d+)$/.exec(aSensor.label);
            if (core) {
                result.cores.set(Number(core[1]), celsius);
            } else if (PACKAGE_LABEL.test(aSensor.label)) {
                // Several sockets: the hottest
                result.package = result.package === null ? celsius : Math.max(result.package, celsius);
            }
        });
        result.package ??= hottest;
        return result;
    }

    private async scan(): Promise<Sensor[]> {
        const root = path.join(this.sysRoot, 'class', 'hwmon');
        const devices = await Promise.all((await listDirectory(root)).map(async aName => ({
            folder: path.join(root, aName),
            driver: (await readText(path.join(root, aName, 'name')))?.trim() ?? ''
        })));
        for (const driver of CPU_DRIVERS) {
            const matching = devices.filter(aDevice => aDevice.driver === driver);
            const sensors = (await Promise.all(matching.map(aDevice => this.scanDevice(aDevice.folder)))).flat();
            if (sensors.length > 0) {
                return sensors;
            }
        }
        return this.scanThermalZones();
    }

    private async scanDevice(aFolder: string): Promise<Sensor[]> {
        const inputs = (await listDirectory(aFolder)).filter(aName => /^temp\d+_input$/.test(aName));
        return Promise.all(inputs.map(async aName => ({
            file: path.join(aFolder, aName),
            label: (await readText(path.join(aFolder, aName.replace('_input', '_label'))))?.trim() ?? ''
        })));
    }

    private async scanThermalZones(): Promise<Sensor[]> {
        const root = path.join(this.sysRoot, 'class', 'thermal');
        for (const name of await listDirectory(root)) {
            const type = (await readText(path.join(root, name, 'type')))?.trim() ?? '';
            if (/^(x86_pkg_temp|cpu[-_]?thermal.*)$/i.test(type)) {
                return [{ file: path.join(root, name, 'temp'), label: '' }];
            }
        }
        return [];
    }
}
