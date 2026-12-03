# Boathouse Camera

Publishes one photo of the river on the website, via a Cloudflare Worker, with
the time it was taken and which camera took it. Two Ring cameras:

| Camera | Power | Role | When it is captured |
|---|---|---|---|
| **Dock Wired** | Hardwired | Primary | Every 15 minutes, on the quarter hour, around the clock |
| **Downstream Lot** | Battery + solar | Backup | Only after the dock camera has missed **two captures in a row** (about half an hour); then 5am-4pm, every 30 minutes until 10am and hourly after. Back to sleep as soon as the dock camera answers |

The backup is never woken while the dock camera is answering, to spare its
battery. When the website shows a backup photo it says so, on the photo and in
the caption, because it looks at a different stretch of river.

**Why not more often than 15 minutes.** Ring only provides a new photo of the
dock camera every 15 minutes, on the quarter hour - the camera's Snapshot
Capture frequency, set in the Ring app (Devices → Dock Wired → Device Settings
→ Snapshot Capture). In October 2026 the Pi was set to every 5 minutes: the
:05 and :10 captures waited for a new photo, failed three times each, and the
website kept showing the quarter-hour photo. To capture more often, raise that
Ring setting first, then `CAMERA_INTERVAL_MINUTES` and `BACKUP_AFTER_MISSES`
together (keep the misses at about half an hour), and the website's
`CAMERA_CADENCE_LABEL`.

Two Pis run the same program. The **main Pi** captures; a **standby Pi**
checks in alongside it and takes over only if the main Pi stops checking in
for 15 minutes (section 8).

```
Ring cloud  <--  main Pi (snapshot_service.js)      -->  Cloudflare Worker + R2
            <--  standby Pi (CAMERA_PI=standby)     -->  *.workers.dev
                 outbound only, no open ports               |
                                                     roworno.com <img>
```

Tested on Raspbian GNU/Linux 12 (bookworm), 32-bit, Pi Zero W (ARMv6).

## Two things to get right

**Keep identifiable people out of every view.** The image is public. Keeping
people out of shot is what makes access control unnecessary — a password on a
static site cannot actually be enforced, so the framing *is* the privacy
control. Both current views were confirmed for public use by the Safety
Committee in October 2026, with the Downstream Lot owner's permission. Re-check
whenever a camera is moved or replaced.

**Never commit snapshots to this repository.** It is public and git history is
permanent: a frame every 15 minutes would build an irreversible public archive
of tens of thousands of images a year. R2 holds exactly one object, overwritten
each capture.

## Why a service and not a cron job

Ring refresh tokens rotate about hourly and expire shortly after use. The
`ring-client-api` docs are blunt about the consequence of mishandling them:

> "push notifications will not work for any future connections... the only fix
> is to delete the client from Ring Control Center and repeat the authentication
> process"

