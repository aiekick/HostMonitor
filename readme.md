# Host Monitor

htop in an editor tab, with a real interface: the CPU, the memory, the network, the disks and the processes of the machine VS Code works on. In a remote window (Remote-SSH, WSL, container), that is the remote machine.

![VS Code](https://img.shields.io/badge/VS%20Code-^1.90.0-blue)
![Platform](https://img.shields.io/badge/platform-Linux-orange)
![License](https://img.shields.io/badge/license-MIT-green)

![The monitor: the machine in four tiles, and its processes](docs/demo_monitor.png)

It monitors **Linux** machines only for now. From Windows or macOS, open a remote window on a Linux machine and install it there.

## Open it

Run **Host Monitor: Open**, or click the CPU and memory figures in the status bar.

## The machine

Four tiles sum the machine up: CPU, memory, network, disks. **Click a tile** to open its details, one at a time; click again to close them.

- **CPU**: usage, shares (user, system, iowait, and steal on a virtual machine that loses time), load average, and the table of the cores: usage, trend, frequency and temperature.
- **Memory**: used, cache and free, and the swap. As in htop, the cache is not counted as used.
- **Network**: received and sent, in total and per interface. Bridges, tunnels and containers are listed but not added to the total: their traffic already passes through a physical interface.
- **Disks**: read and written, and the space used by each file system. Virtual and network file systems are hidden by default.

Point at a chart to read a value and its time. An orange dot or bar means 80% full, a red one 92%. The colors are those of your theme. **Pause** freezes the whole page to read it at ease.

## The processes

![The processes of each user, as trees](docs/demo_tree.png)

- Click a column title to sort; click again to reverse. The busier a process, the darker its CPU cell.
- The filter looks in the name, the command line, the user and the PID. Several words must all match.
- **Group by**:
  - **None**: one list.
  - **User**: the processes of each user, with their total of CPU and memory.
  - **Core**: what runs on each core now, and the share of the core it takes.
- **Tree**: each process under its parent, in one list or inside each user. With a filter, the parents of the matching processes stay visible, dimmed.
- Click the head of a group, or the arrow of a branch, to fold it.
- **Right click**: Show Output, Terminate (SIGTERM), Kill (SIGKILL), Copy Command Line, Copy PID. The list holds still while the menu is open.
- **Keyboard**: arrows, Page Up/Down, Home and End to move, left and right to fold, Delete to terminate.

Ending a process is always confirmed first, with a warning when this VS Code session runs under it. You can only end the processes your user is allowed to.

![What runs on each core](docs/demo_core.png)

Most processes only run for an instant. When one stops running on a core, it stays in the list as a **ghost**, in italics: its last share, how long ago, and whether it has ended. The ghost fades, then goes after 15 s; the View menu changes that time, up to **Until cleared** (a **Clear ghosts** button then appears). A selected row stays as long as it is selected, and the right click menu works on ghosts too: the command line of a process that has ended can still be copied.

A program with several threads can be under several cores at once. Linux moves them all the time and only tells the last core of each thread, so the shares per core are an estimate.

### The View menu

- **Columns**: CPU trend, memory %, PID, user, threads, state, CPU time.
- **100% of CPU is**: one core (a process busy on 4 cores shows 400%) or all cores together. Under **Group by: Core**, it is always the core.
- **By core, keep ghosts**: off, 5 s, 15 s, 1 min, or until cleared.
- **Kernel threads**, the time span of the charts and the refresh interval.

The page opens as you left it.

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
