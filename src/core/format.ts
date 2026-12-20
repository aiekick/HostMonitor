const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Binary sizes with the usual names, as htop and the file managers: 1 KB = 1024 B. */
export function formatBytes(aBytes: number): string {
    let value = Math.max(0, aBytes);
    let unit = 0;
    // 999.5 and more would read as 4 digits
    while (value >= 999.5 && unit < BYTE_UNITS.length - 1) {
        value /= 1024;
        unit++;
    }
    const digits = unit === 0 || value >= 99.95 ? 0 : value >= 9.995 ? 1 : 2;
    return `${value.toFixed(digits)} ${BYTE_UNITS[unit]}`;
}

export function formatRate(aBytesPerSecond: number): string {
    return `${formatBytes(aBytesPerSecond)}/s`;
}

export function formatPercent(aPercent: number): string {
    return `${Math.round(aPercent)}%`;
}

/** CPU of a process: one decimal, dropped from 100 on. */
export function formatProcessCpu(aPercent: number): string {
    return aPercent >= 99.95 ? aPercent.toFixed(0) : aPercent.toFixed(1);
}

export function formatFrequency(aMhz: number): string {
    return aMhz >= 1000 ? `${(aMhz / 1000).toFixed(1)} GHz` : `${Math.round(aMhz)} MHz`;
}

export function formatTemperature(aCelsius: number): string {
    return `${Math.round(aCelsius)} °C`;
}

/** Uptime: the two largest units. */
export function formatUptime(aSeconds: number): string {
    const minutes = Math.floor(aSeconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    if (days > 0) {
        return `${days} d ${hours % 24} h`;
    }
    if (hours > 0) {
        return `${hours} h ${minutes % 60} min`;
    }
    return `${minutes} min`;
}

/** Time since a moment, in ms. */
export function formatAgo(aMilliseconds: number): string {
    const seconds = Math.max(0, Math.round(aMilliseconds / 1000));
    if (seconds < 60) {
        return `${seconds} s ago`;
    }
    const minutes = Math.floor(seconds / 60);
    return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ${minutes % 60} min ago`;
}

/** How long something has lasted, in seconds: the largest unit that says something. */
export function formatAge(aSeconds: number): string {
    const seconds = Math.max(0, Math.floor(aSeconds));
    if (seconds < 60) {
        return `${seconds} s`;
    }
    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)} min`;
    }
    const hours = Math.floor(seconds / 3600);
    return hours < 24 ? `${hours} h ${Math.floor(seconds / 60) % 60} min` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

/** CPU time as htop: 0:07.42, then 1h23:45 from one hour on. */
export function formatCpuTime(aSeconds: number): string {
    const hours = Math.floor(aSeconds / 3600);
    const minutes = Math.floor(aSeconds / 60) % 60;
    if (hours > 0) {
        return `${hours}h${String(minutes).padStart(2, '0')}:${String(Math.floor(aSeconds) % 60).padStart(2, '0')}`;
    }
    // Truncated, not rounded: 59.999 must not read 60.00
    return `${minutes}:${(Math.floor((aSeconds % 60) * 100) / 100).toFixed(2).padStart(5, '0')}`;
}

/** Top of a rate chart: 1, 2 or 5 times a power of ten, in the unit it is read in. */
export function niceRateMax(aPeak: number): number {
    // Under 10 KB/s the noise of an idle machine would fill the chart
    const peak = Math.max(aPeak, 10 * 1024);
    const unit = 1024 ** Math.floor(Math.log(peak) / Math.log(1024));
    const value = peak / unit;
    const power = 10 ** Math.floor(Math.log10(value));
    for (const step of [1, 2, 5, 10]) {
        if (value <= step * power) {
            return step * power * unit;
        }
    }
    return 10 * power * unit;
}
