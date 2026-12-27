const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, shell, Tray, nativeImage } = require('electron');
const { spawn, execSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');

// Override the app name in dev mode so the OS chrome (About panel,
// Recent Items, app.getName()) reads "WatchTower" instead of the stock
// "Electron" baked into node_modules/electron/dist/Electron.app's
// Info.plist. Packaged builds get the right name from electron-builder
// (productName in package.json), so this only matters when running
// from source. MUST run before app is ready — once the runtime caches
// the name, this is a no-op.
//
// Caveat: the macOS menu-bar leftmost slot ALSO reads from the running
// .app's CFBundleName, which we can't change without renaming
// Electron.app on disk. We override the menu template (createAppMenu
// below) so the menu still says "WatchTower" — that's good enough for
// most users. Force-quit dialogs and Activity Monitor still show the
// process binary name; that's a hard limit of running from source.
if (!app.isPackaged) {
  app.setName('WatchTower');
}

// ── Global safety net: silent diagnostic capture ─────────────────────────
//
// Goal: the app should NEVER show a "JavaScript error in the main process"
// dialog under normal operation. Stack traces go to a diagnostic log file
// where the Send Error Report flow can pick them up; the user sees nothing.
//
// This is deliberately more permissive than the previous "show dialog +
// process.exit(1)" handler. Most errors that reach this point are either:
//   1. Recoverable (a failed HTTP probe, a thrown error inside a single
//      IPC handler) — the app can keep running.
//   2. Already handled with a specific friendly dialog at the source
//      (missing Python, port conflict, backend startup timeout) — by the
//      time uncaughtException fires we'd just be showing a redundant
//      generic dialog over the specific one.
//
// Truly fatal failures (Electron itself crashed, ENOMEM, etc) will still
// bring the process down; we just don't add a scary dialog on top of them.

function diagnosticLogPath() {
  // Resolve once per call so we don't depend on writableDataDir being
  // available at module-load time.
  try {
    const dir = path.join(
      process.env.WATCHTOWER_DATA_DIR || path.join(os.homedir(), '.watchtower'),
      'logs'
    );
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'desktop-electron.log');
  } catch {
    return null;
  }
}

function appendDiagnostic(label, payload) {
  const line = `[${new Date().toISOString()}] ${label}: ${payload}\n`;
  // Always log to stderr — surfaces in journald, .desktop launcher, dev
  // terminal, or `npm start` output.
  console.error('[WatchTower]', label + ':', payload);
  // Best-effort file write so the Send Error Report flow can attach it.
  const logPath = diagnosticLogPath();
  if (!logPath) return;
  try { fs.appendFileSync(logPath, line); } catch { /* disk full / permission */ }
}

process.on('uncaughtException', (err) => {
  const trace = err && err.stack ? err.stack : (err && err.message ? err.message : String(err));
  appendDiagnostic('uncaughtException', trace);
  // Deliberately do NOT show a dialog and do NOT exit. The error has been
  // captured; if it broke something the user will see *that* (a button
  // doesn't work, a panel doesn't load) and can send a report which
  // includes this log. Most uncaughtExceptions we've seen in practice are
  // benign: a renderer disconnected mid-IPC, a stale promise rejecting
  // after the window closed, a probe hitting EACCES on a sandbox path.
});

process.on('unhandledRejection', (reason) => {
  const trace = reason && reason.stack ? reason.stack : String(reason);
  appendDiagnostic('unhandledRejection', trace);
});

// ── Resolve npm binary ───────────────────────────────────────────────────────
// Electron does not inherit the shell PATH on Linux/macOS, so plain 'npm'
// may not be found when spawned as a child process.  Resolve it once at
// startup: prefer the npm sitting next to the node binary that is running
// this process (works for nvm, volta, system node), otherwise fall back to
// the bare name and rely on whatever PATH is available.
function resolveNpm() {
  if (process.platform === 'win32') return 'npm.cmd';
  const candidate = path.join(path.dirname(process.execPath), 'npm');
  return fs.existsSync(candidate) ? candidate : 'npm';
}
const NPM_BIN = resolveNpm();

// ── Auto-updater (GitHub Releases) ──────────────────────────────────────────
// electron-updater checks the GitHub Release for a newer version and
// downloads + installs it automatically. The publish config in package.json
// points at sinhaankur/WatchTower — the same repo that release.yml pushes to.
let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
  // Opt out of Squirrel on Windows — we use NSIS which handles its own installer.
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;   // silence file logger; we surface messages via dialog
} catch {
  // electron-updater is a runtime dep but may be missing in dev (no node_modules).
  // Silently skip auto-update rather than crashing.
}

function hasAppUpdateConfig() {
  try {
    if (!app.isPackaged) return false;
    return fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
  } catch {
    return false;
  }
}

function canUseAutoUpdater() {
  return Boolean(autoUpdater) && app.isPackaged && hasAppUpdateConfig();
}

function relaunchAppCleanEnv() {
  delete process.env.ELECTRON_RUN_AS_NODE;
  app.relaunch();
}

// ─── Manual self-replace updater for unsigned macOS builds ──────────────────
// electron-updater's `quitAndInstall()` relies on Squirrel.Mac, which silently
// fails to atomically replace bundles that lack a Developer ID signature. WatchTower
// ships unsigned (no $99/yr Apple Developer subscription yet), so users would click
// "Restart and Install" → app quits → reopens as the OLD version → updates appeared
// broken from the user's perspective. We bypass that whole path on Mac:
//
//   1. Download the .dmg ourselves from GitHub Releases (we know the URL pattern).
//   2. Write a detached shell script that waits for our PID to die, mounts the DMG,
//   3. Spawn the script with detached:true + unref() so it survives `app.quit()`.
//
// Runs in <30s on average. The shell script logs to ~/Library/Logs/WatchTower-update.log
// so a failed update is debuggable without re-launching the .app to read its diag log.

function downloadFile(url, destPath, onProgress) {
  // Recursive redirect handling — GitHub release downloads do a 302 to S3.
  return new Promise((resolve, reject) => {
    const fetch = (currentUrl, redirectsRemaining) => {
      if (redirectsRemaining < 0) {
        reject(new Error('Too many redirects'));
        return;
      }
      const req = https.get(currentUrl, { headers: { 'User-Agent': `WatchTower-Desktop/${app.getVersion()}` } }, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) {
          const next = res.headers.location;
          res.resume();
          if (!next) { reject(new Error(`Redirect with no Location header (status ${res.statusCode})`)); return; }
          fetch(next, redirectsRemaining - 1);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Download failed: HTTP ${res.statusCode} from ${currentUrl}`));
          return;
        }
        const total = parseInt(res.headers['content-length'] || '0', 10);
        let received = 0;
        const out = fs.createWriteStream(destPath);
        res.on('data', (chunk) => {
          received += chunk.length;
          if (onProgress && total > 0) onProgress(received / total, received, total);
        });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve(destPath)));
        out.on('error', (err) => { try { fs.unlinkSync(destPath); } catch {} reject(err); });
      });
      req.on('error', reject);
      req.setTimeout(60000, () => { req.destroy(new Error('Download timed out')); });
    };
    fetch(url, 5);
  });
}

/**
 * Apply a downloaded DMG to /Applications/WatchTower.app on macOS.
 * Runs detached so it survives our own app.quit().
 *
 * The script asks for admin via osascript ONLY if /Applications/WatchTower.app is
 * not user-writable. If the user installed via drag-drop (most common, no sudo),
 * the swap is silent — no auth prompt, no prompt fatigue.
 */
function spawnMacUpdaterScript(dmgPath) {
  const cacheDir = path.join(os.homedir(), 'Library', 'Caches', 'WatchTower');
  fs.mkdirSync(cacheDir, { recursive: true });
  const scriptPath = path.join(cacheDir, 'apply-update.sh');
  const logPath = path.join(os.homedir(), 'Library', 'Logs', 'WatchTower-update.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });

  const appPath = '/Applications/WatchTower.app';
  const parentPid = process.pid;

  // The script is rewritten on every update — never cached. ${...} substitutions
  // are baked in at write time so the script has no runtime arguments to misparse.
  const script = `#!/bin/bash
set -u
exec >> "${logPath}" 2>&1
echo ""
echo "--- WatchTower update started $(date '+%Y-%m-%dT%H:%M:%S%z') ---"
echo "parent_pid=${parentPid} dmg=${dmgPath}"

# Wait for the parent app to exit (max 30s). Once it's gone, we own
# /Applications/WatchTower.app — no file locks holding us back.
for i in $(seq 1 60); do
  if ! kill -0 ${parentPid} 2>/dev/null; then
    echo "Parent exited after $((i * 500))ms"
    break
  fi
  sleep 0.5
done

if [ ! -f "${dmgPath}" ]; then
  echo "ERROR: DMG not found at ${dmgPath}"
  exit 1
fi

# Mount the DMG (no Finder window, don't auto-open the volume)
MOUNT_OUTPUT=$(hdiutil attach "${dmgPath}" -nobrowse -noautoopen 2>&1)
echo "$MOUNT_OUTPUT"
MOUNT_POINT=$(echo "$MOUNT_OUTPUT" | grep -E "^/dev/" | grep "/Volumes/" | tail -1 | sed 's/^.*\\(\\/Volumes\\/.*\\)$/\\1/')
if [ -z "$MOUNT_POINT" ] || [ ! -d "$MOUNT_POINT/WatchTower.app" ]; then
  echo "ERROR: failed to find WatchTower.app in mounted DMG (mount=$MOUNT_POINT)"
  hdiutil detach "$MOUNT_POINT" 2>/dev/null || true
  exit 1
fi
echo "Mounted at $MOUNT_POINT"

# Ground-truth OS guard: read the downloaded bundle's own minimum-macOS
# requirement and refuse the swap if this machine can't run it. The
# latest-mac.yml minimumSystemVersion field should stop us ever getting
# here (electron-updater skips such updates), but that field is injected
# by CI and a future Electron bump could forget to raise it — replacing
# a working app with one Gatekeeper refuses to launch is the one failure
# mode this script must never allow.
NEW_MIN=$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$MOUNT_POINT/WatchTower.app/Contents/Info.plist" 2>/dev/null || echo "")
OS_VER=$(sw_vers -productVersion)
if [ -n "$NEW_MIN" ]; then
  HIGHEST=$(printf '%s\\n%s\\n' "$NEW_MIN" "$OS_VER" | sort -V | tail -1)
  if [ "$HIGHEST" = "$NEW_MIN" ] && [ "$NEW_MIN" != "$OS_VER" ]; then
    echo "ERROR: update requires macOS $NEW_MIN but this Mac runs $OS_VER — keeping current version"
    hdiutil detach "$MOUNT_POINT" 2>/dev/null || true
    rm -f "${dmgPath}"
    osascript -e "display notification \\"This update needs macOS $NEW_MIN or newer. Keeping your current version.\\" with title \\"WatchTower update skipped\\"" 2>/dev/null || true
    open "${appPath}"
    exit 1
  fi
fi

# Replace /Applications/WatchTower.app. If the user installed via drag-drop
# the .app is user-writable — we can rm/cp directly. If they used sudo cp
# (root-owned), prompt for admin via osascript.
if [ -w "${appPath}" ] && [ -w "/Applications" ]; then
  echo "Direct write — no admin prompt"
  rm -rf "${appPath}"
  cp -R "$MOUNT_POINT/WatchTower.app" "/Applications/"
  COPY_RC=$?
else
  echo "Admin required — prompting via osascript"
  osascript -e "do shell script \\"rm -rf '${appPath}' && cp -R '$MOUNT_POINT/WatchTower.app' '/Applications/' && xattr -cr '${appPath}'\\" with administrator privileges"
  COPY_RC=$?
fi

if [ $COPY_RC -ne 0 ]; then
  echo "ERROR: copy failed (rc=$COPY_RC)"
  hdiutil detach "$MOUNT_POINT" 2>/dev/null || true
  exit 1
fi

# Strip Gatekeeper quarantine so the new build launches cleanly.
xattr -cr "${appPath}" 2>/dev/null || true

# Detach and clean up the DMG
hdiutil detach "$MOUNT_POINT" 2>/dev/null || true
rm -f "${dmgPath}"

# Relaunch
echo "Relaunching ${appPath}"
open "${appPath}"
echo "--- update completed $(date '+%Y-%m-%dT%H:%M:%S%z') ---"
`;

  fs.writeFileSync(scriptPath, script, { mode: 0o755 });

  const child = spawn('/bin/bash', [scriptPath], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

/**
 * Detect this Mac's arch slice for choosing the right DMG.
 * `process.arch` returns 'arm64' for Apple Silicon, 'x64' for Intel.
 */
function macDmgArch() {
  return process.arch === 'arm64' ? 'arm64' : 'x64';
}

/**
 * Download the latest-version DMG from the v{version} GitHub release and
 * trigger the self-replace script. Returns true on a successful kick-off
 * (the actual install runs after we quit), false on download failure.
 *
 * Use this instead of autoUpdater.quitAndInstall() on macOS.
 */
async function applyMacUpdate(targetVersion, parentWindow, onProgress) {
  if (process.platform !== 'darwin') {
    throw new Error('applyMacUpdate is macOS-only');
  }
  const arch = macDmgArch();
  const dmgFilename = `WatchTower-${targetVersion}-mac-${arch}.dmg`;
  const url = `https://github.com/sinhaankur/WatchTower/releases/download/v${targetVersion}/${dmgFilename}`;
  const cacheDir = path.join(os.homedir(), 'Library', 'Caches', 'WatchTower');
  fs.mkdirSync(cacheDir, { recursive: true });
  const dmgPath = path.join(cacheDir, dmgFilename);

  // Remove any partial download from a previous failed attempt
  try { if (fs.existsSync(dmgPath)) fs.unlinkSync(dmgPath); } catch {}

  console.log(`[WatchTower] Downloading ${url} → ${dmgPath}`);
  try {
    await downloadFile(url, dmgPath, onProgress);
  } catch (err) {
    console.warn('[WatchTower] DMG download failed:', err.message);
    if (parentWindow && !parentWindow.isDestroyed()) {
      dialog.showMessageBox(parentWindow, {
        type: 'error',
        title: 'Download failed',
        message: `Could not download the WatchTower ${targetVersion} installer.`,
        detail: `${err.message}\n\nYou can download it manually from GitHub.`,
        buttons: ['Open Release Page', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
      }).then(({ response }) => {
        if (response === 0) shell.openExternal(`https://github.com/sinhaankur/WatchTower/releases/tag/v${targetVersion}`);
      }).catch(() => {});
    }
    return false;
  }

  console.log('[WatchTower] Spawning updater script — app will quit');
  spawnMacUpdaterScript(dmgPath);
  // Give the spawned script a moment to start before we yank the parent
  await new Promise((r) => setTimeout(r, 250));
  app.quit();
  return true;
}

/**
 * Install the already-downloaded update and restart — the one click behind the
 * tray's "Restart to update" row (Tailscale's model). The download finished in
 * the background (pendingUpdate is set); this just applies it.
 *
 * macOS: the bundle is unsigned, so electron-updater's quitAndInstall silently
 * fails to atomically swap the .app on quit — we use our own DMG self-replace
 * helper (applyMacUpdate) with a dock progress bar so the ~150 MB fetch doesn't
 * look frozen. Other platforms: quitAndInstall (signed NSIS on Windows, etc.).
 */
async function restartToUpdate() {
  const version = pendingUpdate && pendingUpdate.version;
  if (!version) return;
  const isMac = process.platform === 'darwin';
  const releaseUrl = `https://github.com/sinhaankur/WatchTower/releases/tag/v${version}`;

  if (isMac) {
    const progWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const onProgress = (frac) => {
      if (progWin) progWin.setProgressBar(frac > 0 && frac < 1 ? frac : -1);
      try {
        if (tray && !tray.isDestroyed?.()) {
          tray.setToolTip(`WatchTower — installing update ${Math.round(frac * 100)}%`);
        }
      } catch { /* tray optional */ }
    };
    try {
      await applyMacUpdate(version, mainWindow, onProgress);
    } catch (err) {
      console.warn('[WatchTower] restartToUpdate (mac) failed:', err.message);
      if (progWin) progWin.setProgressBar(-1);
      shell.openExternal(releaseUrl);
    }
    return;
  }

  try {
    isQuitting = true;
    autoUpdater.quitAndInstall(false, true);
  } catch (err) {
    console.warn('[WatchTower] restartToUpdate quitAndInstall threw:', err.message);
    shell.openExternal(releaseUrl);
  }
}

/**
 * Fire-and-forget update check called once after the main window is shown.
 * Shows a non-blocking notification dialog; never interrupts the user mid-task.
 *
 * Strategy:
 *  - Packaged build with electron-updater: use autoUpdater (downloads + installs).
 *  - Dev / unpackaged build: fall back to GitHub Releases API — compare versions
 *    and show a dialog with a link to the release page. No auto-install in dev.
 */
async function checkForAppUpdates(win) {
  if (!win || win.isDestroyed()) return;

  // ── Two-stage updater: try the ~1 MB payload path first ────────────────────
  // 'installed'/'already-installed' → nudge to restart, done. 'up-to-date'
  // → nothing to do. 'failed' → discard and retry on the next 4-hour poll;
  // deliberately NOT falling through to the installer flows, so a failed
  // signature can never steer users onto a less-verified update channel.
  // Only 'unavailable'/'incompatible' (release genuinely needs a full
  // installer) continue to the pre-payload flows below.
  if (app.isPackaged) {
    let payloadResult = { status: 'unavailable' };
    try {
      payloadResult = await tryPayloadUpdate();
    } catch (err) {
      console.warn('[WatchTower] payload update check failed:', err.message);
      payloadResult = { status: 'failed', reason: err.message };
    }
    if (payloadResult.status === 'installed' || payloadResult.status === 'already-installed') {
      notifyPayloadReady(payloadResult.version);
      return;
    }
    if (payloadResult.status === 'up-to-date' || payloadResult.status === 'failed') {
      if (payloadResult.reason) {
        console.warn(`[WatchTower] payload update skipped: ${payloadResult.reason}`);
      }
      return;
    }
  }

  // ── Packaged path: electron-updater handles download + install ─────────────
  // Silent by design: download in the background, surface a single
  // non-blocking OS notification when ready, then auto-apply on next
  // quit (autoInstallOnAppQuit=true). No modal dialogs, no
  // "Restart Now / Later" prompt — interrupting the user mid-task to
  // ask about an update is exactly what we want to avoid.
  if (canUseAutoUpdater()) {
    autoUpdater.on('update-available', (info) => {
      console.log(`[WatchTower] Update ${info.version} available — downloading in background`);
    });

    autoUpdater.on('update-downloaded', (info) => {
      // Tailscale-style: the download already happened silently in the
      // background. DON'T interrupt with a modal. Just record that an update is
      // ready and refresh the tray — the menu now shows "Restart to update ·
      // Version X ready", and the user installs on their own schedule with one
      // click. (restartToUpdate() does the actual install.)
      console.log(`[WatchTower] Update ${info.version} downloaded — ready to install on user's command`);
      pendingUpdate = { version: info.version };
      try { refreshTrayMenu(); } catch { /* tray optional */ }
      // A quiet, non-blocking OS notification (not a dialog) so the user knows
      // even if the menu is closed — matches the "ambient, not interrupting" bar.
      try {
        if (Notification.isSupported()) {
          new Notification({
            title: 'WatchTower update ready',
            body: `Version ${info.version} is ready. Click the menu-bar icon → Restart to update.`,
            silent: true,
          }).show();
        }
      } catch { /* notifications optional */ }
    });

    autoUpdater.on('error', (err) => {
      console.warn('[WatchTower] Auto-update check failed:', err.message);
      // Surface to user so silent-failure isn't the default story. We
      // intentionally don't show this on every check — only on errors
      // that happen mid-download (after update-available fired). The
      // initial "no update" check failures are still silent.
      if (mainWindow && !mainWindow.isDestroyed()) {
        const releaseUrl = 'https://github.com/sinhaankur/WatchTower/releases/latest';
        dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Auto-update failed',
          message: 'WatchTower could not finish the update.',
          detail: `${err.message || 'Unknown error.'}\n\nYou can install the latest version manually from GitHub.`,
          buttons: ['Open Release Page', 'Dismiss'],
          defaultId: 0,
          cancelId: 1,
        }).then(({ response }) => {
          if (response === 0) shell.openExternal(releaseUrl);
        }).catch(() => {});
      }
    });

    autoUpdater.checkForUpdates().catch((err) => {
      console.warn('[WatchTower] Auto-update check error:', err.message);
      // Fall through to GitHub API check on electron-updater failure
      checkForUpdatesViaGitHubAPI(win, false);
    });
    return;
  }

  if (app.isPackaged && autoUpdater && !hasAppUpdateConfig()) {
    console.warn('[WatchTower] app-update.yml not found; skipping electron-updater and using GitHub update check fallback.');
  }

  // ── Unpackaged / dev path: GitHub Releases API ─────────────────────────────
  checkForUpdatesViaGitHubAPI(win, false);
}

/**
 * Check for a newer release on GitHub using the public API.
 * @param {BrowserWindow} win   - Parent window for dialogs.
 * @param {boolean} interactive - If true, always show a result dialog (manual check).
 *                                If false, only show a dialog when an update is found.
 */
function checkForUpdatesViaGitHubAPI(win, interactive) {
  if (!win || win.isDestroyed()) return;

  const currentVersion = app.getVersion(); // from desktop/package.json
  const apiUrl = 'https://api.github.com/repos/sinhaankur/WatchTower/releases/latest';

  const options = {
    hostname: 'api.github.com',
    path: '/repos/sinhaankur/WatchTower/releases/latest',
    headers: {
      'User-Agent': `WatchTower-Desktop/${currentVersion}`,
      'Accept': 'application/vnd.github+json',
    },
    timeout: 10000,
  };

  const req = https.get(options, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        if (res.statusCode !== 200) {
          console.warn(`[WatchTower] GitHub update check returned ${res.statusCode}`);
          if (interactive && !win.isDestroyed()) {
            dialog.showMessageBox(win, {
              type: 'info',
              title: 'Update Check',
              message: 'Could not reach GitHub to check for updates.',
              detail: 'Check your internet connection and try again.',
              buttons: ['OK'],
            });
          }
          return;
        }
        const data = JSON.parse(body);
        const latestTag = (data.tag_name || '').replace(/^v/, '');
        const releaseUrl = data.html_url || 'https://github.com/sinhaankur/WatchTower/releases';
        const releaseNotes = (data.body || '').slice(0, 400) || 'See release page for details.';

        if (!latestTag) return;

        const isNewer = compareVersions(latestTag, currentVersion) > 0;

        if (isNewer) {
          if (win.isDestroyed()) return;
          const supportsInAppDownload = canUseAutoUpdater();
          // Update Now is offered in two modes:
          //   - Packaged build: trigger electron-updater's download+install
          //     so the user doesn't have to visit the release page at all.
          //   - Dev clone (./run.sh desktop, npm start): run `git pull`
          //     plus the deps/build steps and restart the app in-place,
          //     so iterating on a dev branch is one click instead of a
          //     terminal session.
          dialog.showMessageBox(win, {
            type: 'info',
            title: 'Update Available',
            message: `WatchTower ${latestTag} is available (you have ${currentVersion})`,
            detail: `${releaseNotes}\n\n` +
              (supportsInAppDownload
                ? 'Click Update Now to download and install in the background.'
                : (app.isPackaged
                  ? 'Click Update Now to open the release page and install the latest package manually.'
                  : 'Click Update Now to git pull + rebuild + restart from this dev clone.')),
            buttons: ['Update Now', 'Open Release Page', 'Later'],
            defaultId: 0,
            cancelId: 2,
          }).then(({ response }) => {
            if (response === 1) {
              shell.openExternal(releaseUrl);
              return;
            }
            if (response === 0) {
              void runUpdateNow(win, releaseUrl);
            }
          });
        } else if (interactive) {
          if (win.isDestroyed()) return;
          dialog.showMessageBox(win, {
            type: 'info',
            title: 'No Update Found',
            message: `WatchTower ${currentVersion} is already up to date.`,
            buttons: ['OK'],
          });
        }
      } catch (e) {
        console.warn('[WatchTower] GitHub update parse error:', e.message);
        if (interactive && !win.isDestroyed()) {
          dialog.showMessageBox(win, {
            type: 'info',
            title: 'Update Check',
            message: 'Could not parse update response from GitHub.',
            buttons: ['OK'],
          });
        }
      }
    });
  });

  req.on('error', (err) => {
    console.warn('[WatchTower] GitHub update check network error:', err.message);
    if (interactive && !win.isDestroyed()) {
      dialog.showMessageBox(win, {
        type: 'info',
        title: 'Update Check',
        message: 'Could not reach GitHub to check for updates.',
        detail: 'Check your internet connection and try again.',
        buttons: ['OK'],
      });
    }
  });

  req.on('timeout', () => {
    req.destroy();
    console.warn('[WatchTower] GitHub update check timed out.');
  });
}

