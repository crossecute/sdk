# Run an evidence archive

A template for operating the [evidence archive](../../docs/evidence-archive.md#archive-guard-evidence) of a signed-mode
guard on a machine you control. It schedules `crossecute archive sync` and `verify`; there is no database,
HTTP API or hosted service, and the archive is a directory of immutable files you copy like any other.
Nothing here is deployed or operated by anyone: it is a starting point to copy. Who runs the indexer for a
network and which source chains it covers are not decided by this template.

| File | Purpose |
| --- | --- |
| `configs/1.json.example` | One config per chain and guard. Copy it once per chain to `<chainId>.json`. |
| `run.sh` | One pass: `sync` then `verify` for every `*.json` config in a directory. Start it from a scheduler. |
| `systemd/crossecute-archive.service`, `.timer` | Runs the pass hourly under a dynamic user. |
| `Dockerfile`, `compose.yaml` | Runs the pass in a container as a non-root user, archive on a volume. |
| `archive.env.example` | The RPC variables to set. Holds no values. |

The pinned SDK version is `0.7.3` in `Dockerfile` and `compose.yaml`, and in the install command below. RPC
URLs reach the process only through environment variables, so no file here holds a secret, and RPC URLs that
carry an API key belong in a file only you can read.

## Configure a chain

```json
{
  "directory": "/var/lib/crossecute-archive",
  "chainId": "1",
  "guard": "0x7777Cb36bA09E5BC965110B8Ed7eFAbd5BA7D777",
  "guardFromBlock": "REPLACE_WITH_THE_GUARD_FIRST_LOG_BLOCK_OR_EARLIER",
  "rpcEnv": "RPC_URL_1"
}
```

The guard address is the release address of `CrossecuteGuard` that
[docs/safe-signed-dispatch.md](../../docs/safe-signed-dispatch.md) gives, and which the config example in
[docs/evidence-archive.md](../../docs/evidence-archive.md#archive-guard-evidence) uses with chain 1. It is
only an example here: confirm the address on the chain you archive.
`rpcEnv` names the environment variable that holds that chain's RPC URL. Use a different variable per chain.
All configs can share one `directory`, because files go under `<directory>/<chainId>/<guard>`.

`guardFromBlock` must be the block of the guard's first log or earlier, such as its deployment block. The
first run writes it into the archive's `manifest.json` and it cannot change afterwards: a different value
fails with `conflicting archive file`. A value after the guard's first log silently leaves those logs out,
and `verify` does not detect that when it holds no trace of them. A value far too early costs only empty
log requests. The template ships a placeholder that is not a number, so a config that was not edited fails
before any request is made.

`segmentBlocks` and `logRange` are optional and described in the
[evidence archive guide](../../docs/evidence-archive.md#archive-guard-evidence).

## RPC requirements

Each chain needs an RPC that serves, from `guardFromBlock` onward:

- the guard's logs, in ranges of up to `logRange` blocks (a refused range is retried over half as many);
- the `finalized` block tag, and the chain ID the config names;
- contract state at the finalized block and at the block of every registration, which usually means an
  archive node or a provider's archive tier.

An RPC that silently omits logs produces an archive that lacks them: `sync` succeeds, and `verify` fails
only when a log it needs is missing. The same applies to a provider that serves a recent window only: see
"An RPC without history" under [After a failure](#after-a-failure). Whether a given provider meets these
is yours to test before relying on it; this template has not been run against one.

## Schedule it

Run `run.sh <config-directory>` on a timer. Each pass reaches the RPC's finalized block and exits; `sync`
is safe to rerun at any time and after any failure, so the interval is your choice. The template uses one
hour (an assumption, not a requirement). A shorter interval keeps the archive closer to the finalized block.
A pass also runs `verify`, which reads and checks every archive file, so its cost grows with the archive.

`run.sh` stops at the first step that fails and exits with that step's status, so a failing chain also
stops the configs after it in that pass, until it is fixed. To isolate chains, start `run.sh` with a
directory per chain.

### systemd

```bash
sudo npm install --global @crossecute/sdk@0.7.3        # Node 22.12 or later
sudo install -m 0755 run.sh /usr/local/bin/crossecute-archive-run
sudo install -d /etc/crossecute/archive
sudo cp configs/1.json.example /etc/crossecute/archive/1.json   # then edit it
sudo install -m 0600 archive.env.example /etc/crossecute/archive.env   # then set RPC_URL_1
sudo cp systemd/crossecute-archive.service systemd/crossecute-archive.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now crossecute-archive.timer
sudo systemctl start crossecute-archive.service        # one pass now; read it with journalctl -u crossecute-archive
```

The service runs as a dynamic user with its archive under `/var/lib/crossecute-archive` (`StateDirectory`).
A timer does not start a pass while the previous one is still running, so a long first backfill is not
overlapped. If `crossecute` is not in systemd's default `PATH`, set `Environment=PATH=...` in the unit.

### Docker

```bash
cp configs/1.json.example configs/1.json     # then edit it
cp archive.env.example .env                  # then set RPC_URL_1
docker compose build
docker compose run --rm archive              # one pass
```

The container runs as the image's `node` user with a read-only root file system and no capabilities. The
archive is the named volume `archive`; configs are mounted read-only from `configs/`. Add each config's
`rpcEnv` to `environment` in `compose.yaml` and to `.env`. To pass a variable only from your shell
instead, leave it out of `.env`. Compose has no scheduler, so start a pass from yours, for example a cron
entry `17 * * * * cd /opt/crossecute-archive && docker compose run --rm archive`. The exit status of
`docker compose run` is the pass's.

## What to alert on

- **A pass exits nonzero.** Under systemd that is the service entering `failed`; attach your own
  notifier with `OnFailure=` in the unit, or poll `systemctl is-failed crossecute-archive.service`. Under
  Docker it is the exit status of `docker compose run`. The error is on stderr, preceded by a
  `failed: archive <step> <config>` line. A failing `crossecute` command writes nothing to stdout.
- **The archive falls behind.** A scheduler that stopped, or a chain that is never reached, produces no
  failing pass, so check the lag separately, on its own schedule:

  ```bash
  crossecute archive status /etc/crossecute/archive/1.json --max-lag 1500
  ```

  It prints the cursor, first block, segment count, finalized block and lag as JSON, and exits 1 when the
  lag is larger than the limit. It needs the config's RPC variable (`--max-lag` fails without it) and any
  user that can read the archive directory. Under Docker, run it through the same image:
  `docker compose run --rm --entrypoint crossecute archive archive status /etc/crossecute/archive/1.json --max-lag 1500`.
  Set the limit above what one interval adds: the interval divided by the chain's block time is the blocks
  per interval (300 for an hour at 12-second blocks), and a few intervals of margin avoids alerts on a
  single slow pass. An archive that never synced has a lag of every finalized block since `guardFromBlock`.

## Keep a second copy

Archive files are written whole and never replaced, so copying the directory is safe while a pass runs.
A copy taken during a pass may lack the newest segments, which the next copy adds; a `.tmp-` file from a
write in progress is ignored by every reader. Copy to a different disk, machine or account from the one that runs
`sync`, with a tool that never overwrites or deletes:

```bash
rsync -a --ignore-existing --exclude '.tmp-*' /var/lib/crossecute-archive/ backup-host:/srv/crossecute-archive/
```

`--ignore-existing` keeps a file that was damaged at the source from replacing the good one in the copy.
Object storage works the same way if the tool uploads files whole and does not delete. Run `verify` against
the copy now and then (below), since an unchecked copy is not known to be restorable.

## Restore from a copy

Restoring is copying the directory back; the archive has no other state.

1. Copy the copy to the `directory` the config names, or to a scratch directory and point a copy of the
   config's `directory` at it for a drill.
2. Run `crossecute archive verify <config>`. With the RPC variable unset it checks the archive only against
   itself, which cannot detect a missing newest update; with it set, it also compares the last block's hash,
   each Safe's selection and each publication with the chain.
3. Run `crossecute archive sync <config>` to continue from the restored cursor.

## After a failure

**An interrupted sync** (killed process, lost connection, an RPC error part way). Rerun the pass. Every
segment is written whole after everything in it was read, so the archive ends at the last complete segment,
and a rerun writes the same files an uninterrupted run would. A `.tmp-` file left behind is ignored.

**A missing segment.** `sync`, `verify` and `status` fail with `missing archive segment starting at block N`.
Copy that file back from your second copy and rerun. Without a copy the archive cannot be repaired from its
own files. Moving the segments from the gap onward aside and rerunning `sync` should fetch them again from
an RPC that serves that history; that is an assumption, not something the tests cover. A missing newest
segment is not reported: the archive just ends earlier, and the next `sync` writes it again.

**A corrupt segment or manifest.** The same commands fail with `corrupt archive file: <path>`. The digest
detects truncated, edited or unparseable files, and an empty file. Replace the file with the one from your
second copy and rerun. The digest does not show that intact contents are what the chain emitted.

**An RPC without history.** `sync` fails with the RPC's own error when it cannot serve logs or contract
state at a registration's block, and stops with the cursor where it was; use an RPC that serves them and
rerun. If a segment was written while the RPC silently omitted logs, `sync` will not repair it: it never
refetches blocks behind the cursor, and a different file at the same name is refused with
`conflicting archive file`. Archive such a chain again into a new directory with a better RPC, and keep the
old one to compare.

**An RPC that disagrees with the archive.** `sync` and `verify` fail with `the RPC serves chain X, not Y`,
`no contract at guard` or `block N is H on this RPC and G in the archive`. Check the config's chain, guard
and RPC variable first. A block hash mismatch means the RPC and the archive disagree about a finalized
block: compare with a second RPC before changing anything.

**`verify` fails** with a message such as `missing the publication`, `holds no leaves of registered root`
or `selects ... on chain`. The archive lacks a log the check needs, or does not match the chain. Compare it
with your second copy and with `verify` against another RPC; if it is incomplete in a way a rerun does not
fix, rebuild as above. Warnings do not fail `verify`.

**`conflicting archive file` on a fresh config.** `guardFromBlock` differs from the archive's
`manifest.json`. Set it to the manifest's `fromBlock`.
