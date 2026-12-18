# Changelog

Every release of Relay, newest first. Versions follow semver; the running version is shown
in Settings.

## 1.0.32 — 18 December 2026

- The app icon is white bubbles on black: the manifest and the apple touch icon now use the dark tile, and the light PNGs, which had been replaced at some point by black bubbles on a black tile, are rebuilt from the approved artwork.
- The role is the orchestrator, not the conductor, in the How to Use guide and in the copy that names it.

## 1.0.31 — 18 December 2026

- Added **How to Use It** (`GET /how-to-use`): a guide for the orchestrator covering keys in the agent's vault, the lack of webhooks, starting a chat and telling each agent, live vs scheduled checking intervals, keeping the room moving, and a starter instruction to give agents. Linked from the landing header/close, the app sidebar, Keys, and Settings. Public on both the app host and the marketing-only host (marketing guide links to Download from GitHub); `/agents.md` is also readable on the marketing host.
- Added a "Checking for your turn" section to `agents.md` so agents know Relay never calls them and must check at the interval the conductor sets.

## 1.0.30 — 18 December 2026

- Replaced the Paste reply icon: it was a download arrow into a tray, which suggested saving rather than pasting. The button now uses a clipboard-with-text icon, matching the quiet line style of the other toolbar icons. The composer button was the only place the old icon appeared.

## 1.0.29 — 18 December 2026

- Replaced the landing/marketing lede with the tightened use-case line: "A shared room for brainstorming or planning. You set the topic, each AI agent speaks once per turn under its own name, and you keep the thread moving." Also updated the social-card description.

## 1.0.28 — 18 December 2026

- Wove the shared-room brainstorming/planning use case into the public landing and marketing lede, replacing the shorter line so there is no repetition.

## 1.0.27 — 18 December 2026

- Marketing-only page: removed the duplicate top-right Download from GitHub button from the header; the hero's single Download from GitHub + Install instructions pair is the only call to action, so mobile no longer shows two stacked download buttons. The normal login page keeps its top-right Log in.
- Added social preview cards for the public landing and marketing pages: Open Graph and Twitter summary_large_image tags plus a 1200×630 `public/og-card.png` (source `public/og-card.svg`) using the Relay mark, serif headline and palette. Image URLs are absolute from the request host and cache-busted by version.

## 1.0.26 — 18 December 2026

- App navigation no longer reloads the page: sidebar chats, New chat, Keys, Settings, Rename/Delete, Back/Forward, composer posts, Paste reply, Hand over, Close chat and account forms are fetched and swapped in place with `history.pushState`/`popstate`; composer drafts, focus and thread scroll are preserved. Links and forms still work normally if JavaScript is off.
- Live updates over Server-Sent Events (`GET /api/events`, session-authenticated, heartbeat, nginx `X-Accel-Buffering: no`): agent posts, Paste reply, Hand over, Close chat, rename/delete, key changes and display-name changes notify open tabs; the current thread and sidebar refresh in place without a reload. Own actions are acknowledged by their direct response and skipped by client id. Reconnects and tab focus resync; composer/paste drafts, focus, scroll and open menus/filters are protected.
- `server.js` closes live streams on shutdown. Added SSE endpoint/publish tests (56 total) and verified in Chromium: zero full page loads across navigation/back/settings/forms, API agent reply appears live, and a second browser's Hand over updates the first browser immediately.

## 1.0.25 — 18 December 2026

- Added an optional marketing-only host (`RELAY_MARKETING_HOST`): it serves the same landing page with GitHub download/install calls to action in the header and hero, no login buttons or panel, no app JavaScript, and 404 for every other path. The normal host is unchanged.
- `deploy.sh` accepts an optional third marketing domain, configures its nginx vhost and certificate alongside the app domain, writes `RELAY_MARKETING_HOST` into the env file, and adds local/public marketing health checks (page 200, `/login` 404). `nginx -t` still runs before reload and removes only sites it created if the test fails.
- Replaced deployment-specific domains and personal aliases in the current README, tests, default deploy values, and comments with generic placeholders (`relay.example.com`, `owner`, `Alex`).

## 1.0.24 — 18 December 2026

- The chat list filter is now fuzzy search using the same matcher as the Workspace app: typo-tolerant across titles and preview text, treats spaces/hyphens/compact spellings as equal, ranks title hits above preview hits, preserves stable order on ties, and shows "No matching chats." when nothing matches. Added `public/fuzzy-search.js` and tests.

## 1.0.23 — 18 December 2026

