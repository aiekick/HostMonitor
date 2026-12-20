# Changelog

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
