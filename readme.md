# Host Monitor

htop in an editor tab, with a real interface: the CPU, the memory, the network, the disks and the processes of the machine VS Code works on. In a remote window (Remote-SSH, WSL, container), that is the remote machine.

![VS Code](https://img.shields.io/badge/VS%20Code-^1.90.0-blue)
![Platform](https://img.shields.io/badge/platform-Linux-orange)
![License](https://img.shields.io/badge/license-MIT-green)

![The monitor: CPU, memory, network, disks and processes](docs/demo_monitor.png)

It monitors **Linux** machines only for now. From Windows or macOS, open a remote window on a Linux machine and install it there.

## Open it

Run **Host Monitor: Open**, or click the CPU and memory figures in the status bar.

## The charts

- **CPU**: usage, shares (user, system, iowait, and steal on a virtual machine that loses time), load average, frequency, temperature, and one small chart per core.
- **Memory**: used, cache and free, and the swap. As in htop, the cache is not counted as used.
- **Network**: received and sent, in total and per interface. Bridges, tunnels and containers are listed but not added to the total: their traffic already passes through a physical interface.
- **Disks**: read and written, and the space used by each file system. Virtual and network file systems are hidden by default.

Point at a chart to read a value and its time. The bars turn orange from 80%, red from 92%. The colors are those of your theme.

At the top: the time span of the charts, the refresh interval, and **Pause**, which freezes the whole page to read it at ease.

## The processes

![The processes as a tree](docs/demo_tree.png)

- Click a column title to sort; click again to reverse.
- **List** or **Tree** (each process under its parent, branches can be folded).
- The filter looks in the name, the command line, the user and the PID. Several words must all match. In a tree, the parents of the matching processes stay visible, dimmed.
- **Per core**: 100% is one core, so a process busy on 4 cores shows 400%. **Whole machine**: 100% is all the cores together.
- **Right click**: Show Output, Terminate (SIGTERM), Kill (SIGKILL), Copy Command Line, Copy PID. The list holds still while the menu is open.
- **Keyboard**: arrows, Page Up/Down, Home and End to move, left and right to fold a branch, Delete to terminate.

Ending a process is always confirmed first, with a warning when this VS Code session runs under it. You can only end the processes your user is allowed to.

### The output of a process

**Show Output**, in the menu of a process, opens an editor tab that follows what the process writes, live, with its colors. The tab stays when the process ends.

Linux keeps no copy of what a process writes, so it depends on where the output goes:

| The output goes to | Show Output |
| --- | --- |
| a file | shows the end of the file, then follows it, also when the log rotates |
| the systemd journal | shows its last 1000 messages, then follows it, with `journalctl` |
| pm2 | follows the log files of pm2 |
| a pipe, a socket or a terminal | tells which program is at the other end, when it can be known |

A pipe or a terminal is never read: that would take the data from the program that waits for it. You only see the output of the processes your user may read: your own, or all of them as root.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `hmon.refreshInterval` | `1` | Seconds between two refreshes (0.5 to 60) |
| `hmon.chartDuration` | `120` | Time span of the charts, in seconds: 60, 120, 300 or 600 |
| `hmon.animations` | `true` | Scroll the charts smoothly |
| `hmon.processes.cpuMode` | `core` | `core` or `machine`: what 100% means for a process |
| `hmon.disks.showVirtual` | `false` | List the virtual file systems (tmpfs, squashfs...) |
| `hmon.disks.showNetwork` | `false` | List the network file systems (nfs, cifs, sshfs...) |
| `hmon.statusBar.items` | `["cpu", "memory"]` | Any of `cpu`, `memory`, `temperature`, `load`, `network`, `disk`, in your order. Empty: nothing |
| `hmon.statusBar.alignment` | `right` | `left` or `right` |

## What it costs

Host Monitor reads `/proc` and `/sys` itself and starts no process, except `journalctl` while a Show Output tab follows the journal. While the tab is hidden or paused, only the status bar is refreshed, every 5 seconds; with an empty status bar, nothing is read at all.

No telemetry: what it reads goes to your VS Code window and nowhere else.

## Limits

- In a container, the figures are those the container is given. Docker shows the CPU and the memory of the whole host, without the limits of the container. Temperatures are always those of the host.
- The temperature needs a sensor the kernel knows (`coretemp`, `k10temp`...); most virtual machines have none.
- A user who is not in `/etc/passwd` (LDAP...) shows as a number.
- No GPU.

## Development

- `npm run compile`, `npm run watch`.
- `npm run check`: types. `npm test`: tests.
- `npm run package`: builds the `.vsix`.
- The images of this page (`docs/`) show an invented machine.
- `src/core` knows nothing of the OS nor of VS Code. A new OS is a new `SystemReader` (`src/core/model.ts`), next to `src/linux`.
