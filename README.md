# MetaZone Admin  (v1.1.0)

> Migration numbers below are the V8 numbers (see `supabase/SQL_RUN_ORDER.md`). SQL file headers may still name the old numbers.

Your control panel: users, Premium activation, **limits & offers per plan**, unlimited-Free bonus, payment info,
notices, app version. A static site (no server of its own): it talks to your Supabase project, and **every
action is a database function that only works for accounts listed in `admin_users`** -- hiding a button is
cosmetic, the server refuses everyone else (tested). No secret key is used or needed.

## One-time setup
1. Supabase SQL Editor: follow `database/SQL_RUN_ORDER.md` (new database: `0001` ... `0041` in order; live database that already has the old chain: see path A there). `database/` here is identical to `supabase/migrations/` in the main MetaZone project. `database/_archive_pre_v8/` is history only, never run it.
2. Supabase → Authentication → URL Configuration → Redirect URLs: add
   `http://localhost:5173/`   (and, if you host the site, its exact URL, e.g. `https://hasibulnikon.github.io/metazone-releases/admin/`).
3. Make yourself an admin (SQL Editor; sign in to the admin site once first so your account exists):
   ```sql
   insert into public.admin_users(user_id) select id from auth.users where email = 'YOUR_GMAIL@gmail.com';
   ```

## Run it
* On your PC: double-click `run_admin.bat`, then use the page that opens (`http://localhost:5173/`).
* Or host the `MetaZone_admin` folder on GitHub Pages (public repo) -- the page is public but shows nothing without an admin login.

`config.js` holds only the public Supabase URL + publishable key. `vendor/supabase.js` is supabase-js (MIT), bundled so
the site works without any CDN.

## What each page does
* **Overview** -- users (total / active now / today / free / premium / expired / suspended), generations, subscriptions, app versions.
  *Step 22A:* the "Adobe Tracker searches" panel (Overview) and the "Tracker" column (Users) were removed. Overview and Users no longer call `admin_tracker_search_stats()` or read `tracker_searches`; the database objects (0008) are NOT changed or removed in this step and still work for older Admin copies. Browser check (stubbed server, no database): `node test_ui/overview_users.smoke.js`.
* **Users** -- search, Activate / Extend / set expiry / Deactivate Premium, Suspend / Restore, per-user usage + history.
* **Limits & Offers** -- for Free and Premium separately: daily limit, weekly limit, API keys per provider; each one a number or *Unlimited*.
  **Bonus**: unlimited Free generations for 1/3/7/30 days or until a date -- it ends by itself. Advanced: batch size, slot hold time, online threshold.
* **Pages** -- switch each app page (Meta, Image to Prompt, Embed, Prompt-to-Prompt, Batch, Tracker, API Manager) on or off for everyone. For one customer: **Users → Pages** forces a page on or off for that account only (beats the global switch), e.g. a cheaper plan without Batch, or Tracker on for you only while it is off for everyone. Home and Settings are always on.
  *Tracker (migration 0015):* Tracker is a **built-in page** of the main app (not an add-on). Run `0015_restore_tracker_page.sql` AFTER 0014: it takes the key off the retired list and adds the ordinary Pages row (Everyone on, Free off, Premium on). It is idempotent, changes nothing else and is NOT run by this download; do not re-run 0014 afterwards. A disabled Tracker disappears from the app's navigation, Dashboard and Settings and its backend calls are refused. The Admin-side Tracker search count stays retired.
* **Pages** lists the app's pages with the Free / Premium / Everyone switches and per-user exceptions (Users → Pages).
  *Retired entries (Step 21, old-chain migration 0018, now archived):* the Converter page row `converter`, the File Converter switches `converter_image` / `converter_video` and the Advanced Embedder switches `embed_vector` / `embed_video` are removed from **Pages** by the NEW migration `0018_retire_converter_embedder_entries.sql` (run it after 0017; it is safe to re-run and stops without changes if an old add-on release still uses one of these keys). The Core pages `embed` and `tracker` are untouched, and the built-in vector / video embedding needs no switch. A small guard keeps older `0010` / `0012` from re-creating the rows if they are ever re-run. Until 0018 is applied to a Supabase project those rows still show there and have no effect. 0018 has not been run against any database yet.
* **Premium payment info** -- bKash number, price, contact, instructions shown in the app.
* **Notices** -- shown in the app as a right-to-left ticker under the header (each notice once per day per user, priority first).
* **App version** -- set the latest release + download link; apps on an older version show an update banner.

Apps see changed limits on their next refresh (heartbeat, a few minutes) and always at the start of a batch.