/**
 * Apply an available update.
 *
 * Two execution paths:
 *
 *   - **Packaged build**: hand off to electron-updater. Existing handlers
 *     in checkForAppUpdates wire `update-downloaded` → "Restart Now"
 *     prompt. We just kick off the download and let those hooks fire.
 *
 *   - **Dev clone (unpackaged)**: shell out to ``git pull`` from the repo
 *     root, then ``npm --prefix web install && run build`` so the SPA
 *     bundle reflects the new commit, then `app.relaunch()` + `app.exit()`.
 *     This is what `./run.sh update` does — wired into the UI so the
 *     "click here to update" path doesn't require a terminal.
 *
 * Errors fall back to the release page (same affordance the user had
 * before this button existed).
 */
async function runUpdateNow(win, releaseUrl) {
  if (app.isPackaged) {
    // Payload path first — the same ~1 MB update as the background check,
    // but user-initiated, so respond with dialogs rather than passive
    // notifications.
    let payloadResult = { status: 'unavailable' };
    try {
      payloadResult = await tryPayloadUpdate();
    } catch (err) {
      payloadResult = { status: 'failed', reason: err.message };
    }
    if (payloadResult.status === 'installed' || payloadResult.status === 'already-installed') {
      const { response } = await dialog.showMessageBox(win, {
        type: 'info',
        title: 'Update ready',
        message: `WatchTower ${payloadResult.version} is ready to install.`,
        detail: 'Restart WatchTower to finish updating — it takes a few seconds.',
        buttons: ['Restart Now', 'Later'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) {
        relaunchAppCleanEnv();
        app.quit();
      }
      return;
    }
    if (payloadResult.status === 'failed') {
      // The user clicked a button — a silent no-op would read as broken.
      // Manual fallback to the release page is fine here: it's the user's
      // deliberate choice, not an automated downgrade of the update channel.
      await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Update failed',
        message: 'WatchTower could not download and verify the update.',
        detail: `${payloadResult.reason || 'Unknown error.'}\n\nIt will retry automatically, or you can install the latest version from GitHub.`,
        buttons: ['Open Release Page', 'Close'],
        defaultId: 0,
        cancelId: 1,
      }).then(({ response }) => {
        if (response === 0) shell.openExternal(releaseUrl);
      });
      return;
    }
    // 'unavailable' / 'incompatible' / 'up-to-date' → the existing full-
    // installer flows below handle it.
    if (!canUseAutoUpdater()) {
      shell.openExternal(releaseUrl);
      return;
    }
    try {
      // checkForUpdates() emits 'update-available' which the listener
      // installed in checkForAppUpdates() will pick up. Once downloaded,
      // it shows the "Restart Now" prompt.
      await autoUpdater.checkForUpdates();
      dialog.showMessageBox(win, {
        type: 'info',
        title: 'Updating WatchTower',
        message: 'Downloading update in the background.',
        detail: "You'll be prompted to restart when the download completes.",
        buttons: ['OK'],
      });
    } catch (err) {
      console.warn('[WatchTower] autoUpdater download failed:', err.message);
      shell.openExternal(releaseUrl);
    }
    return;
  }

  // Dev clone path — run `git pull`, install, build, relaunch.
  const repoRoot = path.resolve(__dirname, '..');
  const gitDir = path.join(repoRoot, '.git');
  if (!fs.existsSync(gitDir)) {
    dialog.showMessageBox(win, {
      type: 'warning',
      title: 'Update Now unavailable',
      message: 'This install is not a git clone — open the release page to download the new installer.',
      buttons: ['Open Release Page', 'Cancel'],
      defaultId: 0,
    }).then(({ response }) => {
      if (response === 0) shell.openExternal(releaseUrl);
    });
    return;
  }

  // Run `./run.sh update` — handles git pull + reinstall + rebuild.
  const updateScript = path.join(repoRoot, 'run.sh');
  if (!fs.existsSync(updateScript)) {
    shell.openExternal(releaseUrl);
    return;
  }

  // Show a non-cancellable progress dialog while the update runs. Don't
  // try to make this fancy — the script is the source of truth.
  const progressMsg = dialog.showMessageBox(win, {
    type: 'info',
    title: 'Updating WatchTower',
    message: 'Pulling latest changes and rebuilding…',
    detail: 'This may take a minute on first run. The app will restart automatically.',
    buttons: [],
  });

  try {
    await new Promise((resolve, reject) => {
      const child = spawn('bash', [updateScript, 'update'], {
        cwd: repoRoot,
        env: process.env,
        stdio: 'pipe',
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`run.sh update exited with code ${code}: ${stderr.slice(-500)}`));
      });
      child.on('error', reject);
    });
    // Give the dialog a moment to dismiss before we relaunch.
    await new Promise((r) => setTimeout(r, 200));
    relaunchAppCleanEnv();
    app.exit(0);
  } catch (err) {
    console.error('[WatchTower] Update Now failed:', err.message);
    dialog.showErrorBox(
      'Update Now failed',
      `${err.message}\n\nFalling back to the release page so you can install manually.`
    );
    shell.openExternal(releaseUrl);
  }

  // Mark the dialog promise as awaited even if the user is fast (rare,
  // since stdio buffering keeps this around for at least a few seconds).
  void progressMsg;
}


/**
 * Simple semver comparison. Returns 1 if a > b, -1 if a < b, 0 if equal.
 * Handles versions like "1.2.3", "1.2.3-beta.1".
 */