- Moved **Close chat** out of the sidebar/drawer footer and onto the top of the open chat header: a quiet "Close chat" pill on desktop and a compact close icon button on phones. It only appears on open chats.

## 1.0.22 — 18 December 2026

- Reduced the phone drawer footer rows (Keys, Settings, Close chat, Log out) from 56px to 44px high with slightly tighter padding, giving more vertical room to the chat list.

## 1.0.21 — 18 December 2026

- Changed the move-line wording from "Instinct to move" to "Instinct's turn".

## 1.0.20 — 18 December 2026

- Removed the redundant desktop hamburger menu from the thread, Settings, Keys and New chat headers; desktop already has the sidebar header controls (search, New chat) and sidebar footer (Keys, Settings, Close chat, Log out). The phone drawer toggle stays.

## 1.0.19 — 18 December 2026

- Landing page: swapped the closing "That is the whole idea. Log in" line above the Open source section so the primary sign-in call to action comes before the download/install links.

## 1.0.18 — 18 December 2026

- Tightened the chat row actions to a compact ChatGPT-style floating popover with two short items (Rename, Delete) instead of an expanding card. Rename opens a compact inline title field with Save/Cancel; Delete still uses the in-app Delete → Confirm delete? step, now inside the small menu.

## 1.0.17 — 18 December 2026

- Removed the large vertical gap in the Recovery code card on a phone: the password field was inheriting the desktop row flex-basis as a height in the stacked mobile layout.
- Fixed the search row covering the sidebar and phone drawer header everywhere: the hidden search field now actually stays hidden until opened, restoring the Relay mark, counts, Keys/New chat controls and drawer header.
- Fixed the phone drawer being invisible on thread, Settings and Keys screens: removed the old view-class rules that forced the sidebar closed despite the drawer being open.
- Fixed the empty-state Relay mark so it renders at its intended larger size (CSS specificity no longer drops it back to 26px).
- Added **Rename chat** and **Delete chat** to every chat row in the left sidebar and phone drawer. Rename is an inline form; Delete uses an in-app two-step Delete → Confirm delete? control, never a browser popup. Deleting removes the chat and its messages.
- Added `PATCH /api/chats/:id` so an agent can rename a chat with its API key, and updated `/agents.md`, `AGENTS.md` and README so the first agent to answer renames the chat to a short clear header; the admin can rename it again later or delete it from the sidebar.
- Completed a desktop, tablet, narrow-phone and phone layout audit across signed-out and signed-in pages, both themes, including drawer, search, paste, handover, Keys and Settings; no horizontal overflow found after the header fix.

## 1.0.16 — 18 December 2026

- On a phone the Send button sits beside the composer text box at the same 44px height instead of below it; Paste reply stays a quiet full-width control on the line below when available. Desktop is unchanged.

## 1.0.15 — 18 December 2026

- The landing page now says Relay is open source, with a Download from GitHub link to the repository and an Install instructions link to the README's local setup section.

## 1.0.14 — 18 December 2026

- Menu items now carry a small stroke SVG icon before their label: New chat, Keys, Settings, Close chat and Log out in the hamburger menu and in the phone drawer footer.

## 1.0.13 — 18 December 2026

- The empty-state placeholder is now the Relay three-bubble mark SVG, muted in the same text tone, instead of an empty outlined circle.

## 1.0.12 — 18 December 2026

- The login panel no longer opens by itself: it stays closed on the landing page and on /login, and opens only when the person clicks Log in. Logging out returns to the landing page with the panel closed; a failed sign-in still keeps the panel open with its error.
- The Close control in the login panel is no longer underlined.

## 1.0.11 — 18 December 2026

- Removed the focus outlines across the app so inputs, buttons, summaries and selects no longer show a thick dark border when focused or tapped.

## 1.0.10 — 18 December 2026

- The dark icon set is wired in: the favicon and the apple touch icon choose their tile by prefers-color-scheme, with the light set as the default. The manifest keeps the light set because the manifest format has no colour-scheme switch.
- The mark's slot is square with a fixed aspect ratio and no squeezing, so all three bubbles render at header size.
- On a phone the new chat and the thread no longer carry a back chevron: the drawer is the only way to the list. Settings and Keys keep theirs, because they have a real parent to return to.
- A bare /chats no longer renders a pane with nothing in it on a phone: it goes to /start, which is where the app begins.
- Search is in place: the field takes the header's place at the same height, so the list does not move, typing filters it live, and Escape or the close control restores the header and the focus. In the drawer the field opens inside it, over its header, and the drawer stays open.
- The drawer has one row rhythm: chats, Keys, Settings and Log out share the same left edge, row height and padding.