## Updates (v0.9.9.5)
Admin → App version → **Download URL** should be a **direct https link to the installer `.exe`** (for example a GitHub
release asset). The app then downloads it inside its own window (progress + speed) and installs it with the same Inno
installer as before. If the link is a web page instead, the app notices and opens it in the browser, as in earlier versions.

## Look & feel (v0.9.9.6)
Dark, compact, one shared design system: every colour/spacing/radius is a variable at the top of `admin.css` (`:root`), and every page uses the same components (buttons, inputs, badges, tables, panels, nav, modal). Branding lives in `assets/` (`assets/README.md` lists the files to replace). This release changed presentation only: no SQL migration, no change to what any admin action does.

## Task 2 additions (needs migration 0011)

* **Pages** - Home and Settings are protected ("Always on (protected)"); the server refuses to switch them off. The "Everyone" master switch now beats a per-user ON (OFF = off for all). A "Last changed" column and a **Recent changes** list (who/what/when) were added.
* **Pages (V8 Part 22)** - columns Page, Free, Premium, Left menu, Global Switch, Changed. Global Switch off = the page is off for everyone; Free / Premium / per-user settings are kept but ignored (row dimmed). The Dashboard shortcuts card is gone: shortcuts are chosen by each user in the app (V8 Parts 21 to 23). The server functions `get_my_dashboard_shortcuts` / `admin_set_dashboard_shortcuts` were dropped by migration 0030.
* **Removed Providers & Models (7th Edition Part 2, needs migration 0019)** - on API Configuration, `Remove` on a provider or a model now moves it to the new `Removed Providers & Models` section instead of deleting it (confirmation first; no Storage file is removed). The section has two tabs (`Removed Providers`, `Removed Models`), a search box, the original On/Off status, the removal date and a `Restore` button (confirmation first). Restoring a provider brings back the models that were removed together with it (models removed on their own stay under `Removed Models`); restoring a model does not change its provider and is blocked while its provider is removed. A removed provider / model key cannot be added again over the archived one - restore it. If the server does not have 0019 yet, the section says so and the Remove buttons are disabled. Static + logic tests: `node --test test/archive_contract.test.js test/removed_logic.test.js`; browser check (stubbed server): `node test_ui/removed_providers.smoke.js`; SQL cases: `MetaZone_App/supabase/tests/test_removed_providers_models.py` (NOT executed: no PostgreSQL). Migration 0019 is NOT applied to any database.

## OpenAI-Compatible providers (v1.0.0, 7th Edition Part 4)

API Configuration -> Add provider -> *OpenAI-Compatible* needs no adapter package, only settings (stored in the catalogue; **never an API key**). The Validate / Test / Fetch Models buttons and
**Import models** use the local bridge, because a browser page cannot run the app's Python runtime: start it with `python3 scripts/provider_bridge.py` in `MetaZone_App/MetaZone_js` (or
`scripts\run_provider_bridge.bat`), then paste the access code it prints into the "Local bridge" box. Requires migrations 0020 (provider builder) and 0021 (model import) to be applied first.
Files: `compat_logic.js` (helpers + bridge client), `admin.js` (screens), `database/0020_*.sql`, `database/0021_*.sql`.

## Addon Tools Manager (Part 5, needs migration 0022 + the `addon-tools-publish` Edge Function)

**Addon Tools** manages Addon Tools (ZIP packages, signed releases; users open an installed tool as a tab on the Add-on page).
* **Tools** - list with status (Live / Unpublished / Disabled / No current release / nobody has access), current version, access. `New tool` creates a hidden tool with no access; `Manage` opens it.
* **Overview** - edit name / description / author; **Publish / Unpublish** and **Enable / Disable** (confirmation first); **Force update** (minimum installed version + reason, or clear).
* **Releases** - history (version, sequence, current / previous / replaced-by-rollback / revoked, size, file count, SHA-256, key id, permissions, notes). `Make current` (newer = update), `Roll back to this` (older; reason required), `Revoke` (reason required; the current release cannot be revoked) and `Restore`.
* **Update tool** (V8 Part 29, needs migration 0041) - in the list and the Manage header: upload the new package for an existing tool, then make it current with a forced update (a lower version is refused). **Delete tool** removes a tool with its releases and files (type the tool id; audit log kept).
* **Upload release** - choose the tool, a `.zip` (max 50 MB) and optional notes. The ZIP goes to the existing `addon-tools-publish` function with your own session token; the SERVER validates, hashes, signs, stores and registers it. The screen shows the result: problems (path + message), advisory warnings, signed key id, "stored but not offered yet" with a `Make this release current` shortcut. If a failed upload left a file in Storage that no release uses, `Remove uploaded file` calls the function's `recover_orphan` action. If the answer was lost, the screen says the outcome is uncertain and reloads the release list instead of guessing.
* **Stale file on upload / Clean leftover files** (v1.0.2 Part 9) - SQL resets never touch Storage, so an old file can sit at the path of a new upload. If no release uses it, the upload is refused with "leftover file" and **Remove uploaded file** appears (nothing is deleted or overwritten for you); if a release uses it, it stays a hard duplicate. **Clean leftover files** (toolbar) lists the `addon-tools` bucket, compares it with the storage path of every release (read again right before removing) and removes only the unused files you tick after a confirmation. Files younger than 10 minutes, or of unknown age, are shown but cannot be ticked. Needs the Edge Function from Part 9 deployed for the stale-file message; the cleanup button itself only uses the existing release list and Storage policies.
* **Access** - Free / Premium switches and per-user Allow / Deny overrides (search by email; remove an override to fall back to the plan switch). The master switches (published, enabled, a current release) beat a personal allow.
* **Audit log** - per tool and for all tools: who, when, what (append-only, from `admin_addon_tools_list_audit`; newest 200, filter box).
* **Signing key** - shows the public key id / algorithm / fingerprint from the function's `key_info` (public facts only) so you can compare with `addon_tools_rt/keys.py`.