function compareVersions(a, b) {
  const parse = (v) => v.replace(/[^0-9.]/g, '').split('.').map(Number);
  const [aParts, bParts] = [parse(a), parse(b)];
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const diff = (aParts[i] || 0) - (bParts[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}


// ── GPU / Renderer stability flags ──────────────────────────────────────────
// Must be set before app.whenReady().
//
// On Linux the correct GPU strategy depends on display server and architecture:
//
//   Wayland  — each app has an isolated GPU context; no workarounds needed.
//              Enable native Wayland window decorations and auto-select backend.
//
//   X11 / ARM / no-gpu — use SwiftShader software rendering via
//              disableHardwareAcceleration(). NVIDIA driver 500+ on kernel 6.x
//              crashes the Chromium GPU process (SIGSEGV in SharedImageStub)
//              regardless of EGL/ANGLE/sandbox flags. SwiftShader is bundled
//              in Electron, renders the UI correctly, and avoids the crash
//              entirely. For a dashboard app the CPU rendering overhead is
//              negligible. ARM (Pi) and headless also use this path.
if (process.platform === 'linux') {
  // Disable Chromium's Linux sandbox layers.
  //
  // On kernel 6.x (notably 6.17 on Ubuntu 24.04) Electron 31's namespace +
  // seccomp sandbox aborts every renderer with ESRCH ("Creating shared
  // memory in /tmp/... failed: No such process") before the page can load,
  // so the user sees no window at all when launching the app — only the
  // splash + zygote/gpu helper processes start. The chrome-sandbox SUID
  // helper is also frequently missing the SUID bit in npm-installed
  // node_modules, AppImage runs, Snap/Flatpak, or distros that disable
  // unprivileged user namespaces. All four flags are required together;
  // --no-sandbox alone is not enough on kernel 6.17. Disabling the sandbox
  // is safe for WatchTower because the window only loads local, trusted
  // content (the bundled frontend on 127.0.0.1).
  //
  // These switches must be set before app.whenReady().
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-setuid-sandbox');
  app.commandLine.appendSwitch('disable-namespace-sandbox');
  app.commandLine.appendSwitch('disable-seccomp-filter-sandbox');

  if (process.env.WAYLAND_DISPLAY && !process.argv.includes('--no-gpu') && process.env.WATCHTOWER_NO_GPU !== '1') {
    // Wayland: native GPU isolation — no further workarounds needed.
    app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations');
    app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  } else {
    // X11, ARM, explicit --no-gpu / WATCHTOWER_NO_GPU=1:
    // Use SwiftShader (CPU software renderer bundled in Electron).
    // Avoids all GPU driver crashes on NVIDIA 500+ + kernel 6.x + X11.
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('disable-gpu');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
    app.commandLine.appendSwitch('disable-dev-shm-usage');
  }
}

const HOST = '127.0.0.1';
const FRONTEND_PORT = 5222;
// Mutable so launch() can shift to a fallback when 8000 is taken (Docker
// Desktop, jupyter, etc). All references in the file read the current
// value, so the CSP, OAuth allowlist, main-window URL, and uvicorn
// --port argument all follow automatically.
let BACKEND_PORT = 8000;
const BACKEND_PORT_DEFAULT = 8000;
const BACKEND_PORT_FALLBACK_RANGE = 10; // try 8000..8009

/**
 * Find all PIDs listening on `port`, kill them (SIGTERM then SIGKILL),
 * and wait for the port to be released before returning.
 *
 * Works on Linux (uses `ss`) and macOS (uses `lsof`).
 * On Windows it uses `netstat` + `taskkill`.
 * Safe no-op if nothing is on the port.
 */
async function killPortProcesses(port) {

  /** Return an array of integer PIDs listening on the given port. */
  function findPids(p) {
    try {
      if (process.platform === 'win32') {
        // netstat -ano | findstr ":PORT "
        const out = execSync(`netstat -ano | findstr ":${p} "`, { timeout: 3000 }).toString();
        const pids = new Set();
        for (const line of out.split('\n')) {
          const m = line.trim().match(/LISTENING\s+(\d+)/);
          if (m) pids.add(Number(m[1]));
        }
        return [...pids];
      } else {
        // Try lsof first (available on macOS and most Linux distros).
        try {
          const out = execSync(`lsof -ti tcp:${p} 2>/dev/null`, { timeout: 3000 }).toString();
          return out.trim().split('\n').filter(Boolean).map(Number);
        } catch {}
        // Fallback: ss (Linux only).
        try {
          const out = execSync(`ss -tlnp "sport = :${p}" 2>/dev/null`, { timeout: 3000 }).toString();
          const pids = new Set();
          for (const m of out.matchAll(/pid=(\d+)/g)) pids.add(Number(m[1]));
          return [...pids];
        } catch {}
      }
    } catch {}
    return [];
  }

  const pids = findPids(port);
  if (pids.length === 0) return;   // port is free — nothing to do

  console.log(`[WatchTower] Port ${port} occupied by PID(s) ${pids.join(', ')} — killing…`);

  for (const pid of pids) {
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(pid), '/F'], { timeout: 3000 });
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch { /* process may have already exited */ }
  }

  // Give processes up to 2 s to die; escalate to SIGKILL if still alive (Unix only).
  if (process.platform !== 'win32') {
    await new Promise(r => setTimeout(r, 800));
    for (const pid of pids) {
      const stillAlive = findPids(port).includes(pid);
      if (stillAlive) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
  }

  // Wait for the OS to release the port (up to 3 s).
  const deadline = Date.now() + 3000;
  await new Promise(resolve => {
    const poll = () => {
      const probe = net.createConnection({ host: HOST, port }, () => { probe.destroy(); });
      probe.on('error', (err) => {
        if (err.code === 'ECONNREFUSED') {
          resolve();  // port is free
        } else if (Date.now() < deadline) {
          setTimeout(poll, 200);
        } else {
          resolve();  // give up waiting, try to bind anyway
        }
      });
      probe.on('connect', () => {
        probe.destroy();
        if (Date.now() < deadline) setTimeout(poll, 200); else resolve();
      });
    };
    poll();
  });

  console.log(`[WatchTower] Port ${port} is now free.`);
}

/**
 * Resolve a writable directory for the backend's data files (SQLite DB,
 * Fernet secret key, etc.). Honours WATCHTOWER_DATA_DIR if set, else
 * defaults to ~/.watchtower (always writable; same place
 * `_ensure_secret_key()` already uses).
 */
function writableDataDir() {
  const explicit = process.env.WATCHTOWER_DATA_DIR;
  if (explicit) return explicit;
  const home = process.env.HOME || process.env.USERPROFILE || os.tmpdir();
  return path.join(home, '.watchtower');
}

/**
 * Resolve where the SPA bundle (web/dist) lives.
 *
 * Priority:
 *   1. dev-clone path: <repoRoot>/web/dist — used when running from a
 *      source checkout (./run.sh desktop).
 *   2. extraResources path: <process.resourcesPath>/web-dist — used when
 *      running from a packaged AppImage / dmg / nsis. electron-builder
 *      copies web/dist into resources/web-dist (see
 *      desktop/package.json's `extraResources`).
 *
 * Without (2), a packaged build would have no SPA at all — the
 * pip-installed watchtower wheel doesn't include web/dist, and the
 * relative-path fallback in `api/__init__.py:_WEB_DIST` would
 * resolve to a missing site-packages/web/dist.
 */
function resolveWebDist() {
  const devPath = path.join(repoRoot, 'web', 'dist');
  if (fs.existsSync(path.join(devPath, 'index.html'))) return devPath;
  const packagedPath = path.join(process.resourcesPath || '', 'web-dist');
  if (fs.existsSync(path.join(packagedPath, 'index.html'))) return packagedPath;
  // Returning the dev path as the last resort lets the backend fall back
  // to its JSON health response gracefully if neither location exists.
  return devPath;
}

// Where to find the Python backend + the SPA bundle. Resolution order:
//   1. WATCHTOWER_APP_DIR env override — explicit user choice (e.g. point
//      a packaged AppImage at a separately-installed dev clone).
//   2. ../ relative to main.js — the dev-clone layout (~/.../WatchTower/desktop/main.js
//      → repoRoot = ~/.../WatchTower/). Works when running from source.
//
// For packaged builds the relative-path resolution lands INSIDE the asar,
// where there's no .venv or web/dist. resolvePython() and resolveWebRoot()
// fall back to a system Python and to a per-user data directory (~/.watchtower)
// so the AppImage works even without a source clone.
const repoRoot = process.env.WATCHTOWER_APP_DIR || path.resolve(__dirname, '..');
const webRoot = path.join(repoRoot, 'web');
const pythonUnix = path.join(repoRoot, '.venv', 'bin', 'python');
const pythonWin = path.join(repoRoot, '.venv', 'Scripts', 'python.exe');

// ── .env loading + PATH augmentation ────────────────────────────────────────
// Electron does NOT inherit the shell's PATH on macOS / Linux, and it does
// NOT auto-load a .env file the way `run.sh` does. The two consequences for
// users:
//
//  1. The integrations probe in watchtower.api.runtime can't find binaries
//     installed by the OS GUI (e.g. macOS Tailscale.app drops its CLI in
//     /usr/local/bin or /Applications/Tailscale.app/Contents/MacOS) so the
//     dashboard reports "Tailscale not connected" even when `tailscale up`
//     succeeded in a Terminal.
//
//  2. Auth env vars set in the repo .env (e.g. WATCHTOWER_GITHUB_DEVICE_CLIENT_ID,
//     GITHUB_OAUTH_CLIENT_ID/SECRET, WATCHTOWER_GHE_HOST) never reach the
//     spawned Python backend, so /api/auth/status reports nothing as
//     configured and the "Sign in with GitHub" button is rendered disabled.
//
// We fix both before runtimeApiToken is computed (so .env-supplied
// WATCHTOWER_API_TOKEN wins over the random fallback).

function loadDotEnvIntoProcess(envPath) {
  if (!envPath || !fs.existsSync(envPath)) return;
  let raw;
  try { raw = fs.readFileSync(envPath, 'utf8'); } catch { return; }
  // Minimal KEY=VALUE parser. Strips quotes, skips comments / blanks.
  // Does NOT handle multi-line values or shell expansion — keep it
  // dependency-free; users with complex .env should set vars in the
  // shell or systemd unit.
  for (const lineRaw of raw.split(/\r?\n/)) {
    const line = lineRaw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadDotEnvIntoProcess(path.join(repoRoot, '.env'));

function augmentPathForSpawnedTools() {
  // Common locations where CLI tools end up but which Electron's spawned
  // children won't see by default. Order matters — first match wins, so
  // user-installed brew binaries override system /usr/bin equivalents.
  const extras = process.platform === 'darwin'
    ? [
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        '/usr/local/sbin',
        '/Applications/Tailscale.app/Contents/MacOS',
        '/Applications/Docker.app/Contents/Resources/bin',
        '/Applications/Podman Desktop.app/Contents/Resources/bin',
      ]
    : process.platform === 'linux'
      ? [
          '/usr/local/bin',
          '/usr/local/sbin',
          path.join(os.homedir(), '.local', 'bin'),
          '/snap/bin',
        ]
      : [
          // Windows Tailscale default install dir
          'C:\\Program Files\\Tailscale',
          'C:\\Program Files (x86)\\Tailscale',
        ];
  const sep = process.platform === 'win32' ? ';' : ':';
  const current = (process.env.PATH || '').split(sep).filter(Boolean);
  const merged = [...current];
  for (const dir of extras) {
    if (!merged.includes(dir)) merged.push(dir);
  }
  process.env.PATH = merged.join(sep);
}

augmentPathForSpawnedTools();

const runtimeApiToken = process.env.WATCHTOWER_API_TOKEN || `wt-${crypto.randomBytes(24).toString('hex')}`;

function isGithubOauthConfigured() {
  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID || process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET || process.env.GITHUB_CLIENT_SECRET;
  return Boolean(clientId && clientSecret);
}

function shouldAutoAuthDesktop() {
  // Explicit override for local/dev automation.
  if (process.env.WATCHTOWER_DESKTOP_AUTO_AUTH === '1') return true;
  if (process.env.WATCHTOWER_DESKTOP_AUTO_AUTH === '0') return false;
  // Default behavior:
  // - OAuth configured => require per-user login.
  // - OAuth not configured => keep bootstrap token login for local usability.
  return !isGithubOauthConfigured();
}

// Resolve the best available icon for this platform.
const iconsDir = path.join(__dirname, 'build', 'icons');

function isLoadableImage(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    const img = nativeImage.createFromPath(filePath);
    return !img.isEmpty();
  } catch {
    return false;
  }
}

function resolveAppIcon() {
  // Only offer formats the current OS can actually load.
  const candidates =
    process.platform === 'darwin'
      ? [path.join(iconsDir, 'app.icns'), path.join(iconsDir, 'favicon-128.png')]
      : process.platform === 'win32'
      ? [path.join(iconsDir, 'app.ico'), path.join(iconsDir, 'favicon-128.png')]
      : /* linux / other */
        [path.join(iconsDir, 'favicon-128.png'), path.join(iconsDir, 'favicon-96.png')];
  for (const f of candidates) {
    if (isLoadableImage(f)) return f;
  }
  return undefined;
}
const APP_ICON = resolveAppIcon();

// ── Single-instance lock ─────────────────────────────────────────────────────

// Expose the per-launch API token to the renderer via synchronous IPC.
// The preload script calls this before React boots so the token is already
// in localStorage when the first useEffect runs.
//
// Token injection is safe only when:
//   (a) WATCHTOWER_API_TOKEN was explicitly set in the environment (user knows it), OR
//   (b) Electron spawned the backend itself (so runtimeApiToken is guaranteed to match).
ipcMain.on('wt:getAuthBootstrap', (event) => {
  const tokenIsKnown = Boolean(process.env.WATCHTOWER_API_TOKEN) || electronSpawnedBackend;
  event.returnValue = {
    autoAuth: shouldAutoAuthDesktop(),
    apiToken: tokenIsKnown ? runtimeApiToken : null,
  };
});

// Prevents a second Electron process from opening a duplicate splash window.
//
// Stale-lock self-healing: if a previous instance died abnormally (kill -9,
// OOM, segfault, system crash), the SingletonLock symlink in
// ~/.config/<app>/ keeps pointing at a dead PID. New launches then fail
// requestSingleInstanceLock(), schedule app.quit(), and the splash flashes
// for a few seconds before the app silently dies. That symptom is exactly
// what users hit when they say "the splash opens then disappears" — the
// most common cause of "WatchTower won't launch" reports we've seen.
//
// The fix: if the lock is held, parse the PID out of the SingletonLock
// symlink target ("hostname-PID" format), check if that PID is alive, and
// if it isn't, remove the stale symlinks and try the lock again.
//
// We do NOT force-clear if the PID is alive (that would race with a real
// running instance and the second-instance handler would be the right
// path anyway).
function tryAcquireSingletonLock() {
  if (app.requestSingleInstanceLock()) return true;

  // Lock denied. Inspect the SingletonLock symlink target.
  const userDataDir = app.getPath('userData');
  const lockLink = path.join(userDataDir, 'SingletonLock');
  let staleClearable = false;
  try {
    const target = fs.readlinkSync(lockLink);
    // Format on Linux: "<hostname>-<pid>". Pull the trailing PID.
    const match = String(target).match(/-(\d+)$/);
    const pid = match ? Number(match[1]) : null;
    if (pid && pid > 0) {
      // process.kill with signal 0 throws if the PID isn't alive (or
      // if we don't own it). For our purposes, "throws" = "stale".
      try {
        process.kill(pid, 0);
      } catch {
        staleClearable = true;
      }
    } else {
      // Couldn't parse a PID; treat as stale rather than leaving the
      // user stuck with a flashing-splash forever.
      staleClearable = true;
    }
  } catch (err) {
    if (err && err.code === 'EINVAL') {
      // Not a symlink — we can't introspect, but if a regular file is
      // here without a corresponding live process, treating it as
      // stale is the right call. The worst case is a benign retry.
      staleClearable = true;
    } else if (err && err.code !== 'ENOENT') {
      // ENOENT means there's no lock to clear — falling through means
      // the caller will see the lock denial and quit, which is correct.
      console.warn('[WatchTower] SingletonLock readlink failed:', err.message);
    }
  }

  if (!staleClearable) return false;

  // Remove the stale set and retry. We delete all three Singleton*
  // entries because Electron treats them as a triple — leaving any one
  // behind makes the next requestSingleInstanceLock fail again.
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { fs.unlinkSync(path.join(userDataDir, name)); } catch { /* ENOENT etc. */ }
  }
  console.warn('[WatchTower] cleared stale SingletonLock from a dead prior instance');
  return app.requestSingleInstanceLock();
}

const gotSingleInstanceLock = tryAcquireSingletonLock();
if (!gotSingleInstanceLock) {
  // Another instance is genuinely running. The original receives a
  // 'second-instance' event below and brings its window forward.
  // Use exit(0) instead of quit() so this duplicate process dies
  // immediately — quit() schedules an async teardown which on Windows
  // can let `app.whenReady()` still fire, briefly creating a second
  // splash window before quit propagates. exit(0) terminates now.
  app.exit(0);
}

/**
 * Reliably bring a hidden / minimized / backgrounded BrowserWindow to
 * the foreground. The naive `win.show(); win.focus()` pattern is
 * silently ignored on Windows + sometimes Linux because Win32's
 * SetForegroundWindow has aggressive focus-stealing prevention — the
 * window is technically shown but stays behind whatever the user was
 * looking at, so clicking the tray icon or relaunching the app
 * appears to do nothing. The alwaysOnTop true→false toggle is the
 * standard Electron workaround. macOS doesn't need it (Dock activation
 * handles foregrounding correctly), so we keep that path clean.
 */
function bringWindowToFront(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  if (process.platform !== 'darwin') {
    win.setAlwaysOnTop(true);
    win.setAlwaysOnTop(false);
  }
  win.focus();
}

app.on('second-instance', (event, argv) => {
  // Diagnostic: confirms the original instance received the event
  // (rules out "is the second-instance handler even firing?" when
  // users report "clicking the icon does nothing"). argv is shown so
  // future protocol-handler / deep-link work can use it.
  appendDiagnostic('second-instance', `received argv=${JSON.stringify(argv || [])}`);
  if (mainWindow && !mainWindow.isDestroyed()) {
    bringWindowToFront(mainWindow);
    return;
  }
  // Original instance lost its main window (e.g., loadURL failed and
  // the window was closed). Recreate the launch flow from scratch
  // rather than leaving the user stuck with a tray-only zombie.
  appendDiagnostic('second-instance', 'mainWindow missing — relaunching');
  launch().catch((err) =>
    appendDiagnostic('second-instance.relaunch.failure', err && err.stack ? err.stack : String(err))
  );
});

let backendProcess;
let frontendProcess;
let staticServer;   // Node http.Server for pre-built static files
let splashWindow;
let mainWindow;
let tray = null;
// True when this Electron process started the backend itself.
// Only then is runtimeApiToken guaranteed to match the running server.
let electronSpawnedBackend = false;
let isQuitting = false;
// Set when electron-updater has downloaded an update in the background. The tray
// menu reads this to show Tailscale's "Restart to update · Version X ready" row
// instead of nagging with a dialog. { version } or null.
let pendingUpdate = null;

// MIME types for the built-in static file server
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.woff': 'font/woff',
  '.woff2':'font/woff2',
  '.ttf':  'font/ttf',
  '.webp': 'image/webp',
  '.txt':  'text/plain',
};

/**
 * Serve web/dist/ as a fast static HTTP server with an /api proxy.
 * Starts in <100 ms — no Vite JIT compilation.
 */
function startStaticServer(distDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];

      // Proxy /api/* requests to the backend
      if (urlPath.startsWith('/api')) {
        const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        const opts = {
          hostname: HOST,
          port: BACKEND_PORT,
          path: urlPath + query,
          method: req.method,
          headers: { ...req.headers, host: `${HOST}:${BACKEND_PORT}` },
        };
        const proxy = http.request(opts, (upstream) => {
          res.writeHead(upstream.statusCode, upstream.headers);
          upstream.pipe(res, { end: true });
        });
        proxy.on('error', () => { res.writeHead(502); res.end('Bad Gateway'); });
        req.pipe(proxy, { end: true });
        return;
      }

      // Static files with SPA fallback
      // Resolve and guard against path traversal (e.g. /../../../etc/passwd)
      const resolved = path.resolve(distDir, urlPath.replace(/^\//, ''));
      let filePath = resolved.startsWith(distDir + path.sep) || resolved === distDir
        ? resolved
        : path.join(distDir, 'index.html');
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(distDir, 'index.html');
      }

      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_TYPES[ext] || 'application/octet-stream';
      const isIndex = filePath.endsWith('index.html');

      // Security headers on every response
      const securityHeaders = {
        'Content-Type': mime,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        // Tight CSP: same-origin only; connect-src allows localhost API
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
          `connect-src 'self' http://${HOST}:${BACKEND_PORT} ws://${HOST}:${BACKEND_PORT}; img-src 'self' data:; font-src 'self' data:;`,
        // No caching for index.html (always re-check); long-lived cache for hashed assets
        'Cache-Control': isIndex
          ? 'no-store'
          : 'public, max-age=31536000, immutable',
      };

      let stat;
      try { stat = fs.statSync(filePath); } catch {
        res.writeHead(404, securityHeaders);
        res.end('Not found');
        return;
      }

      res.writeHead(200, { ...securityHeaders, 'Content-Length': stat.size });
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(filePath).pipe(res);
    });

    server.listen(FRONTEND_PORT, HOST, () => resolve(server));
    server.on('error', reject);

    // Proxy WebSocket upgrade requests (e.g. /api/ws/builds/…/logs) to the backend.
    server.on('upgrade', (req, socket, head) => {
      const urlPath = (req.url || '/').split('?')[0];
      if (!urlPath.startsWith('/api')) {
        socket.destroy();
        return;
      }
      const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      const opts = {
        hostname: HOST,
        port: BACKEND_PORT,
        path: urlPath + query,
        headers: { ...req.headers, host: `${HOST}:${BACKEND_PORT}` },
      };
      const proxyReq = http.request(opts);
      proxyReq.on('upgrade', (_proxyRes, proxySocket, proxyHead) => {
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
        );
        if (proxyHead && proxyHead.length) proxySocket.unshift(proxyHead);
        proxySocket.pipe(socket);
        socket.pipe(proxySocket);
        proxySocket.on('error', () => socket.destroy());
        socket.on('error', () => proxySocket.destroy());
      });
      proxyReq.on('error', () => socket.destroy());
      proxyReq.end();
    });
  });
}

/**
 * Pick a Python interpreter that has the watchtower backend importable.
 *
 * Resolution order:
 *   1. Project-local `.venv/bin/python` — present in dev clones; preferred
 *      because it has the exact pinned dependency versions.
 *   2. `WATCHTOWER_PYTHON` env override — explicit user choice.
 *   3. System `python3` / `python` — covers users who installed the
 *      backend via `pip install watchtower-podman` system-wide. We
 *      probe `import watchtower` to confirm the package is reachable
 *      before trusting it; otherwise the spawn would later fail with a
 *      cryptic ModuleNotFoundError.
 *   4. Return null — signals "no python found" to startBackend(), which
 *      raises a clean dialog telling the user how to install the deps.
 */
/**
 * On macOS, `/usr/bin/python3` is a stub that pops up the Xcode Command
 * Line Tools installer dialog when invoked from a GUI app *that doesn't
 * have CLT installed*. The dialog spawn surfaces in our caller as
 * `Error: spawn /Applications/Xcode.app ENOENT` (or similar), with the
 * error originating BEFORE execSync's own try/catch can absorb it —
 * crashing the Electron main process with the dreaded "A JavaScript
 * error occurred" dialog.
 *
 * This helper detects the stub and refuses to probe it. We can tell
 * because:
 *   - The path is /usr/bin/python3 (not /usr/local/bin/, /opt/homebrew/,
 *     pyenv, asdf, or anywhere a real Python lives).
 *   - `xcode-select -p` returns exit code 2 (no developer tools chosen)
 *     OR the path it returns is the CLT placeholder.
 *
 * Cheaper approximation: if we see /usr/bin/python3 AND `xcode-select
 * --print-path` exits non-zero, treat it as the stub. Skipping it means
 * the candidate loop falls through and `startBackend()` shows a friendly
 * "install Python" dialog — much better UX than a crash.
 */
