# Changelog

## 0.0.6 — 2026-12-20

- **Services**, a new tab: the services of systemd, of the machine and of your user, with their state, CPU, memory, age and restarts. Those that failed come first, with the reason.
- **Start, Restart, Stop** from their menu, in a terminal where `sudo` asks for your password. **Show Logs** follows their journal in an editor tab, and **Go to Process** leads to their main process.
- Each list scrolls by itself, under its titles. The tiles, the tabs and the filter stay in place.
- A list moves again as soon as a command of its menu is chosen; it could hold still for up to 20 seconds.

## 0.0.5 — 2026-12-20

- **Tabs**: Processes, Connections and Disks, with the same gestures and one filter.
- **Connections**: the ports that listen, with a mark on those other machines can try to reach, and the connections in use, with their process and their user. From a connection, **Go to Process**; from a process, **Show Connections**.
- **Disks**: the mounted file systems as `df` lists them, with their inodes, their reads and writes, and a mark on those that are read-only. **All mounts** adds the virtual and repeated ones.
- The filter accepts `pid:1234`.
- In a narrow tab, the last optional columns are left out one by one, instead of all at once.
- Fixed: VS Code marked the chart durations of 1 h, 6 h and 24 h as wrong in `settings.json`.

## 0.0.4 — 2026-12-20

- **History**: the last hour is recorded, also while the monitor is closed. Click a large chart, or use the new bar at the bottom, and the whole page shows that moment: tiles, cores and processes.
- **Player bar**: slider over the CPU curve, play backward and forward (1× to 60×), one sample at a time, pause, and Live. It replaces the Pause button.
- **Keep history** (View menu, `hmon.history.hours`): 15 min, 1 h, 6 h, 24 h, or Off, which deletes what was recorded. New command **Clear History**.
- Charts over 1 h, 6 h and 24 h.
- A process that has just started shows its CPU from its first sample; it showed 0% until the second, so the shortest ones went unseen.

## 0.0.3 — 2026-12-20

A clearer page, with the details on demand.

- **Tiles**: the four large cards become four small tiles. A click opens the details of one: large chart, and table of the cores, memory and swap, interfaces, or file systems.
- **Group by user**: the processes of each user, with their total of CPU and memory, as a list or as trees.
- **Group by core**: what runs on each core now, and the share of the core it takes. A program with several threads can be under several cores.
- **Ghosts**: by core, a process that stops running does not vanish at once. It stays as a ghost, with its last value and the time since, and fades. The View menu sets how long: off, 5 s, 15 s (default), 1 min, or until cleared. A selected row never goes away.
- **Fewer columns**: name, CPU, memory, PID and user. The others (CPU trend, memory %, threads, state, CPU time) are in the new **View** menu, with the settings of the page.
- The CPU column is tinted by the load, to find the busy processes at a glance.
- The name comes first, followed by the arguments of the command; point at it to read the whole command line.
- The Terminate button is gone: it is in the right click menu and on the Delete key.
- The page opens as it was left: grouping, columns, sort, open details.

## 0.0.2 — 2026-12-20

- **Show Output**, in the menu of a process: an editor tab follows what it writes, live and with its colors. Works when the output goes to a file (log rotation included), to the systemd journal, or to pm2. Otherwise (pipe, socket, terminal), a message tells where it goes and, when it can be known, to which program.

## 0.0.1 — 2026-12-20

First version, for Linux machines, local or remote (Remote-SSH, WSL, container).

- **Editor tab** with four cards and their charts. Point at a chart to read a value and its time.
  - CPU: usage, user / system / iowait / steal, load average, frequency, temperature, and one chart per core.
  - Memory: used, cache, free, and the swap.
  - Network: received and sent, in total and per interface.
  - Disks: read and written, and the space used by each file system. Virtual and network file systems on demand.
- **Processes**: sort by any column, filter by name, command, user or PID, list or tree with foldable branches, CPU trend of each process, CPU per core or for the whole machine.
- **Right click on a process**: terminate (SIGTERM) and kill (SIGKILL), always confirmed first, copy of the command line and of the PID.
- **Status bar**: CPU and memory by default; temperature, load, network and disks on demand.
- **Page controls**: refresh interval, time span of the charts, pause.
- The colors are those of the theme, light or dark.