Every change is one of the 0022 admin RPCs and sends the tool's `revision` (`p_expected_revision`), so a stale screen is refused ("someone else changed this tool") and reloaded. The site holds no service key and no signing key; it never reads the Addon Tools tables directly. Files: `addon_tools_logic.js` (pure logic + Edge Function client), `addon_tools_admin.js` (screen), `addon_tools_admin.css`; tests (not run when written): `node --test test/addon_tools_logic.test.js test/addon_tools_contract.test.js`.
Publishing answers 503 until the three `ADDON_TOOLS_SIGNING_*` secrets are set and the function is deployed (see `docs/ADDON_TOOLS_SIGNING.md`); the rest of the screen works without them.

## Unified Library (Unified Search Part 9)
Nav item "Unified Library". Manages the central contributor-dataset library with the Part 8 database functions (migration 0033: `admin_unified_*`, and `admin_unified_get_settings` / `_set_settings` from 0032). Needs migrations 0029-0033 on the server; without them the screen says so. Tabs: Overview, Review queue, Contributors, Import, Import history, Settings. Import accepts a Search Package or Search Bundle `.json` (exported by the app's History page or by the backup button here); a replacement for an existing contributor is stored as a candidate and must be approved in the Review queue. Backup: Overview -> "Download library backup" saves Search Bundle files (Active datasets, or All versions as an archive copy). The site holds no service key; every rule is decided in the database. Files: `unified_logic.js` (pure logic), `unified_admin.js` (screen), `unified_admin.css`. Not covered by any test yet (T1 / T2).

Access tab (Part 10, needs migration 0034): global / Free / Premium switches for who may read the library, access requests (approve with optional expiry / decline) and personal ON / OFF decisions per user. Everything is decided by the database; this screen only shows it.

Contributor administration (Part 14, needs migration 0036): the contributor detail page has Disable / Enable, Rename and Delete contributor. Disable hides the contributor from users and keeps everything. Rename changes the name users see (a newer dataset with a different name replaces it again at activation). Delete is refused while the contributor has an ACTIVE dataset (archive it first); otherwise the dialog makes you download a backup bundle of every stored version, then type the creator id; the database removes the contributor's stored versions (archived and candidate) and profile. The daily download history and the import log are kept. All of it is `admin_unified_contributor_*` database functions called with the admin's own session.

## Final edition (Part 80)
* **Navigation** is a flat list: Overview, Pages, Limits & Offers, Users, API Provider Manager, then (below a divider) Addon Tools, Unified Library, Payment info, App version, Notices.
* **API Provider Manager -> Add provider -> Start from**: Custom, Groq, OpenRouter, Cloudflare Workers AI (replace `<ACCOUNT_ID>`; no OpenAI model list, add model IDs by hand) or NVIDIA NIM. Presets fill settings only (base URL, paths, key link): never a key. Provider keys suggested by the presets (`groq_compat`, `openrouter_compat`, `cloudflare_workers_ai`, `nvidia_nim`) do not clash with the built-in providers.
* **Publish gate**: a provider is saved ENABLED (offered to users) only when Test Connection / Test Authentication / Fetch Models / Test Selected Model / Run All Checks passed in the same dialog for exactly the saved configuration, or you tick "Publish to users without a passing check". Otherwise it is saved disabled. Checks need the local bridge (`scripts/provider_bridge.py`); the API key you type is used for one check and is never stored.
* Tests: `node --test test/*.test.js` and `NODE_PATH=$(npm root -g) PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers node test_ui/provider_presets.smoke.js` (stubbed Supabase, not a live project).