function isMacOSPythonStub(absolutePath) {
  if (process.platform !== 'darwin') return false;
  if (absolutePath !== '/usr/bin/python3') return false;
  try {
    // -p exits 0 with the path on success, non-zero (or stderr) when no
    // CLT/Xcode is selected. Either way, if we get a clean exit we trust
    // /usr/bin/python3 to work; if we don't, treat it as the stub.
    execSync('xcode-select --print-path', { stdio: 'ignore', timeout: 2000 });
    return false;
  } catch {
    return true; // CLT not installed → /usr/bin/python3 is the stub
  }
}

/**
 * Run a probe command but treat any spawn-level error (ENOENT, EACCES,
 * the macOS stub crash, Windows "App not found" dialog) as a soft miss.
 * Without this wrapper, those errors escape as unhandled exceptions and
 * crash the Electron main process before the candidate loop can move on.
 */
function probePythonCandidate(cmd) {
  try {
    execSync(`${cmd} -c "import sys; import watchtower; raise SystemExit(0 if sys.version_info >= (3,10) else 1)"`, {
      stdio: 'ignore',
      timeout: 5000,
      // shell:false keeps the spawn synchronous and bounded — `cmd` is
      // an inline arg list, never user-provided, so there's no
      // injection risk to worry about.
    });
    return true;
  } catch {
    return false;
  }
}

function resolvePython() {
  // ── 1. Bundled Python (highest priority for packaged builds) ─────────────
  // 1.11+ ships a self-contained Python interpreter inside the .app at
  // Resources/python/. Looking here FIRST removes the dependency on a
  // user-installed pipx venv that can vanish, get nuked, or point at a
  // different Python version. End users never have to install Python.
  //
  // 1.12.1+: actually probe the bundle for importability rather than
  // trusting that the binary exists. v1.12.0 shipped a broken Mac DMG
  // where electron-builder dropped some site-packages directories
  // entirely (pydantic_core was missing) — the binary loaded but
  // crashed at import. Without this probe, every user would have hit
  // the broken bundle and the only escape was `rm -rf` from a terminal.
  // probePythonCandidate runs `import watchtower` which exercises every
  // critical dep; a broken bundle fails the probe and we fall through
  // to dev/pipx/system Python below.
  if (app.isPackaged && process.resourcesPath) {
    const bundled = process.platform === 'win32'
      ? path.join(process.resourcesPath, 'python', 'python.exe')
      : path.join(process.resourcesPath, 'python', 'bin', 'python3');
    if (fs.existsSync(bundled)) {
      if (probePythonCandidate(bundled)) {
        return bundled;
      }
      console.warn(
        `[WatchTower] Bundled Python at ${bundled} exists but fails ` +
        `import watchtower probe — falling back to system/pipx Python. ` +
        `This usually means a partial/broken DMG install; reinstalling ` +
        `the latest version from GitHub Releases will fix it.`
      );
      appendDiagnostic(
        'python.bundled-broken',
        `bundled python at ${bundled} failed importability probe`
      );
    }
  }

  // ── 2. Dev-clone .venv ───────────────────────────────────────────────────
  // When running from a source checkout (npm start), the developer's
  // .venv is the right answer. Skipped in packaged builds since the
  // bundled Python above always exists.
  if (fs.existsSync(pythonUnix)) return pythonUnix;
  if (fs.existsSync(pythonWin)) return pythonWin;

  // ── 3. Explicit override ─────────────────────────────────────────────────
  const explicit = process.env.WATCHTOWER_PYTHON;
  if (explicit && fs.existsSync(explicit)) return explicit;

  // ── 4. Pipx-managed WatchTower install (legacy fallback) ─────────────────
  // Pre-1.11 .app builds shipped without a bundled Python and required a
  // sibling `pipx install watchtower-podman`. We still check this so an
  // upgrader who deletes the new bundle directory by mistake doesn't end
  // up with a non-functional app, but it's no longer the recommended
  // path — the bundled Python above is.
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const pipxPython = path.join(home, '.local', 'pipx', 'venvs', 'watchtower-podman', 'bin', 'python');
  if (fs.existsSync(pipxPython) && probePythonCandidate(pipxPython)) return pipxPython;

  // ── 5. System Python (last resort) ───────────────────────────────────────
  // On macOS we filter out the /usr/bin/python3 stub so the GUI doesn't
  // pop the Command Line Tools installer mid-launch.
  const candidates = process.platform === 'win32'
    ? ['python3.exe', 'python.exe', 'python']
    : [
        '/opt/homebrew/bin/python3.12',
        '/opt/homebrew/bin/python3.11',
        '/usr/local/bin/python3.12',
        '/usr/local/bin/python3.11',
        'python3',
        'python',
      ];

  for (const cmd of candidates) {
    if (process.platform === 'darwin' && cmd === 'python3') {
      if (isMacOSPythonStub('/usr/bin/python3')) {
        continue;
      }
    }
    if (probePythonCandidate(cmd)) return cmd;
  }
  return null; // surfaced as a clear dialog in startBackend()
}

// ── Two-stage updater: payload boot selection (phase 2) ─────────────────────
// docs/DESKTOP_TWO_STAGE_UPDATER.md. A payload is a per-release,
// arch-independent copy of the backend + SPA (watchtower/ + web-dist/ +
// payload.json) living in ~/.watchtower/payloads/<version>/ — installed by
// the phase-3 downloader, or dropped there by hand for testing. Booting one
// is the SAME backend spawn with --app-dir pointed at the payload dir
// (uvicorn sys.path-inserts it ahead of the bundled site-packages copy) and
// WATCHTOWER_WEB_DIST pointed at its web-dist/.
//
// Payloads are only ever considered in packaged builds; dev clones and
// `WATCHTOWER_DISABLE_PAYLOADS=1` (the kill switch) ignore them entirely.

let activePayloadVersion = null; // set once a payload passes the health gate

function payloadsRoot() {
  return path.join(writableDataDir(), 'payloads');
}

function shellRuntimeFingerprint() {
  // Written into the bundle by scripts/build-python-bundle.sh. Absent on
  // dev clones and pre-payload shells — in both cases payloads are
  // ineligible because dependency compatibility can't be proven.
  if (!app.isPackaged || !process.resourcesPath) return null;
  try {
    return JSON.parse(fs.readFileSync(
      path.join(process.resourcesPath, 'python', 'runtime-fingerprint.json'), 'utf8'
    ));
  } catch {
    return null;
  }
}

function readPayloadState() {
  try {
    return JSON.parse(fs.readFileSync(path.join(payloadsRoot(), 'state.json'), 'utf8')) || {};
  } catch {
    return {};
  }
}

/**
 * Forward-only floor: record the highest payload version that ever passed
 * the health gate. Anything older is excluded from future selection, so a
 * DB that newer code migrated forward can never be booted by older payload
 * code — the "Can't locate revision" crash is prevented by construction,
 * not just detected after the fact.
 */
function recordHealthyPayload(version) {
  const state = readPayloadState();
  if (state.lastHealthyVersion && compareVersions(version, state.lastHealthyVersion) <= 0) return;
  state.lastHealthyVersion = version;
  try {
    fs.mkdirSync(payloadsRoot(), { recursive: true });
    fs.writeFileSync(path.join(payloadsRoot(), 'state.json'), JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn(`[WatchTower] could not persist payload state: ${err.message}`);
  }
}

function quarantinePayload(dir, reason) {
  // One strike: a payload that fails its health gate is never tried again.
  // The marker keeps the evidence (reason + timestamp) for diagnostics.
  try {
    fs.writeFileSync(
      path.join(dir, '.quarantined'),
      JSON.stringify({ reason: String(reason), at: new Date().toISOString() }, null, 2)
    );
  } catch { /* unwritable payload dir — selection still skips it next time via fingerprint/floor */ }
}

/**
 * Pick which payloads are eligible to boot, newest first, capped at two
 * (newest + one fallback — everything older is quarantined, below the
 * healthy floor, or superseded). Returns [] whenever payloads don't apply;
 * the caller then boots the built-in backend exactly as before.
 */
function selectPayloadCandidates() {
  if (!app.isPackaged) return [];
  if (process.env.WATCHTOWER_DISABLE_PAYLOADS === '1') return [];
  const fingerprint = shellRuntimeFingerprint();
  if (!fingerprint || !fingerprint.requirementsSha256) return [];
  const builtinVersion = app.getVersion();
  const floor = readPayloadState().lastHealthyVersion || null;

  let entries;
  try {
    entries = fs.readdirSync(payloadsRoot(), { withFileTypes: true });
  } catch {
    return []; // no payloads dir yet — the common case
  }

  const candidates = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !/^\d+\.\d+\.\d+/.test(ent.name)) continue;
    const dir = path.join(payloadsRoot(), ent.name);
    // Payloads only ever move code FORWARD from the built-in version…
    if (compareVersions(ent.name, builtinVersion) <= 0) continue;
    // …and never below the highest version that already passed the gate.
    if (floor && compareVersions(ent.name, floor) < 0) continue;
    if (fs.existsSync(path.join(dir, '.quarantined'))) continue;
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, 'payload.json'), 'utf8'));
    } catch {
      continue; // no self-description → not a payload we can trust
    }
    // Dependency-set fingerprint must match the shell's bundled
    // site-packages. A mismatch means requirements.txt changed since this
    // shell was built — that update must arrive as a full installer.
    if (meta.requirementsSha256 !== fingerprint.requirementsSha256) continue;
    // Shell too old for what the payload's SPA/backend expects of main.js.
    if (meta.minShellVersion && compareVersions(builtinVersion, meta.minShellVersion) < 0) continue;
    if (!fs.existsSync(path.join(dir, 'watchtower', '__init__.py'))) continue;
    if (!fs.existsSync(path.join(dir, 'web-dist', 'index.html'))) continue;
    candidates.push({ version: ent.name, dir });
  }
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  return candidates.slice(0, 2);
}

/** Cheap tail check on the most recent backend log (bounded read). */
function backendLogTailHas(needle) {
  if (!lastBackendLogPath) return false;
  try {
    const raw = fs.readFileSync(lastBackendLogPath, 'utf8');
    return raw.slice(-16384).includes(needle);
  } catch {
    return false;
  }
}

/**
 * Targeted dialog for the one rollback case that must not look like a
 * generic failure: an update was rolled back, but it already migrated the
 * database forward, so the remaining (older) code can't read it. The only
 * real fix is installing the latest full version — name it, link it,
 * never dead-end (product principle).
 */