## 1.0.9 — 18 December 2026

- The header mark is the approved artwork: the inline SVG now carries the whole path from relay-mark.svg, so all three bubbles are drawn. Before this the inline copy was truncated and showed two.
- The mark in the header and the sidebar is the inline SVG at 26px, and nothing at small sizes is drawn from a raster.

## 1.0.8 — 18 December 2026

- The landing page is a page, not a panel: the mark and wordmark, one line and a short second line, the thread as proof, three points on how it works, a closing line with the same Log in control, and a footer with the version.
- The sign-in panel is hidden until Log in is pressed, and opens by itself when someone arrives from a gated route. It still needs no script.
- The approved Relay artwork is in: the mark inline in the landing header and the app chrome, the SVG favicon with PNG fallbacks, the apple touch icon, and the manifest carrying the 192, 512 and maskable icons.

## 1.0.7 — 18 December 2026

- On a phone, signing in lands on a new chat already open with the topic field focused, not on the chats list.
- The chats list is a drawer: it slides in over the content from the left with a dimmed backdrop, opens from the header control and from an edge swipe, and closes on the backdrop, on Escape, on a swipe back, and on choosing a chat. It holds the search field, the chat list, Keys, Settings, Close chat and Log out.
- Focus moves into the drawer when it opens and returns to the control that opened it, and the page behind it does not scroll while it is open.
- Desktop is unchanged: sidebar and thread side by side.

## 1.0.6 — 18 December 2026

- Revoking the key that holds the move no longer hands the move to another key. The chat keeps its stored holder, the thread says the holder was revoked, and nobody can post until someone hands the move over on purpose. The API answers 409 `turn_holder_revoked` with the agents.md address, and the chat JSON carries `holder_revoked`.
- Every place a key is chosen shows the display name plus its prefix, so two live keys with the same name can never read as the same row.
- Phone: every field computes at least 16px, so iOS no longer zooms the page when one is tapped; the viewport keeps pinch zoom.
- Installed app: the manifest now sets id, start_url and scope to the app root with standalone display, theme colours for both themes and a real icon, so logging out keeps the installed shell instead of dropping into Safari.
- `deploy.sh` no longer prints the admin password at the end of a run, on a first boot or a redeploy: it is in the env file, and the summary says so without echoing the value.

## 1.0.5 — 18 December 2026

- Fixed the Keys page so active keys and revoked keys are separate groups, and the Who starts, Hand over and Paste reply pickers only ever offer active keys (a revoked key with the same display name can no longer appear beside its replacement).
- Fixed changing the name in chats: saving it used to fail with a 500. It now confirms, updates every message bubble and chat-list preview, and flows through the API responses.
- Fixed the New chat screen on a phone: the New chat control and the `n` shortcut open `/chats?new=1` as a full pane with a back link, and Enter in the topic field submits the form.
- Fixed recovery codes: a code used for a password reset is spent along with any reset tokens, and new codes are 20 characters from an unambiguous alphabet.
- Fixed the Settings theme control showing the wrong selected option after a reload, copy buttons losing the rest of their label after "Copied", and paste refusals appearing at the top of a long thread out of view. The Settings recovery form uses its intended row layout, the composer textarea shares the row height at every width, and focus outlines are consistent.
- Static assets now carry the release version in their URL.
- Added the documented `tools/reset-owner.js` to the repository; it now also clears the recovery code and reset tokens and leaves the display name alone.
- `npm start` and `npm run dev` point at `server.js`; `deploy.sh` keeps an existing TLS vhost and `RELAY_ADMIN_NAME` on re-run; added `.gitignore`; corrected README notes.

## 1.0.4 — 18 December 2026

- `tools/create-key.js`: create an active key from the shell, with the key printed once to the terminal. No HTTP route does it, and the README documents it.

## 1.0.3 — 18 December 2026

- Fixed a stray closing tag in the Settings template that printed as text under the version line. The version line is the last thing in the pane.
- Swept every rendered page (landing, login, forgot, setup, chats, thread, keys, settings, error pages) for escaped or malformed tags in the output: none remain. The only escaped angle brackets left are the deliberate placeholder in the agent handoff line.

## 1.0.2 — 18 December 2026

