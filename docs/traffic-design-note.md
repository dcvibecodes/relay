> **Update — 19 December 2026 (Relay 1.3.3):** Live data showed every view as region
> `Unknown` because no local GeoIP database was installed. Region tracking was removed
> by DC's decision: the Regions table, `geoip.js`, the `region` column and geo CSV env
> were deleted, and `traffic_daily` now stores `(day, bucket, source, count)` only.
> Admin also gained IP exclusions (`traffic_excluded_ips` in `app_meta`) supporting
> exact IPv4, wildcard IPv4 like `123.123.*.*`, IPv4 CIDR, IPv6 CIDR prefixes and exact IPv6; excluded
> requests are skipped. Since historical totals were never linked to an IP, the Admin
> form offers “Also clear existing traffic history” (checked by default when history
> exists) to remove old views. Sections 1/6 below are kept as the original design record.

# Relay traffic & visits — design note

Status: design recommendation. Part 1 is for choosing; Part 2 (the build) uses the
recommended minimum below. No third-party analytics, no new npm dependency, no tracking
cookie, no raw IP stored, and no campaign parameters invented.

## 1. Region from an IP address

Options considered:

1. **Local GeoIP file (recommended).** A monthly IP-to-country file kept on the server,
   read once into memory at startup, looked up locally per visit. No network call per
   request and no API key. DB-IP Lite (CC BY 4.0) or MaxMind GeoLite2 Country (their
   licence, free account) both work as sources. A full file is tens of MB on disk but
   loaded into a compact in-memory index.
   - Refresh: a documented monthly download/replace command, then restart Relay.
   - Missing/corrupt file: app still starts and counts; region is `Unknown`.
   - Honest limits: VPNs, mobile carrier NAT and one city's ISP egress often make a
     visitor look like another country. **Country/region only, never city.**
   - Build note: this repo stays dependency-free, so the built-in reader accepts an
     optional local CSV (`RELAY_GEOIP_CSV` or `/var/lib/relay/geoip.csv`) of IPv4 CIDR
     or start/end ranges plus a two-letter country code. Any free country export converted
     to that shape works; if no file is present every region is `Unknown`.
2. **Small built-in country table.** No upkeep, but by hand it is quickly stale and too
   big to maintain accurately. Not recommended.
3. **No region at all.** Simplest, but drops one of the requested splits. Keep it as the
   fallback when no database file exists.

Recommendation: country/region from an optional local database, labelled **Region** and
**Unknown** on a miss; never claim city accuracy.

## 2. Whether to store the IP at all

**Do not store the raw IP, a hash, a user agent or a per-visitor row.**

Recommended storage is one aggregate row per UTC day, bucket, source and region with a
`count`:
`traffic_daily(day, bucket, source, region, count)`.

That answers “how many public vs after-login views today / this week / this month, from
which region, from which referring website” and cannot reconstruct a visitor. No raw IP
is kept after the request finishes; no salted visitor hash is needed because the
recommended definition is page views, not unique people.

## 3. What counts as a visit

Options: page views, first-party session cookie, distinct IPs per day.

A counting cookie is ruled out. Distinct IPs needs storing/reading IPs and still breaks
on shared NAT; not recommended. **Recommendation: count page views and call them
“Views” everywhere on the admin page.** A refresh is another view. That is intentional
and labelled honestly; it is never presented as people.

## 4. Bots

Exclude obvious bots by `User-Agent` matching common crawler/bot words (`bot`, `crawl`,
`spider`, `slurp`, preview fetchers, command-line HTTP clients, headless). Say on the
admin page that bots are skipped only when their user agent says so; this is a filter,
not proof.

## 5. Which pages count

Only HTML page responses (`GET`, final status 200); never static assets, JSON API, SSE,
downloads, favicons or redirects.

- **Public bucket:** `/`, `/login`, `/register`, `/how-to-use`, `/public-chats`,
  `/shared/:token`, `/setup`, `/forgot`, `/forgot/reset`.
- **After-login bucket:** `/start`, `/chats/:id`, `/keys`, `/settings`, `/admin`.
- **Marketing host:** if `RELAY_MARKETING_HOST` is ever switched on, its page views are
  their own **Marketing** line and do not mix with the main public site.

The two headline numbers are therefore **Public views** vs **After-login views**.

## 6. Which website a visit came from

Read only the `Referer` header, keep only its hostname, lower-case it, strip a leading
`www.`. No referrer, an unparseable referrer, or navigation from Relay's own hostname is
**Direct**. Every other hostname is the source. There are no campaign parameters to
read and none are added.

Show plainly on the page: **Direct is not one thing** — typed URLs, bookmarks, in-app
opens and most search engines all arrive with no referrer, so Direct is a floor, not a
count of people who know the address.

Bound the list: at most 50 distinct external sources per day/bucket; any new source past
the cap folds into **Other** so a spammy referrer cannot grow the table without limit.

## 7. Where the numbers live and what the admin page shows

One small SQLite table in the existing database written from a single middleware after
static assets and before app routes. The admin page gets a **Traffic** card above the
accounts list:

- summary rows for **Today**, **Last 7 days** and **Last 30 days**, each split into
  **Public** and **After login** (with total);
- **Regions** for the last 30 days (country code or Unknown);
- **Sources** for the last 30 days (hostname, Direct, Other);
- the date range covered, or “No traffic recorded yet.” when empty;
- short honesty copy about views, region accuracy, bots and Direct being a floor.

No charts, canvas or chart library; existing card/table tokens only. No data delete UI
needed; rows are small and old days can be pruned (keep the latest 90 days).

## 8. Third party

**None.** No Google Analytics, Plausible, Cloudflare or any external script/request; no
third-party cookie; no change to how public pages render or load; no change to login,
sessions, CSRF or cookies. A third-party script would add a privacy cost, an extra
failure mode and a network request to public pages for numbers a local aggregate table
can give.