async function showDbNewerThanAppDialog() {
  const result = await dialog.showMessageBox({
    type: 'error',
    title: 'Update needed',
    message: 'Your WatchTower data is newer than this version of the app',
    detail:
      'A newer update ran previously and upgraded your data, and the version ' +
      'installed now can\'t read it. Download and install the latest version ' +
      'from GitHub Releases — your data is safe and will work as-is with the ' +
      'new version.',
    buttons: ['Download latest version', 'Quit'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (result.response === 0) {
    try { shell.openExternal('https://github.com/sinhaankur/WatchTower/releases/latest'); } catch { /* no browser */ }
  }
}

/**
 * Garbage-collect old payloads after a successful boot: keep the active
 * version, one previous (the rollback target), and anything newer (a
 * pending update awaiting restart). Everything else — including old
 * quarantined dirs — goes.
 */
function gcPayloads(activeVersion) {
  let entries;
  try {
    entries = fs.readdirSync(payloadsRoot(), { withFileTypes: true });
  } catch {
    return;
  }
  const versions = entries
    .filter((e) => e.isDirectory() && /^\d+\.\d+\.\d+/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => compareVersions(b, a));
  const older = versions.filter((v) => compareVersions(v, activeVersion) < 0);
  const keep = new Set([activeVersion]);
  if (older.length) keep.add(older[0]);
  for (const v of versions) {
    if (compareVersions(v, activeVersion) > 0 || keep.has(v)) continue;
    try {
      fs.rmSync(path.join(payloadsRoot(), v), { recursive: true, force: true });
    } catch { /* held open / permissions — retry next boot */ }
  }
}

// ── Two-stage updater: payload download (phase 3) ───────────────────────────
// The download half of docs/DESKTOP_TWO_STAGE_UPDATER.md §4: fetch the
// latest release's payload-manifest.json, and when the payload is
// compatible with this shell, download → verify sha256 + Ed25519 signature
// → extract → atomic-rename into ~/.watchtower/payloads/<version>/. The
// phase-2 boot path picks it up on next launch. A ~1 MB download replaces
// the ~200 MB installer for every release that doesn't change
// requirements.txt.

// Pinned copy of desktop/payload-signing.pub. CI signs every payload with
// the matching private key (WATCHTOWER_PAYLOAD_SIGNING_KEY repo secret);
// preflight + verify-release assert the pair still matches before/after
// every release. Rotation = new key here via a shell update; old shells
// then reject newer payloads and fall back to installer prompts.
const PAYLOAD_SIGNING_PUBKEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEABPYcJ3EC8thsEVLrF4vgqJfyp9JThHH1MiMqtMvSZVk=
-----END PUBLIC KEY-----`;

function githubLatestReleaseJson() {
  return new Promise((resolve, reject) => {
    const req = https.get({
      hostname: 'api.github.com',
      path: '/repos/sinhaankur/WatchTower/releases/latest',
      headers: {
        'User-Agent': `WatchTower-Desktop/${app.getVersion()}`,
        'Accept': 'application/vnd.github+json',
      },
      timeout: 10000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`GitHub API returned HTTP ${res.statusCode}`));
          return;
        }
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('GitHub API request timed out')));
  });
}

/**
 * Download, verify, and stage one payload. Throws on ANY validation
 * failure — the caller discards and retries on a later poll; a payload
 * that fails sha256/signature never touches payloads/<version>/.
 */
async function installPayload(tarballUrl, manifest) {
  const version = manifest.version;
  const root = payloadsRoot();
  const tmpDir = path.join(root, `.tmp-${version}`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const tarPath = path.join(tmpDir, 'payload.tar.gz');
  try {
    await downloadFile(tarballUrl, tarPath);

    const data = fs.readFileSync(tarPath);
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    if (sha !== manifest.sha256) {
      throw new Error(`payload sha256 mismatch (manifest ${manifest.sha256}, got ${sha})`);
    }
    if (!manifest.signature) {
      throw new Error('payload manifest has no signature');
    }
    const signatureOk = crypto.verify(
      null, // Ed25519 has no separate digest step
      data,
      crypto.createPublicKey(PAYLOAD_SIGNING_PUBKEY_PEM),
      Buffer.from(manifest.signature, 'base64')
    );
    if (!signatureOk) {
      throw new Error('payload signature does not verify against the pinned key');
    }

    // System tar handles the extract on all three platforms (bsdtar ships
    // with Windows 10 1803+). The tarball is ~1 MB — sync is fine.
    execFileSync('tar', ['-xzf', tarPath, '-C', tmpDir], { timeout: 60000, stdio: 'ignore' });

    // The extracted tree must describe itself as exactly what the signed
    // manifest promised, and must be bootable.
    const staged = path.join(tmpDir, 'payload');
    const meta = JSON.parse(fs.readFileSync(path.join(staged, 'payload.json'), 'utf8'));
    if (meta.version !== version) {
      throw new Error(`extracted payload.json says ${meta.version}, manifest says ${version}`);
    }
    if (!fs.existsSync(path.join(staged, 'watchtower', '__init__.py')) ||
        !fs.existsSync(path.join(staged, 'web-dist', 'index.html'))) {
      throw new Error('extracted payload is missing watchtower/ or web-dist/');
    }

    const finalDir = path.join(root, version);
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.renameSync(staged, finalDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// Guards against the 4-hour periodic check overlapping a manual
// "Update Now" click mid-download.
let payloadUpdateInFlight = false;

/**
 * The payload-first update check. Returns { status, version?, reason? }:
 *   'installed'          downloaded + verified + staged; restart applies it
 *   'already-installed'  a verified payload newer than what's running is
 *                        already staged; just needs the restart
 *   'up-to-date'         latest release isn't newer than what's running
 *   'unavailable'        payloads don't apply (dev clone, kill switch,
 *                        pre-payload shell or release) → installer flow
 *   'incompatible'       release exists but needs a full installer
 *                        (requirements changed / shell too old / payload
 *                        quarantined on this machine) → installer flow
 *   'failed'             download/verification failed → discard, retry on
 *                        a later poll. NEVER falls through to the
 *                        installer path: a tampered payload must not be
 *                        able to steer users to a scarier update channel.
 */
async function tryPayloadUpdate() {
  if (!app.isPackaged) return { status: 'unavailable' };
  if (process.env.WATCHTOWER_DISABLE_PAYLOADS === '1') return { status: 'unavailable' };
  const fingerprint = shellRuntimeFingerprint();
  if (!fingerprint || !fingerprint.requirementsSha256) return { status: 'unavailable' };
  if (payloadUpdateInFlight) return { status: 'failed', reason: 'update already in progress' };
  payloadUpdateInFlight = true;
  try {
    let release;
    try {
      release = await githubLatestReleaseJson();
    } catch (err) {
      return { status: 'failed', reason: `release check failed: ${err.message}` };
    }
    const latest = (release.tag_name || '').replace(/^v/, '');
    if (!latest) return { status: 'unavailable' };

    const effectiveVersion = activePayloadVersion || app.getVersion();
    if (compareVersions(latest, effectiveVersion) <= 0) return { status: 'up-to-date' };

    const targetDir = path.join(payloadsRoot(), latest);
    if (fs.existsSync(path.join(targetDir, '.quarantined'))) {
      // This exact payload already failed its health gate here — the
      // remaining upgrade path for this release is the full installer.
      return { status: 'incompatible', version: latest };
    }
    if (fs.existsSync(path.join(targetDir, 'payload.json'))) {
      return { status: 'already-installed', version: latest };
    }

    const assets = release.assets || [];
    const manifestAsset = assets.find((a) => a.name === 'payload-manifest.json');
    const tarballAsset = assets.find((a) => a.name === `watchtower-payload-${latest}.tar.gz`);
    if (!manifestAsset || !tarballAsset) {
      return { status: 'unavailable', version: latest }; // pre-payload release
    }

    let manifest;
    try {
      const manifestTmp = path.join(os.tmpdir(), `wt-payload-manifest-${Date.now()}.json`);
      await downloadFile(manifestAsset.browser_download_url, manifestTmp);
      manifest = JSON.parse(fs.readFileSync(manifestTmp, 'utf8'));
      fs.rmSync(manifestTmp, { force: true });
    } catch (err) {
      return { status: 'failed', version: latest, reason: `manifest fetch failed: ${err.message}` };
    }

    if (manifest.version !== latest) {
      return { status: 'failed', version: latest, reason: `manifest version ${manifest.version} != release ${latest}` };
    }
    if (manifest.requirementsSha256 !== fingerprint.requirementsSha256) {
      // Dependency set changed since this shell was built — by design this
      // update must arrive as a full installer.
      return { status: 'incompatible', version: latest };
    }
    if (manifest.minShellVersion && compareVersions(app.getVersion(), manifest.minShellVersion) < 0) {
      return { status: 'incompatible', version: latest };
    }

    try {
      await installPayload(tarballAsset.browser_download_url, manifest);
    } catch (err) {
      appendDiagnostic('payload.download-failed', `payload ${latest}: ${err.message}`);
      return { status: 'failed', version: latest, reason: err.message };
    }
    appendDiagnostic('payload.downloaded', `payload ${latest} verified + staged, applies on restart`);
    return { status: 'installed', version: latest };
  } finally {
    payloadUpdateInFlight = false;
  }
}

/** Non-blocking "restart to finish updating" nudge (OS notification). */
function notifyPayloadReady(version) {
  if (!Notification.isSupported()) return;
  try {
    const n = new Notification({
      title: 'WatchTower update ready',
      body: `Version ${version} will start next time you open WatchTower. Click to restart now.`,
    });
    n.on('click', () => {
      relaunchAppCleanEnv();
      app.quit();
    });
    n.show();
  } catch (err) {
    console.warn('[WatchTower] update notification failed:', err.message);
  }
}

// Probe a container runtime CLI (podman/docker). Returns the resolved
// version string on success, null on miss. Bounded so a hung CLI can't
// stall the dependency-status IPC.
function probeContainerRuntime(cmd) {
  try {
    const out = execSync(`${cmd} --version`, {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).toString().trim();
    return out || cmd;
  } catch {
    return null;
  }
}

// Most recent backend log path — populated by startBackend() so the
// "Send error report" feature can attach the tail without re-deriving
// the path. Null until the first launch attempt.
let lastBackendLogPath = null;

// Tracks whether the backend process has died — wired up by startBackend().
// waitForUrl checks this and rejects immediately so we don't sit on the
// splash for 120 s waiting for a process that's already gone.
let backendExited = false;
let backendExitReason = '';

function waitForUrl(url, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const attempt = () => {
      // Backend died while we were polling — fail the wait now instead of
      // exhausting the timeout. The exit reason is captured by the
      // backendProcess.on('exit') hook in startBackend().
      if (backendExited) {
        reject(new Error(`Backend exited before responding: ${backendExitReason}`));
        return;
      }
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) { resolve(); return; }
        if (Date.now() - startedAt > timeoutMs) {
          reject(new Error(`Service check failed at ${url} (status ${res.statusCode})`));
          return;
        }
        setTimeout(attempt, 300);
      });
      req.on('error', () => {
        if (backendExited) {
          reject(new Error(`Backend exited before responding: ${backendExitReason}`));
          return;
        }
        if (Date.now() - startedAt > timeoutMs) {
          reject(new Error(`Timed out waiting for ${url}`));
          return;
        }
        setTimeout(attempt, 300);
      });
    };
    attempt();
  });
}

/**
 * Per-platform install instructions for Python + the watchtower-podman
 * package. Returned as a structured object so the dialog can render
 * `commands` separately (with a "Copy" button) from `description` text.
 *
 * The previous "pip install watchtower-podman" suggestion was useless to
 * users who didn't have Python installed yet. Naming the actual platform
 * package manager (homebrew / python.org / apt) closes that gap.
 */
function pythonInstallGuide() {
  // We use pipx on macOS + Linux because raw `pip install --user` fails
  // on PEP 668 systems (Ubuntu 24.04+, Debian 12+, Fedora 38+, recent
  // brew Python) with "externally-managed-environment". pipx is the
  // modern recommended path for installing Python applications without
  // touching the system Python; same isolation, works everywhere.
  // Windows still uses py launcher because the python.org installer
  // doesn't enforce PEP 668.
  if (process.platform === 'darwin') {
    return {
      description:
        "WatchTower needs Python 3.10+ with the watchtower-podman " +
        "package installed.\n\n" +
        "Run this in Terminal, then reopen WatchTower:",
      commands: [
        'brew install pipx',
        'pipx install watchtower-podman',
      ],
      docsUrl: 'https://github.com/sinhaankur/WatchTower#macos-installation-app-center',
      // Note: we deliberately do NOT auto-launch xcode-select --install
      // here. That popup is the same one the system /usr/bin/python3
      // stub would have triggered on its own — letting the user drive
      // the install via brew avoids it entirely.
    };
  }
  if (process.platform === 'win32') {
    return {
      description:
        "WatchTower needs Python 3.10+ with the watchtower-podman " +
        "package installed.\n\n" +
        "Install Python from python.org (check 'Add Python to PATH' " +
        "during install), then run this in PowerShell and reopen " +
        "WatchTower.",
      commands: [
        'py -3 -m pip install watchtower-podman',
      ],
      docsUrl: 'https://www.python.org/downloads/',
    };
  }
  return {
    description:
      "WatchTower needs Python 3.10+ with the watchtower-podman " +
      "package installed.\n\n" +
      "Run these in a terminal, then reopen WatchTower.",
    commands: [
      'sudo apt install -y python3 pipx',
      'pipx install watchtower-podman',
    ],
    docsUrl: 'https://github.com/sinhaankur/WatchTower#installation',
  };
}

/**
 * Show an actionable dialog for missing Python:
 *   - Description of why it's blocked
 *   - Copyable install command (one click → clipboard)
 *   - "Open install docs" button (one click → browser)
 *   - Quit
 *
 * Returns true if the user wants the app to proceed in degraded mode
 * (currently we exit either way — backend is required — but reserving
 * the slot for the in-app onboarding flow that lands in a follow-up PR).
 */
async function showPythonMissingDialog() {
  const guide = pythonInstallGuide();
  const fullCommand = guide.commands.join(' && ');
  const detail =
    `${guide.description}\n\n` +
    `Commands:\n  ${guide.commands.join('\n  ')}\n\n` +
    `Override (advanced): set WATCHTOWER_PYTHON to a python ` +
    `you already have installed.`;

  const buttons = ['Copy install command', 'Open install docs', 'Quit'];
  const result = await dialog.showMessageBox({
    type: 'warning',
    title: 'Python not found',
    message: 'WatchTower can\'t start without Python',
    detail,
    buttons,
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });

  if (result.response === 0) {
    try { clipboard.writeText(fullCommand); } catch { /* clipboard unavailable */ }
    // Re-show the dialog with a confirmation line so the user has a
    // visible "got it, now restart me" cue.
    await dialog.showMessageBox({
      type: 'info',
      title: 'Copied to clipboard',
      message: 'Install command copied',
      detail:
        'Paste it into your terminal, run the install, then reopen ' +
        'WatchTower. The app will pick up the new Python automatically.',
      buttons: ['OK'],
    });
  } else if (result.response === 1) {
    try { shell.openExternal(guide.docsUrl); } catch { /* offline / no browser */ }
  }
  // Always exit — backend can't run without Python. The "skip and run
  // in degraded mode" pathway lands in the follow-up onboarding PR
  // (which also surfaces dependency status from the SPA itself).
  return false;
}

async function startBackend(payload = null) {
  // `payload` (optional): a candidate from selectPayloadCandidates().
  // Booting a payload is the identical spawn with --app-dir pointed at the
  // payload dir (its watchtower/ shadows the bundled site-packages copy)
  // and WATCHTOWER_WEB_DIST at its web-dist/ — nothing else differs.

  // Kill any process already holding the backend port (stale uvicorn, container, etc.)
  await killPortProcesses(BACKEND_PORT);

  const python = resolvePython();
  if (!python) {
    // Show a real interactive dialog (copy command / open docs / quit)
    // instead of a passive errorBox. Then exit cleanly — backend can't
    // run without Python.
    if (app && app.isReady && app.isReady()) {
      await showPythonMissingDialog();
      // showPythonMissingDialog never returns true today; quit here so
      // the splash window closes and we don't sit in zombie state.
      stopProcesses();
      app.exit(1);
      // Throw something the app.whenReady() catch can log even though
      // we've already exited — keeps the diagnostic path consistent.
      throw new Error('Python not found — user dismissed install dialog');
    }
    // app not ready yet (very early failure) — fall back to throwing so
    // the catch block in app.whenReady() shows the dialog at the right
    // time.
    const guide = pythonInstallGuide();
    throw new Error(
      `${guide.description}\n\nRun:\n  ${guide.commands.join('\n  ')}`
    );
  }

  // Tee backend stdout/stderr to a log file so users can diagnose without
  // journalctl. stdio:'inherit' would send output to a detached terminal
  // that doesn't exist when launched from a .desktop file.
  //
  // Path resolution: prefer the dev clone's `.dev/` (preserves existing
  // diagnostic UX for source-clone runs), but fall back to the writable
  // data dir (`~/.watchtower/logs/`) when the dev clone is read-only —
  // i.e. always for packaged AppImage launches, where repoRoot lives
  // inside the FUSE mount.
  // Without this fallback, `fs.openSync(... 'a')` throws on the
  // read-only mount, startBackend() aborts before spawning, and the
  // splash hangs (or the desktop smoke test times out at 90 s with no
  // backend ever having been launched).
  let backendLogPath;
  let backendLogFd;
  const devCloneLogDir = path.join(repoRoot, '.dev');
  try {
    fs.mkdirSync(devCloneLogDir, { recursive: true });
    backendLogPath = path.join(devCloneLogDir, 'desktop-backend.log');
    backendLogFd = fs.openSync(backendLogPath, 'a');
  } catch {
    const fallbackDir = path.join(writableDataDir(), 'logs');
    fs.mkdirSync(fallbackDir, { recursive: true });
    backendLogPath = path.join(fallbackDir, 'desktop-backend.log');
    backendLogFd = fs.openSync(backendLogPath, 'a');
  }
  lastBackendLogPath = backendLogPath;
  try {
    fs.writeSync(
      backendLogFd,
      `\n--- desktop launch ${new Date().toISOString()}` +
      `${payload ? ` (payload ${payload.version})` : ''} ---\n`
    );
  } catch {}

  electronSpawnedBackend = true;
  backendProcess = spawn(
    python,
    [
      '-m', 'uvicorn', 'watchtower.api:app',
      '--app-dir', payload ? payload.dir : repoRoot,
      '--host', HOST,
      '--port', String(BACKEND_PORT),
      '--no-access-log',       // less I/O overhead
      '--timeout-keep-alive', '5',
    ],
    {
      // cwd MUST be writable — the backend's default DATABASE_URL used to be
      // sqlite:///./watchtower.db, which would try to create the file in cwd.
      // For packaged AppImages the natural cwd (the AppImage's FUSE mount)
      // is read-only and SQLite can't open a writable connection. We override
      // DATABASE_URL below so cwd doesn't actually matter for the DB any more,
      // but plenty of Python libs still log/cache things relative to cwd, so
      // point it at the writable data dir.
      cwd: writableDataDir(),
      env: {
        ...process.env,
        WATCHTOWER_API_TOKEN: runtimeApiToken,
        // Authoritative "how was I launched" signal. The backend's /environment
        // mode heuristic guesses from the Python exe path, which can miss a
        // desktop install (dev-spawned Python, relocated .app, etc.) and fall
        // through to "unknown". Setting this explicitly lets the backend report
        // mode="desktop" reliably instead of a meaningless UNKNOWN badge.
        WATCHTOWER_LAUNCH: 'desktop',
        // Stable identity across restarts — the email-based fallback lookup in
        // _ensure_user_org_member uses this to find the same DB user even when
        // runtimeApiToken (and thus the uuid5-derived user_id) changes.
        // Keep the EMAIL stable — it's the key _ensure_user_org_member uses to
        // resolve the same DB user across browser↔desktop and across restarts
        // with new random tokens. Changing it would fork your org/projects, so
        // it stays 'developer@watchtower.local'. Only the display NAME is updated
        // to the honest "Local admin" the backend now uses (was the generic,
        // placeholder-looking "WatchTower Developer").
        WATCHTOWER_DEFAULT_USER_EMAIL: process.env.WATCHTOWER_DEFAULT_USER_EMAIL || 'developer@watchtower.local',
        WATCHTOWER_DEFAULT_USER_NAME:  process.env.WATCHTOWER_DEFAULT_USER_NAME  || 'Local admin',
        // Desktop is single-user — disable the multi-user owner-mode claim
        // system so it never blocks access with "not invited" 403s.
        WATCHTOWER_INSTALL_OWNER_MODE: process.env.WATCHTOWER_INSTALL_OWNER_MODE || 'false',
        // Do NOT propagate dev-only overrides into the desktop process.
        WATCHTOWER_ALLOW_INSECURE_DEV_AUTH: undefined,
        // Tell the backend where to keep its data + where to find the SPA
        // bundle. Without these, a packaged AppImage either crashes
        // (sqlite write to read-only mount) or serves the JSON health
        // shell instead of the React SPA (the wheel doesn't ship web/dist).
        WATCHTOWER_DATA_DIR: writableDataDir(),
        // Payload boots serve the payload's OWN SPA — its frontend and
        // backend shipped together and must not be mixed with the shell's.
        WATCHTOWER_WEB_DIST: payload
          ? path.join(payload.dir, 'web-dist')
          : (process.env.WATCHTOWER_WEB_DIST || resolveWebDist()),
        // Lets the Python backend find bundled binaries (Nixpacks etc.)
        // shipped via electron-builder's extraResources. In packaged
        // builds, process.resourcesPath is the resources/ dir inside the
        // app bundle. In dev (npm start), it's the Electron node_modules
        // path which doesn't have our binaries — find_nixpacks() falls
        // back to system PATH automatically.
        WATCHTOWER_RESOURCES_DIR: process.env.WATCHTOWER_RESOURCES_DIR || process.resourcesPath || '',
      },
      stdio: ['ignore', backendLogFd, backendLogFd],
    }
  );

  // Capture an early exit so waitForUrl fails immediately instead of
  // burning the full 120 s timeout. The flag is read by waitForUrl on
  // every poll; the message surfaces in the "WatchTower failed to start"
  // dialog so users see the real cause (segfault, ImportError, port in
  // use, etc.) instead of the generic "Timed out".
  backendExited = false;
  backendExitReason = '';
  backendProcess.once('exit', (code, signal) => {
    backendExited = true;
    backendExitReason =
      `exit code=${code} signal=${signal}. See ${backendLogPath} for details.`;
    if (code !== 0 && code !== null) {
      console.warn(`[WatchTower] backend exited early — ${backendExitReason}`);
    }
  });
}

async function startFrontend() {
  // Legacy path — only reached when WATCHTOWER_DESKTOP_LEGACY_FRONTEND=1
  // is explicitly set. The default (since v1.5.2) loads the SPA from
  // the backend directly on :8000. Kept around so users who want
  // origin-isolated CSP across processes can opt back in.
  await killPortProcesses(FRONTEND_PORT);

  const distIndex = path.join(webRoot, 'dist', 'index.html');
  if (fs.existsSync(distIndex)) {
    // Fast path: serve the pre-built static files (<100 ms startup)
    staticServer = await startStaticServer(path.join(webRoot, 'dist'));
    return;
  }

  // The Vite-dev fallback only makes sense in an unpackaged dev clone
  // where `npm` is on PATH. Packaged builds don't ship npm or web/src,
  // so falling through to `spawn(NPM_BIN)` would crash the main process
  // with a "spawn npm ENOENT" Electron error dialog. Fail with a clear
  // message instead.
  if (app.isPackaged) {
    throw new Error(
      `Frontend bundle not found at ${distIndex}. The packaged build is missing web/dist — please reinstall WatchTower.`
    );
  }

  // Probe npm before spawning so we surface a clean error instead of a
  // dialog about "spawn npm ENOENT" (Electron doesn't inherit the
  // shell PATH on Linux/macOS).
  const npmAvailable =
    NPM_BIN !== 'npm' || (() => {
      try { execSync('npm --version', { stdio: 'ignore', timeout: 2000 }); return true; }
      catch { return false; }
    })();
  if (!npmAvailable) {
    throw new Error(
      `Frontend bundle not found at ${distIndex}, and npm is not on PATH so the Vite ` +
      `dev fallback can't be used. Run \`npm --prefix web run build\` once from a terminal, ` +
      `then re-launch the app.`
    );
  }

  frontendProcess = spawn(
    NPM_BIN,
    ['run', 'dev', '--', '--host', HOST, '--port', String(FRONTEND_PORT), '--strictPort'],
    {
      cwd: webRoot,
      env: {
        ...process.env,
        VITE_API_TOKEN: runtimeApiToken,
        VITE_API_URL: `http://${HOST}:${BACKEND_PORT}/api`,
      },
      stdio: 'inherit',
    }
  );

  // If the spawn itself fails (rare — usually caught by the npmAvailable
  // probe above, but covers cases where npm exists but the project's
  // node_modules are missing), reject the launch so the user sees the
  // actual error instead of the splash hanging.
  frontendProcess.on('error', (err) => {
    console.warn('[WatchTower] npm/Vite spawn failed:', err.message);
  });
}

function stopProcesses() {
  if (backendProcess && !backendProcess.killed) backendProcess.kill();
  if (frontendProcess && !frontendProcess.killed) frontendProcess.kill();
  if (staticServer) { try { staticServer.close(); } catch {} staticServer = null; }
}

/**
 * Push a real status update into the splash window. The splash's own
 * scripted progress animation stops the moment the first real update
 * lands, so the bar reflects actual launch state instead of fake ticks.
 *
 * Safe to call before/after splash exists — silently no-ops if the
 * window has been closed (cancel + early-failure paths use this).
 */