So a botched token doesn't just break this script — it silently disables push
notifications for the Ring account being used (this account only, not the camera
owner's, since FCM registration is per-account). A cron job authenticates cold every
run and has no safe way to persist the rotation. A long-lived process holds the
session in memory, subscribes to `onRefreshTokenUpdated`, and writes each new
token to disk atomically.

---

## 1. Cloudflare Worker (the receiving end)

1. **R2 → Create bucket** → `nhrc-camera`
2. **Workers & Pages → Create Worker** → paste `cloudflare_worker.js`
3. **Settings → Variables and Secrets**
   - `UPLOAD_SECRET` (type: Secret) — generate with `openssl rand -hex 32`
   - `TIMELAPSE_SECRET` (type: Secret) — only for the timelapse on the website;
     a different value, generated the same way (see "The timelapse on the website")
4. **Settings → Bindings → R2 bucket**
   - Variable name `BUCKET`, bucket `nhrc-camera`

### Which URL

`roworno.com` currently uses **GoDaddy** nameservers
(`ns11/ns12.domaincontrol.com`), pointing at GitHub Pages, with no MX records.
Cloudflare Workers custom domains require the zone to be hosted on Cloudflare,
so `cam.roworno.com` is not available without moving the nameservers.

**Use the workers.dev URL** that Cloudflare assigns automatically:

```
https://nhrc-camera.<your-account>.workers.dev/latest.jpg
```

It has valid TLS, costs nothing, and needs no DNS change — so the live site is
never at risk. The URL appears only in `index.html`; members never see it.

If you later move DNS to Cloudflare (relatively low risk here: four A records
and no email to break), add the custom domain under **Settings → Domains &
Routes** and change the one constant in `index.html`.

Check it: `curl https://nhrc-camera.<account>.workers.dev/status` → JSON saying
no snapshot has been uploaded yet.

### The water sensor, every 15 minutes

The same Worker reads the club's Govee water sensor every 15 minutes and keeps
the readings - the latest, and the last 16 days (the rowing rules read the
mornings of the last 14 days, so the website needs nothing older to apply
them). The website and the morning email read them from here first. GitHub's scheduler used to take the readings
and skipped or delayed so many runs that, in late October 2026, the reading on
the website was more than 45 minutes old 41% of the time between 5 and 11 AM.
GitHub now only archives the readings into `history.json` (and polls the
sensor itself only when the Worker cannot be reached or has had no reading for
45 minutes): see `scripts/fetch_temp.sh`.

To turn it on, after pasting the new `cloudflare_worker.js`:

1. **Settings → Variables and Secrets** → add `GOVEE_API_KEY`, type **Secret**:
   the same Govee key the repository's GitHub secret of that name holds.
   GitHub never shows a secret again; if the key is not to hand, Govee emails
   one when it is requested in the Govee Home app (Profile → Settings → Apply
   for API Key) - a new key may replace the old one, so then put it in the
   GitHub secret too.
   (`GOVEE_DEVICE` and `GOVEE_SKU` are optional, for a replacement sensor; they
   default to the one in the water since August 2026.)
2. **Settings → Triggers → Cron Triggers → Add**: `*/15 * * * *`.

Cloudflare says a new Cron Trigger can take up to 15 minutes to reach its
network; from then on, within 15 minutes, these show a reading:

```
https://nhrc-camera.<account>.workers.dev/water/latest.json
https://nhrc-camera.<account>.workers.dev/status
```

`/status` has a `water` part: when the last reading came (`lastReadingAt`,
`ageSeconds`), whether the last try worked (`lastTryOk`) and, if not, why
(`lastError`):

| `lastError` | What it means |
|---|---|
| GOVEE_API_KEY is not set on this Worker | Step 1 above |
| Govee answered HTTP 401 / 429 / 5xx | The key was refused, too many requests, or Govee's servers are failing |
| Govee answered code 400: (Govee's words) | Govee refused the request itself - a wrong device or model, for example |
| Govee says the sensor is offline: no temperature from it | Govee has not heard from the sensor - check the Govee Home app and the hub at the boathouse |
| no temperature in Govee's answer: the sensor may be out of reach | Govee has no current value from the sensor - the same check |
| Govee did not answer within 20 s / Govee could not be reached | A network problem; the next try is 15 minutes later |

The key never appears in anything the Worker serves.

Each run needs about 2 ms of CPU with the full 16 days stored (measured in
Node, which runs the same JavaScript engine), within the free plan's 10 ms per
Cron Trigger, and writes three small files to R2: about 9,000 writes a month.

Until the trigger runs, or if it ever stops, the website and the email simply
use `data.json` and `history.json` from the repository, as before: the newest
reading wins, so they never show less than they used to.

### The daily email's start at 1 AM

The daily email is a GitHub job (`.github/workflows/daily_email.yml`). From
23 to 27 November 2026 GitHub's scheduler started its first run of the night
7 to 9.5 hours late - on the 24th after the 5 AM cutoff, so there was no
email - while runs started on request began within seconds. So at the 1:00 AM
Cron Trigger (boathouse time, EST or EDT) the Worker asks GitHub to start the
job as the nightly send (the job's input `nightly`), once a night. If GitHub
fails, it asks again at each trigger until 4:45: a run asked for later would
start after the job's 5 AM cutoff. The job's own schedule stays as a backup,
and the job never sends a second email in a day, whoever starts it.

To turn it on, once the workflow with the `nightly` input is on GitHub
(pushed) and the new `cloudflare_worker.js` is pasted and deployed:

1. **The token, on GitHub**: your picture → **Settings** → **Developer
   settings** → **Personal access tokens** → **Fine-grained tokens** →
   **Generate new token**.
   - Name: `nhrc-worker-email-start`. Expiration: **Custom**, a date a year
     ahead - with a reminder in the calendar to make the next one.
   - Repository access: **Only select repositories** → `NHRC_temp_monitoring`.
   - Permissions: **Actions**, access **Read and write** - nothing else
     (GitHub adds Metadata, read-only, itself).
   - **Generate token**, and copy it: GitHub shows it once.
2. **On the Worker**: **Settings → Variables and Secrets** → **Add**:
   type **Secret**, name `GITHUB_DISPATCH_TOKEN`, value the token →
   **Deploy**. It is not needed anywhere else - not as a GitHub secret.
3. **The next morning**, `/status` has an `email` part: the night (`night`),
   whether GitHub took the request (`started`, and the run's `runId`), how
   many tries (`tries`), when the last was (`lastTryAt`) and, if it failed,
   why (`lastError`). The repository's Actions page shows the run, started
   by "workflow_dispatch" a little after 1 AM.

| `lastError` | What it means |
|---|---|
| GITHUB_DISPATCH_TOKEN is not set on this Worker | Step 2 above |
| GITHUB_DISPATCH_TOKEN is not a fine-grained token (those start github_pat_) | A classic token reaches every repository of its owner and can change their code; the Worker refuses one. Make a fine-grained one (step 1) |
| GitHub answered HTTP 401: Bad credentials | The token has expired or was revoked: make a new one (step 1) and put it on the Worker (step 2) |
| GitHub answered HTTP 403 | The token may not start workflows: its Actions access must be Read and write |
| GitHub answered HTTP 404 | The token cannot see this repository (step 1, Repository access), or the workflow file was renamed |
| GitHub answered HTTP 422: Unexpected inputs provided | The workflow on GitHub has no `nightly` input yet: push it |
| GitHub answered HTTP 5xx / GitHub did not answer within 20 s / GitHub could not be reached | GitHub or the network; the next try is 15 minutes later |

Each try is also a line in the Worker's log. The token is used only in the
request to GitHub: it is never logged, stored or shown (see "The token that
starts the email" under Security analysis). A try adds about 0.5 ms of CPU to
a trigger, even when the Worker starts cold (measured in Node, as above), and
writes one small file to R2; outside 1-5 AM the trigger does nothing more for
the email. Boathouse time comes from the US daylight-saving rule, worked out
in the Worker (`boathouseClock()`), not from JavaScript's time-zone formatter:
that one's first use took 12-19 ms of CPU, over the free plan's 10 ms a
trigger. If the US changes its daylight-saving rule, `boathouseClock()` must
change with it; a test compares it with the time-zone database at every
trigger from 2026 to 2036.

## 2. Node on the Pi Zero W

Pi Zero W is **ARMv6**, which official Node builds dropped years ago. Use the
unofficial builds. Both Pis run v22.23.3 (September 2026). The main Pi was set
up with v20 and moved to v22 on 29 Nov 2026, as v20 is past end of life (April
2026). v24 onward has no ARMv6 build.

```bash
uname -m          # armv6l confirms this applies to you
cd /tmp
wget https://unofficial-builds.nodejs.org/download/release/v22.23.3/node-v22.23.3-linux-armv6l.tar.xz
wget https://unofficial-builds.nodejs.org/download/release/v22.23.3/SHASUMS256.txt
grep ' node-v22.23.3-linux-armv6l.tar.xz$' SHASUMS256.txt | sha256sum -c -   # must say OK
tar -xJf node-v22.23.3-linux-armv6l.tar.xz

# cp -a, NOT cp -r. In the tarball bin/npm and bin/npx are symlinks into
# lib/node_modules/npm/. Plain `cp -r` dereferences symlinks, which leaves npm
# either missing or broken while `node` (a real file) copies fine — producing a
# confusing "npm: command not found" after an apparently successful install.
sudo cp -a node-v22.23.3-linux-armv6l/bin/* /usr/local/bin/
sudo cp -a node-v22.23.3-linux-armv6l/lib/* /usr/local/lib/
sudo cp -a node-v22.23.3-linux-armv6l/include/* /usr/local/include/ 2>/dev/null
sudo cp -a node-v22.23.3-linux-armv6l/share/* /usr/local/share/ 2>/dev/null

hash -r           # clear bash's cached command lookups
node --version    # v22.23.3
npm --version     # 10.9.x — if this fails, the symlinks did not survive
```

Verify both `node` and `npm` before continuing; `npm` is the one that breaks
quietly.

**Moving a Pi from an older Node** (the main Pi moved from v20 on 29 Nov):
stop the camera first (`sudo systemctl stop nhrc-camera`). Before the `cp -a`
lines, rename the old files aside:
`sudo mv /usr/local/bin/node /usr/local/bin/node-v20.18.1` and
`sudo mv /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm-v20.18.1`.
Then `sudo systemctl start nhrc-camera`. The service has no native modules, so
nothing needs reinstalling. The way back is
`sudo mv /usr/local/bin/node-v20.18.1 /usr/local/bin/node` and a restart of the
camera; the service does not use npm. To put v20's npm back as well, move the
new `npm` folder aside first, or `mv` puts the old one inside it.

## 3. Install the service

```bash
sudo mkdir -p /opt/nhrc-camera && sudo chown $USER /opt/nhrc-camera
cd /opt/nhrc-camera
curl -fsSL -o snapshot_service.js \
  https://raw.githubusercontent.com/egurpinar/NHRC_temp_monitoring/main/camera/snapshot_service.js

npm init -y
# ring-client-api 14 pins @eneris/push-receiver 4.3.0, which cannot decrypt
# Ring's push messages since Google added a second part to their key header:
# each one logs ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY and a stack trace. 4.3.1
# fixes it (see "Supply chain"). Drop this line once ring-client-api asks for
# 4.3.1 or later itself (v15, in beta, does).
npm pkg set 'overrides.@eneris/push-receiver=4.3.1'
# --ignore-scripts skips the ffmpeg binary download, which has no ARMv6 build,
# and — more importantly — stops package install scripts running arbitrary code
# on a machine serving DNS. Only video streaming needs ffmpeg; snapshots do not.
npm install ring-client-api --ignore-scripts --no-audit --no-fund
```

### Memory during install

Installing is the memory-hungry step, not running. npm resolving a large
dependency tree can transiently need several hundred MB — more than the service
ever uses. On a 512 MB Pi Zero W (~427 MB usable) that can thrash swap or get
OOM-killed, which on a Pi-hole box means DNS hiccups.

Check headroom first:

```bash
free -m          # look at the "available" column, not "free"
```

If `available` is under ~250 MB, or swap is already heavily used, give the
install more room temporarily:

```bash
sudo dphys-swapfile swapoff
sudo sed -i 's/^CONF_SWAPSIZE=.*/CONF_SWAPSIZE=1024/' /etc/dphys-swapfile
sudo dphys-swapfile setup && sudo dphys-swapfile swapon
free -m          # confirm ~1 GB swap
```

Revert to the original value afterwards if you prefer — the running service does
not need it. Heavy swapping wears the SD card, so this is for the install only.

**If npm still fails or the Pi becomes unresponsive**, install on another machine
and copy the result across. `--ignore-scripts` means nothing is compiled, so the
tree is portable:

```bash
# on your Mac, in an empty directory (the override as in the steps above)
npm init -y
npm pkg set 'overrides.@eneris/push-receiver=4.3.1'
npm install ring-client-api --ignore-scripts --no-audit --no-fund
rsync -az node_modules package.json emre@pihole2:/opt/nhrc-camera/
```

## 4. Authenticate to Ring (once)

```bash
npx -p ring-client-api ring-auth-cli
```

Enter the Ring email, password and 2FA code. Copy the `refreshToken`, then:

```bash
umask 077
echo 'PASTE_TOKEN_HERE' > ~/.nhrc-ring-token
chmod 600 ~/.nhrc-ring-token
```

Treat this file like the account password. From here the service maintains it
itself — do not hand-edit it afterwards.

## 5. Configure and test

Both cameras must be shared with the Ring account the Pi signs in with. At
startup the journal lists every camera that account can see.

```bash
cat > /opt/nhrc-camera/env <<'EOF'
RING_CAMERA_NAME="Dock Wired"
RING_BACKUP_CAMERA_NAME="Downstream Lot"
CAMERA_UPLOAD_URL=https://nhrc-camera.YOUR-ACCOUNT.workers.dev/latest.jpg
CAMERA_UPLOAD_SECRET=the-same-secret-as-the-worker
CAMERA_INTERVAL_MINUTES=15
CAMERA_ACTIVE_START_HOUR=0
CAMERA_ACTIVE_END_HOUR=0
CAMERA_SLOW_AFTER_HOUR=0
BACKUP_AFTER_MISSES=2
BACKUP_INTERVAL_MINUTES=30
BACKUP_SLOW_AFTER_HOUR=10
BACKUP_SLOW_INTERVAL_MINUTES=60
BACKUP_ACTIVE_START_HOUR=5
BACKUP_ACTIVE_END_HOUR=16
EOF
chmod 600 /opt/nhrc-camera/env

set -a; . /opt/nhrc-camera/env; set +a
node snapshot_service.js --check         # config only, no Ring calls
node snapshot_service.js --once          # one real capture and upload from the dock camera
node snapshot_service.js --once-backup   # the same from the backup (shows until the next dock capture)
```

The quotes around the camera names matter: without them the shell reads
`Dock Wired` as a setting followed by a command called `Wired`. (systemd
strips the quotes, so the same file works for the service.) The values shown
are also the defaults, written out so the file says what the Pi does.

A camera name is matched in full first (case-insensitive), then as a part of a
name that only one camera has. A part shared by several cameras is refused
rather than guessed, and a name that matches nothing makes the journal list
every camera on the account.

Then open the same URL in a browser — you should see the river.

## 6. Run it permanently

The systemd unit is [`nhrc-camera.service`](nhrc-camera.service) in this
folder - the same file on both Pis. Its comments explain each setting: the
IPv4-first DNS order, what keeps Pi-hole first, and the containment that keeps
a compromised dependency away from the rest of a machine serving DNS.

```bash
sudo curl -fsSL -o /etc/systemd/system/nhrc-camera.service https://raw.githubusercontent.com/egurpinar/NHRC_temp_monitoring/main/camera/nhrc-camera.service
```

Create the unprivileged account and move the token into the service directory
(`ProtectHome=true` means it can no longer read `/home`):

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin nhrccam
sudo mv ~/.nhrc-ring-token /opt/nhrc-camera/ring-token
sudo chown -R nhrccam:nhrccam /opt/nhrc-camera
sudo chmod 600 /opt/nhrc-camera/ring-token /opt/nhrc-camera/env
```

Add to `/opt/nhrc-camera/env`:

```
RING_TOKEN_FILE=/opt/nhrc-camera/ring-token
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now nhrc-camera
journalctl -u nhrc-camera -f
```

## 7. Show it on the website

Once the snapshot URL is live, set this near the bottom of
`index.html`:

```js
const CAMERA_SNAPSHOT_URL = 'https://nhrc-camera.YOUR-ACCOUNT.workers.dev/latest.jpg';
```

The card never shows a broken or badly stale image. The Worker refuses a dock
frame over an hour old (four missed captures) and a backup frame over 130
minutes old (one missed hourly capture). The caption gives the time the photo
was taken and which camera took it, read from the Worker's `Last-Modified`,
`X-Camera-Role` and `X-Camera-Name` headers; a backup photo is also badged on
the image. With no photo the card says why: at night that the dock camera is not
responding and the backup only runs 5am-4pm, by day that the cameras could not
be reached.

The page asks the Worker every minute whether there is a newer photo (a small
HEAD request) and downloads the photo only when it has changed, so a new photo
appears within about a minute without every open phone re-downloading it.

The page describes the Pi's settings in a few constants next to
`CAMERA_SNAPSHOT_URL` (`CAMERA_CADENCE_LABEL`, `CAMERA_BACKUP_START_HOUR` /
`_END_HOUR`). They do not control the cameras; change them when the Pi's
settings change.

## 8. A standby Pi

A second Pi takes over the cameras - the website's photos and, if it is on,
the timelapse - if the main Pi dies (SD card, power supply, a crash), and hands
them back when it returns. The two Pis never talk to each other, only to the
Worker, so the standby can live anywhere with internet. (Two Pis on one home
connection protect against a Pi failing, not against the house losing power or
internet.)

### How it works

- **Both Pis check in with the Worker every 5 minutes** (`POST /heartbeat`,
  the upload secret). The Worker times each check-in with its own clock - a
  Pi without a real-time clock can be hours out after a power cut - and keeps
  one record per Pi. The main Pi checks in from its capture loop, so a
  check-in proves the loop is running; a photo it uploads counts too.
- **The standby looks 30 s into each 5-minute slot**: has the main Pi been
  quiet for `STANDBY_TAKEOVER_MINUTES` (15)? If so it runs the main Pi's exact
  timetable - the dock camera every 15 minutes, the battery camera only after
  two dock misses, in daylight - and the timelapse (below). The first standby
  photo appears 15-20 minutes after the main Pi's last check-in.
- **The moment the main Pi checks in again, the standby stops** (at its next
  check, within 5 minutes).
- **When in doubt it changes nothing.** If the Worker cannot be reached, or
  answers in a way the standby does not understand, it keeps doing what it was
  doing. A hiccup can never have both Pis waking the battery camera.
- **While the main Pi is alive the standby never touches a camera** - not even
  to read the battery level, and not when the dock camera is down and the main
  Pi is using the battery camera.
- **A main Pi on older software is never taken over from.** Until the main Pi
  runs this release it does not check in: the standby sees only its photos,
  says so in its journal, and stands by.
- **It stays ready.** It signs in to Ring when it starts, then proves the
  sign-in still works every 6 hours by reading the account's device list
  (which wakes no camera). A standby that could not take over shows up in
  `/status` long before it is needed.
- Every upload says which Pi sent it, and `/status` shows both Pis:

```json
"pi": "main",
"pis": {
  "main":    { "lastSeenSecondsAgo": 41, "state": "capturing",   "ring": "ok", "conflict": false },
  "standby": { "lastSeenSecondsAgo": 12, "state": "standing-by", "ring": "ok", "conflict": false }
}
```

| Standby `state` | Meaning |
|---|---|
| `starting` | Not signed in to Ring yet - it waits for the Worker's answer first (below) |
| `standing-by` | Signed in and ready; the main Pi is checking in |
| `capturing` | The main Pi has gone quiet: the standby is running the cameras |
| `blocked` | It shares the main Pi's Ring login, so it makes no Ring calls at all (below) |
| `ring-failed` | It cannot sign in to Ring; it retries hourly and cannot take over meanwhile |

`"conflict": true` means two different Pis have checked in under the same name
in the last hour - both set to `CAMERA_PI=main`, say, so both are capturing.

### The timelapse on the standby

With the same `TIMELAPSE_` lines in its `env` as the main Pi, the standby films
the timelapse while - and only while - it has taken over:

- **Each frame comes 30 s into its 5-minute slot**, after the standby's check
  with the Worker and its dock photo - as the main Pi's frames come after its
  dock photo.
- **It asks the Worker once more just before each live view**, so a main Pi
  that came back a moment ago is not filmed over. No answer is not a yes: the
  journal says `Timelapse paused: the Worker does not confirm that the main Pi
  is still away`, and `Timelapse resumed at ...` when it does.
- **Its frames stay on its own SD card**, in the same day folders
  (`/opt/nhrc-camera/timelapse/2026-10-14/...`). The Mac fetches from both Pis
  into the same iCloud folders ("Copying the frames to iCloud").
- **Standing by, it writes nothing and says nothing** about the timelapse. Its
  day summary appears only for a day it filmed.
- **Every guard of the main Pi's timelapse applies**: Pi-hole first, the
  memory floor, the battery pause, the pause while the website uses the
  battery camera as its backup, the hour's rest after failures, no restart
  loop.
- **One overlap remains possible**: if the main Pi restarts during a standby
  frame (a live view lasts up to a minute), both may film that minute. At
  worst one of the two frames fails, and its journal says so.

Without the `TIMELAPSE_` lines the standby takes over the website's photos
only.

### Its own Ring login - this matters

Ring rotates the refresh token every time it is used, so two Pis using one
token race each other and one is signed out (see "Why a service and not a cron
job"). The standby therefore signs in to the **same Ring account** - the
cameras are shared with the account, not with a device - but with **its own
login**, made by running `ring-auth-cli` on the standby itself. Never copy
`ring-token` from one Pi to the other.

`ring-client-api` keeps a device id inside the token, derived from
`/etc/machine-id` when you sign in. Each Pi sends the Worker a one-way hash of
its own. If the standby's matches the main Pi's - a copied token, or SD cards
cloned from one another - the standby makes no Ring call at all, logs why, and
reports `blocked`. So check that the machine ids differ **before** signing in
on the standby:

```bash
sha256sum /etc/machine-id | cut -c1-12
```

Run it on each Pi: the two must differ. If they match, give the standby a new
one and reboot it before signing in:
`sudo rm -f /etc/machine-id /var/lib/dbus/machine-id && sudo systemd-machine-id-setup && sudo reboot`.

In Ring Control Center → Authorized Client Devices the standby appears as
**NHRC Boathouse Camera (standby)**.

### DNS: the standby must not depend on the main Pi

Both Pis are Pi-holes. If the standby resolves names through the main Pi-hole
only, it goes deaf at exactly the moment it is needed. On the standby:

```bash
grep nameserver /etc/resolv.conf
getent hosts api.ring.com oauth.ring.com app-snaps.ring.com nhrc-camera.gurpinar-emre.workers.dev
```

The first must not list ONLY the main Pi-hole's address. Each name must
resolve to a real address (not `0.0.0.0`) - a Pi-hole blocklist covering
`ring.com` would stop the standby signing in. If it cannot, the journal says
so after a minute, and the standby keeps checking in.

### Pi-hole first, on the standby too

The standby serves the house's second DNS, and gets the main Pi's protections:
if memory ever ran out the kernel would stop this service, never Pi-hole
(`OOMScoreAdjust=500`); Pi-hole gets the processor first (`Nice=10`,
`CPUWeight=20`); and the service keeps its own limits - it restarts itself if
it grows past 160 MB (`TIMELAPSE_MAX_RSS_MB`; it uses 75-95 MB), and a live
view starts only with 80 MB to spare and stops below 40 MB. (The unit's
`MemoryMax` is not one of them on Raspberry Pi OS: see "Supply chain".)
Standing by, the service sleeps between check-ins: one small HTTPS request
every 5 minutes, no camera, no video.

The heavy moment is the install (`npm install`, section 3): do it when nobody
needs the internet much, and check `free -m` first. If the standby slows down
meanwhile, the house's devices use the main Pi-hole - the reason there are two.

### Setting it up

**In this order: the Worker, the main Pi, then the standby.** Each step leaves
the boathouse working as before:

1. **The Worker** ("Updating the service on the Pi", step 1 of the two-camera
   release: paste the new `cloudflare_worker.js`, Deploy). It takes the main
   Pi's photos and serves them to the website exactly as before.
2. **The main Pi**: only `snapshot_service.js` changes ("Updating the service
   on the Pi"); its `env` and unit file stay as they are. The journal then says
   `This is the MAIN Pi. It checks in with the Worker every 5 min`, and
   `/status` shows `"main"` with `"state": "capturing"`.
3. **The standby**, as follows - on the standby unless it says otherwise.

The checks above, before anything is installed: the machine ids, DNS, and
`free -m`. Then:

- **Node v22**, as section 2 but for the standby's processor (`uname -m`):
  `armv6l` from `unofficial-builds.nodejs.org`, `armv7l` / `aarch64` (arm64)
  from `nodejs.org/dist`. Install it under `/usr/local` - the unit file runs
  `/usr/local/bin/node`.
- **The service** (section 3), with the main Pi's `ring-client-api` version:
  on the main Pi `node -p "require('/opt/nhrc-camera/node_modules/ring-client-api/package.json').version"`,
  and on the standby, after section 3's `npm pkg set` line,
  `npm install ring-client-api@THAT_VERSION --ignore-scripts --no-audit --no-fund`.
- **Its own Ring login** (section 4), on the standby, after the machine-id
  check. Then the service's own account, which alone may read it:

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin nhrccam
sudo mv ~/.nhrc-ring-token /opt/nhrc-camera/ring-token
sudo chown -R nhrccam:nhrccam /opt/nhrc-camera
sudo chmod 600 /opt/nhrc-camera/ring-token
```

- **ffmpeg and the network buffers** for the timelapse ("Timelapse", "Setting
  it up": the `apt install` and `sysctl` lines - not the drop-in: the unit file
  has those settings).
- **The settings**: the main Pi's `env`, copied Pi to Pi (it holds the upload
  secret: never through a chat or a note), with one line added. On the main
  Pi:

```bash
sudo install -m 600 -o $USER /opt/nhrc-camera/env ~/env.main
```

On the standby (with the main Pi's name or address), then delete the copy on
the main Pi with `rm ~/env.main`:

```bash
scp emre@pihole2:env.main /tmp/env.main
sudo install -m 600 -o nhrccam -g nhrccam /tmp/env.main /opt/nhrc-camera/env
rm /tmp/env.main
sudo sed -i '/^CAMERA_PI=/d' /opt/nhrc-camera/env
echo 'CAMERA_PI=standby' | sudo tee -a /opt/nhrc-camera/env
```

- **Check before starting**: `--check` must say `the STANDBY` and
  `ffmpeg found` (and `recordings : /run/nhrc-camera - not there yet`, until
  it starts); `--status` must say the main Pi `checked in ... ago (capturing)`,
  `Ring login : separate from the other Pi's`, and that this standby would
  stand by:

```bash
sudo -u nhrccam bash -c 'set -a; . /opt/nhrc-camera/env; /usr/local/bin/node /opt/nhrc-camera/snapshot_service.js --check'
sudo -u nhrccam bash -c 'set -a; . /opt/nhrc-camera/env; /usr/local/bin/node /opt/nhrc-camera/snapshot_service.js --status'
```

- **Start it**, with the unit file (section 6), and see that it stands by and
  that the protections are in place (`Nice=10`, `CPUWeight=20`,
  `OOMScoreAdjust=500`, `AF_NETLINK`, `nhrc-camera`, and `500` from the last
  line):

```bash
sudo curl -fsSL -o /etc/systemd/system/nhrc-camera.service https://raw.githubusercontent.com/egurpinar/NHRC_temp_monitoring/main/camera/nhrc-camera.service
sudo systemctl daemon-reload
sudo systemctl enable --now nhrc-camera
journalctl -u nhrc-camera -n 20 --no-pager
systemctl show nhrc-camera -p Nice -p CPUWeight -p OOMScoreAdjust -p RestrictAddressFamilies -p RuntimeDirectory
cat /proc/$(systemctl show -p MainPID --value nhrc-camera)/oom_score_adj
```

The journal says `This is the STANDBY Pi` and `Standing by: the main Pi
checked in ... ago`.

- **Try its timelapse once** (optional): a test frame, saved in its
  `timelapse/tests/`. Send it two or three minutes after a 5-minute mark -
  10:02, 10:07 - so it does not meet the main Pi's frame:

```bash
sudo kill -USR2 $(systemctl show -p MainPID --value nhrc-camera)
```

- **The Mac's copy from both Pis**: the export command on the standby, then
  the Mac's install again with both Pis ("Copying the frames to iCloud").
- **Try a failover once**, in daylight to see the timelapse too. On the main
  Pi `sudo systemctl stop nhrc-camera`; 15-20 minutes later `/status` shows
  `"pi": "standby"`, and the standby's journal says `this Pi is taking over
  the cameras`, then saves frames. Then `sudo systemctl start nhrc-camera` on
  the main Pi; within 5 minutes the standby's journal says `back to standing
  by`.

To take the standby out of service: `sudo systemctl disable --now
nhrc-camera` on it. The main Pi carries on as before.

---

## Settings worth knowing

| Variable | Default | Notes |
|---|---|---|
| `RING_CAMERA_NAME` | — | The primary (dock) camera. May be omitted only if the account has a single camera |
| `RING_BACKUP_CAMERA_NAME` | — | The backup camera. Omit to run without one |
| `CAMERA_INTERVAL_MINUTES` | 15 | Primary. Minimum 5 |
| `CAMERA_ACTIVE_START_HOUR` / `_END_HOUR` | 0 / 0 | Primary window, boathouse local time. Both `0` means around the clock |
| `CAMERA_SLOW_AFTER_HOUR` / `CAMERA_SLOW_INTERVAL_MINUTES` | 0 / 60 | Optional slower primary rate after that hour; off when not after the window start |
| `BACKUP_AFTER_MISSES` | 2 | Primary captures missed in a row before the backup is used |
| `BACKUP_INTERVAL_MINUTES` | 30 | Backup rate until `BACKUP_SLOW_AFTER_HOUR` |
| `BACKUP_SLOW_AFTER_HOUR` / `BACKUP_SLOW_INTERVAL_MINUTES` | 10 / 60 | Backup rate after that hour. Must stay under the Worker's backup limit (130 min) |
| `BACKUP_ACTIVE_START_HOUR` / `_END_HOUR` | 5 / 16 | Backup window. Night frames are dark and still cost battery |
| `CAMERA_RETRIES` | 3 | Battery cameras cannot snapshot *while recording*, so motion events cause failures worth retrying |
| `RING_TOKEN_FILE` | `~/.nhrc-ring-token` | Must persist across reboots. Each Pi has its own (section 8) |
| `CAMERA_PI` | `main` | `main` or `standby` (section 8). Exactly one Pi is `main` |
| `STANDBY_TAKEOVER_MINUTES` | 15 | Standby only: how long the main Pi must be quiet before the standby takes over. 10 to 1440 |
| `TIMELAPSE_EVERY_MINUTES` | (off) | Full-resolution frames saved on the Pi every so many minutes, sunrise to sunset - see [Timelapse](#timelapse-optional) |

## The timetable

Captures happen on fixed slots counted from the window start. The dock camera:
every 15 minutes from midnight, 96 a day. The backup, when it is in use: its own
slots, 5:00, 5:30, ... 9:30, then 10:00, 11:00, ... 15:00 - at most 16 a day,
and none at all on a day the dock camera keeps answering.

How the switch works, slot by slot:

- every 15 minutes the dock camera is tried first;
- a failed **capture** counts as a miss; a failed **upload** does not (the
  camera answered, and the backup's frame would fail to upload the same way);
- from the second miss in a row, the backup is captured once per backup slot,
  only inside its window;
- the first dock capture that works resets the count, and the backup goes back
  to sleep. The journal logs both switches.

It used to sleep a fixed interval *after* each capture instead. Every capture
takes time, so the schedule drifted later each cycle and the first frame of the
day landed anywhere from 5:00 to 5:29 - while the website, with no frame newer
than the Worker's limit, told members at the dock the camera could not be
reached. Now:

- one capture per slot, however long a capture or its retries take;
- a failed slot is not retried until the next slot (the retries happen inside
  the cycle), so a busy camera cannot turn into a capture every wake-up;
- the loop never sleeps more than 30 minutes and re-reads the clock each time,
  so a daylight-saving change or clock correction cannot cost a morning;
- after a restart it captures straight away, then rejoins the timetable.

## Updating the service on the Pi

**Standby release (October 2026) — in order:** the Worker first (it learns
`/heartbeat`; an older Worker answers 405 and the Pis say so in the journal,
once an hour), then `snapshot_service.js` on the main Pi, as below - no change
to its `env` (`CAMERA_PI` defaults to `main`) or to its unit file - then the
standby (section 8). The main Pi's photos and timelapse are as before; it also
wakes every 5 minutes to check in, which never delays a photo or a frame.
Updated alone, it carries on exactly as before: its check-ins simply have
nobody listening yet.

**Two-camera release (October 2026) — do these in order:**

1. **Worker first.** Cloudflare dashboard → Workers & Pages → `nhrc-camera` →
   Edit code → replace everything with the new `cloudflare_worker.js` → Deploy.
   It stores which camera took each frame; an old Worker would show a backup
   photo without saying it is the backup.
2. **Share both cameras** with the Ring account the Pi uses, if not already.
3. **Update `/opt/nhrc-camera/env`** with the camera names and settings in
   section 5 (keep your `CAMERA_UPLOAD_URL`, `CAMERA_UPLOAD_SECRET` and
   `RING_TOKEN_FILE` lines). The old 30/60-minute daylight lines must go: left
   in, they would run the dock camera on the battery schedule.
4. **Update the service file** as below, and restart.
5. Check: `journalctl -u nhrc-camera -n 20 --no-pager` lists the cameras and
   both timetables, and `/status` shows `"role": "primary"` within 15 minutes.

After a change to `snapshot_service.js` is merged to `main`:

```bash
cd /opt/nhrc-camera
sudo curl -fsSL -o snapshot_service.new.js \
  https://raw.githubusercontent.com/egurpinar/NHRC_temp_monitoring/main/camera/snapshot_service.js
node --check snapshot_service.new.js && \
  sudo mv snapshot_service.new.js snapshot_service.js && \
  sudo chown nhrccam:nhrccam snapshot_service.js
sudo systemctl restart nhrc-camera
journalctl -u nhrc-camera -n 20 --no-pager
```

`node --check` only checks the syntax, so a truncated download can never replace
a working service. The startup line in the journal states the timetable.

## Timelapse (optional)

For the construction timelapse a member asked for: frames from the Downstream
Lot camera's **live video**, saved **on the Pi**. Ring snapshots are only
640x360, which is why it uses the live video. Two timetables:

- **Every 5 minutes from sunrise to sunset** (`TIMELAPSE_EVERY_MINUTES=5`):
  about 110 frames a day in December, 180 in June. Sunrise and sunset are
  worked out on the Pi for the boathouse, each day (the US Naval
  Observatory's times, to the minute). One folder a day:
  `/opt/nhrc-camera/timelapse/2026-10-14/2026-10-14_0705.jpg` and so on.
- **Or a few set times** (`TIMELAPSE_TIMES=8:00,12:00,15:00`, the first
  version, October 2026), each right after that slot's dock photo, saved as
  `/opt/nhrc-camera/timelapse/2026-10-08_0800.jpg`.

**Resolution: 1920x1080 when Ring sends it - not guaranteed by day.** Ring's
live view starts at a low resolution and steps up as it runs, and sometimes
back down. On the Pi in October 2026: by day 848x480 after 5 seconds and
1280x720 by 18 seconds, but never more within 20 seconds; at night 1920x1080
within 8 seconds. So each frame records up to 45 seconds of live video
(`TIMELAPSE_RECORD_SECONDS`) and **stops as soon as a 1920x1080 keyframe has
arrived whole** (`TIMELAPSE_TARGET_HEIGHT`, 1080) - often within seconds at
night - then keeps the sharpest clean keyframe. Whole means no packet lost on
the way to the Pi, nor on the last step into ffmpeg (ffmpeg says so in its
report, next to the recording): if one is, it waits for the next keyframe.
Until November 2026 only the first was watched, and a keyframe damaged on the
last step could end the recording with no clean frame in it. Ring decides the resolution
(the light, and the camera's Wi-Fi); nothing on the Pi can raise it. Every
frame's journal line says how the resolution went and whether 1080 was
reached, and after sunset one line sums up the day by size.

Nothing here is uploaded or shown on the website unless `TIMELAPSE_PUBLISH=1`
(see "The timelapse on the website" below), and the frames must never be
committed to this repository. Unlike the website's single photo, they **are
kept**: copy them off, and delete them from the Pi once the timelapse is made.

Off unless `TIMELAPSE_EVERY_MINUTES` or `TIMELAPSE_TIMES` is set: without
them, the service does exactly what it did before.

### What every 5 minutes costs

Agree these with the camera's owner before turning it on:

- **The battery camera's charge.** Each frame is a live view of 10-50 seconds:
  up to about 2 hours of streaming a day. The solar panel may not keep up on
  grey days. The timelapse **pauses below 40% battery and resumes at 55%**
  (`TIMELAPSE_MIN_BATTERY`), so the camera always keeps charge for the
  website's backup; every frame's line in the journal gives the level, to
  watch the trend (see "Battery" below).
- **The camera's owner sees it.** Each live view may show in the Ring app's
  event history (with a Ring Protect plan), the camera's light may come on
  during it, and a motion recording that coincides with one may be cut short.
- **Data.** Roughly 1-4 MB per frame (an estimate: the 7 October test's
  32-second live view brought about 2 MB), so 0.2-0.6 GB a day, both down
  (the house's connection) and up (the boathouse camera's). Check neither
  connection is metered.
- **The SD card.** 100-500 KB a frame: 15-75 MB a day, 0.5-2 GB a month.
  Copy the frames off weekly (below); nothing is saved once the card is down to
  500 MB free (`TIMELAPSE_MIN_DISK_MB`).
- **The Pi's processor** is fully busy for each live view: roughly a sixth of
  the daylight hours. Pi-hole goes first (`Nice=10` below).

### Pi-hole comes first

This Pi also serves the house's DNS, and a live video is the heaviest thing it
does. In the October 2026 tests it kept the processor fully busy for as long
as the live view lasted, and ffmpeg used up to 86 MB. So:

- **Memory is kept for Pi-hole.** The live video starts only with at least
  80 MB available (`TIMELAPSE_MIN_MEMORY_MB`, 40, plus 40 MB of headroom), and
  the memory is checked twice a second throughout. Below 40 MB the live view
  and ffmpeg are stopped at once. With the service running the Pi had about
  240 MB available (October 2026), so this should only act when something
  else is short of memory.
- **Recordings are made in memory**, not on the SD card
  (`TIMELAPSE_WORK_DIR=/run/nhrc-camera`, which systemd makes for the
  service): 150 a day would otherwise wear the card Pi-hole lives on. Each
  recording is capped at 32 MB and always leaves 16 MB free there, and is
  deleted as soon as its frame is saved.
- **Pi-hole gets the processor first** (`Nice=10`, `CPUWeight=20` below), and
  if memory ever ran out the kernel would stop this service, never Pi-hole
  (`OOMScoreAdjust=500`). (The unit's `MemoryMax` is not enforced on
  Raspberry Pi OS - see "Supply chain".)
- **Light work while the video arrives.** The video is recorded as it comes,
  without decoding, then the sharpest keyframes are decoded one at a time,
  single-threaded. (In the first test, decoding as the video arrived, the
  picture came out smeared.)
- **Every step has a deadline.** ffmpeg is killed at its deadline, the live
  view is always ended, temporary files are always removed, and an ffmpeg
  still running after a capture is stopped.
- **No damaged pictures.** A keyframe with any decoding error is refused. With
  set times, if no clean one arrives the 640x360 snapshot is saved instead
  (`..._snapshot.jpg`); every 5 minutes, that frame is simply skipped.
- **The dock photos come first.** At :00, :15, :30 and :45 the frame waits for
  the dock photo. While the website uses the Downstream Lot as its backup
  (the dock camera down), the timelapse pauses.
- **It backs off.** After six failed live views in a row (camera offline,
  Ring trouble) it rests for an hour.
- **Never a restart loop.** Each capture is noted on disk before it starts
  (`timelapse/.interval-log`, or `.tried` for set times). A capture that
  brought the service down is not tried again; after two in a day the
  timelapse stops until the next day.
- **No slow leak.** Every 5 minutes it checks its own memory (at most
  `TIMELAPSE_MAX_RSS_MB`, 160; it uses about 77) and open files and
  connections (at most 400): over either twice in a row, it restarts itself
  and systemd starts it again a minute later - at most twice a day.
- **A mistake in the timelapse settings never stops the dock photos.** The
  service runs without the timelapse and says why; `--check` fails.

### Setting it up

ffmpeg first, if it is not there yet:

```bash
sudo apt install -y --no-install-recommends ffmpeg
```

Room in the network buffers for a burst of video packets (at the default 176 KB
a test lost 627 packets and every keyframe was damaged; at 8 MB it lost 2):

```bash
printf 'net.core.rmem_max=8388608\nnet.core.rmem_default=8388608\n' | sudo tee /etc/sysctl.d/90-nhrc-camera.conf
sudo sysctl -p /etc/sysctl.d/90-nhrc-camera.conf
```

Pi-hole first, a netlink socket (which the live video needs to list the Pi's
network addresses), and a folder in memory for the recordings - the service is
otherwise as locked down as before. The unit file (section 6) has them already;
a Pi whose unit was copied from an earlier version of this README - the main
Pi - gets them from a drop-in:

```bash
sudo mkdir -p /etc/systemd/system/nhrc-camera.service.d
printf '[Service]\nNice=10\nCPUWeight=20\nOOMScoreAdjust=500\nRestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK\nRuntimeDirectory=nhrc-camera\nRuntimeDirectoryMode=0700\n' | sudo tee /etc/systemd/system/nhrc-camera.service.d/timelapse.conf
sudo systemctl daemon-reload
```

The timetable - every 5 minutes, sunrise to sunset - and the folder in memory.
Any `TIMELAPSE_TIMES` or `TIMELAPSE_RECORD_SECONDS` line from the first
version goes:

```bash
sudo sed -i '/^TIMELAPSE_TIMES=/d; /^TIMELAPSE_RECORD_SECONDS=/d; /^TIMELAPSE_EVERY_MINUTES=/d; /^TIMELAPSE_WORK_DIR=/d' /opt/nhrc-camera/env
echo 'TIMELAPSE_EVERY_MINUTES=5' | sudo tee -a /opt/nhrc-camera/env
echo 'TIMELAPSE_WORK_DIR=/run/nhrc-camera' | sudo tee -a /opt/nhrc-camera/env
```

Update `snapshot_service.js` as in the section above, but check the settings
before the restart - this prints no secrets, and must end with
`ffmpeg found` and no problems:

```bash
sudo -u nhrccam bash -c 'set -a; . /opt/nhrc-camera/env; /usr/local/bin/node /opt/nhrc-camera/snapshot_service.js --check'
```

It says `recordings : /run/nhrc-camera - not there yet` until the restart.
Then restart, and the journal says what it will do:

```bash
sudo systemctl restart nhrc-camera
journalctl -u nhrc-camera -n 20 --no-pager
```

```
Timelapse: "Downstream Lot" every 5 min from sunrise to sunset (today 07:03-18:12, 134 frames)
-> /opt/nhrc-camera/timelapse/YYYY-MM-DD/ (...); recorded in /run/nhrc-camera (in memory).
```

Check that the protections are in place - `Nice=10`, `CPUWeight=20`,
`OOMScoreAdjust=500`, `AF_NETLINK` in the list, `nhrc-camera` as the runtime
directory, and `500` from the last line:

```bash
systemctl show nhrc-camera -p Nice -p CPUWeight -p OOMScoreAdjust -p RestrictAddressFamilies -p RuntimeDirectory
cat /proc/$(systemctl show -p MainPID --value nhrc-camera)/oom_score_adj
```

To go back to the three set times, or turn it off: see "Turning it off" below.

### Test it

A test capture runs inside the service, under the same limits as the real
ones, and is saved in `timelapse/tests/` so it never joins the timelapse. Wait
until the journal shows `Test it now with: sudo kill -USR2 ...` - on a Pi Zero
about half a minute after a restart - then:

```bash
sudo kill -USR2 $(systemctl show -p MainPID --value nhrc-camera)
```

(Sent sooner, it is only noted: `Timelapse test requested while the service is
still starting`. The first timelapse version, of October 7, 2026, stopped
instead, until systemd restarted it a minute later.)

A minute later:

```bash
journalctl -u nhrc-camera -n 5 --no-pager
```

```
Timelapse test: saved 2026-10-07_140901.jpg - 1280x720, 179 KB, from live video (32 s;
0 of 1680 packets missing; keyframes checked: 18.0 s clean); took 47 s. Memory: this
program 77 MB; the Pi had at least 242 MB available throughout.
```

(The Pi on 7 October 2026, in daylight. A frame that stopped early also says
`stopped once 1920x1080 had arrived`; one that did not, `1080 lines not
reached (1280x720 at most)`.)

To see the DNS is unaffected, while a capture runs (Pi-hole answers in a few
milliseconds; the first query of a name may take longer):

```bash
for i in 1 2 3 4 5; do dig +stats @127.0.0.1 example.com | grep 'Query time'; sleep 2; done
```

What else the journal can say:

| Journal | Meaning |
|---|---|
| `Timelapse 2026-10-14: 128 frames saved (40 at 1920x1080, 88 at 1280x720); 3 failed; ...` | The day, after sunset: frames by size, failures, pauses, the battery and Wi-Fi signal, memory |
| `Timelapse paused: "Downstream Lot" battery at 39% ...` | Below 40%: no live views until 55% (`Timelapse resumed at ...`) |
| `Timelapse paused: the website is using "Downstream Lot" as its backup camera ...` | The dock camera is down; the timelapse waits until it answers again |
| `6 live views in a row failed; resting until ...` | Camera offline or Ring trouble: an hour off. The reasons are in the lines before |
| `live video failed (...); no frame this time` | Every 5 minutes: that frame is skipped. The reason is in the brackets |
| `live video failed (...); saved the snapshot instead` | Set times: the day has a 640x360 frame |
| `the capture at 09:05 never finished (the service stopped during it)` | Said at start: that capture brought the service down. It is not tried again |
| `Timelapse paused: stopped for today: 2 captures today never finished ...` | Two of those in a day: no more timelapse until tomorrow. Look at what the journal said before each |
| `this program uses N MB of memory ... restarting the service` | Over `TIMELAPSE_MAX_RSS_MB` twice in a row: it restarted itself (at most twice a day) |
| `ffmpeg still running after the capture; stopped` | An ffmpeg did not end with its live view; it was stopped |
| `the battery level of "Downstream Lot" could not be read (...)` | Ring did not give it: the battery is not guarded until it does - watch it in the Ring app |
| `not started: only N MB of memory available` | The Pi was short of memory; the camera was not even woken for the live video |
| `stopped: the memory available fell to N MB` | Stopped mid-capture to keep memory for Pi-hole |
| `no clean keyframe (...)` | Too many packets lost on the way (usually Wi-Fi at either end) |
| `nothing was recorded (...)` | Video arrived, but ffmpeg never started the file: the video's description (SPS/PPS) did not arrive whole, or the live view ended first. The brackets say how it went - when Ring answered, when video came and stopped, what Ring and ffmpeg said |
| `TIMELAPSE_WORK_DIR /run/nhrc-camera cannot be used (...)` | `RuntimeDirectory=nhrc-camera` is missing (the unit file, or the main Pi's drop-in): recording on the SD card instead |
| `Timelapse settings problems - the timelapse is OFF` | A mistake in the settings, listed under it; the dock photos go on |
| `only N MB free on the SD card` | Nothing saved: copy the frames off and delete them |

### The frames

Copy them off weekly - or let your Mac do it every evening, into iCloud Drive
(next section). By hand, on your Mac (with the Pi's address if its name does
not resolve), the folders not yet copied:

```bash
mkdir -p ~/Desktop/timelapse
rsync -av --exclude 'tests' --exclude '.*' emre@pihole2:/opt/nhrc-camera/timelapse/ ~/Desktop/timelapse/
```

Then, with ffmpeg on the Mac (`brew install ffmpeg`), one video from them all -
every frame at 1920x1080, whatever size Ring sent:

```bash
cd ~/Desktop/timelapse
ffmpeg -framerate 30 -pattern_type glob -i '20*/*.jpg' -vf 'scale=1920:1080,setsar=1' -c:v libx264 -pix_fmt yuv420p timelapse.mp4
```

(For the set-time frames, `-i '*.jpg'`; for even light, one time of day:
`-i '20*/*_1200.jpg'`.)

Once they are safely on the Mac, delete them from the Pi (the service owns
them, hence `sudo`), a finished day's folder at a time:

```bash
sudo rm -r /opt/nhrc-camera/timelapse/2026-10-14
```

### Copying the frames to iCloud, every evening

Your Mac can fetch the timelapse every evening and keep it in iCloud Drive. At
21:30 - after sunset, when the Pis have stopped filming - it copies each
finished day it does not have yet into **iCloud Drive > NHRC Timelapse**, one
folder a day, and macOS uploads them. If the Mac is asleep at 21:30 it does it
when it wakes, and days it missed are caught up. A day being filmed is never
copied half-done. With a standby Pi (section 8), the Mac fetches from both:
the frames the standby filmed while it had taken over go into the same day's
folder, and a frame already there is never replaced.

The Mac uses a key of its own, which each Pi lets do two things - list the
days, and send one - and nothing else: no shell, no other file, nothing written
(`camera/timelapse_export.sh`, as the only command that key may run). No Apple
password goes on a Pi.

On each Pi, the command the key will be allowed:

```bash
sudo curl -fsSL -o /usr/local/bin/nhrc-timelapse-export https://raw.githubusercontent.com/egurpinar/NHRC_temp_monitoring/main/camera/timelapse_export.sh
sudo chmod 755 /usr/local/bin/nhrc-timelapse-export
SSH_ORIGINAL_COMMAND=list nhrc-timelapse-export
```

The last line lists the days so far, as `2026-10-14 134` (on a standby that
has never taken over, nothing).

On the Mac, in this repository's folder - the main Pi, then the standby if
there is one:

```bash
bash camera/timelapse_to_icloud.sh install emre@pihole2
bash camera/timelapse_to_icloud.sh install emre@pihole2 emre@STANDBY-PI
```

It makes the key and adds it to each Pi, read-only (asking once for each Pi's
password), sets up the 21:30 schedule, and copies what is there now. If macOS
asks whether "NHRC Timelapse" may access iCloud Drive or find devices on your
local network, click Allow; if it says a background item was added, leave it
allowed (System Settings > General > Login Items). Installing again with the
standby added replaces the schedule; nothing already copied is copied again.
Give each Pi the same way every time (the same name or address): what has
been copied is noted by it.

What it did:

```bash
tail ~/Library/Logs/nhrc-timelapse.log
```

| Log | Meaning |
|---|---|
| `copied 1 day, 134 frames, from emre@pihole2 to iCloud Drive/NHRC Timelapse` | That evening's day is in iCloud |
| `nothing new to copy` | Every finished day is there already, from every Pi |
| `could not reach emre@pihole2 (...)` | The Mac was away from home, or that Pi was off: tried again the next evening |
| `could not copy 2026-10-14 from emre@pihole2: 80 of its 134 frames arrived (...)` | The connection broke: that day is tried again next time, whole |
| `could not write to iCloud Drive (...)` | macOS has not let "NHRC Timelapse" use it: System Settings > Privacy & Security > Files & Folders |
| `iCloud Drive cannot be found` | iCloud Drive is off on this Mac |
| `not a Pi: "..."` | A Pi was not given as user@address: install again |

To copy now rather than wait for 21:30, or to stop it (the frames stay, in
iCloud and on the Pis):

```bash
bash ~/Library/Application\ Support/NHRC\ Timelapse/timelapse_to_icloud.sh run emre@pihole2
bash camera/timelapse_to_icloud.sh uninstall
```

(With a standby: `run emre@pihole2 emre@STANDBY-PI`.)

The frames stay on the Pis too: once a day is in iCloud, delete it there as
above. In iCloud they take 0.5-2 GB a month. The set-time frames from before
(loose in the timelapse folder, not in day folders) are not copied: copy them
once by hand. To have a day copied again, delete its line - `emre@pihole2
2026-10-14`, or just the date for a day copied before the standby release -
from `~/Library/Application Support/NHRC Timelapse/days-copied`.

### Turning it off

Delete the timelapse lines and restart; the service is then exactly as it was
before the timelapse:

```bash
sudo sed -i '/^TIMELAPSE_/d' /opt/nhrc-camera/env
sudo systemctl restart nhrc-camera
```

Or back to three set times a day:

```bash
sudo sed -i '/^TIMELAPSE_EVERY_MINUTES=/d' /opt/nhrc-camera/env
echo 'TIMELAPSE_TIMES=8:00,12:00,15:00' | sudo tee -a /opt/nhrc-camera/env
sudo systemctl restart nhrc-camera
```

| Variable | Default | Notes |
|---|---|---|
| `TIMELAPSE_EVERY_MINUTES` | (off) | 5, 6, 10, 12, 15, 20, 30 or 60: a frame every so many minutes, on the clock's marks (7:05, 7:10 ...) |
| `TIMELAPSE_FROM` / `TIMELAPSE_UNTIL` | `sunrise` / `sunset` | Or a local time like `7:30`. Frames from the first mark after `FROM` to the last before `UNTIL` |
| `TIMELAPSE_LATITUDE` / `TIMELAPSE_LONGITUDE` | 41.437 / -73.119 | Where sunrise and sunset are worked out for: the boathouse |
| `TIMELAPSE_TIMES` | (off) | Instead: local times, e.g. `8:00,12:00,15:00`. Each is due for 15 minutes (one dock slot) |
| `TIMELAPSE_CAMERA_NAME` | `RING_BACKUP_CAMERA_NAME` | The camera to film |
| `TIMELAPSE_DIR` | `/opt/nhrc-camera/timelapse` | Must be inside `ReadWritePaths` |
| `TIMELAPSE_WORK_DIR` | the temp folder | Where each recording is made: `/run/nhrc-camera`, in memory (needs `RuntimeDirectory=nhrc-camera`, in the unit file or the drop-in) |
| `TIMELAPSE_RECORD_SECONDS` | 45 | Seconds of live video at most, 4-60. The resolution rises as the live view runs (see above) |
| `TIMELAPSE_TARGET_HEIGHT` | 1080 | Stop as soon as a keyframe this tall has arrived; 0 = always the whole time |
| `TIMELAPSE_MIN_BATTERY` | 40 | Every 5 minutes: no live views below this charge (%), until 15 points above it. 0 = no check |
| `TIMELAPSE_MAX_RSS_MB` | 160 | Every 5 minutes: the service restarts itself if it grows past this (twice in a row) |
| `TIMELAPSE_MIN_MEMORY_MB` | 40 | Memory always kept for Pi-hole; at least 20 |
| `TIMELAPSE_MIN_DISK_MB` | 500 | Disk always kept free; at least 100 |
| `TIMELAPSE_SNAPSHOT_PAUSE_SECONDS` | 20 | Set times: after a failed live video, the wait before the fallback snapshot (tried twice, 30 s apart): a battery camera cannot take one while it is still streaming |
| `TIMELAPSE_PUBLISH` | (off) | `1`: each evening, the day's frames go to the Worker for the website's daily video (next section). Every 5 minutes only. A wrong value stops only the sending, and fails `--check` |
| `TIMELAPSE_PUBLISH_SINCE` | (none) | A day, `2026-10-01`: a one-time catch-up - every earlier day from it is sent too, oldest first (at most 39 days back: the Worker's limit). Take the line out once the journal says it has caught up ("Catching up", next section) |
| `FFMPEG_PATH` | `/usr/bin/ffmpeg` | `ffprobe` must be next to it |

## The timelapse on the website

**roworno.com/newboathouse**: the new boathouse going up, with the date and
time in the bottom right corner of every frame and the club's logo (the map's,
`map/nhrc-map.png`) in the top right.

- **One timelapse of every day so far**, growing by a day each evening. It
  plays from the first day, runs from one day into the next, and starts again
  after today; a drag bar under it goes to any day and time (the date and time
  shown under it as it moves), with play/pause, speed and full screen. Each
  quarter hour of daylight gives it one frame - the sharpest one filmed in that
  quarter hour - so a day lasts about 4 seconds: a month about 2 minutes, a
  year about 25.
- **Each whole day** below it: every frame of the day (every 5 minutes), any
  day to pick. The morning email's line links here, to yesterday.

The main page links to it under the camera's photo.

**Sharp frames only, where there are any.** Ring's live view arrives at
1920x1080 or 1280x720, and now and then at 848x480 when it had not stepped up
in time. Everything is shown at 1280x720, so a 480-line frame is a blur among
the others: a day's video leaves its sub-720 frames out (unless it has fewer
than two sharper ones), and the continuous timelapse takes, in each quarter
hour, the frame with the most pixels - a soft one only where its quarter hour
has nothing better.

How it is made, without adding work to the Pis:

1. **The Pi sends the day's frames** (`TIMELAPSE_PUBLISH=1`). After the day's
   last frame (sunset), outside the filming hours only, one frame at a time:
   it asks the Worker which frames it already has, sends the rest as they are
   on the card (nothing decoded or converted on the Pi), then says the day is
   complete. The dock photo comes first: it is taken half a second into every
   slot and lasts a few seconds, and the sending - which wakes 2 seconds in -
   waits for it each time. It sends nothing with less than
   `TIMELAPSE_MIN_MEMORY_MB` + 20 MB of memory available (said in the journal,
   hourly while it lasts), always stops 15 seconds before the next slot, and
   carries on where it left off.
   If the Worker cannot be reached it tries again 30 minutes later. Days missed
   are caught up for up to 3 days. The standby sends what it filmed, as
   itself; neither Pi's frames replace the other's. The frames stay on the Pis
   for the Mac's evening copy, as before.
2. **GitHub makes the videos** (`.github/workflows/timelapse.yml`, a few times
   each evening and once the next morning): each day a Pi has called complete
   - or any day once it is 6 AM the day after - with no video yet, or whose
   frames have changed since (a late frame), or whose frames are still on the
   Worker when the stamp or the logo changes. It runs its tests first, with
   the runner's own ffmpeg, then `scripts/build_timelapse.js`, which makes two
   videos of the day at 1280x720 (standard limited-range yuv420p, whatever
   ffmpeg the runner has), a tenth of a second per frame, both checked before
   they are sent:
   the day's own (a December day in about 11 seconds, a June day in 18), and
   its piece ("segment") of the continuous timelapse. The continuous timelapse
   is kept in chunks of up to 11 days - from the 1st, the 11th and the 21st of
   each month - each the days' pieces joined without re-encoding (all are
   encoded alike, with no B-frames; if ffmpeg on GitHub's runner ever encodes
   differently, that chunk is re-encoded instead, so a join can never break
   the video). A chunk is made again whenever one of its days is, and the
   page plays the chunks one after another as one. A chunk too large to send
   (the Worker takes 95 MB; busy summer days could pass 90) is re-encoded at
   a lower quality until it fits. Everything is listed in
   `/timelapse/index.json`. The frames are deleted from the Worker 3 days after
   their video is made; the videos, chunks and segments are kept.
3. **The page and the email read the list** from the Worker - the page afresh
   each time. A page left open (a screen at the club) reads it again on its
   way back to the first day, at most every 10 minutes, so each evening's day
   joins in; and a video replaced meanwhile (made again, the old one deleted)
   is found again in the list rather than shown as an error.

What it costs:

- **The house's upload**: the frames once, after sunset - 15-75 MB a day, as
  they are on the card.
- **Cloudflare R2**: the day videos, roughly 5-15 MB a day, and the continuous
  timelapse about as much again (its chunks and their pieces) - about 4-10 GB
  a year. R2's first 10 GB are free; beyond that Cloudflare charges by the GB
  stored (see its R2 pricing).
- **GitHub**: a few minutes of Actions a day, free for this public repository.

### Setting it up

Once, in this order (nothing goes public before step 4):

1. **A secret for the builder.** In one Terminal window on your Mac, line by
   line. It is kept in a variable `S` of that window - never printed, never in
   a file - and put on the clipboard without a line break:

   ```bash
   S=$(openssl rand -hex 32)
   printf %s "$S" | pbcopy
   ```

   Paste it into Cloudflare - the Worker, **Settings → Variables and Secrets →
   Add → Secret**, name `TIMELAPSE_SECRET` - and deploy. Copying anything else
   (a command from here) replaces the clipboard, so put the secret back on it:

   ```bash
   printf %s "$S" | pbcopy
   ```

   Paste it into GitHub - this repository, **Settings → Secrets and variables
   → Actions → New repository secret**, name `TIMELAPSE_SECRET`. It must not
   be the Pis' `UPLOAD_SECRET` (the Worker refuses one that is, or that is
   shorter than 32 characters). Check that the Worker has it - `200` it does,
   `401` it has another (only the number is printed):

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $S" https://nhrc-camera.gurpinar-emre.workers.dev/timelapse/frames/
   ```

   Then forget it:

   ```bash
   unset S
   pbcopy < /dev/null
   ```

   GitHub's copy is checked by the next run (**Actions → Timelapse → Run
   workflow**): a refused one says `HTTP 401 ... GitHub's TIMELAPSE_SECRET is
   not the Worker's`, and `that is the Pis' UPLOAD_SECRET` when it is that one.
2. **The Worker.** Replace its code with `camera/cloudflare_worker.js`
   (**Edit code**, paste, **Deploy**). Check: `curl https://nhrc-camera.<account>.workers.dev/status`
   ends with `"timelapse": { "latest": null, "days": 0 }`.
3. **Push** this repository: the page, the workflow and the email's line go
   live. Until a Pi sends frames, the page says there is no timelapse yet,
   and the email has no line.
4. **The Pis.** On each, update `snapshot_service.js` as in "Updating the
   service on the Pi", then:

   ```bash
   echo 'TIMELAPSE_PUBLISH=1' | sudo tee -a /opt/nhrc-camera/env
   sudo -u nhrccam bash -c 'set -a; . /opt/nhrc-camera/env; /usr/local/bin/node /opt/nhrc-camera/snapshot_service.js --check'
   sudo systemctl restart nhrc-camera
   ```

   `--check` must say `to website   : each evening after the last frame,
   the day's frames -> https://.../timelapse/ (TIMELAPSE_PUBLISH=1)`. Outside
   the filming hours the service sends yesterday's frames within a few
   minutes of the restart.

To make a day's video at once rather than wait for the evening run: GitHub →
**Actions → Timelapse → Run workflow**, with the day (e.g. `2026-11-09`) or
empty for every finished day.

### Catching up: the days filmed before the sending was on

A Pi sends the last 3 days only. Once, to send every earlier day it still
has (the Pis keep them all), add a line to its `env` and restart - on both
Pis, so the days the standby filmed come too. The days before the first frame
are simply not there, so an early date does:

```bash
grep -q '^TIMELAPSE_PUBLISH_SINCE=' /opt/nhrc-camera/env || echo 'TIMELAPSE_PUBLISH_SINCE=2026-10-01' | sudo tee -a /opt/nhrc-camera/env
sudo systemctl restart nhrc-camera
```

It sends as it always does - outside the filming hours, oldest day first, 4
minutes a slot at most, after the dock photo, never short of memory - about
30 MB a day of frames. The Worker takes a Pi's frames of the last 40 days only:
older days are said in the journal and stay on the Pi. The first days' few
set-time frames (`TIMELAPSE_DIR/YYYY-MM-DD_HHMM.jpg`, before the every-5-minutes
timetable) go too. When the journal says `Timelapse: caught up - every day from
...`, run the workflow (or wait for the evening's), then take the line out:

```bash
sudo sed -i '/^TIMELAPSE_PUBLISH_SINCE=/d' /opt/nhrc-camera/env
sudo systemctl restart nhrc-camera
```

What the journal says:

| Journal | Meaning |
|---|---|
| `Timelapse 2026-11-09: sent to the website - 112 frames, 31.4 MB, in 95 s.` | The day is on the Worker; GitHub makes its video on its next run |
| `Timelapse 2026-11-09: already on the website (112 frames).` | Nothing was missing (e.g. after a restart) |
| `...; 1 damaged, not sent (0705.jpg)` | A frame the Worker will not take: the rest went |
| `could not send the frames to the website (... could not be reached ...); trying again in 30 min.` | Said once, then hourly while it lasts |
| `Timelapse: not sending to the website yet - 52 MB of memory available, it waits for 60 MB ...` | Memory short for now (Pi-hole first): it tries again each slot; said hourly while it lasts |
| `... this Worker does not take timelapse frames yet: update it` | Step 2 above |
| `... the upload secret was refused` | `CAMERA_UPLOAD_SECRET` differs from the Worker's `UPLOAD_SECRET` |
| `Timelapse 2026-11-05: not sent to the website - more than 3 days old now` | The Pi was away too long; the frames stay on the Pi and in iCloud. "Catching up" sends them (said for the week before only, not for every old day at each restart) |
| `Timelapse: caught up - every day from 2026-10-02 is on the website ...` | The catch-up is done: take the `TIMELAPSE_PUBLISH_SINCE` line out |
| `... older than the 40 days the Worker takes` | A catch-up day the Worker will not take; it stays on the Pi |

A video from a day's frames on your Mac (with `brew install ffmpeg`), the
same way, without sending anything:

```bash
node scripts/build_timelapse.js --frames ~/Library/Mobile\ Documents/com~apple~CloudDocs/NHRC\ Timelapse/2026-11-09 --out ~/Desktop/2026-11-09.mp4
```

To stop it: delete the `TIMELAPSE_PUBLISH` line on each Pi and restart. The
videos already made stay on the page; to take the page down too, delete
`newboathouse/` from the repository and the link in `index.html`.

**Permission.** The page shows the Downstream Lot camera's view all day, every
day, to anyone. The camera's owner agreed to it being on the website; tell him
the timelapse is going public in this form before turning it on.

## Battery

Only the backup camera runs on battery (with solar), and only while the dock
camera is down. Each capture wakes it, so if its charge trends down during a
long dock outage, raise `BACKUP_INTERVAL_MINUTES` or narrow the backup window
before assuming a hardware fault.

The timelapse, when it is on, uses the same camera far more: a live view every
5 minutes in daylight. It pauses below 40% and resumes at 55%, so the backup
always has charge, and the journal gives the level with every frame:

```bash
journalctl -u nhrc-camera --since today --no-pager | grep -o 'Battery [0-9]*%' | uniq -c
```

If it spends much of the day paused, film less often (`TIMELAPSE_EVERY_MINUTES=10`)
or for fewer hours (`TIMELAPSE_FROM=8:00`, `TIMELAPSE_UNTIL=17:00`).

## When something is wrong

```bash
curl https://nhrc-camera.YOUR-ACCOUNT.workers.dev/status       # which camera, and how old
journalctl -u nhrc-camera -n 50           # what the Pi has been doing
```

- **`"role": "backup"`** — the dock camera has stopped answering (power, Wi-Fi,
  or Ring). The journal shows its capture errors.
- **`ok: false` with a large `ageSeconds`** — the Pi has stopped uploading.
  Check the service is running and the Pi is online.
- **`"pi": "standby"`** — the main Pi has stopped checking in and the standby
  has taken over. `pis.main.lastSeenSecondsAgo` says since when. Look at the
  main Pi: power, SD card, `journalctl -u nhrc-camera`.
- **`pis.standby` is `null`, or its `lastSeenSecondsAgo` keeps growing** — the
  standby is down, and would not take over. **`"state": "blocked"`** or
  **`"ring-failed"`** — it is up but could not take over; its journal says why.
- **`node snapshot_service.js --status`** on either Pi prints the same, from
  that Pi's side, without recording anything or calling Ring.
- **401 on upload** — the secret on the Pi and in the Worker disagree.
- **Snapshots repeatedly fail** — often the camera recording during motion.
  Persistent failure usually means a dead battery or lost Wi-Fi.
- **"Cannot fetch snapshot ... because it is offline" while the Ring app shows
  the camera live** — ring-client-api decides "offline" from Ring's device
  list as it was when the service started, and never fetches it again by
  itself. From 14 to 17 November 2026 a service started during an internet
  outage at the boathouse took no photo for three days after the cameras came
  back. Since then it asks Ring afresh before each capture while it believes a
  camera is offline (`refreshCameraState`), so it picks a camera up within one
  capture (15 minutes) of Ring showing it online. On a Pi still running older
  code: `sudo systemctl restart nhrc-camera`.
- **Authentication fails after working** — the token was not persisted. Check
  permissions on the token file, re-run `ring-auth-cli`, and if push
  notifications are also broken, delete the client in Ring Control Center first.

## If a Pi freezes

In October 2026 both Pis froze completely, a few days apart - Pi-hole, the
camera, everything - and stayed down until they were unplugged: the standby on
18 October while it was only standing by, the main Pi on 22 October, for 7½
days (the standby ran the cameras meanwhile). No log said why: the journal was
kept in memory only, and lost at the restart. Three settings on each Pi turn a
freeze into a restart within a couple of minutes, and keep the logs from
before it:

```bash
sudo mkdir -p /etc/systemd/journald.conf.d /etc/systemd/system.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=64M\nSyncIntervalSec=1m\n' | sudo tee /etc/systemd/journald.conf.d/90-nhrc.conf
sudo systemctl restart systemd-journald
sudo journalctl --flush
sudo systemd-tmpfiles --create --prefix /var/log/journal
printf '[Manager]\nRuntimeWatchdogSec=14s\n' | sudo tee /etc/systemd/system.conf.d/90-nhrc-watchdog.conf
sudo systemctl daemon-reexec
printf 'kernel.panic = 10\n' | sudo tee /etc/sysctl.d/90-nhrc-panic.conf
sudo sysctl -p /etc/sysctl.d/90-nhrc-panic.conf
```

- **The logs are kept on the SD card**, 64 MB at most, so after a restart
  `journalctl -b -1` shows what came before it. The `systemd-tmpfiles` line
  lets your own user read them, as before, without sudo.
- **The hardware watchdog.** systemd tells the Pi's watchdog chip every few
  seconds that all is well; when that stops - a frozen Pi - the chip restarts
  the Pi 14 seconds later (the Pi Zero's chip allows 15 at most).
- **A kernel crash restarts the Pi after 10 seconds**, instead of leaving it
  stopped for good (the default, 0).

To check them: `systemctl show -p RuntimeWatchdogUSec` says `14s`,
`cat /proc/sys/kernel/panic` says `10`, and `ls /var/log/journal` shows a folder.

What the Pi itself remembers: in `last -x reboot shutdown`, a `reboot` line
with no `shutdown` line before it is a restart without a clean shutdown - a
freeze, or a power cut. The Pi has no clock of its own and saves the time every
hour at :17 (`fake-hwclock`), so such a restart is stamped with the last save
before the failure: `Oct 22 15:16` there means it stopped between 15:17 and
16:17. Pi-hole's database knows when it stopped answering:
`.pi-health/` (next section) lists every gap of over an hour.

## Checking the Pis from the Mac

Your Mac can ask both Pis how they are, every hour, and keep their answers in
this repository's folder, in `.pi-health/` - never committed (`.gitignore`) -
where Claude can read them, and you too, without anyone pasting commands:

- `.pi-health/emre@pihole2.txt` - the latest report from that Pi, whole: its
  restarts and whether they were clean, the protections above, power
  (under-voltage), memory, the SD card's free space and file-system errors,
  Wi-Fi, Pi-hole (every gap of over an hour in the DNS queries it answered in
  the last 14 days, and its log), the camera service (restarts, takeovers,
  memory during the day's captures, its last lines, the timelapse days), kernel
  warnings, and the last lines from before the last restart.
- `.pi-health/history.log` - one line per Pi per check: its summary, or why it
  did not answer.

A notification says when one Pi answers but the other has not for two checks
in a row (it may have frozen), when it answers again, and when a Pi has
restarted without a clean shutdown since the last check. When neither answers,
the Mac is taken to be away from home, and nothing is said.

The Mac uses a key of its own, which each Pi lets run the report
(`camera/pi_health.sh`, installed as `/usr/local/bin/nhrc-pi-health`) and
nothing else: no shell, no other command, no files, no forwarding. The report
changes nothing on the Pi, never prints a secret (not the env file, not the
Ring token), and gives each of its steps a minute at most.

To set it up, on the Mac, in this repository's folder - the Pis by address if
their names do not resolve. It asks once for each Pi's password, or your key's
passphrase:

```bash
bash camera/pi_check.sh install emre@pihole2 emre@STANDBY-PI
```

It needs sudo without a password on the Pis (Raspberry Pi OS gives its first
user that). If macOS asks whether "NHRC Pi Check" may find devices on your
local network, or use files in your Documents folder, click Allow. Then:

```bash
bash camera/pi_check.sh run          # check now, without waiting for the hour
bash camera/pi_check.sh update       # after pi_health.sh changes: put it on the Pis again
bash camera/pi_check.sh uninstall    # stop the hourly check
```

---

## Security analysis

Read this before deploying. The design keeps blast radius small, but two risks
are inherent and one of them is worth a deliberate decision.

### The Ring token — keep its reach small

A Ring refresh token is equivalent to the account password: whoever holds it can
reach everything that account can reach.

**In this deployment that is already narrow.** The account used here is not a
camera owner's; the two cameras were shared with it, and it is not used for
anything else. So a stolen token exposes two cameras whose views are already
public — which is exactly the isolation a purpose-made Shared User would have
provided. Nothing further is needed.

Two consequences worth noting:

- Mishandling a token would break push notifications on **this** account only.
  FCM registration is per-account, so the camera owner's notifications are not
  at risk.
- If this account is ever given access to more Ring devices, the blast radius
  grows silently. Keep it single-purpose.

**Permission, separately from security.** The camera belongs to someone else.
Being able to view a shared camera is not the same as permission to republish
its images publicly through the day. Get the owner's explicit agreement before
going live, and tell them the framing is water-only — it is their device, their
Ring account terms, and unwinding it later is harder than asking first.

| Protection in place | What it does |
|---|---|
| `chmod 600`, owned by a dedicated `nhrccam` user | Other local users cannot read the token |
| Atomic writes (temp file + rename) | A crash mid-write cannot corrupt it into requiring re-authentication |
| Never logged | The token never reaches `journalctl`, which is world-readable by default |
| `ProtectHome`, `ProtectSystem=strict` | A compromised process cannot read `/home` or write outside its own directory |

### The Pi is outbound-only

No ports are opened, no port forwarding, no home IP published. The Pi pushes to
Cloudflare and never listens. This is why the design does not serve the image
from the Pi directly — that would mean exposing a DNS server to the internet.
(The Mac's evening copy of the timelapse uses the Pis' own ssh, inside the home
network, with a key that can only list and send frames.)

### The upload secret

Worst case if it leaks: someone replaces the published picture, or fakes the
Pis' check-ins (keeping a standby from taking over). Annoying, but it grants no
access to either Pi, the Ring account, or the website repo. Both Pis hold the
same secret; rotate it on both.

Hardening applied:

- **HTTPS enforced** — config validation rejects an `http://` upload URL, since
  the secret travels in a header.
- **JPEG magic bytes verified** — `Content-Type` is attacker-controlled, so the
  Worker checks the bytes actually start `FF D8 FF` and end `FF D9`. Without
  this, the secret could be used to host arbitrary content on the domain.
- **`nosniff` + forced `image/jpeg`** — closes the "upload a file that is also
  valid HTML/SVG and get it executed from our origin" path.
- **8 MB cap** and single fixed object key, so storage cannot be inflated.
- **Constant-time comparison** of the bearer token.

Rotating it is cheap: change the Worker secret and the Pi's `env`, restart.

### The timelapse on the website

What it changes, and what it does not (reviewed November 2026):

- **The Pis stay outbound-only.** Sending frames is more of what they already
  do - HTTPS requests to the Worker, with the upload secret they already
  hold. No port is opened, nothing listens, no new secret or package goes on
  a Pi. Every request has a deadline, and no answer from the Worker is ever
  held beyond 256 KB, so even a Worker gone wrong cannot fill a Pi's memory.
  The Pi only reads files it named itself (`YYYY-MM-DD_HHMM.jpg` in its day
  folders); nothing in an answer becomes a file name, a path or a command.
  It sends nothing during the filming hours, nothing while a dock photo is
  taken, nothing when memory is short: Pi-hole keeps priority.
- **Ring is not touched.** Sending reads frames already on the card; it makes
  no Ring call, and the Ring token never leaves the Pi.
- **The frames are never public.** Only the videos made from them are. A
  frame - or a day's piece of the continuous timelapse, which its chunks are
  joined from - can be read from the Worker only with the builder's secret;
  frames are deleted 3 days after their video is made. The chunks of the
  continuous timelapse are public like the day videos, checked and served the
  same way.
- **Two secrets, each able to do one job.** The Pis' upload secret can send
  frames (and the photo, as before); it cannot make or list videos. The
  builder's `TIMELAPSE_SECRET`, which lives in GitHub, can make videos; it
  cannot touch the website's photo or the Pis' check-ins. A secret leaked from
  GitHub could change the timelapse page's videos, nothing else - and
  everything it can send is checked: an MP4 must start as one, a poster must
  be a JPEG, both are served as video/image with `nosniff`, and the list is
  rebuilt by the Worker from its known fields only. Rotating it: a new value
  in both places (Cloudflare, GitHub).
- **GitHub's job is closed down.** It never runs for pull requests (their
  code would otherwise be able to see the secret), may only read the
  repository, leaves no GitHub token on disk (`persist-credentials: false`),
  and passes the day typed in "Run workflow" as a value, checked by the
  builder, never as part of a command. ffmpeg, which reads pictures that
  came from outside, runs with an environment of `PATH` alone: the secret is
  not in it. Its tests run on that runner, with its ffmpeg, before anything
  is made.
- **The page runs only its own code.** No outside scripts or styles; a
  Content-Security-Policy allows only its two scripts (by their hashes,
  checked by `scripts/test_newboathouse.js`), and pictures, videos and data
  from the club's Worker alone. The list of days is checked again in the
  browser and shown as text only - nothing from it becomes HTML.
- **The email** adds one line only from a well formed entry for yesterday,
  escaped, linking to roworno.com; anything else means no line, never an
  error.
- **The repository holds no secret.** The tests use made-up ones.

Worst case, honestly stated: a leaked upload secret could put frames of its
choosing into a day's video - as it could already replace the website's
photo. Keep both secrets out of chat, email and files.

### The token that starts the email

`GITHUB_DISPATCH_TOKEN` lives only on the Worker (reviewed November 2026):

- **Fine-grained, one repository, one permission.** It can start, re-run,
  cancel or turn off this repository's workflows, and read their logs (which
  are public anyway). It cannot change the code or the website, push, or read
  the repository's secrets. The Worker refuses a classic token, which would
  reach every repository of its owner.
- **A started workflow runs only the code on `main`.** No workflow writes a
  "Run workflow" input into its script: the inputs reach scripts as values
  (`env`), so an input cannot become a command - in the email job, the one
  that holds Buttondown's key, as in the others (checked by
  `scripts/test_daily_email.js`). The Worker's own request sends only
  `nightly`, which the job turns into the nightly send: 1-5 AM only, never
  forced, nothing during Winter Rowing.
- **Used once a night, seen by nobody.** It goes in one header, to
  `api.github.com` alone. It is never logged, kept in R2 or shown in
  `/status`; GitHub's words, kept for `/status`, are kept without it.

Worst case, honestly stated: with the token, someone could turn the email job
off, or start a run by hand with "force" ticked - which sends during Winter
Rowing, and can send a second email that day (a forced send skips the check
for one already sent). If it leaks, revoke it on the same GitHub page and make
a new one.

### Supply chain

`ring-client-api` brings a large dependency tree onto a machine serving your
DNS. Mitigations:

- **`npm install --ignore-scripts`** — this is in the install steps for the
  ARMv6 ffmpeg problem, but it matters more as a security control: it prevents
  package install scripts executing arbitrary code on the Pi.
- **Dedicated unprivileged user, no shell, no home directory.**
- **systemd containment** — `NoNewPrivileges`, restricted address families,
  read-only filesystem apart from one directory. The timelapse adds
  `AF_NETLINK`, which the live video uses to list the Pi's network addresses;
  without root privileges it cannot change the network through it.
- **Pi-hole first, whatever happens here.** If memory ever ran out, the
  kernel would stop this service, never Pi-hole (`OOMScoreAdjust=500`); the
  service restarts itself if it grows past `TIMELAPSE_MAX_RSS_MB` (160 MB),
  and stops a live view when the Pi runs short of memory.
- **`MemoryMax` is not enforced on Raspberry Pi OS.** The unit sets a hard cap,
  but Raspberry Pi OS ships with the kernel's memory controller off, and then
  systemd accepts the setting without applying it. Both Pis were checked in
  October 2026: `cat /sys/fs/cgroup/cgroup.controllers` lists `cpu io pids`,
  no `memory`, and `systemctl show nhrc-camera -p MemoryCurrent` says
  `[not set]`. Turning the controller on means changing the Pi's boot settings,
  and the protections above do not need it. If it is ever on, install the
  current unit file first: its 300M allows for ffmpeg and the recording held in
  memory during a live view, which the 200M of the first version did not.

Pin versions and update deliberately rather than automatically.

**`@eneris/push-receiver` is held at 4.3.1** (the `npm pkg set` line in
section 3). `ring-client-api` always starts it to receive Ring's push
notifications, which this service never reads, and `ring-client-api` 14 pins
4.3.0. Since Google's push service began sending its key header as
`dh=KEY; p256ecdsa=...`, 4.3.0 takes the whole rest of the header for the key,
so every push failed to decrypt: `ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY` and a
stack trace in the journal, a pair with each Ring event and a burst whenever
Google re-sent the ones never acknowledged (58 when a Pi started). Only noise -
snapshots and the timelapse never used them - but it buried the service's own
lines. 4.3.1 reads the header's parts by name.

The standby was moved to 4.3.1 on 1 Dec 2026, and the main Pi on 3 Dec, after
a day of Ring events had failed on the main Pi only. Neither ran npm: the
package's tarball, checked against the registry's sha512, was unpacked into
`node_modules/@eneris/push-receiver`, and the override and the lock entry were
written into `package.json` and `package-lock.json`. The old files are in
`/opt/nhrc-camera/before-push-receiver-4.3.1/`: moving them back and
restarting the service is the way back.

### What this does NOT protect against

Being explicit, since these are real:

- **A compromised Pi.** If the box is owned, the Ring token goes with it. The
  limiting factor is what that account can reach — currently two shared cameras,
  which is why keeping the account single-purpose matters.
- **Anyone who can see the published image.** It is public by design. The
  privacy control is the camera's framing, not access control.
- **Someone re-aiming a camera.** If one is moved, people may become publicly
  visible with no code change and no warning. Worth a note in the committee's
  records that the framing is deliberate.
- **A view that shows when the boathouse is empty.** The dock camera now
  publishes around the clock, night vision included. The committee accepted
  this in October 2026; revisit it if security at the boathouse becomes a
  concern.
- **Ring changing or blocking the unofficial API.** This can break without
  notice. The failure mode is benign — the site's camera card says the camera
  could not be reached — but it will need attention when it happens.

### Data retention

Exactly one object exists at any time, overwritten every cycle. Nothing is
archived, nothing enters git, and Cloudflare access logs are not enabled by
default. If the committee wants a formal retention answer: *the current frame
only, replaced at each capture (every 15 minutes), never stored historically.*

The one exception is the timelapse, when it is on: a frame every 5 minutes in
daylight (about 110-180 a day) from the Downstream Lot camera, kept on the
Pis' SD cards (the standby's only for the times it filmed) and, with the Mac's
evening copy, in that Mac owner's iCloud Drive - never in git - until the
timelapse is made. Its retention answer: *kept by the club only for making the
construction timelapse, deleted once it is made.*

With `TIMELAPSE_PUBLISH=1` the frames also go to the Worker, where they are not
public and are deleted 3 days after the day's video is made. The videos - one
a day, at 1280x720 - are public on roworno.com/newboathouse and are kept until
the club removes them.

---

## Tests

```bash
node camera/test_snapshot_service.js
node camera/test_timelapse_web.js      # the timelapse on the website: the Worker's side and the Pi's
```

About 6 minutes. To run it in parts (each takes the quick tests and a third
of the slow ones), or only the tests whose names match:

```bash
TEST_SHARD=1/3 node camera/test_snapshot_service.js
TEST_ONLY='battery' node camera/test_snapshot_service.js
node camera/test_at_slot_marks.js   # each end-to-end test begun just before a slot mark
```

A test that counts one slot's captures calls `awayFromSlotMark()` before
starting the service: five did not, and failed whenever they began in the last
seconds before a 5-minute mark, where the next slot's captures joined in
(found in November 2026 by starting each with the clock moved there;
`test_at_slot_marks.js` keeps checking it). GitHub runs all of this on every
push and every evening (`.github/workflows/tests.yml`). A test that fails says
why under its name, the service's ERROR lines first, and that reaches the run
page's annotations, readable without signing in; `test_at_slot_marks.js` also
puts the failing run's whole output in the log. (On 20 November 2026 it gave
only the test's name, and the cause had to be worked out again.)

The stand-in cameras stream over UDP on ports below 32768, checked free
first, and their stream's description is read once written whole.

305 tests covering config validation, the timezone-aware windows, the capture
timetable and the switch to the backup (whole days on a fake clock, including
both daylight-saving days and day-long outages), camera selection, atomic token
persistence and file permissions, upload auth and retry behaviour, the Worker
itself (run in Node against an in-memory R2, its water-sensor readings with a
stand-in for Govee, and its 1 AM start of the daily email with one for
GitHub), and the real service process end
to end, with a stand-in Ring library, talking over HTTP to the real Worker
code. The two-Pi tests cover the check-ins and the standby's decision on a fake
clock (takeover at 15 minutes, hand-back, Worker outages, a Ring sign-in that
hangs or fails, a shared Ring login, two Pis under one name), whole days of
the main Pi dying and returning with and without the dock camera, and real main
and standby processes running side by side - one on a clock 60 times faster,
to watch it take over and hand back. The release is also run against what ran
at the boathouse before it: the main Pi's service and the Worker as deployed
(from git), each with the other's new version. Every test is hermetic: a fixed
clock and a fake network, never the real endpoint. The Ring API itself is
stubbed, so no credentials are needed.

The standby's timelapse, on a fake clock and for real: a normal day (no live
view, no battery reading, not a word, nothing written), the main Pi dying and
returning (frames from the takeover slot to the hand-back, each after the
standby's check and dock photo), the main Pi back between the standby's check
and its live view, a Worker outage, the dock camera down, a shared Ring login,
and the main Pi's day unchanged by its check-ins; then both Pis as real
processes with real ffmpeg - the main Pi filming while the standby stands by,
the standby taking over and filming into its own folder, and going quiet after
the hand-back.

The timelapse tests use real ffmpeg (skipped where it is not installed): a
1920x1080 H.264 stream sent over RTP through a relay that can lose packets,
recorded with the arguments ring-client-api builds. They cover damaged
keyframes, a resolution that drops mid-recording (the sharper keyframe is
kept), a stream whose description (SPS/PPS) never arrives or comes only
when a keyframe is asked for, Ring ending the live view early (and what the
journal then says), a live view that never answers or starts too late, memory
running short while recording and while decoding (stand-ins for
`/proc/meminfo`), four captures in a row with nothing left behind, and the
service killed in the middle of a capture and restarted.

For every 5 minutes: sunrise and sunset against the US Naval Observatory's
almanac and every day of a year (daylight-saving days included); the
picture size read from real x264 SPS of every profile, and from SPS written
bit by bit (scaling matrices, emulation-prevention bytes), and 20,000 damaged
ones; stopping early once 1080 lines have arrived - on a stream that steps up
from 640x360 as Ring's does, with packets lost just after the 1080 keyframe,
and with an ffmpeg that keeps waiting after its stop signal (as one does once
the live view has ended); a whole day on a fake clock (134 frames on 13
October); the battery pause and resume; the pause while the website uses the
backup; the hour's rest after six failures; captures that brought the service
down, and two in a day; systemd stopping it mid-capture; the restart when memory
or open files grow; the dock photo first; and the real service process end to
end - stopped (SIGTERM) and killed (SIGKILL) during a capture.

For the copy to iCloud: the Pi's export asked 20 things it must refuse; the
Mac's copy against a stand-in Pi (finished days only, catching up, a transfer
cut short, iCloud not writable, two copies at once), and against two (the
standby's frames merged into the same days, one Pi away, the record kept by
the first version); and against real ssh servers, the Mac's key copying the
days from both Pis and being refused a command, a shell, scp and sftp. The macOS parts - the app, the schedule, the permission prompts -
can only run on a Mac: its install ends with a first copy, and the log says how
it went.

The Mac's hourly check of the Pis has its own tests (a few seconds):

```bash
node camera/test_pi_check.js
```

The Pi's report against stand-ins for each of the Pi's tools: the summary,
clean and unclean restarts, values that look wrong shown as `?`, only the
kernel lines that matter, root only through `sudo -n`, a step that hangs cut
off, no secret ever printed, any other request refused. The Mac's side against
two pretend Pis and a stand-in ssh: the report put on each Pi byte for byte
with the key beside it (never twice, other keys untouched, nothing when sudo
wants a password), each check's report and history line, the notifications (a
Pi missing twice while the other answers, back again, an unclean restart - and
none with the Mac away from home), one check at a time, the history's length.
Then with a real ssh server: the report arrives, the test stand-ins cannot be
slipped in over ssh, and the key gets no other command, shell, scp, sftp or
port forwarding. The macOS parts can only run on a Mac: its install ends with
a first check, and `.pi-health/history.log` says how it went.
