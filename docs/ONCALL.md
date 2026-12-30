# On-call: logs, crashes and service health

## One sink

All Collie records live under:

```
~/.local/state/collie/logs/
  YYYY-MM-DD/                 # UTC+8 calendar day (Asia/Shanghai), fixed
    service.jsonl
    crashes.jsonl
    mod-<name>.jsonl
  incoming/                   # records spooled while the service was down
```

- The service writes `service.jsonl` / `crashes.jsonl` directly.
- Mods and scripts write through `collie log write` → `/log/write`; when the service is down, the CLI spools one record per file into `incoming/`, and the next tick merges it into the day matching the record's `ts`.
- `service.log` and `settings-page.log` are legacy only; the installer/sink migrates or removes them. The launchd/systemd service runs `service/runner.ts`, which converts any raw child stdout/stderr into `service.jsonl` records, so there is no second log file.
- `collie doctor` prints the active day directory and file names.

## Read

```bash
collie log --since 15m --pretty                 # live on-call window
collie log --since 24h --pretty
collie log --crashes --pretty                   # crash groups by fingerprint
collie log --since 15m --json                   # machine-readable
collie log write --json '{"event":"...","level":"info"}'   # unified append (service or incoming fallback)
```

Use `--state-dir` or `COLLIE_STATE_DIR`/`HERDR_INBOX_STATE` for a non-default state directory.

## Rotation and retention

- Daily partition: `logs/<UTC+8 date>/`; the date is derived from each record's `ts`.
- Per-file size cap: 8 MB; over the cap the file becomes `<name>.1` (one backup, replacing the previous one).
- Retention: 14 UTC+8 days; older day folders are removed on the service tick.
- Total cap: 256 MB; when exceeded, the oldest day folders are removed first (the current day is kept).

## First response

1. Check service health: `collie service health --json` or `collie service status --json`.
2. Check the last 15 minutes: `collie log --since 15m --pretty`.
3. Group crashes: `collie log --crashes --pretty`; open `logs/<today>/crashes.jsonl` for full stacks.
4. If the service is down, inspect `logs/incoming/` for spooled records and restart with `collie service start`.
5. If only a mod is failing, inspect `herdr-app status` `errors` and the mod's `mod-<name>.jsonl`; restart the app after syncing the mod.
6. If startup fails before the service listens, `logs/<today>/crashes.jsonl` or `logs/<today>/service.jsonl` contains the runner-captured stderr line and the `service.exited` crash record.