function setSplashStatus(msg, pct) {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  const safeMsg = String(msg || '').replace(/[\\'"<>]/g, (c) =>
    ({ '\\': '\\\\', "'": "\\'", '"': '\\"', '<': '\\u003c', '>': '\\u003e' }[c])
  );
  const pctArg = typeof pct === 'number' ? `, ${Math.max(0, Math.min(100, pct))}` : '';
  splashWindow.webContents
    .executeJavaScript(`window.__setStatus && window.__setStatus('${safeMsg}'${pctArg})`)
    .catch(() => { /* splash closed mid-update — fine */ });
}

/**
 * Probe whether a TCP port is currently bound on loopback. Returns the
 * accepting-process PID-style string ("in use") or null ("free").
 *
 * Implementation: try to bind a server to the port. If the bind fails
 * with EADDRINUSE, something else owns it. We don't need the PID —
 * the friendly dialog tells the user how to find it themselves.
 */
function isPortInUse(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref(); // don't keep the event loop alive on this probe
    server.once('error', (err) => {
      resolve(err && err.code === 'EADDRINUSE');
    });
    server.once('listening', () => {
      server.close(() => resolve(false));
    });
    server.listen(port, '127.0.0.1');
  });
}

// Tracks whether launch() has reached the point of showing the main
// window. The splash's 'closed' event uses this to decide: if the user
// closed the splash before the main window appeared, treat it as a
// "Cancel and quit" — kill the backend, exit. If after, just normal
// fade-out (no action needed).
let mainWindowShown = false;

// ── Splash window ────────────────────────────────────────────────────────────
function createSplash() {
  splashWindow = new BrowserWindow({
    width: 420,
    height: 340,
    resizable: false,
    frame: false,
    transparent: false,
    alwaysOnTop: true,
    center: true,
    skipTaskbar: true,
    backgroundColor: '#fbf6ea',
    ...(APP_ICON ? { icon: APP_ICON } : {}),
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  splashWindow.loadFile(path.join(__dirname, 'splash.html'));

  // Inject the real version into splash.html's <#version> div once the
  // page is parsed. The HTML used to hardcode "v1.2.2" which stayed
  // stale through every release; reading it from app.getVersion() makes
  // this self-updating.
  splashWindow.webContents.once('dom-ready', () => {
    if (!splashWindow || splashWindow.isDestroyed()) return;
    const v = (app.getVersion() || '').trim();
    if (!v) return;
    const escaped = v.replace(/[\\'"<>]/g, (c) =>
      ({ '\\': '\\\\', "'": "\\'", '"': '\\"', '<': '\\u003c', '>': '\\u003e' }[c])
    );
    splashWindow.webContents
      .executeJavaScript(
        `(()=>{const e=document.getElementById('version');if(e)e.textContent='v${escaped}';})()`
      )
      .catch(() => { /* dom-ready handler raced with close — fine */ });
  });

  // User clicked "Cancel and quit" on the splash. mainWindowShown tells
  // us whether this is an actual cancellation (main window never made
  // it) or a normal post-launch fade-out (main is already up; splash
  // close is just cleanup).
  splashWindow.on('closed', () => {
    if (!mainWindowShown) {
      appendDiagnostic('launch.cancelled', 'user clicked Cancel on splash');
      stopProcesses();
      app.quit();
    }
  });
}

// ── Main window ──────────────────────────────────────────────────────────────
function createMainWindow() {
  const isMac = process.platform === 'darwin';
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1120,
    minHeight: 740,
    show: false,
    frame: false,
    autoHideMenuBar: true,
    title: 'WatchTower',
    backgroundColor: '#fbf6ea',
    ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 14 } } : {}),
    ...(APP_ICON ? { icon: APP_ICON } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  // Notify renderer of maximize state changes
  mainWindow.on('maximize', () => mainWindow.webContents.send('wt:maximizeChange', true));
  mainWindow.on('unmaximize', () => mainWindow.webContents.send('wt:maximizeChange', false));

  return mainWindow;
}

// ── Application menu template ────────────────────────────────────────────────
// One source of truth for the File/Edit/View/Window/Help menu. On macOS this
// is set as the system menu bar; on Windows/Linux (frameless window) the same
// template is popped up from the titlebar's ☰ button via wt:popupAppMenu.
function buildAppMenuTemplate() {
  const isMac = process.platform === 'darwin';
  const appName = 'WatchTower';
  const goTo = (path) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      bringWindowToFront(mainWindow);
      mainWindow.webContents
        .executeJavaScript(`window.location.assign('${path}');`)
        .catch(() => {});
    }
  };
  return [
    ...(isMac
      ? [{
          label: appName,
          submenu: [
            { role: 'about', label: `About ${appName}` },
            { type: 'separator' },
            { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => goTo('/settings') },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide', label: `Hide ${appName}` },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit', label: `Quit ${appName}` },
          ],
        }]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Site…', accelerator: 'CmdOrCtrl+N', click: () => goTo('/sites?new=1') },
        { label: 'Settings', accelerator: isMac ? undefined : 'Ctrl+,', click: () => goTo('/settings') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit', label: `Quit ${appName}` },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
        ...(isMac ? [{ role: 'selectAll' }] : [{ role: 'delete' }, { type: 'separator' }, { role: 'selectAll' }]),
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' }, { role: 'zoom' },
        ...(isMac
          ? [{ type: 'separator' }, { role: 'front' }, { type: 'separator' }, { role: 'window' }]
          : [{ role: 'close' }]),
      ],
    },
    {
      role: 'help',
      submenu: [
        { label: `${appName} on GitHub`, click: () => shell.openExternal('https://github.com/sinhaankur/WatchTower') },
        { label: 'Open Diagnostics', click: () => goTo('/settings') },
      ],
    },
  ];
}

// ── IPC window controls ──────────────────────────────────────────────────────
ipcMain.on('wt:minimize', () => mainWindow?.minimize());
ipcMain.on('wt:maximize', () => {
  if (mainWindow?.isMaximized()) mainWindow.unmaximize();
  else mainWindow?.maximize();
});
ipcMain.on('wt:close', () => mainWindow?.close());
ipcMain.handle('wt:isMaximized', () => mainWindow?.isMaximized() ?? false);

// Pop up the app menu from the titlebar ☰ button (Windows/Linux, where the
// frameless window has no OS menu bar). x/y are titlebar-relative; the menu
// opens just under the button so it reads like a native menu bar dropdown.
ipcMain.on('wt:popupAppMenu', (_event, pos = {}) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const menu = Menu.buildFromTemplate(buildAppMenuTemplate());
    const x = Number.isFinite(pos.x) ? Math.round(pos.x) : undefined;
    const y = Number.isFinite(pos.y) ? Math.round(pos.y) : undefined;
    menu.popup({ window: mainWindow, ...(x != null && y != null ? { x, y } : {}) });
  } catch (e) {
    console.warn('[WatchTower] failed to popup app menu:', e?.message || e);
  }
});

// Native folder picker — used by the SetupWizard's "Local folder" source
// option. A native dialog beats typing an absolute path manually: user
// gets file-system completion, can't typo, and the OS validates the
// folder exists before we even see the path. The renderer receives the
// path string only; we deliberately don't read the folder here — that
// happens in the build pipeline once the user has confirmed.
ipcMain.handle('wt:selectFolder', async (_event, opts = {}) => {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: 'no-window' };
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: typeof opts.title === 'string' ? opts.title : 'Select project folder',
      defaultPath: typeof opts.defaultPath === 'string' ? opts.defaultPath : app.getPath('home'),
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: typeof opts.buttonLabel === 'string' ? opts.buttonLabel : 'Use this folder',
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, path: result.filePaths[0] };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
});

// Native OS notification — surfaced from the renderer when long-running
// work finishes (deploy succeeded, build failed, update available, etc).
// The point is desktop affordance: a notification fires even when the
// WatchTower window is minimized or the user is in another workspace,
// which a web app can't do as reliably.
ipcMain.on('wt:showNotification', (_event, payload = {}) => {
  if (!Notification.isSupported()) return;
  const title = typeof payload.title === 'string' ? payload.title : 'WatchTower';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const silent = Boolean(payload.silent);
  try {
    const n = new Notification({
      title,
      body,
      silent,
      ...(APP_ICON ? { icon: APP_ICON } : {}),
    });
    n.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (!mainWindow.isVisible()) mainWindow.show();
        mainWindow.focus();
      }
    });
    n.show();
  } catch (err) {
    console.warn('[WatchTower] Notification failed:', err.message);
  }
});

// Dependency probe surfaced in Settings → System. Renderer can't shell
// out, so Electron main is the only place these can be answered. Each
// probe is independently bounded; a hung CLI won't stall the others.
//
// Shape:
//   { platform, arch, appVersion, python: {found, command, version, isStub},
//     podman: {found, version, source}, dataDir, backendLogPath }
ipcMain.handle('wt:getDependencyStatus', async () => {
  const status = {
    platform: process.platform,
    arch: process.arch,
    appVersion: app.getVersion(),
    // Two-stage updater: non-null when the backend is running from a
    // downloaded payload rather than the built-in bundle. The effective
    // app version is then payloadVersion, not appVersion.
    payloadVersion: activePayloadVersion,
    python: { found: false, command: null, version: null, isStub: false },
    podman: { found: false, version: null, source: null },
    dataDir: writableDataDir(),
    backendLogPath: lastBackendLogPath,
  };

  try {
    const py = resolvePython();
    if (py) {
      status.python.found = true;
      status.python.command = py;
      try {
        const ver = execSync(`${py} --version`, {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 3000,
        }).toString().trim();
        status.python.version = ver;
      } catch { /* version probe failed but command exists */ }
    } else if (process.platform === 'darwin' && isMacOSPythonStub('/usr/bin/python3')) {
      status.python.isStub = true;
    }
  } catch (err) {
    console.warn('[WatchTower] python probe failed:', err.message);
  }

  for (const [cmd, source] of [['podman', 'podman'], ['docker', 'docker']]) {
    const ver = probeContainerRuntime(cmd);
    if (ver) {
      status.podman.found = true;
      status.podman.version = ver;
      status.podman.source = source;
      break;
    }
  }

  return status;
});

// Recheck = relaunch. PATH staleness after the user installs Python or
// Podman in their terminal is the main reason a probe-in-place would
// lie. Restarting the app picks up the new PATH for free, and is the
// cleanest UX for the user too — no "wait, did it actually find it?"
// guesswork.
ipcMain.handle('wt:relaunchApp', () => {
  relaunchAppCleanEnv();
  app.exit(0);
  return { ok: true };
});

