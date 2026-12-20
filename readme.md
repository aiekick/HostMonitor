# Host Monitor

htop in an editor tab, with a real interface: the CPU, the memory, the network, the disks and the processes of the machine VS Code works on. In a remote window (Remote-SSH, WSL, container), that is the remote machine.

![VS Code](https://img.shields.io/badge/VS%20Code-^1.90.0-blue)
![Platform](https://img.shields.io/badge/platform-Linux-orange)
![License](https://img.shields.io/badge/license-MIT-green)

![The monitor: the machine in four tiles, its processes, and the bar to go back in time](docs/demo_monitor.png)

- **Clear at a glance**: four tiles, then one list per tab. The details open on a click.
- **Back in time**: the last hour is recorded. Go back to any moment and see what was running then.
- **By user, by core, as a tree**: the processes grouped the way you look for them.
- **Services, connections and disks**: what has failed, who listens, what is full, each in its tab.
- **Ghosts**: a process that stops running on a core fades slowly instead of vanishing.
- **Show Output**: follow what a process writes, live.
- **Light**: it reads the kernel directly, for about 1% of a core with a hundred processes.

It monitors **Linux** machines only for now. From Windows or macOS, open a remote window on a Linux machine and install it there.

## Open it

Run **Host Monitor: Open**, or click the CPU and memory figures in the status bar.

## The machine

Four tiles sum the machine up: CPU, memory, network, disks. **Click a tile** to open its details, one at a time; click again to close them.

- **CPU**: usage, shares (user, system, iowait, and steal on a virtual machine that loses time), load average, and the table of the cores: usage, trend, frequency and temperature.
- **Memory**: used, cache and free, and the swap. As in htop, the cache is not counted as used.
- **Network**: received and sent, in total and per interface. Bridges, tunnels and containers are listed but not added to the total: their traffic already passes through a physical interface.
- **Disks**: read and written, and the space used by each file system. Virtual and network file systems are hidden by default.

Point at a chart to read a value and its time. An orange dot or bar means 80% full, a red one 92%. The colors are those of your theme. The pause button freezes the whole page to read it at ease.

## Going back in time

![A past moment: what ran on each core then](docs/demo_history.png)

By default the last hour is recorded, also while the monitor is closed. The bar at the bottom plays it like a video:

- **Click a large chart**, or drag on the bar: the whole page shows that moment. Tiles, cores, processes with their command lines, sort, filter, groups and ghosts work as usual.
- **Buttons**: play backward, previous sample, pause or play, next sample, speed (1× to 60×).
- **Live** goes back to the present.
- **Keyboard**: ← and → for one sample, space to pause or play, Escape for the present.

The charts can show up to 24 h: over 10 minutes, each point is the highest value of its interval, so a short peak still shows, and a click on it leads to its moment.

**View > Keep history** sets how long the past is kept: 15 min, 1 h, 6 h, 24 h, or Off. Any other number of hours can be set in the settings.

The history is a SQLite file of your user, on the monitored machine, in the folder VS Code gives to the extension. An hour takes some megabytes. **It holds the command lines of the processes, which sometimes contain passwords**: only your user can read it, and what expires is erased from the file. **Host Monitor: Clear History** deletes it at once; **Off** deletes it and stops recording.

## The tabs

**Processes**, **Services**, **Connections** and **Disks** are lists with the same gestures:

- Click a column title to sort; click again to reverse.
- One filter for all. Several words must all match; `pid:1234` finds a process and what belongs to it.
- Right click for the actions of a row. The list holds still while the menu is open.
- Keyboard: arrows, Page Up/Down, Home and End to move; left and right between the tabs.
- The **View** menu chooses the columns. In a narrow tab, the last ones are left out.

A list is only read while its tab is open. Only the processes have a history: the other lists stay live, and say so, when the page shows a past moment.

## The processes

![The processes of each user, as trees](docs/demo_tree.png)

- The busier a process, the darker its CPU cell.
- The filter looks in the name, the command line, the user and the PID.
- **Group by**:
  - **None**: one list.
  - **User**: the processes of each user, with their total of CPU and memory.
  - **Core**: what runs on each core now, and the share of the core it takes.
- **Tree**: each process under its parent, in one list or inside each user. With a filter, the parents of the matching processes stay visible, dimmed.
- Click the head of a group, or the arrow of a branch, to fold it.
- **Right click**: Show Output, Show Connections, Terminate (SIGTERM), Kill (SIGKILL), Copy Command Line, Copy PID.
- **Keyboard**: left and right to fold, Delete to terminate.

Ending a process is always confirmed first, with a warning when this VS Code session runs under it. You can only end the processes your user is allowed to.

![What runs on each core](docs/demo_core.png)

Most processes only run for an instant. When one stops running on a core, it stays in the list as a **ghost**, in italics: its last share, how long ago, and whether it has ended. The ghost fades, then goes after 15 s; the View menu changes that time, up to **Until cleared** (a **Clear ghosts** button then appears). A selected row stays as long as it is selected, and the right click menu works on ghosts too: the command line of a process that has ended can still be copied.

A program with several threads can be under several cores at once. Linux moves them all the time and only tells the last core of each thread, so the shares per core are an estimate.

### The View menu

- **Columns** of the open tab. For the processes: CPU trend, memory %, PID, user, threads, state, CPU time.
- **100% of CPU is**: one core (a process busy on 4 cores shows 400%) or all cores together. Under **Group by: Core**, it is always the core.
- **By core, keep ghosts**: off, 5 s, 15 s, 1 min, or until cleared.
- **Kernel threads**, the time span of the charts, the refresh interval and how long the history is kept.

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

## The services

![The services of systemd, the failed ones first](docs/demo_services.png)

The services of systemd, those of the machine and those of your user (marked **user**): state, CPU, memory, since when, whether they start with the machine, restarts. Those that failed come first, with the reason.

- **Show**: all, only those that run, or only those that failed. **Stopped** adds the services that are installed and do not run.
- CPU and memory are those of all the processes of the service. The memory leaves out the files the system only keeps as a cache.
- **Right click**: Show Logs, Go to Process, Start, Restart, Stop, Copy Name.

**Start, Restart and Stop** run `systemctl` in a terminal of VS Code, with `sudo` for the services of the machine. You see the command and type your password there: Host Monitor never sees it. Stopping and restarting are confirmed first, with a warning for SSH and for the service this VS Code session runs under.

**Show Logs** follows the journal in an editor tab. The logs of the services of the machine are only open to root and to the members of the groups `adm` and `systemd-journal`; for others, Host Monitor offers to read them with `sudo`.

## The connections

![The ports that listen, and the connections in use](docs/demo_connections.png)

The TCP and UDP sockets of the machine: process, addresses, state, user. The ports that listen come first.

- **network** marks a port other machines can try to reach. Without it, the port only answers this machine. A firewall may still stop what is marked.
- **Show**: all, only the ports that listen, or only the connections in use. **Closing** adds those being closed, which the kernel keeps for a minute.
- **Right click**: Go to Process, Copy Local Address, Copy Remote Address.

Linux only tells which process holds a socket for the processes of your user. For the others, you see the user. As root, you see them all.

## The disks

![The file systems, as df shows them](docs/demo_disks.png)

The mounted file systems, as `df` lists them: space, inodes, reads and writes, type and device.

- **Inodes used**: a file system without free inodes refuses new files while there is room left. An orange dot warns from 80%.
- **read-only** marks the file systems that cannot be written.
- **All mounts** adds the virtual ones (tmpfs, proc...), and those mounted several times.
- The network file systems are listed here, whatever the settings of the tile.
- **Right click**: Copy Path, Copy Device.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `hmon.refreshInterval` | `1` | Seconds between two refreshes (0.5 to 60) |
| `hmon.chartDuration` | `120` | Time span of the charts, in seconds: 60, 120, 300, 600, 3600, 21600 or 86400 |
| `hmon.history.hours` | `1` | Hours of history to keep, up to 24. `0`: nothing is recorded |
| `hmon.animations` | `true` | Scroll the charts smoothly |
| `hmon.processes.cpuMode` | `core` | `core` or `machine`: what 100% means for a process |
| `hmon.disks.showVirtual` | `false` | List the virtual file systems (tmpfs, squashfs...) |
| `hmon.disks.showNetwork` | `false` | List the network file systems (nfs, cifs, sshfs...) |
| `hmon.statusBar.items` | `["cpu", "memory"]` | Any of `cpu`, `memory`, `temperature`, `load`, `network`, `disk`, in your order. Empty: nothing |
| `hmon.statusBar.alignment` | `right` | `left` or `right` |

## What it costs

Host Monitor reads `/proc` and `/sys` itself. It only starts `systemctl`, every 2 seconds while the Services tab is open, and `journalctl` while a tab follows the journal. While the tab is hidden, it reads every 5 seconds, for the status bar and the history; with an empty status bar and no history, nothing is read at all. When several windows look at the same machine, one records for all.

No telemetry: what it reads goes to your VS Code window and to the history file on the monitored machine, nowhere else.

## Limits

- In a container, the figures are those the container is given. Docker shows the CPU and the memory of the whole host, without the limits of the container. Temperatures are always those of the host.
- The temperature needs a sensor the kernel knows (`coretemp`, `k10temp`...); most virtual machines have none.
- Services need systemd: many containers have none, and the tab says so.
- The connections are those of the network of VS Code: a container with its own network shows its own.
- A user who is not in `/etc/passwd` (LDAP...) shows as a number.
- The history has a hole where no window was open on the machine, and one sample every 5 seconds where none showed the monitor.
- No GPU.

## Development

- `npm run compile`, `npm run watch`.
- `npm run check`: types. `npm test`: tests.
- `npm run package`: builds the `.vsix`.
- The images of this page (`docs/`) show an invented machine.
- SQLite is [node-sqlite3-wasm](https://github.com/tndrle/node-sqlite3-wasm), the same file for every platform (`third-party.md`).
- `src/core` knows nothing of the OS nor of VS Code. A new OS is a new `SystemReader` (`src/core/model.ts`), next to `src/linux`.
