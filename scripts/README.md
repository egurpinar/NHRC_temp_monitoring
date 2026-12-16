# Daily Conditions Email

Sends a daily digest of boat restrictions, river level, weather and a dawn fog
outlook to subscribers at **1:00 AM Eastern**, so it is in inboxes well before
anyone leaves for a dawn practice.

## Why this can't disagree with the website

The rowing rules are safety-critical. Rather than reimplementing them, this
script **extracts the real functions out of `index.html`** at runtime and calls
them. There is one source of truth. If you change the rules in `index.html`,
the email follows automatically — no code change here.

This is verified by a 182-scenario parity test that recomputes every boat
status using the site's own functions and compares against the email output.

## Files

| File | Purpose |
|---|---|
| `daily_email.js` | Builds and sends the digest |
| `send_notice.js` | The "No conditions report today - check roworno.com" notice, sent instead when the job's tests, build or send fail (see Safety behaviour) |
| `test_send_notice.js` | Its tests (18): the words and the day as `daily_email.js` has them, at most one email a day against a stand-in Buttondown, working with `daily_email.js` broken or gone, and how the job runs it (never while Winter Rowing pauses the email) |
| `test_daily_email.js` | Test suite (322 tests): the email, and the website's script run against a fake network and clock - including where the water reading comes from, the Worker or the repository, the NWS alerts and thunderstorms, and that every script and style from another server is pinned by its hash (Subresource Integrity), the chart libraries too. It reads no live data: not the network, not the checkout's `data.json`/`history.json` (stand-ins), so what those hold on the morning of a run cannot stop the email |
| `test_time_travel.js` | Runs every test suite with the clock moved (`fakenow.js`, and a stand-in `date`) to the hours the email job really runs them (1-2 AM), the morning window's edges, the next daylight-saving changes, March 15 and November 15 (the email's old season's edges) and the new year. The 2 Nov 2026 email did not go out because two tests passed in the afternoon and failed at 1:58 AM. GitHub runs it on every push and every evening (`tests.yml`) |
| `run_suite.js` | Runs one suite for `tests.yml`: output and exit code unchanged, and on GitHub each failing test becomes an annotation - named on the run page and in GitHub's email without signing in. Tests: `test_run_suite.js` (8) |
| `fakenow.js` | The moved clock for `test_time_travel.js`: node's `Date`, in every process and vm context a run starts |
| `without_network.sh`, `no_network.js` | Run a command with the network cut off for every process it starts, and fail if anything tried to reach it - no test may depend on a server somewhere else |
| `../.github/workflows/tests.yml` | Every suite on GitHub's runner at each push, each evening at 6:30 PM (hours before the 1 AM email), and on demand: as the email job runs them, then time-travelled with no network, then the camera's end-to-end tests each begun just before a slot mark (`../camera/test_at_slot_marks.js`), then the email built from live data (not sent). A failure is emailed by GitHub |
| `test_site_theme.js` | The website's themes (53 tests): light and dark - contrast of every colour where it is used (WCAG AA), dark kept as the original design, the switch, the device default, the charts - and the 8-bit page (roworno.com/8bit, which opens `/?8bit`): the club's navy and gold, readable everywhere, only from its address and never remembered, statuses told apart by shape as well as colour, straight-line charts, and its font served from this site under its own name. The seasons, for every visitor, on the main page (dark and light), the 8-bit one and the New Boathouse page (`../8bit/seasons.js` draws them; the New Boathouse page's season code must be word for word the main page's, and its colours the main page's for every name it uses): Halloween Oct 15-31, Thanksgiving Nov 15 to the Sunday after it, Christmas Dec 1-25, the New Year Dec 26 - Jan 1, Easter the ten days up to Easter Monday, the Fourth of July Jun 28 - Jul 5, by New York's date - each season's colours in each theme, every day of six years, Easter checked two ways, Thanksgiving by counting Thursdays, the pixel art fetched only then (a scene above the header and one at the end, things on the header's line, the margins, bats, butterflies, a sleigh or leaves crossing behind the page, snow in winter and leaves at Thanksgiving), more of it on a wide screen, hidden from screen readers, never in the way of a tap, still when motion is turned down. To see one on any day: `roworno.com/?season=halloween`, `roworno.com/?8bit&season=halloween` or `roworno.com/newboathouse/?season=halloween` (`thanksgiving`, `christmas`, `newyear`, `easter`, `july4`; `none` for none) |
| `make_pixel_font.py` | Makes `../fonts/roworno-pixel.woff`, the 8-bit page's font, from Press Start 2P (SIL Open Font License): only the letters the page uses, renamed as the licence asks. See `../fonts/README.md` |
| `fixtures/fog_mornings.json` | Archived forecasts for four real mornings, used by the fog tests |
| `send_window.sh` | Decides whether a run sends now, waits for 1 AM, or skips |
| `refresh_checkout.sh` | After the wait, pulls the readings made while the job slept |
| `../.github/workflows/daily_email.yml` | The email job, at 1 AM ET: started by the Cloudflare Worker (the input `nightly`), its schedule a backup |
| `hazard_map.js` | Copies the Safety Committee's Google map (lanes, hazards, swim areas) into `map/hazard-map.json` for the map with the wind |
| `test_hazard_map.js` | Its tests (17): the real map's KML, colours, the committee's words as plain text, and never replacing a good copy with an error page |
| `test_map.js` | The hazard map with the wind (67 tests): the wind in words, headwind/crosswind/tailwind on the lanes, now measured and the 24 hours forecast, the loop through the hours, the state's photos and the stand-in if they fail, the hazards' pictures, the page run with stand-ins for the browser and Leaflet, and the old trial address |
| `fixtures/hazard_map.kml` | The Google map as exported in October 2026 |
| `test_offline.js` | The page on a phone with no signal (14 tests): what `../sw.js` keeps and never keeps, network first, the kept copy marked with its time, the home page only, and the manifest's icons |
| `build_timelapse.js` | The new boathouse timelapse: each finished day's frames (sent to the Worker by the Pi) into two 1280x720 videos with the date and time and the club's logo on every frame - the whole day (its sub-720-line frames left out when it has sharper ones), and its piece of the continuous timelapse of every day so far (the sharpest frame of each quarter hour) - then that chunk of the continuous timelapse (up to 11 days) joined again; all sent back to the Worker and listed for `../newboathouse/` and the email's line. Also makes a day's video from its folder of frames on a Mac (`--frames DIR --out FILE`). See `../camera/README.md`, "The timelapse on the website" |
| `test_build_timelapse.js` | Its tests (43): the words on the frames, when a day is ready (daylight saving included), sharp frames and each quarter hour's sharpest, the chunks' days (month ends, leap days), real ffmpeg (every size Ring sends, the stamp and the logo where they should be, black, greys and white where they were in every picture made - never full-range video - damaged frames, a video that plays as it loads, pieces joined without re-encoding - or re-encoded when they differ), the real Worker (made once, made again for a late frame or a new logo, a chunk made again only when one of its days is, a chunk too large made smaller until it fits, frames deleted after 3 days, failures said and retried - a refused secret said with what to do), ffmpeg never given the secret, and the workflow's guard rails |
| `../.github/workflows/timelapse.yml` | Runs `build_timelapse.js` a few times each evening and once the next morning, its tests first; the builder's secret `TIMELAPSE_SECRET`, never for pull requests, read-only |
| `test_newboathouse.js` | The page `../newboathouse/index.html` (43 tests): only well formed days and chunks of the Worker's own, any frame of the whole timelapse found in its chunk, the page on a stand-in DOM (plays from the first day, one chunk into the next, again from the first after today, the drag bar across chunks and back, a chunk's last frame played on into the next - not that chunk again, letting go with no "change" from the browser, starting at 2x, speeds 0.5x to 8x and one the browser refuses, paused on the frame the time under it says, autoplay refused, reduced motion, a link to a day, each whole day below, nothing yet, Worker down, light/dark; a page left open reading the list again so new days join in, a video replaced meanwhile found again from the same frame, the speed kept across chunks), the two videos one over the other - the one behind see-through, never display:none - each chunk starting where its address says (#t=) and never moved while it loads, a picture stuck while the clock runs on (as in Safari) moved on, and nothing else taken for stuck; its Content-Security-Policy with its scripts' hashes and one file of the site's besides, the season's art (`https://roworno.com/8bit/seasons.js`, and the data: pictures it draws), text only, the phone's bar in the season's colour, and the main page's one link to it: the "New Boathouse Timelapse" button under the motto (nothing under the camera's photo). After changing the page's scripts: `node scripts/test_newboathouse.js --fix-csp` |
| `import_govee_export.js` | Adds the water readings from a Govee Home app export to `history.json`, only where the record has none - after an outage at the boathouse (see "After an outage at the boathouse"). Tests: `test_import_govee_export.js` (15): the export read however the app writes it (its columns, °F or °C, times in New York's clock across daylight saving, US or day-first dates), one reading a quarter hour and only in empty ones, the readings already in `history.json` kept character for character, nothing written without `--write`, nothing fetched but the Worker's days |
| `worker_harness.js` | For the tests: the real Worker (`../camera/cloudflare_worker.js`) with an in-memory R2 - ranges, lists and deletes as R2 has them - and served on 127.0.0.1 |

## Water readings: the Worker first

The water temperature reaches the website and this email two ways, and the
newest reading wins:

- **The Cloudflare Worker** (`camera/cloudflare_worker.js`) reads the Govee
  sensor every 15 minutes on its own Cron Trigger and serves the latest reading
  (`/water/latest.json`, in `data.json`'s shape) and the last 16 days
  (`/water/recent.json`). The page and the email read these first.
- **The repository's** `data.json` and `history.json` - the archive. The
  `Fetch Govee Temperature` workflow (`scripts/fetch_temp.sh`) copies the
  Worker's readings into them, filling any gap, and ends in a minute. Only when
  the Worker cannot be reached, or has had no reading for 45 minutes, does it
  poll the sensor itself, in its old three-hour loop.

The page merges the Worker's 16 days with `history.json`'s archive, so the
chart, the CSV and the 3-morning rule have the newest readings even before
GitHub archives them. The archive (over 1 MB, about 100 KB over the network)
is downloaded only when it is needed:

- the Worker's days do not hold a reading in every morning the rules read -
  the Worker is new, missed a morning, or is down (`rulesCoveredBy()`);
- they have a gap of over an hour between two readings in the last week - the
  boathouse internet was down, and the archive may have the sensor's readings
  from then, added later from the Govee app (`recentGap()`, and below);
- someone picks 30 days, 3 months or all time, or downloads the CSV.

The first time, while that is not yet known, it is asked for alongside the
Worker's days and stopped if they are enough. Once loaded it is downloaded
again at most every 30 minutes while the Worker keeps up. Without the Worker,
everything is exactly as before: `data.json` and `history.json`, refreshed
whenever they are behind.

**Why the rules can use the Worker's days alone.** A morning they hold fewer
readings of than the archive can only have a lower highest reading, which can
only keep the water on the cold side of a line, or put it there - the rules
can come out stricter, never laxer. A morning with no reading at all is
different: the rules pass over it, so a cold morning missing from the Worker's
days could lift a restriction too soon. That is why every morning the rules
read (those that are over) must hold a reading before the archive is left out.
A test checks this on 400 random histories.

**The water-temperature rule.** The zones change at 40, 50 and 60°F, and only
after **three mornings in a row** on the other side of a line - as the water
warms or as it cools (Safety Committee, November 2026; until then a single
reading at or below a line brought its restrictions at once, and on November
20 the page went from Cold Water to the Four Oar Rule and back the same
morning). A morning is its highest reading from 5 to 11 AM, rounded to the
nearest 0.5°F, and counts once it is over, so the zone never changes while
people are on the water. A morning with no readings is passed over. Replayed
over 2026's readings (March 29 to November 20), the old rule changed the zone
70 times, the new one 4: Four Oar on March 31, Cold Water on April 11, no
restrictions on May 17, Cold Water on October 22 - the day the committee
announced it. Every day, under the zone's title on the rules card and in the
email, the count towards a change is said (`zoneCount()`): "Mornings toward
the Four Oar Rule: 2 of 3 below 50°F. If the next morning is below 50°F too,
it starts at 11 AM that day." - or, with none yet, "0 of 3" and the latest
morning's reading. Until 25 November 2026 it was said only once a morning had
crossed a line, and members could not tell the rule was being counted.

Why: GitHub's scheduler skipped or delayed so many runs that, in late October
2026, the reading on the website was more than 45 minutes old 24% of the time -
41% between 5 and 11 AM, when members check it and the 3-morning rule looks.
Cloudflare's Cron Triggers are a separate scheduler, and the Worker's `/status`
shows the age of its last reading, so whether it keeps time can be checked at
any moment.

### After an outage at the boathouse: the readings from the Govee app

When the boathouse internet is down, or the sensor is cut off from its hub, the
sensor cannot report to Govee, and Govee says so ("the sensor is offline" on
the Worker's `/status`). Nothing is recorded then - Govee's last value is not a
reading of now. Govee's official API, which the Worker reads, gives the current
reading only: no history, so the readings from the outage cannot be fetched
from it afterwards. The Govee Home app keeps the sensor's history (20 days on
its chart) and exports it to a CSV file. Govee does not document whether the
readings from an outage reach it afterwards, but both times so far they did:
after the internet outage of 14-17 November 2026, and after the sensor was cut
off from its hub for about 20 hours on 14 and 15 December.

Export the sensor's data from the Govee Home app, then

```
node scripts/import_govee_export.js ~/Downloads/the-export.csv
```

says what it would add - one reading per 15 minutes, only in quarter hours that
`history.json` and the Worker have none for, never changing one already there,
28-100 °F only, and nothing within two hours of `history.json`'s newest reading
(the archiver adds there; staying clear of it lets git merge the two). An export
with a reading every 20 minutes (November's) fills three quarter hours in four;
one every 10 minutes (December's) fills them all. The first, in November 2026,
added 1,840 readings: the outage of 14-17 November, and the hours GitHub's
scheduler missed from late August to early November. The second, on 16
December, added 588: the hours lost on 14 and 15 December (75 readings), and
the odd quarter hours still missing since 16 September. With `--write` it adds
them to `history.json`; commit and push it, and the website and the email have
them. The file's unit (°F or °C) and its times (New York's clock, the hour
repeated in November included) are read from the file; `--unit F|C` and `--tz`
are there if it does not say. Or send the file to Claude to do it.

## On a phone: fast, and with no signal

What the page downloads before it shows the summary, and what waits until it
is needed (November 2026):

- **The header logo** is `nhrc-logo-header.png`, 11 KB (see "Club logo in the
  email" below), not the 107 KB SVG.
- **The chart library** (Chart.js, moment and their adapter, about 90 KB from a
  CDN) loads once a chart is within a screen of being seen; it no longer holds
  up the page from `<head>`. Until it is in, the chart says it is loading; if it
  fails, the chart says so, and it is tried again after 5 minutes.
- **The map** starts once its box is within a screen of being seen, so its
  photos are downloaded only by those who scroll to it. Leaflet's styles no
  longer hold up the page.
- **The archive** (`history.json`) is downloaded only when it is needed - see
  "Water readings: the Worker first" above.

Without IntersectionObserver (old browsers) the chart library and the map load
at once, as before.

### On a phone with no signal

`sw.js`, a service worker, keeps the home page, its pictures and the last
readings whose time the page shows: the water sensor (`data.json`,
`history.json`, the Worker's `/water/` files), the river gauge and the
airport's observations. **Network first, always:** a kept copy is used only
when the network does not answer (7 seconds for a reading, 8 for the page).
Then the page shows a **"No connection"** banner with the time the copy was
kept, and the readings keep their own times, so the stale and offline warnings
still show. Forecasts, NWS alerts and the camera are never kept: an old
forecast or alert list cannot be told from a current one. The site can also be
added to a phone's home screen (`manifest.webmanifest`, `icon-192.png`,
`icon-512.png`).

Changing `VERSION` in `sw.js` drops every kept copy at the next visit.
**To switch it off for everyone**, replace `sw.js` with this and push - each
phone drops its copies and stops using it at its next visit:

```js
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(caches.keys()
  .then((ks) => Promise.all(ks.filter((k) => k.startsWith('nhrc-')).map((k) => caches.delete(k))))
  .then(() => self.registration.unregister())));
```

Tests: `test_offline.js` (the service worker and the manifest), and section 17
of `test_daily_email.js` (the page).

## The hazard map with the wind

The main page's River Navigation & Safety Map is the club's hazard map with
the wind on it (`map/wind-map.js`, with Leaflet). It replaced the embedded
Google map in October 2026; `roworno.com/trial/`, where it was tried out, now
sends visitors to it. A Google My Map cannot show live data, so the page draws
the same map itself from `map/hazard-map.json` - a copy of the Google map. The
committee keeps editing the map in Google; after a change, refresh the copy:

```bash
curl -fsSL -o /tmp/hazard_map.kml 'https://www.google.com/maps/d/kml?mid=1dNR4qbbp2I8oIZK2ZMMKCNkksLDCXIk&forcekml=1'
node scripts/hazard_map.js /tmp/hazard_map.kml map/hazard-map.json
```

The script refuses anything that is not the club's map (no lanes or no
hazards), so a Google error page never replaces a good copy.

The map opens on the State of Connecticut's aerial photos from spring 2023
(CT State GIS Office, served by CT ECO): 3-inch pixels, tested to about 4
inches against surveyed points, taken before the leaves came out, free to
use, no key. If the state's server does not answer, the USGS photos stand in
by themselves. A button below the map switches to the street map.

Each hazard gets a picture from its name on the Google map: tree, boulder,
sandbar, shallow water, pipe, "do not row beyond", swim area, ski course, or
"!" for anything else. A new hazard named in the usual words gets the right
picture with nothing to do; the colour stays the committee's.

The dock is marked with the club's logo (`NHRC_logo.svg`, the site's own
file). The wind's streaks drift across the whole map (still arrows for
anyone whose device asks for less motion), and gusts show as some streaks
running faster and longer.

"Now" on the map is the same measured reading as the weather card's -
Waterbury-Oxford Airport - which the card hands over when it loads (the
`nhrc-station` event); the slider's 24 hours ahead are Open-Meteo's forecast
for the dock, and every hour says which it is. With no current reading, now
is the forecast's own hour, labelled as one. Airports report wind under 3
knots as calm, with no direction: then now has no streaks to draw.

The map rolls through the hours by itself, like a radar loop - now held for
2.5 seconds, then an hour a second - while it is on screen. Moving the
slider or pressing "Now" stops it there; Play starts it again. It does not
start by itself for anyone whose device asks for less motion, and the
changing words are not read out by screen readers while it rolls.

Leaflet and the map load asynchronously: a slow or blocked map library never
holds up the rest of the page, and the wind is still given in words without
it. The page loads `map/wind-map.js?v=` + the start of its SHA-256, so a new
version reaches browsers at once; `scripts/test_map.js` says the value after
any change.

## When the email goes out: every day but during Winter Rowing

The email goes out **every day of the year, except while Winter Rowing is
confirmed** (Safety Committee, 25 November 2026): three mornings in a row below
40°F, or Winter Rowing set by the Committee (`ZONE_OVERRIDE` in `index.html`).
The rule is `winterRowingConfirmed()` in `index.html`; `pauseFor()` in
`daily_email.js` applies it.

- **The last email.** The night after Winter Rowing starts, one more email goes
  out and says, in its zone box and its subject, that the emails pause until
  Winter Rowing ends. They start again the night after it lifts (three mornings
  in a row at 40°F or more). With the Committee's setting there is no last
  email: the email cannot tell when it was set.
- **Missing readings confirm nothing.** Too few mornings with readings, or
  mornings back and forth across 40°F, put the page in Winter Rowing as the
  stricter zone, but the email keeps going: a sensor that fails in the fall
  does not stop it. Once Winter Rowing is confirmed, a sensor taken out for the
  winter keeps it paused - for up to a year.
- **The job asks first.** `daily_email.yml` runs `daily_email.js --due` before
  its tests. It prints `send`, `last` or `paused` (and why, on stderr). Only a
  clear `paused` skips the tests, the build, the send and the "no report today"
  notice; anything else, an error included, lets the report go ahead.
  `--send` applies the pause too; `--send --force` (or `force_during_pause`
  in a run by hand) sends anyway - never in the nightly send.

Until 25 November 2026 the email ran from March 15 to November 15 (a `SEASON`
constant), and from November 16, 2026 it sent nothing while Cold Water
restrictions still applied. Previews (`--json`, the HTML) work at any time.

## Email rendering rules (read before editing the template)

Buttondown's free plan **wraps our content inside its own email template** —
"naked mode", which gives full document control, is Professional-only. That
constraint drives the whole design:

| Rule | Why |
|---|---|
| Emit a **fragment**, never `<!DOCTYPE>`/`<html>`/`<head>` | Nesting a document inside their `<body>` makes clients discard our `<head>`, taking every `<style>` rule with it |
| **No `<style>` blocks, no media queries, no classes** | They live in `<head>`, so they cannot survive |
| **100% inline styles** | The only thing that reliably survives |
| **Light palette, dark text** | Clients that force dark mode often invert backgrounds without inverting inline-coloured text, which leaves white text on white |
| **Every text container sets both `color` and `background-color`** | Inheriting is how our text ended up black on their background |
| **No `rgba()`** | Several clients drop alpha colours entirely |
| **Max three columns per row** | A five-column grid is unreadable at 320px |
| Send as **`plaintext`** editor mode, not `fancy` | Fancy re-parses HTML through a WYSIWYG schema that normalises away inline styles and nested tables |

All of these are enforced by tests (section 8a2). If you break one, the suite
fails rather than the email quietly rendering wrong on somebody's phone.

To inspect the result visually at several widths, under a simulated Buttondown
wrapper and forced dark mode, regenerate the harness — see the git history for
`nhrc_email_compat_harness.html`.

## Club logo in the email

Email clients do **not** render SVG — Gmail, Outlook and Apple Mail all block or
fail on it. So the email uses `nhrc_email_logo.png`, generated from
`NHRC_logo.svg` with the same white circle and gold ring the website header uses, on a WHITE
surround matching the email card (the email is a light design for dark-mode
safety).

The image is referenced by absolute URL — mail clients can't read repo files —
and is served by GitHub Pages from `https://roworno.com/nhrc_email_logo.png`
once merged to `main`.

**Previewing before it's live on the site:** point at the raw GitHub copy —

```bash
EMAIL_LOGO_URL=https://raw.githubusercontent.com/egurpinar/NHRC_temp_monitoring/daily-conditions-email/nhrc_email_logo.png \
  node scripts/daily_email.js > preview.html
```

**Note on `NHRC_logo.svg`:** despite the extension it is not vector art — it is
a PNG embedded inside an SVG wrapper. It was originally a 3000x2500 bitmap
weighing 1.9 MB, displayed at 96px. It is now stored at 384x320 (4x the display
size, so still crisp on any screen) at 107 KB, which is visually identical and
94% smaller. Re-exporting from Inkscape will likely reinflate it — resize before
committing.

**The website header** shows `nhrc-logo-header.png` (240x200, 11 KB, three
times its shown size), not the 107 KB SVG; the page no longer lists the SVG as
an icon either, since a browser that prefers SVG icons downloaded all of it for
a 16-pixel tab. To make it again from the SVG (needs Python with Pillow):

```bash
python3 -c "
import re, base64, io; from PIL import Image
s = open('NHRC_logo.svg').read()
im = Image.open(io.BytesIO(base64.b64decode(re.sub(r'\s', '', re.search(r'base64,([^\"]+)\"', s).group(1))))).convert('RGBA').resize((240, 200), Image.LANCZOS)
im = Image.alpha_composite(Image.new('RGBA', im.size, (255, 255, 255, 255)), im).convert('RGB')
im.quantize(colors=128, method=Image.Quantize.MEDIANCUT).save('nhrc-logo-header.png', optimize=True)"
```

**Regenerating the email logo after changing the SVG** (needs ImageMagick — `brew install imagemagick`):

```bash
SIZE=168                     # 3x the 56px display size, for high-DPI screens
INNER=$(python3 -c "print(int($SIZE*0.78))")
convert -density 600 -background none NHRC_logo.svg -trim +repage \
        -resize ${INNER}x${INNER} /tmp/logo_inner.png
convert -size ${SIZE}x${SIZE} xc:none -fill white -stroke '#f0b429' -strokewidth 6 \
        -draw "circle $((SIZE/2)),$((SIZE/2)) $((SIZE/2)),4" /tmp/circle.png
convert /tmp/circle.png /tmp/logo_inner.png -gravity center -composite \
        -background '#ffffff' -alpha remove -alpha off nhrc_email_logo.png
```

## Subscriber limit

Buttondown's free tier caps at **100 subscribers**. Before each send the script
logs the current count and warns as it approaches the cap, so this doesn't turn
into silent non-delivery for members who signed up past it. Club membership is
around 110, so keep an eye on this in the Actions logs.

## Prerequisites

Running these scripts on your own machine requires **Node 18 or newer**
(GitHub Actions already has it, so the scheduled automation needs nothing).

If `node --version` says "command not found", install the LTS release from
<https://nodejs.org> and then open a **new** terminal window — an existing one
won't pick up the change.

## Running locally

```bash
node scripts/daily_email.js           # print the email HTML (no send)
node scripts/daily_email.js --json    # print computed values
node scripts/daily_email.js --send    # send (none while Winter Rowing pauses the email)
node scripts/daily_email.js --send --force   # send even then
node scripts/daily_email.js --due     # is a report due tonight? send, last or paused
node scripts/test_daily_email.js      # run the tests
node scripts/test_time_travel.js      # every suite at 1-2 AM, DST, new year... (minutes)
bash scripts/without_network.sh node scripts/test_time_travel.js   # ...and with no network, as tests.yml
node scripts/test_site_theme.js       # the website's themes: light, dark, 8-bit, and the seasons
```

## Setup steps (must be done by a human)

1. **Create the Buttondown account** at https://buttondown.com/register.
   Pick the username you want in the public subscribe URL.
2. **Get the API key** from https://buttondown.com/settings/programming.
3. **Add it as a GitHub secret** named `BUTTONDOWN_API_KEY` under
   Settings → Secrets and variables → Actions → New repository secret.
4. **Subscribe form** — already wired to the `gurpinar` account in
   `index.html`, using Buttondown's public embed endpoint (no API key in
   frontend code).
5. **Test before going live**: Actions tab → Daily Conditions Email →
   Run workflow, leaving "dry run" checked. This builds the email and runs the
   tests without sending anything.
6. When satisfied, uncheck dry run for a real test send. From then on the
   Cloudflare Worker starts the nightly send at 1 AM, with the schedule as its
   backup: its token, `GITHUB_DISPATCH_TOKEN`, is set up as in
   `../camera/README.md`, "The daily email's start at 1 AM".

## Scheduling note

**The Cloudflare Worker starts the job at 1 AM** (since November 2026). From
23 to 27 November 2026 GitHub started the first scheduled run of each night
7 to 9.5 hours late - on the 24th after the 5 AM cutoff, so there was no
email - while runs started on request began within seconds. So the Worker,
whose Cron Trigger runs on time, asks GitHub at 1:00 AM to start
`daily_email.yml` with the input `nightly`, and again every 15 minutes until
4:45 if GitHub fails; its `/status` says how the night's start went. The
job's first step tells the nightly send - the Worker's run or the schedule's
- from a run by hand. The nightly send keeps to the 1-5 AM window, always
sends for real, is never forced, sends nothing during Winter Rowing and sends
the notice if it fails. A run by hand starts at once, and is a preview unless
"dry run" is unticked. The schedule stays as a backup; the duplicate guard
keeps it to one email, whoever starts the job. Tests: section 13d4 of
`test_daily_email.js` (every kind of start, run through the job's steps) and
6d-3 of `../camera/test_snapshot_service.js` (the Worker).

What follows is the schedule's own story.

GitHub Actions cron is UTC-only, so the workflow triggers at both 05:00 and
06:00 UTC (1 AM Eastern in summer and winter respectively) and the job proceeds
when the Eastern hour is between 1 and 4.

The window is wide because GitHub's scheduled runs are routinely delayed by tens
of minutes on shared runners. It previously required exactly 4 AM, so a late
start skipped the day's email silently while still reporting success — that is
why no email arrived on 6 August.

Because the window is wide, BOTH scheduled crons are eligible in summer
(05:00 UTC = 1 AM ET, 06:00 UTC = 2 AM ET), so a duplicate guard is essential.
Before sending, the script asks Buttondown whether an email carrying today's
slug (`nhrc-YYYY-MM-DD`, keyed to the Eastern date) already exists, and skips if
so. The two runs are an hour apart rather than concurrent, so check-then-send is
sufficient.

An earlier version relied on Buttondown rejecting a duplicate slug with a 409.
It does not — the API documents `slug` only as an archive-URL identifier, with
no uniqueness guarantee — and members received the digest twice. If the API
cannot be reached the script sends only on the primary 1 AM run, so an outage
cannot produce a second copy.

The window deliberately ends before 5 AM — a digest arriving later is no use to
someone already at the boathouse.

**A run that waited must refresh its checkout.** GitHub checks the repository
out when the job starts, so a run triggered at 9 PM that sleeps until 1 AM was
building the email from 9 PM data: a four-hour-old water reading, reported as
"Water sensor may be offline" (the 1 Oct 2026 digest). `refresh_checkout.sh`
syncs to the latest commit after the wait and before the tests and the build.
It never fails the job; if the remote cannot be reached the email is still sent.

## Safety behaviour

- If the tests, the build or the send fail, no report is sent - and since
  November 2026 the subscribers are told: a short "No conditions report today -
  check roworno.com" notice goes out instead (`send_notice.js`, the job's last
  step). It loads none of the code that failed and runs its own tests first
  (`test_send_notice.js`, which skip their checks against a `daily_email.js`
  that does not load, so that cannot stop the notice too). At most one email a
  day: none while Winter Rowing pauses the email (the job does not run it
  then), none if today's report or notice is already
  out, none if Buttondown cannot say; and once the notice is out, a later run
  sends no report (its duplicate check counts the notice, whose slug starts
  with the day's).
- If the water sensor is stale (>3h), the email says so, and the subject marks
  the temperature "(old reading)".
- A manual Safety Committee zone setting (`ZONE_OVERRIDE` in `index.html`) is
  labelled "(set by the Safety Committee)" in the email, as on the website.
- If NOAA's river gauge is stale (>6h), the email falls back to the forecast
  value and labels it clearly as an estimate.
- If NOAA is unreachable, the email says the river level is unavailable rather
  than showing a stale or invented number.
- Every email carries the "verify at the boathouse" disclaimer.
- The subject line is derived from the actual combined boat statuses, so it can
  never read "all clear" while the river restricts boats.

## Nothing reads as a go-ahead

Safety Committee decision, October 2026. The site and the email know the water
temperature, the river level and a forecast. They do not know whether there is
fog, wind, current or debris on the water, so they never say it is clear to row:

- Boats the rules permit are labelled **Allowed** — never "Go", "Row" or "Clear".
- The normal zone reads **No temperature restrictions**, not "Normal rowing
  conditions"; the river summary reads **No river-level restrictions**.
- With no restrictions, the subject says **No temp/river restrictions**.
- Every email and the website's rules card say that "Allowed" is not a
  go-ahead, and to judge conditions at the dock.

The label function and that note live in `index.html` and are extracted like the
rules, so the website and the email cannot word a status differently.

## Weather: measured, and forecast

Nothing at the dock measures the air or the wind, so the weather now - on the
website and in the email - is the readings of the nearest weather station,
**Waterbury-Oxford Airport (KOXC)**, from the National Weather Service
(`api.weather.gov`, every 5 minutes). It sits on a hilltop 7.6 mi north of the
dock, where the wind usually runs stronger than on the river. Every reading
says where and when it was taken; one more than 2 hours old is not shown as
current, and the page says when the last one was. No model output is ever
shown as a measurement (Safety Committee, October 2026).

The 24-hour wind on the website is a **forecast** - Open-Meteo's weather models
for the dock - and is labelled as one. Sunrise and sunset come with it. The
fog outlook below stays at the point it was calibrated for.

## NWS alerts and thunderstorms

Every alert the National Weather Service has in effect for the dock - wind,
storms, floods, heat, cold, air quality - and the thunderstorms in its hourly
forecast for the next 24 hours, on the website and in the email. The NWS's own
words and times (`nwsOutlook()` in `index.html`); nothing is added, and nothing
is called safe.

| What | Website | Email |
|---|---|---|
| A **warning** (red) | Banner at the top, a line in the summary, the NWS's words in the weather card | Red box under the rules banner; the subject starts `NWS <name> -` |
| A watch, advisory or statement (orange) | The same, orange | Amber box; not in the subject |
| **Thunderstorms** in the NWS hourly forecast | Their hours, in the same places | In the box; `THUNDERSTORMS LIKELY -` leads the subject at a 55% chance or more |
| None | Said in the weather card | One line in the weather section |
| Could not be loaded | Said in the weather card | Said in the weather section |

- **Fog alerts** stay with the fog outlook, which already shows them.
- **"Until"** is an alert's own end time. Its expiry is only when the message
  will be reissued - a flood watch from Sunday to Monday can "expire" on
  Saturday - so it is never shown as an end.
- **Over is over**: cancellations, alerts past their end, and updates whose
  VTEC codes all end, cancel or upgrade the alert ("The threat for winds ...
  has ended") are left out - the feed keeps listing those until they expire.
- **Thunder comes from the NWS forecast, not Open-Meteo.** On 31 Oct 2026, at
  six US places where the NWS forecast thunderstorms within three days
  (Miami for 72 hours of them), Open-Meteo's weather codes showed thunder for
  one hour in total.
- The website checks the alerts every 5 minutes and the forecast every 30; a
  failed check keeps the last alerts for an hour and the forecast for three,
  then says they could not be loaded. A forecast that does not cover the next
  12 hours is "could not be loaded", never "no thunderstorms".
- The alerts are fetched for the dock. Until November 2026 they were fetched
  for the fog point in Oxford: both are in the same NWS forecast zone (CTZ006)
  and county, so the fog advisories are the same, and storm warnings, which
  the NWS draws round the storm, are now asked for at the dock itself.

## Fog outlook

The email and the website both show a fog outlook for the coming dawn (4–9 AM),
computed by `assessFogRisk()` in `index.html`.

| Level | When | Where it shows |
|---|---|---|
| **Likely** | ≥ 2/3 of eight models have the air within 2°F of its dew point with wind ≤ 8 mph, or an NWS fog advisory is in effect | Subject starts `FOG RISK -`; amber box (red for an NWS advisory) under the rules banner; banner at the top of the website |
| **Possible** | ≥ 1/3 of models, or the river is ≥ 18°F warmer than the dawn air (steam fog) | Box in the email, outlook in the website's weather card |
| **Not indicated** | Neither | One line in the weather section — never "no fog" |
| **Unavailable** | Forecast could not be loaded, or fewer than 3 models | Said plainly — never shown as "not indicated" |

Every variant quotes the Safety Handbook rule: *If you cannot see the house with
the picket fence, do not launch.* **Fog never changes which boats are allowed** —
it is a forecast, not an observation.

**Why eight models.** On 2 Oct 2026 the river was fogged in at dawn. The model
the weather card used then (HRRR) forecast a 5°F dew-point spread and clear sky; seven
of eight other models had the air within 2°F of saturation. No model forecast
low visibility — river fog is too small for them to resolve — so the outlook
uses the precondition from many models rather than any one model's visibility.

**Calibration.** The production function was run over 294 mornings of archived
forecasts (Aug–Oct 2025, mid-Mar to 2 Oct 2026) against dense fog observed at
dawn in the region (46 mornings). "Likely" caught 38; "possible" or "likely"
caught 44; the default model alone caught 34 and missed 2 Oct. "Likely" fires on
about 2 mornings in 5 in Aug–Sep, 1 in 6 in October. The observing stations sit
away from the river and undercount river fog, so these are conservative. The
models, thresholds and window are pinned by a test: change them only after
re-running the backtest. Details are in the comment above `FOG_MODELS` in
`index.html`.