// Setup-mode bridges. Surfaced in the SPA when backend prerequisites
// (Python venv missing, missing deps, etc.) keep the user on the
// pre-app shell. Without them the renderer's preload-exposed methods
// would resolve to "No handler registered for 'wt:openTerminal'", which
// silently broke setup-recovery affordances.
//
// Each handler is intentionally minimal: macOS's `open -a Terminal`,
// Electron's clipboard module, and shell.openExternal cover the
// concrete needs of the SetupWizard's recovery panels. Linux falls
// back to xdg-open/x-terminal-emulator; Windows opens cmd.
ipcMain.handle('wt:openTerminal', async () => {
  try {
    const { spawn } = require('child_process');
    if (process.platform === 'darwin') {
      spawn('open', ['-a', 'Terminal']);
    } else if (process.platform === 'win32') {
      spawn('cmd.exe', [], { detached: true, stdio: 'ignore' }).unref();
    } else {
      // Best-effort on Linux — try x-terminal-emulator first, then xterm.
      const term = spawn('x-terminal-emulator', [], { detached: true, stdio: 'ignore' });
      term.on('error', () => {
        const fallback = spawn('xterm', [], { detached: true, stdio: 'ignore' });
        fallback.unref();
      });
      term.unref();
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('wt:copyText', async (_event, text) => {
  try {
    clipboard.writeText(typeof text === 'string' ? text : '');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// Mirrors the existing wt:openOAuth helper but for arbitrary URLs (e.g.
// the dashboard.cloudflare.com / GitHub PAT pages SetupWizard might link
// to). shell.openExternal already handles the OS-specific browser dispatch.
ipcMain.handle('wt:openExternal', async (_event, url) => {
  if (typeof url !== 'string' || !url) return { ok: false, error: 'no url' };
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'http(s) only' };
  try {
    await shell.openExternal(url);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// Compose a pre-filled error report email so the user can send a crash
// or bug straight to the maintainer without copy-pasting versions.
// Body includes platform, app version, dependency status, and the last
// few hundred lines of the backend log if it exists. The user's mail
// client opens with the subject + body — they review and click send.
//
// We never send anything ourselves: a mailto: link puts the user in
// control of what leaves their machine.
async function openErrorReportEmail(userMessage = '') {
  const TO = process.env.WATCHTOWER_SUPPORT_EMAIL || 'sinhaankur@ymail.com';

  let logTail = '';
  try {
    if (lastBackendLogPath && fs.existsSync(lastBackendLogPath)) {
      const raw = fs.readFileSync(lastBackendLogPath, 'utf8');
      const lines = raw.split('\n');
      logTail = lines.slice(Math.max(0, lines.length - 200)).join('\n');
    }
  } catch (err) {
    logTail = `(could not read backend log: ${err.message})`;
  }

  // Also include the Electron-side diagnostic log if it has anything.
  // Many "main-process" errors land there but never the backend log.
  let electronTail = '';
  try {
    const elPath = diagnosticLogPath();
    if (elPath && fs.existsSync(elPath)) {
      const raw = fs.readFileSync(elPath, 'utf8');
      const lines = raw.split('\n');
      electronTail = lines.slice(Math.max(0, lines.length - 100)).join('\n');
    }
  } catch (err) {
    electronTail = `(could not read electron log: ${err.message})`;
  }

  // Re-probe inline so this handler is self-contained — works even if
  // the renderer never called getDependencyStatus first.
  let depBlock = '';
  try {
    const py = resolvePython();
    const podman = probeContainerRuntime('podman') || probeContainerRuntime('docker') || 'not found';
    depBlock =
      `Platform: ${process.platform} (${process.arch})\n` +
      `App version: ${app.getVersion()}\n` +
      `Python: ${py || 'not found'}\n` +
      `Container runtime: ${podman}\n` +
      `Data dir: ${writableDataDir()}\n` +
      `Log: ${lastBackendLogPath || 'n/a'}`;
  } catch (err) {
    depBlock = `(diagnostic probe failed: ${err.message})`;
  }

  const subject = `WatchTower ${app.getVersion()} bug report (${process.platform})`;
  const body =
    (userMessage ? `${userMessage}\n\n` : '') +
    `--- Diagnostics ---\n${depBlock}\n\n` +
    `--- Backend log (last 200 lines) ---\n${logTail || '(empty)'}\n\n` +
    (electronTail ? `--- Electron diagnostic log (last 100 lines) ---\n${electronTail}\n` : '');

  // mailto: bodies have a per-mail-client length cap (~2 KB on macOS,
  // ~32 KB on Linux/Windows). Trim conservatively so the link doesn't
  // get truncated mid-encode.
  const trimmedBody = body.length > 6000
    ? body.slice(0, 6000) + '\n\n[truncated — full log: ' + (lastBackendLogPath || 'n/a') + ']'
    : body;

  const url =
    `mailto:${TO}` +
    `?subject=${encodeURIComponent(subject)}` +
    `&body=${encodeURIComponent(trimmedBody)}`;

  try {
    await shell.openExternal(url);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}

ipcMain.handle('wt:openErrorReport', async (_event, payload = {}) => {
  const userMessage = typeof payload.message === 'string' ? payload.message : '';
  return openErrorReportEmail(userMessage);
});

// In-app "Update Now" — same code path as the native modal that fires on
// startup, so the user can trigger an update from a button in the SPA
// without touching a terminal.
ipcMain.handle('wt:updateNow', async (_event, releaseUrl) => {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: 'no-window' };
  const safeUrl = typeof releaseUrl === 'string' && releaseUrl
    ? releaseUrl
    : 'https://github.com/sinhaankur/WatchTower/releases';
  try {
    await runUpdateNow(mainWindow, safeUrl);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
});

// ── GitHub OAuth popup ───────────────────────────────────────────────────────
let oauthPopup = null;

// Allowed origins for the OAuth popup. Two valid kinds:
//   1) The WatchTower API server itself (loopback only) — Login.tsx points
//      the popup at /api/auth/github/login, which then 302s to github.com.
//      Without this, the popup is silently rejected and "Sign in" appears
//      to do nothing in the desktop app.
//   2) GitHub itself (or a self-hosted GitHub Enterprise host the operator
//      configured) — for the redirected page once GitHub takes over.
//
// Anything else (e.g. an attacker-controlled URL passed via IPC) is rejected
// to prevent the popup from being weaponised as an open-redirect surface.
function isAllowedOAuthOrigin(parsed) {
  const proto = parsed.protocol;
  const host = parsed.hostname;
  const port = parsed.port;

  // GitHub.com proper.
  if (proto === 'https:' && host === 'github.com') return true;

  // Local API server: HTTP on loopback at the configured backend port.
  // (BACKEND_PORT is the constant the rest of main.js uses — by default 8000.)
  if (proto === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
    if (!port || Number(port) === BACKEND_PORT) return true;
  }

  // Self-hosted GitHub Enterprise: operators set WATCHTOWER_GHE_HOST so the
  // popup can also load their internal GHES login page after redirect.
  const gheHost = (process.env.WATCHTOWER_GHE_HOST || '').trim().toLowerCase();
  if (gheHost && proto === 'https:' && host === gheHost) return true;

  return false;
}

ipcMain.on('wt:openOAuth', (_event, url) => {
  // Validate before opening any window.
  let parsed;
  try { parsed = new URL(url); } catch { return; }
  if (!isAllowedOAuthOrigin(parsed)) {
    console.warn(
      `[WatchTower] Blocked OAuth popup to untrusted origin: ${parsed.protocol}//${parsed.host}`
    );
    return;
  }

  if (oauthPopup && !oauthPopup.isDestroyed()) {
    oauthPopup.focus();
    return;
  }
  oauthPopup = new BrowserWindow({
    width: 900,
    height: 680,
    title: 'Sign in with GitHub',
    parent: mainWindow ?? undefined,
    modal: false,
    autoHideMenuBar: true,
    ...(APP_ICON ? { icon: APP_ICON } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Use the same session as the main window so localStorage is shared.
      session: mainWindow?.webContents.session,
    },
  });
  oauthPopup.loadURL(url);
  oauthPopup.on('closed', () => { oauthPopup = null; });
});

ipcMain.on('wt:oauthDone', () => {
  if (oauthPopup && !oauthPopup.isDestroyed()) {
    oauthPopup.close();
    oauthPopup = null;
  }
  // Reload the main window so it picks up the newly stored auth token.
  mainWindow?.webContents.reload();
});

/**
 * Translate raw launch errors into user-facing copy. Strips internal
 * URLs (127.0.0.1, ports) and replaces them with terms a non-developer
 * understands. Keeps the original message available for the diagnostic
 * log and the Send Error Report flow.
 */
function friendlyLaunchError(error) {
  const raw = error?.message ?? String(error);

  // Port conflict — already a friendly message constructed in launch().
  // Pass it through as-is (it includes the diagnosis + the lsof/netstat
  // commands the user can run). Covers both shapes:
  //   "Port N is already in use by another application..." (single port)
  //   "Ports A–B are all in use..."                       (whole range)
  if (raw.startsWith('Port ') || raw.startsWith('Ports ')) {
    return raw;
  }

  if (raw.includes('Timed out waiting for')) {
    return (
      "WatchTower's backend service didn't start in time.\n\n" +
      "Common causes:\n" +
      "  • Another app is using port 8000 (firewall, Docker desktop, jupyter, etc).\n" +
      "  • First-launch database setup is slow on this disk.\n" +
      "  • Python is missing or its install is incomplete.\n\n" +
      "Open Settings → System after launch to see exactly which dependency is missing, " +
      "or send an error report so we can diagnose."
    );
  }

  if (raw.includes('Backend exited before responding')) {
    return (
      "WatchTower's backend crashed during startup.\n\n" +
      "This is almost always a Python install issue (missing dependency, " +
      "wrong version, broken venv). The diagnostic log captured the exact error.\n\n" +
      "Try: open the log shown below, look for an ImportError or ModuleNotFoundError, " +
      "and run `pipx install watchtower-podman` to repair the install (pipx avoids " +
      "PEP 668 errors on Ubuntu 24+ / Debian 12+ / recent brew Python)."
    );
  }

  if (raw.includes('Service check failed') || raw.includes('status 5')) {
    return (
      "WatchTower's backend is running but returned an error.\n\n" +
      "This usually means the database is corrupted or migrations failed. " +
      "Try moving ~/.watchtower/watchtower.db aside and relaunching to start fresh."
    );
  }

  // Unknown error — return the raw message but don't pretend to know what it means.
  return `WatchTower hit an unexpected error during startup:\n\n${raw}`;
}

/**
 * Show launch failures with actionable remediation. Dependency-related
 * failures get copy/install/docs actions instead of a passive error box.
 */
async function showLaunchFailureDialog(error, backendLogPath) {
  const resolvedWebDist = process.env.WATCHTOWER_WEB_DIST || resolveWebDist();
  const distIndex = path.join(resolvedWebDist, 'index.html');
  const distExists = fs.existsSync(distIndex);

  // Detect the macOS Gatekeeper / unsigned-helper kill scenario.
  //
  // When macOS refuses to launch an ad-hoc-signed Electron helper, the
  // main Electron process exits cleanly with code 0 and Python never
  // gets forked at all — so the backend log stays at zero bytes even
  // though Electron itself reports "Backend exited before responding"
  // via the startBackend timeout. codesign --verify still reports
  // "valid on disk" because the static signature is fine; macOS just
  // refuses to USE it at runtime on recent OS versions without a real
  // Developer ID cert.
  //
  // This is fundamentally unfixable from inside the app — the only
  // real solution is a signed release. The actionable workaround is
  // browser mode: spawn the backend yourself via run.sh or pipx and
  // open http://localhost:8000 in a browser. The dialog surfaces
  // exactly that instead of the misleading "try reinstalling" copy.
  const isMac = process.platform === 'darwin';
  let gatekeeperKill = false;
  if (isMac && backendLogPath) {
    try {
      const st = fs.statSync(backendLogPath);
      // Empty log == python never wrote anything == python never ran
      // == helper was killed before fork. The 100-byte threshold leaves
      // room for the Electron-side header line that always lands first.
      gatekeeperKill = st.size < 100;
    } catch {
      // Log doesn't even exist — also a strong gatekeeper signal,
      // since Electron writes the header before any spawn.
      gatekeeperKill = true;
    }
  }

  // Plain-English failure dialog. Old copy talked about ImportError /
  // ModuleNotFoundError / PEP 668 — developer jargon that scared end
  // users away. New copy assumes the user just wants the app to work
  // and surfaces "Reinstall" as the primary action since the bundled
  // Python in 1.11+ means a fresh install is almost always the fix.
  const userMessage = "WatchTower didn't start correctly.";
  let detail = gatekeeperKill
    ? (
        "macOS is blocking WatchTower's helper processes (the .app is signed " +
        "ad-hoc, not with an Apple Developer ID, and recent macOS versions " +
        "kill ad-hoc helpers silently at fork time). This isn't fixable from " +
        "inside the app.\n\n" +
        "Workaround — browser mode: clone the repo and run `./run.sh browser` " +
        "(or `pipx install watchtower-podman && watchtower-deploy serve`). " +
        "Open http://127.0.0.1:8000 in your browser. Same UI, same features, " +
        "no Electron wrapper.\n\n" +
        "When a signed Stable release ships from a real Developer ID, this " +
        "warning will go away."
      )
    : "We couldn't get the app's backend running. The most reliable fix is to reinstall the latest version — it bundles everything WatchTower needs in one self-contained download.";

  if (!distExists) {
    detail += app.isPackaged
      ? "\n\nThis install is also missing its bundled frontend, which usually means a partial download. Reinstalling fixes both."
      : `\n\nFrontend bundle not found at:\n  ${distIndex}\nBuild it once: npm --prefix web install && npm --prefix web run build`;
  }

  if (backendLogPath) {
    detail += `\n\nIf you want to investigate first, the technical log is at:\n${backendLogPath}`;
  }

  const raw = error?.message ?? String(error);
  const likelyDependencyIssue =
    raw.includes('Backend exited before responding') ||
    raw.includes('Python not found') ||
    raw.includes('ModuleNotFoundError') ||
    raw.includes('ImportError');

  if (!likelyDependencyIssue) {
    dialog.showErrorBox('WatchTower didn\'t start', `${userMessage}\n\n${detail}`);
    return;
  }

  // isMac was declared above for the gatekeeperKill detection — reuse it.
  // Reinstall is now the primary action — bundled Python in 1.11+ means
  // a fresh download fixes essentially every "backend won't start"
  // failure mode (broken venv, missing dep, deleted pipx). The
  // help/quit buttons stay for users who want to inspect manually.
  //
  // Mac with detected Gatekeeper kill: reinstalling won't help — the
  // unsigned .app will be killed again. Surface "Use Browser Mode"
  // as the primary action and "Reinstall" as the secondary (in case
  // we mis-detected and a fresh DMG does help).
  let buttons;
  if (isMac && gatekeeperKill) {
    buttons = ['Use Browser Mode', 'Email Support', 'View Log', 'Reinstall Anyway', 'Quit'];
  } else if (isMac) {
    buttons = ['Reinstall WatchTower', 'Email Support', 'View Log', 'Quit'];
  } else {
    buttons = ['Email Support', 'View Log', 'Get Help', 'Quit'];
  }

  const response = await dialog.showMessageBox({
    type: 'warning',
    title: "WatchTower didn't start",
    message: userMessage,
    detail,
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
  });

  if (isMac && gatekeeperKill) {
    // Mac+Gatekeeper buttons: [Use Browser Mode, Email Support, View Log, Reinstall Anyway, Quit]
    if (response.response === 0) {
      // Open the README anchor that walks the user through running
      // `./run.sh browser` or `pipx install watchtower-podman` so they
      // get the same UI in their browser without fighting Gatekeeper.
      // Also try opening localhost:8000 in case they already have a
      // backend running (e.g. from a dev clone).
      shell.openExternal('http://127.0.0.1:8000').catch(() => {});
      setTimeout(() => {
        shell.openExternal('https://github.com/sinhaankur/WatchTower#browser-mode');
      }, 250);
      return;
    }
    if (response.response === 1) {
      await openErrorReportEmail(`${userMessage}\n\nStartup failure: ${raw}`);
      return;
    }
    if (response.response === 2 && backendLogPath) {
      try { shell.openPath(backendLogPath); } catch {}
      return;
    }
    if (response.response === 3) {
      // "Reinstall Anyway" — same flow as the non-Gatekeeper Mac path.
      try {
        const latest = await fetchLatestReleaseTag();
        if (latest) {
          await applyMacUpdate(latest, null);
          return;
        }
      } catch (err) {
        console.warn('[WatchTower] Reinstall failed:', err.message);
      }
      shell.openExternal('https://github.com/sinhaankur/WatchTower/releases/latest');
      return;
    }
    return; // Quit
  }

  if (isMac) {
    // Mac buttons: [Reinstall WatchTower, Email Support, View Log, Quit]
    if (response.response === 0) {
      try {
        const latest = await fetchLatestReleaseTag();
        if (!latest) {
          await dialog.showMessageBox({
            type: 'warning',
            title: 'Reinstall failed',
            message: 'Could not reach GitHub to find the latest version.',
            detail: 'Check your internet connection and try again, or download from the release page.',
            buttons: ['Open Release Page', 'Cancel'],
            defaultId: 0,
          }).then(({ response: r }) => {
            if (r === 0) shell.openExternal('https://github.com/sinhaankur/WatchTower/releases/latest');
          });
          return;
        }
        await applyMacUpdate(latest, null);
      } catch (err) {
        console.warn('[WatchTower] Reinstall failed:', err.message);
        shell.openExternal('https://github.com/sinhaankur/WatchTower/releases/latest');
      }
      return;
    }
    if (response.response === 1) {
      await openErrorReportEmail(`${userMessage}\n\nStartup failure: ${raw}`);
      return;
    }
    if (response.response === 2 && backendLogPath) {
      try { shell.openPath(backendLogPath); } catch {}
      return;
    }
    return; // Quit
  }

  // Linux/Windows buttons: [Email Support, View Log, Get Help, Quit]
  if (response.response === 0) {
    await openErrorReportEmail(`${userMessage}\n\nStartup failure: ${raw}`);
    return;
  }
  if (response.response === 1 && backendLogPath) {
    try { shell.openPath(backendLogPath); } catch {}
    return;
  }
  if (response.response === 2) {
    try { shell.openExternal(pythonInstallGuide().docsUrl); } catch {}
  }
}

/**
 * Hit the GitHub Releases API for the latest tag. Returns the version
 * string (e.g. "1.10.1") with the `v` stripped, or null on any failure.
 * Used by the failure-dialog reinstall path so we don't need a working
 * backend / autoUpdater to recover from a broken install.
 */
function fetchLatestReleaseTag() {
  return new Promise((resolve) => {
    const req = https.get(
      'https://api.github.com/repos/sinhaankur/WatchTower/releases/latest',
      {
        headers: {
          'User-Agent': `WatchTower-Desktop/${app.getVersion()}`,
          'Accept': 'application/vnd.github+json',
        },
        timeout: 8000,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) { resolve(null); return; }
            const data = JSON.parse(body);
            const tag = (data.tag_name || '').replace(/^v/, '');
            resolve(tag || null);
          } catch { resolve(null); }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function launch() {
  createSplash();
  setSplashStatus('Getting things ready', 5);

  const backendHealthUrl = `http://${HOST}:${BACKEND_PORT}/health`;

  // Start backend if not already running. Use a 120s post-spawn wait —
  // the FastAPI lifespan runs init_db() which can take 30-90s on first-
  // run when Alembic migrations stamp/upgrade an empty database on a
  // slow disk. The default 45s was too tight: users on SD-card-backed
  // Pis or HDD-backed laptops would hit a timeout on first launch only.
  try {
    setSplashStatus('Checking for a running copy', 10);
    await waitForUrl(backendHealthUrl, 1200);
    setSplashStatus('Found it — connecting', 70);
  } catch {
    // Port-in-use auto-fallback: if 8000 is taken (Docker Desktop,
    // jupyter, leftover WatchTower from a crashed prior run), probe
    // 8001..8009 and pick the first free one. Mutates BACKEND_PORT so
    // every downstream reference (uvicorn --port, OAuth allowlist,
    // CSP, main window URL) follows automatically.
    //
    // Only throws if the entire range is occupied — that's a real
    // "system is in trouble" situation and a manual dialog is right.
    let chosenPort = null;
    for (let i = 0; i < BACKEND_PORT_FALLBACK_RANGE; i++) {
      const candidate = BACKEND_PORT_DEFAULT + i;
      if (!(await isPortInUse(candidate))) {
        chosenPort = candidate;
        break;
      }
    }
    if (chosenPort === null) {
      throw new Error(
        `Ports ${BACKEND_PORT_DEFAULT}–${BACKEND_PORT_DEFAULT + BACKEND_PORT_FALLBACK_RANGE - 1} ` +
        `are all in use. WatchTower couldn't find a free port to start its backend on. ` +
        `Quit some of the apps using these ports and try again. ` +
        `Find them with: lsof -i :${BACKEND_PORT_DEFAULT}-${BACKEND_PORT_DEFAULT + BACKEND_PORT_FALLBACK_RANGE - 1}  (macOS/Linux)  or  ` +
        `netstat -ano  (Windows).`
      );
    }
    if (chosenPort !== BACKEND_PORT_DEFAULT) {
      // Persist for diagnostics so the user can see in the report which
      // port the launch actually used. Also worth a setSplashStatus so
      // the user notices "we're using 8001" before the main window opens.
      appendDiagnostic(
        'launch.port-fallback',
        `port ${BACKEND_PORT_DEFAULT} was in use, falling back to ${chosenPort}`
      );
      BACKEND_PORT = chosenPort;
      setSplashStatus(`Port ${BACKEND_PORT_DEFAULT} was busy — using port ${chosenPort} instead`, 20);
    }
    // Two-stage updater: try downloaded payloads (newest first, max two)
    // before the built-in backend. Every attempt is health-gated; a payload
    // that fails to serve /health is quarantined on the spot and never
    // tried again. [] on dev clones / kill switch / no payloads — then this
    // loop is exactly the old single-attempt boot.
    const payloadCandidates = selectPayloadCandidates();
    let bootedPayload = null;
    for (const payload of [...payloadCandidates, null]) {
      if (payload) {
        appendDiagnostic('payload.boot-attempt', `trying payload ${payload.version} from ${payload.dir}`);
        setSplashStatus(`Starting the engine (update ${payload.version})`, 25);
      } else {
        setSplashStatus('Starting the engine', 25);
      }
      await startBackend(payload);
      setSplashStatus('Preparing your data — first launch can take a minute', 50);
      try {
        // 120s for every attempt — a payload's first boot can run brand-new
        // Alembic migrations, the same slow path as a fresh install. A
        // tighter payload gate would quarantine healthy updates on the slow
        // disks (SD-card Pis) that need the ceiling in the first place.
        // Real crashes still fail in seconds via the backendExited check.
        await waitForUrl(`http://${HOST}:${BACKEND_PORT}/health`, 120000);
        bootedPayload = payload;
        break;
      } catch (err) {
        // Put the port back the way we found it before the next attempt.
        if (backendProcess && !backendProcess.killed) {
          try { backendProcess.kill(); } catch { /* already gone */ }
        }
        if (payload) {
          quarantinePayload(payload.dir, err.message || String(err));
          appendDiagnostic('payload.quarantined', `payload ${payload.version} failed health gate: ${err.message}`);
          continue;
        }
        // Built-in backend failed. One case must not look like a generic
        // failure: a rolled-back update already migrated the DB forward,
        // so this (older) code can't read it. The forward-only floor
        // prevents this by construction for payload-vs-payload, but a
        // reinstalled older shell or a hand-edited payloads dir can still
        // land here — detect it and name the exact fix.
        if (payloadCandidates.length && backendLogTailHas("Can't locate revision")) {
          await showDbNewerThanAppDialog();
          stopProcesses();
          app.exit(1);
        }
        throw err;
      }
    }
    if (bootedPayload) {
      activePayloadVersion = bootedPayload.version;
      recordHealthyPayload(bootedPayload.version);
      appendDiagnostic('payload.active', `running payload ${bootedPayload.version} on shell ${app.getVersion()}`);
    }
    // Prune payloads made obsolete by whatever just booted (keeps the
    // active one, one rollback target, and any pending newer download).
    if (app.isPackaged) {
      gcPayloads(bootedPayload ? bootedPayload.version : app.getVersion());
    }
    setSplashStatus('Almost there', 80);
  }

  // The FastAPI backend already serves the React SPA from web/dist
  // (see watchtower/api/__init__.py). Pointing the main window directly
  // at the backend eliminates the secondary :5222 server and the entire
  // class of "Timed out waiting for http://127.0.0.1:5222/" failures
  // that came from stale processes, slow Vite cold-starts, or a
  // missing web/dist on the secondary path.
  //
  // Set WATCHTOWER_DESKTOP_LEGACY_FRONTEND=1 to opt back into the
  // separate static-server-on-5222 architecture (preserves the per-
  // origin CSP isolation that the static server applied).
  const useLegacyFrontend = process.env.WATCHTOWER_DESKTOP_LEGACY_FRONTEND === '1';
  const frontendUrl = useLegacyFrontend
    ? `http://${HOST}:${FRONTEND_PORT}/`
    : `http://${HOST}:${BACKEND_PORT}/`;

  if (useLegacyFrontend) {
    // Start frontend server if not already running.
    try {
      await waitForUrl(frontendUrl, 1200);
    } catch {
      await startFrontend();
      // Static server resolves when listening; Vite dev still needs a poll.
      if (frontendProcess) await waitForUrl(frontendUrl);
    }
  }

  setSplashStatus('Opening your dashboard', 90);
  const win = createMainWindow();

  // Helper: close splash and show the main window (idempotent).
  let shown = false;
  function showMain() {
    if (shown) return;
    shown = true;
    setSplashStatus('Ready', 100);
    mainWindowShown = true;
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
    splashWindow = null;
    if (!win.isDestroyed()) { win.show(); win.focus(); }
  }

  // Register BEFORE loadURL so events are never missed.
  win.once('ready-to-show', showMain);
  win.webContents.once('did-finish-load', showMain);
  win.webContents.once('dom-ready', showMain);
  win.webContents.once('did-fail-load', showMain);

  // Hard fallback: services are already up, 5 s is plenty.
  setTimeout(showMain, 5000);

  // Fix "I updated but the UI is the old one": Electron caches the SPA hard.
  // If the app version changed since last launch (or there's no marker), clear
  // the HTTP cache BEFORE loading so a new build is always picked up. Costs a
  // one-time re-fetch; invisible otherwise. Fire-and-forget — never block the
  // window on it.
  clearCacheOnVersionChange(win)
    .catch((e) => console.warn('[WatchTower] version-change cache clear skipped:', e?.message || e))
    .finally(() => {
      win.loadURL(frontendUrl).catch(() => showMain());
    });
}

/**
 * Clear the window's HTTP cache when the running app version differs from the
 * version marker stored in userData. Writes the current version back so the
 * next launch is a no-op. Defensive: any failure just means we load normally.
 */
async function clearCacheOnVersionChange(win) {
  const fs = require('fs');
  const path = require('path');
  const marker = path.join(app.getPath('userData'), 'last-version');
  let last = '';
  try { last = fs.readFileSync(marker, 'utf8').trim(); } catch { /* first run */ }
  const current = app.getVersion();
  if (last === current) return;  // same version → nothing to clear
  try {
    await win.webContents.session.clearCache();
    console.log(`[WatchTower] version changed ${last || '(none)'} → ${current}; cleared SPA cache.`);
  } finally {
    try { fs.writeFileSync(marker, current, 'utf8'); } catch { /* best-effort */ }
  }
}

// Fetch JSON from the local backend with the runtime token, short timeout.
// Resolves null on any error — the tray must never hang or throw.
function fetchBackendJson(pathname) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const req = http.request(
        {
          host: HOST,
          port: BACKEND_PORT,
          path: pathname,
          method: 'GET',
          headers: { Authorization: `Bearer ${runtimeApiToken}`, Accept: 'application/json' },
          timeout: 1500,
        },
        (res) => {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              try { done(JSON.parse(body)); } catch { done(null); }
            } else {
              done(null);
            }
          });
        },
      );
      req.on('error', () => done(null));
      req.on('timeout', () => { try { req.destroy(); } catch { /* noop */ } done(null); });
      req.end();
    } catch { done(null); }
  });
}

// Friendlier device name: drop the ".local" mDNS suffix and the trailing
// "-1234" counter macOS appends to disambiguate duplicate hostnames.
// "AnkurSinhas-MacBook-Pro-8766.local" → "AnkurSinhas-MacBook-Pro".
function cleanDeviceName(name) {
  if (!name) return 'This device';
  return String(name)
    .replace(/\.local$/i, '')
    .replace(/-\d{3,}$/, '')
    .trim() || 'This device';
}

// Normalize the stored display name for the tray header. Older installs seeded
// a generic "WatchTower Developer" row before the honest "Local admin" default;
// those DB rows persist, so the tray would still show the stale placeholder.
// Map the known legacy placeholder(s) to the clean label so every existing
// user gets the right header without a data migration.
const LEGACY_NAME_PLACEHOLDERS = new Set(['watchtower developer', 'developer']);
function cleanIdentityName(name) {
  if (!name) return null;
  const trimmed = String(name).trim();
  if (LEGACY_NAME_PLACEHOLDERS.has(trimmed.toLowerCase())) return 'Local admin';
  return trimmed || null;
}

// Build the tray menu from live backend state, in the shape of the Tailscale
// menu-bar dropdown: running status + identity at the top, this machine's
// node, the few actions that matter, then Settings / Open / Quit. Re-run on
// every open so the status and counts are current.
async function buildTrayMenu() {
  const [health, me, pc] = await Promise.all([
    fetchBackendJson('/health'),
    fetchBackendJson('/api/me'),
    fetchBackendJson('/api/this-pc/status'),
  ]);

  const running = !!health && health.status === 'healthy';
  const version = (health && health.version) ? health.version : (app.getVersion ? app.getVersion() : '');

  // Three distinct states the menu must tell apart (the "zero state" is the one
  // that was missing — logged-out looked almost identical to logged-in):
  //   - starting:  backend not up yet
  //   - signed-in: GitHub-authenticated (real identity) → full menu
  //   - signed-out ("zero state"): backend up but no GitHub login → a minimal
  //     menu whose primary action is "Sign in…". The desktop auto-auths with a
  //     LOCAL token, so `me` is usually non-null even when logged out — the real
  //     signal is is_github_authenticated, not the mere presence of `me`.
  const signedIn = !!(me && me.is_github_authenticated);
  const cleanName = cleanIdentityName(me && me.name);
  const identity = signedIn ? (me.email || cleanName) : null;
  // Personal headline — the user's name if we have one (user-settable, works
  // without GitHub), else the app name. Keeps the menu personal + light.
  // Legacy "WatchTower Developer" rows normalize to "Local admin".
  const displayName = cleanName || (me && me.email) || null;
  const headerLabel = displayName || 'WatchTower';

  // "This Device" line — Tailscale-style: a CLEAN hostname + IP inline. Strip
  // the noisy ".local" suffix and trailing "-1234" counter macOS appends, e.g.
  // "AnkurSinhas-MacBook-Pro-8766.local" → "AnkurSinhas-MacBook-Pro".
  const host = cleanDeviceName((pc && pc.hostname) || 'This device');
  const ip = (pc && (pc.tailscale_ip || pc.ip)) || null;
  const thisDevice = ip ? `${host} (${ip})` : host;

  const openTo = (hash) => () => {
    bringWindowToFront(mainWindow);
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('wt:navigate', hash);
      }
    } catch { /* navigation is best-effort */ }
  };

  // Clean, native, Tailscale-shaped layout. Native Menu renders identically on
  // macOS / Windows / Linux — no custom chrome to drift per-OS.
  const template = [];

  // ── Header: app + status ──
  // GitHub is OPTIONAL — WatchTower works locally without it (deploy, containers,
  // databases). So we DON'T shame a local-only user with "Not signed in". The
  // app is "Ready" locally; "Connected" once GitHub is linked. "Connect GitHub"
  // is an optional ACTION, never a status warning.
  const statusLabel = !running ? 'Starting…' : signedIn ? 'Connected' : 'Ready';
  template.push({ label: headerLabel, enabled: false });
  template.push({ label: statusLabel, enabled: false });
  template.push({ type: 'separator' });

  if (!running) {
    // ── State: starting — minimal, just let them open/quit while it boots ──
    template.push({ label: 'Open WatchTower', click: () => bringWindowToFront(mainWindow) });
    template.push({ type: 'separator' });
    template.push({
      label: 'Quit WatchTower',
      accelerator: 'CmdOrCtrl+Q',
      click: () => { isQuitting = true; stopProcesses(); app.quit(); },
    });
    return Menu.buildFromTemplate(template);
  }

  // ── Identity / GitHub ──
  // Like Tailscale's account row: a SUBMENU that expands to account actions.
  // Signed in → Account Settings / Switch account / Sign out. Local-only → the
  // sign-in options. Either way the FULL menu below shows (everything works
  // locally; GitHub is optional).
  if (identity) {
    template.push({
      label: identity,
      submenu: [
        { label: me && me.org_name ? me.org_name : (me && me.email) || 'Signed in', enabled: false },
        { type: 'separator' },
        { label: 'Account Settings…', click: openTo('/account') },
        { label: 'Switch account…', click: openTo('/login') },
        { type: 'separator' },
        // Sign-out is a client-side action (clears the token) — the Account page
        // has the button + confirmation, so route there rather than a dead path.
        { label: 'Sign out…', click: openTo('/account') },
      ],
    });
  } else {
    template.push({
      label: 'Connect GitHub…',
      submenu: [
        { label: 'GitHub is optional — the app works locally', enabled: false },
        { type: 'separator' },
        { label: 'Sign in with GitHub…', click: openTo('/login') },
        { label: 'Account Settings…', click: openTo('/account') },
      ],
    });
  }
  template.push({ type: 'separator' });

  // ── This device ──
  template.push({ label: `This Device: ${thisDevice}`, enabled: false });
  if (pc && !pc.registered && pc.ready) {
    template.push({ label: 'Use this PC as a server', click: openTo('/start') });
  }
  template.push({ label: 'Network Devices', click: openTo('/remote-access') });
  template.push({ type: 'separator' });

  // ── Primary nav ──
  template.push({ label: 'Sites', click: openTo('/applications') });
  template.push({ label: 'Dashboard', click: openTo('/') });
  template.push({ type: 'separator' });

  // ── Update (its own group, like Tailscale) ──
  if (pendingUpdate && pendingUpdate.version) {
    // An update was downloaded in the background → the Tailscale row:
    // "Restart to update" (the action) + "Version X ready" (the status).
    // One click installs it. No dialog, no manual download.
    template.push({ label: 'Restart to update', click: () => { void restartToUpdate(); } });
    template.push({ label: `Version ${pendingUpdate.version} ready`, enabled: false });
    template.push({
      label: 'Release Notes',
      click: () => shell.openExternal(
        `https://github.com/sinhaankur/WatchTower/releases/tag/v${pendingUpdate.version}`,
      ),
    });
  } else {
    template.push({
      label: 'Check for Updates…',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (autoUpdater && app.isPackaged) {
            autoUpdater.checkForUpdates().catch(() => checkForUpdatesViaGitHubAPI(mainWindow, true));
          } else {
            checkForUpdatesViaGitHubAPI(mainWindow, true);
          }
        }
      },
    });
    if (version) template.push({ label: `Version ${version}`, enabled: false });
  }
  template.push({ type: 'separator' });

  // ── App controls (with native accelerators, Tailscale-style) ──
  template.push({ label: 'Open WatchTower', click: () => bringWindowToFront(mainWindow) });
  template.push({ label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: openTo('/settings') });
  template.push({ type: 'separator' });
  template.push({
    label: 'Quit WatchTower',
    accelerator: 'CmdOrCtrl+Q',
    click: () => { isQuitting = true; stopProcesses(); app.quit(); },
  });

  return Menu.buildFromTemplate(template);
}

// Refresh the tray menu from live state, guarding against a destroyed tray.
async function refreshTrayMenu() {
  if (!tray || tray.isDestroyed?.()) return;
  try {
    const menu = await buildTrayMenu();
    if (tray && !tray.isDestroyed?.()) tray.setContextMenu(menu);
  } catch { /* keep the previous menu on any failure */ }
}

function createTray() {
  // macOS: use the monochrome template PNG so the system auto-inverts for
  // light/dark mode and renders at native menu-bar size (~22px). Feeding
  // the full-color .icns to Tray() makes the icon huge and clashing.
  // Linux/Windows: use the colour favicon — those platforms don't have
  // the template-image convention.
  const trayTemplate = path.join(iconsDir, 'trayTemplate.png');
  const fallbackIcon = path.join(iconsDir, 'favicon-128.png');
  const isMac = process.platform === 'darwin';
  const preferred = isMac && isLoadableImage(trayTemplate) ? trayTemplate : null;
  const iconPath =
    preferred
    || (isLoadableImage(APP_ICON) ? APP_ICON : null)
    || (isLoadableImage(fallbackIcon) ? fallbackIcon : null);

  try {
    if (iconPath) {
      const img = nativeImage.createFromPath(iconPath);
      // Resize once on Mac so the menu bar gets a 22px image (Retina @2x
      // is auto-picked up if the file ends in @2x.png).
      const trayImg = isMac && iconPath === trayTemplate
        ? img
        : (isMac ? img.resize({ width: 18, height: 18 }) : img);
      if (isMac && iconPath === trayTemplate) trayImg.setTemplateImage(true);
      tray = new Tray(trayImg);
    } else {
      tray = new Tray(nativeImage.createEmpty());
    }
  } catch (error) {
    // Never crash app startup due to a tray icon decode/format issue.
    console.warn('[WatchTower] Tray icon load failed, continuing without icon:', error.message);
    tray = new Tray(nativeImage.createEmpty());
  }

  tray.setToolTip('WatchTower');

  // ONE surface, exactly like Tailscale's menu-bar app: a single clean NATIVE
  // menu that opens on click (left OR right). setContextMenu binds it to both,
  // and the OS renders + positions it natively on macOS/Windows/Linux — nothing
  // custom to drift or double-open. (We deliberately do NOT also open a popover
  // window; having both fire on one click was the "two menus open at once" bug.)
  refreshTrayMenu();

  // macOS fires 'mouse-enter' right before the menu opens — refresh live state
  // then so the menu is current the instant it appears. A slow interval covers
  // platforms without that event + background drift.
  tray.on('mouse-enter', () => { refreshTrayMenu(); });
  const trayRefreshTimer = setInterval(() => { refreshTrayMenu(); }, 30000);
  app.on('before-quit', () => { try { clearInterval(trayRefreshTimer); } catch { /* noop */ } });
}

app.whenReady().then(async () => {
  try {
    // macOS: in unpackaged dev mode the dock icon comes from
    // Electron.app's bundle (the generic Electron logo), since
    // BrowserWindow.icon is ignored on Mac. Override with our app
    // icon so `npm start` looks like the production app. Packaged
    // builds get the correct icon from electron-builder's .icns
    // baked into the bundle, so we only need this in dev.
    if (process.platform === 'darwin' && !app.isPackaged && APP_ICON && app.dock) {
      try {
        const dockImg = nativeImage.createFromPath(APP_ICON);
        if (!dockImg.isEmpty()) app.dock.setIcon(dockImg);
      } catch (e) {
        console.warn('[WatchTower] failed to set dock icon:', e?.message || e);
      }
    }

    // Custom application menu so the macOS menu bar's leftmost item
    // says "WatchTower" instead of the stock "Electron". On non-mac
    // platforms the first menu template entry doesn't have the same
    // privilege but the title still appears in About / version dialogs.
    // Kept minimal — just the standard Edit/View/Window/Help groups
    // plus the WatchTower app menu. Roles are platform-aware so
    // Cmd+Q / Alt+F4 / etc. all work without us re-implementing them.
    try {
      app.setAboutPanelOptions({
        applicationName: 'WatchTower',
        applicationVersion: app.getVersion(),
        copyright: `© ${new Date().getFullYear()} WatchTower contributors`,
      });
      // macOS shows this in the system menu bar. On Windows/Linux the window
      // is frameless, so the same template is popped up from the titlebar's
      // menu button via the wt:popupAppMenu handler below.
      Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenuTemplate()));
    } catch (e) {
      console.warn('[WatchTower] failed to install application menu:', e?.message || e);
    }

    await launch();
    createTray();

    // Check for updates a few seconds after startup (non-blocking).
    if (mainWindow) {
      // Initial check 5 s after startup.
      setTimeout(() => checkForAppUpdates(mainWindow), 5000);
      // Periodic background re-check every 4 hours.
      setInterval(() => {
        if (mainWindow && !mainWindow.isDestroyed()) checkForAppUpdates(mainWindow);
      }, 4 * 60 * 60 * 1000);
    }

    // Hide to tray instead of quitting when the window X is clicked.
    //
    // On Windows the tray icon often hides inside the system tray
    // overflow chevron (the small ^ in the notification area), so
    // "click the tray icon to reopen" is misleading — users genuinely
    // can't find it. Tell them where to look + how to actually quit so
    // they don't end up clicking the desktop shortcut and getting a
    // splash that hangs because the original is still in the tray.
    // Balloons are also frequently suppressed (Focus Assist), so we
    // also log every close so that diagnostic reports are unambiguous
    // about whether the user closed-to-tray vs. quit-via-tray-menu.
    mainWindow?.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        mainWindow.hide();
        appendDiagnostic(
          'window.close-to-tray',
          'X clicked — window hidden, tray icon owns the app. To fully quit: right-click tray > Quit.'
        );
        if (process.platform !== 'darwin' && tray) {
          const platformHint =
            process.platform === 'win32'
              ? "WatchTower is still running in the system tray (look for the icon in the notification area, near the clock). Right-click it and choose Quit to actually close."
              : 'Running in the background. Click the tray icon to reopen, or right-click for Quit.';
          tray.displayBalloon && tray.displayBalloon({
            iconType: 'info',
            title: 'WatchTower is still running',
            content: platformHint,
          });
        }
      }
    });
  } catch (error) {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
    // Pick the first existing log path: dev-clone preferred, fallback to
    // writable data dir (matches the resolution order in startBackend()).
    const candidateLogs = [
      path.join(repoRoot, '.dev', 'desktop-backend.log'),
      path.join(writableDataDir(), 'logs', 'desktop-backend.log'),
    ];
    const backendLogPath = candidateLogs.find((p) => fs.existsSync(p));

    // Surface the failure on stderr too so headless launches (CI, .desktop
    // file with no terminal) leave a trace in journald / xvfb-run output
    // rather than disappearing into a dialog nobody sees.
    console.error('[WatchTower] launch failed:', error.message);
    if (backendLogPath) {
      try {
        const tail = fs.readFileSync(backendLogPath, 'utf-8').split('\n').slice(-30).join('\n');
        console.error('[WatchTower] last 30 lines of backend log:');
        console.error(tail);
      } catch { /* ignore */ }
    }

    // Persist the raw error to the diagnostic log so the Send Error Report
    // flow includes the original (URL-bearing) message even though we
    // don't show it to the user.
    appendDiagnostic('launch.failure', error?.stack ?? error?.message ?? String(error));
    await showLaunchFailureDialog(error, backendLogPath);
    stopProcesses();
    app.quit();
  }
});

// On macOS re-clicking the dock icon should show the window.
app.on('activate', () => {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  }
});

// Keep the app alive even when all windows are closed (tray mode).
app.on('window-all-closed', () => {
  // Do nothing — tray keeps the app running.
  // Quit is only triggered from the tray context menu.
});

app.on('before-quit', () => {
  isQuitting = true;
  stopProcesses();
});
