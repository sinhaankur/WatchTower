# Flatpak / Flathub packaging — status and the one real blocker

`io.github.sinhaankur.WatchTower.yml` is a **submittable manifest skeleton**, but
**do not submit it to Flathub yet.** WatchTower would install and open, but it
could not actually run a container, SSH-deploy, or manage a database inside the
Flatpak sandbox. Shipping that is worse than shipping nothing.

## Why Flatpak is harder than the other channels

Every other channel (dmg/AppImage/deb/rpm/nsis/winget/PyPI/container) runs
WatchTower with normal access to the host. Flatpak runs it in a **sandbox**. The
whole product is about driving host tools — the backend shells out to
`podman`, `ssh`, `git`, `rsync`, and `tailscale`. Inside the sandbox those host
binaries are not on the sandbox's `PATH`; `subprocess.run(["podman", ...])`
fails with "command not found".

## The fix (the actual work)

Route host-tool subprocess calls through `flatpak-spawn --host` when running
inside a Flatpak. There is a single shared seam to change:

- `watchtower/managed_db_runtime.py` — `_run()` and `_podman_path()` are the
  reused subprocess seam (podman_runtime.py, local_runner.py, managed_db_* all
  go through it).

The change: detect the sandbox (`FLATPAK_ID` env is set, or `/.flatpak-info`
exists) and, when present, prefix the argv with `["flatpak-spawn", "--host"]`.
The `--talk-name=org.freedesktop.Flatpak` permission in the manifest is already
declared so the portal allows it. Keep it argv-list only (no shell) so the
existing name/flag validation still holds.

Until that lands, `flatpak run io.github.sinhaankur.WatchTower` gives a UI with
no working runtime — exactly the "dead end" the product promises never to be.

## Remaining manifest work (after the code fix)

1. Finish `modules[].build-commands` + `sources` — Flathub requires pinned,
   hash-verified sources (tagged tarball + sha256), not a floating git tag.
2. Add the three Flathub metadata files: `io.github.sinhaankur.WatchTower.desktop`,
   `io.github.sinhaankur.WatchTower.metainfo.xml` (AppStream — screenshots,
   summary, release notes), and the 512×512 + scalable icons.
3. Submit a PR to `github.com/flathub/flathub` (new-app process); a maintainer
   runs flathub-bot's quality checks.

Estimated effort: ~1 day for the `flatpak-spawn` backend change (+ a test that
the argv gets prefixed under a faked `FLATPAK_ID`), ~1 day for manifest +
AppStream metadata + submission round-trips.
