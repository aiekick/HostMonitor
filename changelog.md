# Changelog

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