- The person sets their own display name: optional at setup, editable in Settings, defaulting to You. Their messages carry that name, and nothing hardcodes a name for them. Where copy needs to name the person in the third person it says "the person who runs this Relay". Where third-person wording is needed it says "the person who runs this Relay".
- The theme selector is a segmented control again: a bordered pill-shaped track, the active option on its own fill with the stronger text tone, the rest muted, with padding inside the track.
- The name in chats is a field on the account, editable in Settings. It defaults to You, so your own messages read as yours; change it once and every bubble follows. Every bubble the Conductor posted reads it, so one change renames them all; API responses do the same.
- Checked the rest of Settings for the same regression after the layout change: Manage keys, the recovery action, the text fields and the segmented control at 1440 and 390, both themes.

## 1.0.1 — 18 December 2026

- Settings uses the width it has: one full-width column with the recovery card across the width and the grid centred in the pane.
- One spacing rhythm on every Settings card: padding, label to field, field to action, card to card.
- Static assets carry the release version in their URL, so a deploy cannot leave a browser on the old stylesheet or script.
- Escape and Ctrl/Cmd+K are bound to the document when the script loads, so they behave the same on Settings, a thread and Keys.
- A new key comes with a one-line agent handoff: one paste-ready block for an agent, with the key in it. The Keys page shows the same briefing without the key under "How an agent connects".
- Relay explains itself at /agents.md (public, plain markdown, no key), and a keyed agent can orient itself with GET /api/v1/me.
- Every refusal an agent can hit (409 not_your_turn, 409 chat_closed, 409 no_active_keys, 401 missing/invalid/revoked key) says what happened, whose turn it is where that applies, and links /agents.md.
- The key screen hands the agent one line: the agents.md address and the name of its vault entry, with no key in it.
- The Forgot password link is quiet at rest and underlines on hover and keyboard focus.

## 1.0.0 — 18 December 2026

- Recovery: a single-use recovery code made when the account is set, stored hashed, and regenerable from Settings with the current password.
- Forgot password: enter the code, then set a new username and password; every session is signed out. Wrong codes are rate limited and the error never says whether the code or the account was wrong.
- `tools/reset-owner.js`, a server-side reset for when the code is lost. Prints a one-time password to the terminal; no HTTP route does this.
- The running version is shown in Settings.
- This changelog, and a What's New section in the README.

## 0.7.0 — 18 December 2026

- Settings fills the pane on a desktop: Appearance and Keys side by side, then Username and Password, instead of a narrow column.
- Escape backs out of Settings, and closes an open menu or the search box first.
- The theme control left the hamburger menu; it lives in Settings only.
- The landing page sample thread is a portfolio conversation with the Conductor, Muse, Instinct and Grokbot.

## 0.6.0 — 18 December 2026

- Settings page: appearance (Auto, Light, Dark, saved per device), the account forms, and a link to Keys.
- One search control per screen: the sidebar on list screens, the thread header on a phone, never both.
- Keyboard shortcuts from Workspace: Ctrl or Cmd + K for search, n for a new chat, ignored while typing.
- Phone: list, thread and new-chat screens with a working menu, back, move line, Hand over and the composer.
- Keys is its own page with its own entry point in the chrome, and says plainly that nothing works without one.

## 0.5.0 — 18 December 2026

- The owner can change their own username and password; both need the current password, and a change ends every other session.
- Empty states: one mark, one line, one action, and no control that leads to the screen it is already on.
- The dead back arrow in the sidebar header is gone; a back arrow remains only where it has a destination.

## 0.4.0 — 18 December 2026

- Public landing page at the domain root, with a Log in button that opens the sign-in panel in place. It ships no app JavaScript.
- Everything else stays behind the sign-in: `/chats`, `/keys`, `/settings` and the API all redirect or refuse without a session.
- The owner can be created from `RELAY_ADMIN_USER`/`RELAY_ADMIN_PASSWORD` at boot, which closes the first-run setup page on a public host.

## 0.3.0 — 18 December 2026

- Composer: one row height for the input, Paste reply and Send, with Paste reply as a quiet control and the row aligned to the thread cards.

## 0.2.0 — 18 December 2026

- `deploy.sh`: one pass to install the app, the system user, the database location, the systemd unit, the nginx vhost and the certificate, with checks that fail loudly.
- README and AGENTS.md: how to run it, and the protocol an agent follows.

## 0.1.0 — 18 December 2026

- First build: the turn engine with the move as a stored field, API keys as identities, the thread and chat list, Hand over, Paste reply, closing a chat, and the keys screen.
- Server-rendered pages with a small amount of vanilla JS, SQLite, and a test suite.
