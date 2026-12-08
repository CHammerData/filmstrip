# Filmstrip — Design

A living design doc for where Filmstrip is headed. It captures the data model, the
removal/keeper logic, the per-list behaviors, and the auth approach. It is a spec to build
against, not a contract — refine it as the feature set firms up.

> Status legend: **[M1 ✅]** built · **[planned]** designed, not yet built.

## 1. Vision & scope

Filmstrip pushes Letterboxd lists/watchlists into Radarr, multi-list and multi-user, managed
from one place. It is a **complement to Jellyseerr, not a replacement** — Seerr stays the
on-demand request path; Filmstrip is the "I live in Letterboxd, keep my lists flowing into the
library" path. The two share an identity backbone (Jellyfin accounts) but serve different habits.

Guiding use case: curate films into lists, let them download automatically, and **don't become a
digital hoarder** — films added for a one-off (e.g. a director watch-through) can be cleaned up
later, with a human in the loop so nothing is lost by accident.

## 2. The keystone: provenance

Filmstrip must never touch films it didn't add (Seerr requests, manual Radarr adds). The signal
is captured at add time: Radarr returns *created* vs *already exists*.

- A film transitions to `Movie.state = 'added'` **only** when Filmstrip itself created the movie
  in Radarr (§10 M7).
- If a film pre-existed (Seerr/manual), its state is `'pre_existing'` instead, and it's **never**
  eligible for removal, even while it sits on a Filmstrip list.

This is the load-bearing invariant for everything in §5–§6. The one deliberate crack in it is a
human, explicit override — `convertToManaged` (§6) — never something the keeper-rule triggers on
its own.

## 3. Data model

`Settings`, `User`, `List`, `SyncRun` exist today **[M1 ✅]**. `Movie` + `ListMovie` **[M2 ✅]**
replace the per-list `SyncedMovie`; `DeletionRequest` is new **[M3 ✅]**. Jellyfin fields are
**[M4 ✅]**. `Movie.state` + `MovieEvent` are new **[M7 ✅]**, replacing `addedByFilmstrip`/`pinned`
as separate columns — see §4. Remaining fields are marked **[planned]**.

```
Settings (singleton id=1)
  radarr connection (url, apiKey) + global defaults + dryRun        [M1 ✅]
  jellyfin connection (url, apiKey)                                  [M4 ✅]

User
  name, tag (Radarr attribution), enabled                           [M1 ✅]
  letterboxdUsername    -- fetch watched + diary                    [M4 ✅, partial: /films/ scrape, not yet the diary RSS]
  jellyfinUserId        -- Jellyfin watched state; auth link is [planned] (M6) [M4 ✅, partial]

List
  userId, url, listType, label, enabled                             [M1 ✅]
  radarr overrides (quality/root/minAvail/monitored/extraTags)      [M1 ✅]
  takeAmount/takeStrategy, checkIntervalMin                         [M1 ✅]
  -- behavior toggles -- deleting the file on approval is now standard behavior, no longer a
  -- per-list toggle (§6). permanence is mutually exclusive with unwatchedOnly/removeOnWatch
  -- (enforced in src/server/routes/lists.ts + the GUI) -- a list that's meant to keep everything
  -- it claims forever can't also be conditioned on watch-state.
  unwatchedOnly     bool=false   skip films the owner has watched   [M4 ✅]
  removeOnWatch     bool=false   queue for deletion review on a real diary watch date postdating
                                 this list's own claim, unless another ordinary claim remains (§7) [M4 ✅]
  makeCollection    bool=false   maintain a Jellyfin collection of this list [M4 ✅, unverified live]
  collectionNameOverride  string?                                   [M4 ✅]
  jellyfinCollectionId    string? the BoxSet's Jellyfin item id, set on first create/adopt --
                                 identity, not the name, so relabeling doesn't strand a duplicate (§8)
  permanence        bool=false   any film this list currently claims is pinned to `kept`
                                 immediately, live -- not just when the list is deleted (§4-§5) [✅]

Movie  (normalized; unique tmdbId)                                  [M2 ✅]
  tmdbId, imdbId?, title, year                                      [M2 ✅]
  state   wanted | pre_existing | added | deletion_queued |
          deleted | kept  -- the single source of truth (§4)        [M7 ✅]
  radarrMovieId?                                                    [M2 ✅]
  jellyfinItemId?   -- resolved + cached by the collection sync     [M4 ✅, unverified live]

ListMovie  (List <-> Movie join; replaces SyncedMovie)             [M2 ✅]
  listId, movieId                                                   [M2 ✅]
  presentOnList     bool         -- still scraped from the list?    [M2 ✅]
  status            pending | added | skipped | failed               [M2 ✅]
  excluded          bool=false   -- never add this film from this list (film-level override) [M2 ✅]
  firstSeenAt, lastSeenAt                                            [M2 ✅]
  removedFromListAt?                                                 [M3 ✅]

SyncRun  (one row per sync attempt: status + counts + timing)      [M1 ✅]

DeletionRequest                                                    [M3 ✅]
  movieId                                                            [M3 ✅]
  reason  left_list | watched | list_deleted | list_deactivated | manual_reopen [✅]
  triggeredByListId?                                                 [M3 ✅]
  status            pending | approved | kept                        [M3 ✅]
  createdAt, resolvedAt?                                              [M3 ✅]
  resolvedBy?       -- operator identity; deferred until auth (M6)  [planned]

MovieEvent  (append-only per-film history log)                     [M7 ✅]
  movieId                                                            [M7 ✅]
  type   seen_on_list | left_list | list_deleted | list_deactivated |
         watch_dropped | restored_to_list | radarr_add_failed |
         added_to_radarr | already_in_radarr | deletion_queued |
         deletion_queue_cancelled | deleted | kept | revived | backfilled [✅]
  detail?, listId?                                                   [M7 ✅]
  createdAt                                                          [M7 ✅]
```

Notes:
- **Normalizing into `Movie`** lets a film appear on many lists once, powers GUI views ("on 3
  lists / requested by 2 people / already in library"), and is the anchor for provenance + state.
- **Claim** (§5): a list *claims* a film when its `ListMovie` row has `presentOnList: true` and
  `excluded: false`, and the list itself is `enabled`. This is the one shared predicate behind the
  keeper-rule's "still wanted" check, permanence, and the GUI's "claimed by" display — computed live
  (`hasClaim`/`hasOrdinaryClaim` in `src/reconcile/index.ts`), not a separate stored concept.
  `ListMovie.excluded` (don't add this one from this list) is the one remaining film-level override,
  now wired into every claim check. The global "force keep" need is `Movie.state = 'kept'` (§4), not
  a separate boolean.
- `ListMovie.status = 'pending'` is a transient value meaning "row created, Radarr attempt not yet
  resolved" — every attempted movie gets a row (and starts at `Movie.state = 'wanted'`) *before*
  Radarr is called, specifically so a failed attempt is visible and retried instead of vanishing.

## 4. Film lifecycle: `Movie.state` + history **[M7 ✅]**

Every write to `Movie.state` (and the paired `MovieEvent` row explaining why) goes through one
function, `transitionMovie` (`src/movieState.ts`) — never set directly anywhere else. This
replaced two independently-written booleans (`addedByFilmstrip`, `pinned`) that had already caused
two rounds of the exact same bug class this session: derived state disagreeing with itself because
nothing enforced consistency across the fields it was scattered over.

```
wanted           -- seen on an enabled list; not yet confirmed in Radarr (first scrape, or a
                    failed add being retried next sync)
pre_existing     -- Radarr said "already exists" -- never eligible for deletion_queued (§2)
added            -- Filmstrip's own add succeeded; actively managed
deletion_queued  -- zero remaining claims (every list it was wanted on left, was deleted, or was
                    disabled), or watched with removeOnWatch; DeletionRequest open for review.
                    Only reachable from 'added' (or, via manual_reopen, from 'kept' -- §6)
deleted          -- an approved DeletionRequest resolved; removed from Radarr/disk. Revived to
                    'wanted' if the film reappears on a list -- a genuine re-add, not a duplicate,
                    since Radarr no longer has it
kept             -- resolved via Keep, a permanence claim (live or at list-deletion), or was there
                    already when a new permanence claim was confirmed. Terminal on its own -- never
                    transitions away except via the manual `manual_reopen` override (§6)
```

`kept` is pure Filmstrip bookkeeping — it changes nothing in Radarr or on disk beyond what already
happened at the transition into it. A film reaches it by:
- clicking **Keep** on a pending deletion (§6) — built, or
- being claimed by an enabled **permanence** list — live, the instant the claim exists (first sync,
  or the film reappearing on the list), not just when the list is later deleted (§5) — built, or
- deleting a list whose **permanence** is on (its Filmstrip-managed films transition straight to
  `kept` so they survive) — built (`deleteList` in `src/reconcile`). With permanence off, deleting
  a list instead runs its films through the keeper-rule (reason `list_deleted`).

`kept` and `deleted` are not symmetric on purpose: `kept` means "never manage this film again,
regardless of what happens to it later" (matches the old one-way `pinned` semantics exactly), while
`deleted` just means "not currently in Radarr" — the moment the owner re-adds it to a list, that's
a fresh, legitimate want, so `reconcileList` revives it to `wanted` instead of leaving it stranded.
The one deliberate crack in `kept`'s terminality is `dropKeepStatus` (§6) — a human-triggered
override, never something the keeper-rule does on its own.

`MovieEvent` also records **every individual claim gained or dropped**, for **every** film
regardless of state — including `pre_existing` ones, which otherwise have no history at all. A
list's claim can end four ways, each its own event type: `left_list` (scraped off the list),
`list_deleted` (the list itself was deleted), `list_deactivated` (the list was disabled), and
`watch_dropped` (a `removeOnWatch` list drops it once the owner's diary shows it watched) — logged
*regardless* of whether that particular claim-drop happens to be the one that zeroes the film out
(DESIGN.md §5). This is what makes the worked example in the film's history read as a real audit
trail: *List A claims F → List B claims F → List A deleted (claim dropped, list_deleted) → List C
claims F → List B disabled (claim dropped, list_deactivated) → F watched, List C drops it
(watch_dropped) → zero claims remain → queued for deletion*. A per-film history page (`GET
/movies/:id/history`; `/movies/:id` in the GUI, reached by clicking a film on the Movies page)
shows this log as a chronological table, plus the film's **current** claiming lists and (when the
film is `kept` with zero claims) a **Drop keep status** button (§6).

## 5. The keeper-rule (single source of truth for removal) **[M3 ✅, extended M4 ✅]**

A list **claims** a film when its `ListMovie` row has `presentOnList: true` and `excluded: false`,
and the list itself is `enabled` (`hasClaim` in `src/reconcile/index.ts`) — the single predicate
behind everything below. An **ordinary claim** (`hasOrdinaryClaim`) additionally requires the list
not have `removeOnWatch` on — used only by the `watched` reason, where a list that itself wants a
film gone on watch shouldn't count as "someone still wants this."

Reconcile runs **after each list's own sync**: `reconcileList` (left-the-list), `reconcileWatched`
(owner watched it, when `removeOnWatch` is on), and `applyPermanenceClaims` (live permanence, when
`permanence` is on) — all in `src/reconcile/index.ts`, called from `syncList` in that order (order
matters — see below). A full cross-list reconcile pass independent of sync isn't built, except for
one trigger that runs outside any sync: disabling a list (`handleListDisabled`, called from the
`PATCH /lists/:id` route the instant `enabled` flips false→true, since a disabled list is otherwise
never synced again and its claims would just sit stale forever). A film becomes a **removal
candidate** only when **all** hold:

1. `Movie.state` is `'added'` (excludes `pre_existing`, `wanted`, and anything already
   `deletion_queued`/`deleted`/`kept` — see §4), **and**
2. it has no remaining claim (skipped for the `removeOnWatch` trigger — being watched is
   independently sufficient even if the film is still on the list; see §6-§7), **and**
3. its Radarr movie carries **no foreign tags** (only Filmstrip/owner tags) — a guard so a film
   later adopted by Seerr/another tool isn't yanked away.

A candidate is not deleted directly — it enters the approval queue (§6).

If the candidate's `radarrMovieId` is missing — observed live: Radarr's create response didn't carry
one back at add time, so `src/scheduler/index.ts` never persisted it, leaving the film `added` but
with no way to ever look it up in Radarr again — `evaluateForDeletion` resolves it by tmdbId
(`getMovieByTmdbId`, `src/api/radarr.ts`) and backfills it before continuing, rather than skipping the
film forever (it previously did exactly that, permanently, logging the same warning every sync).

`reconcileList` also restores `presentOnList` for a film that reappears in a later scrape after
being marked gone — otherwise a single bad scrape (e.g. a bot-check/interstitial page returning
HTTP 200 with only a handful of links) would sink a film out of its list's Jellyfin collection
permanently, with no self-correction. As a second guard against that same failure mode, a scrape
that would drop more than half of a list's currently-tracked films at once (and at least 3) is
treated as a broken scrape rather than a real edit, and skipped for that run.

For every film confirmed present this run (not only ones that just returned — a request left
stranded by a bad scrape from before this existed needs to self-heal too), `reconcileList` also
runs `cancelStaleDeletionRequests`: any pending `left_list`/`list_deleted`/`list_deactivated`/
`manual_reopen` request is cancelled by **any** remaining claim, while a pending `watched` request
is cancelled only by an **ordinary** claim (a non-`removeOnWatch` list) — matching the state
diagram's `deletion_queued -> added` edge. Cancelling transitions the film back to `added` and
re-monitors it in Radarr. `evaluateForDeletion` re-checks `Movie.state` inside a transaction
immediately before transitioning to `deletion_queued`, closing a race window (a manual "sync now"
overlapping the scheduler tick could otherwise create two pending requests for the same film).

**Live permanence.** `applyPermanenceClaims(list)` runs every sync of a `permanence` list: any film
it currently claims that's still `added` or `deletion_queued` is pinned straight to `kept` — coming
from `deletion_queued`, this also auto-resolves the pending `DeletionRequest` to `kept` (matching
the diagram's `deletion_queued -> kept` edge on a new permanence claim), without waiting for human
review. This is what makes permanence a *live, continuous* guarantee rather than a one-time action
at list-deletion (§6) — it also self-heals films that were `added`/`deletion_queued` from before
this feature existed, or before permanence was toggled on for that list. It must run *after*
`reconcileList`/`reconcileWatched` in the same sync — otherwise a film this list is claiming could
be queued by `reconcileWatched` moments earlier in the same tick and sit wrong for a full extra
sync interval before the next permanence pass caught it.

## 6. Deletion = mark → review → resolve **[M3 ✅]**

Default action is **delete (with file)** — deleting the file is now standard behavior, not a
per-list toggle — but never without review.

1. **Mark.** Reconcile turns a candidate into a `pending` `DeletionRequest`. On marking, the film is
   **unmonitored in Radarr but the file is kept** — it stops grabbing upgrades, yet remains
   watchable during the review window.
2. **Review.** The pending queue is the operator surface: `npm run cli deletions` / the Deletions
   page in the GUI. The Movies page and a film's history page also show its **current claiming
   lists** live (DESIGN.md §5). The queue is ownership-scoped, not admin-only: `getSoleOwnerUserId`
   (`src/reconcile/index.ts`) looks at every `ListMovie` row a film has ever had and, if exactly one
   user's lists are behind all of them, that user can see and resolve its request; anything with
   zero or multiple owners (including a film whose sole contributing list has since been deleted,
   cascading its rows away) is admin-only. Admins always see and can resolve every request.
3. **Resolve** via `npm run cli approve <id>` / `npm run cli keep <id>` (or the equivalent GUI
   buttons):
   - **Approve** → delete from Radarr and its file. Request → `approved`; `Movie.state` →
     `deleted`.
   - **Keep** → request → `kept`; `Movie.state` → `kept`. Never resurfaces on its own.

**Manual reopen.** `dropKeepStatus` (`POST /movies/:id/drop-keep`, admin-only) is the one deliberate
crack in `kept`'s terminality: releases a `kept` film with **zero current claims** back into
`deletion_queued` (reason `manual_reopen`), for when an old Keep or a permanence claim no longer
reflects anyone's intent. The GUI only shows the button under that same condition (`state === 'kept'
&& claims.length === 0`), but the server re-checks it independently — throws if the film isn't
`kept`, or if any enabled list still claims it.

`removeOnWatch` **[M4 ✅]** means **queue on watch**, not delete on watch — ideal for a
watch-through: blast through the list, then triage what earned a permanent spot. Implemented as
`reconcileWatched`, called once per sync per list with `removeOnWatch` on (§7).

`permanence` cannot be combined with `unwatchedOnly`/`removeOnWatch` on the same list (enforced
server-side in `src/server/routes/lists.ts` and client-side by disabling the conflicting toggles in
the GUI) — a list that's meant to keep everything it claims forever can't also be conditioned on
watch-state.

**Manual conversion.** `convertToManaged` (`POST /movies/:id/convert`, admin-only) is the mirror
image of `dropKeepStatus` on the *other* side of the provenance keystone (§2): it brings a
`pre_existing` film (a Seerr/manual Radarr add that Filmstrip found on a list) under Filmstrip's
management, transitioning it to `added`. Rather than leaving the film to catch up at the next sync,
it immediately runs the same reconciliation a sync would have: zero current claims queues it for
review right away (reason `left_list`); an enabled `removeOnWatch` list already claiming it gets its
`reconcileWatched` check run for real, so a diary watch that already postdates that list's claim
queues it (reason `watched`) on the spot instead of sitting managed-but-stale for up to a full sync
interval. A claim from an `unwatchedOnly` list needs no special handling — its `ListMovie` row
already exists (`unwatchedOnly` only ever filters *new* adds at scrape time, never an
already-tracked claim), so it counts as a live claim the moment the film is `added`, same as any
other list. Throws if the film isn't currently `pre_existing`.

*Future option:* per-list **grace period** to auto-approve after N days of inaction. Default manual.

## 7. Watched state (Letterboxd ∪ Jellyfin) **[M4 ✅]**

A film is "watched" by a user if it's in their **Letterboxd** watched (scraped from their
`/films/` page, or diary-logged — `src/scraper/diary.ts`) **or** played in **Jellyfin** (via
`jellyfinUserId`). Both feed the `WatchedFilm` cache (`userId, tmdbId, watchedAt?, source`),
refreshed independently of any list's own sync on `Settings.watchedRefreshIntervalMin`
(`refreshWatchedState`/`refreshDueUsers` in `src/watched/index.ts`) — decoupled so it runs once per
user regardless of how many lists they own. Only `letterboxd_diary` rows ever carry a real
`watchedAt`; `letterboxd_aggregate` (the `/films/` page) and `jellyfin` rows are presence-only,
since neither can distinguish "just watched" from "watched years ago."
Both toggles below are described for a list with only its owner. Once other people have joined a
list, "the owner has watched it" becomes "the owner and every member has watched it" — see §12.
- `unwatchedOnly` — subtract the owner's watched set at scrape time (filters what's attempted; does
  not by itself mark anything for deletion). Still reads the live per-call
  `getOwnerWatchedTmdbIds` union (presence-only, no dates needed).
- `removeOnWatch` — reads the diary-date cache instead (`getDiaryWatchedDates`), since it needs a
  real date. For each film a `removeOnWatch` list currently claims, it queues the film (and logs a
  `watch_dropped` claim-drop event, §4) only if: the film is still `Movie.state === 'added'` (once
  it's left `added` for any reason there's nothing left for this list to drop), the diary date is
  real *and* postdates this list's own `ListMovie.firstSeenAt` for the film (so a stale pre-list
  watch, or a presence-only aggregate/Jellyfin watch, never triggers it), *and* no other enabled,
  non-`removeOnWatch` list still ordinarily claims the film (that list's plain claim takes
  precedence — the film isn't queued until every interested party agrees it should go on watch). A
  film that's still `added` and still meets the drop condition is *retried* every sync — a prior
  attempt may have failed to actually queue it for a reason `evaluateForDeletion` itself logs
  (a foreign Radarr tag, a stale/missing `radarrMovieId`, or Radarr being briefly unreachable) — but
  the `watch_dropped` `MovieEvent` is only logged once per retry streak: if the film's most recent
  event is already this same list's `watch_dropped`, the log is skipped (it isn't new information),
  though the retry itself always still runs. Without that check, a film stuck on a permanent block
  (e.g. a foreign tag) logged an identical `watch_dropped` row every single sync, forever.

## 8. Jellyfin integration **[M4 ✅, makeCollection unverified live]**

Needed for two features:
- **Collections (`makeCollection`)** — maintain a Jellyfin collection (BoxSet) named after the
  list (or `collectionNameOverride`); membership = the list's films matched to Jellyfin items by
  tmdb id (`src/collections/index.ts`, backed by `src/api/jellyfin.ts`). Tracked by identity
  (`List.jellyfinCollectionId`), not by re-searching for the name each sync — a name search would
  stop matching (and create a stranded duplicate) the moment the list's label/collectionNameOverride
  changes; a name mismatch on the id-resolved collection is instead applied as a rename. Deleting the
  list deletes its mirrored collection too, if one was ever created. **Caveat:** verified against a
  real Jellyfin server via `live-api-test.yml`, but that instance's library was empty — wire
  compatibility is confirmed, real-media collection matching is not yet exercised end-to-end.
- **Watched state** — read per-user playback (§7).

Connection lives on `Settings` (single Radarr, single Jellyfin for now).

## 9. Auth (GUI) **[M6 ✅, Quick Connect planned]**

Authenticate against **Jellyfin accounts**, mirroring Jellyseerr — the audience already has them,
and we need `jellyfinUserId` anyway.

- **Primary: username/password** proxied to Jellyfin `POST /Users/AuthenticateByName` **[M6 ✅]**.
  Fast with a password manager; no Jellyfin passwords stored (`src/api/jellyfin.authenticateByName`).
- **Optional: Quick Connect** — one-time 6-digit code approved from an existing Jellyfin session;
  no credential handling. **[planned]** — not built; username/password is the only method today.
- **Sessions [M6 ✅]:** on login Filmstrip creates a **DB-backed session** (`Session` model; opaque
  token in an httpOnly cookie, 30-day expiry, revocable) and — chosen over a stateless JWT so
  logout/admin can kill a session before it expires. First login **auto-provisions** a Filmstrip
  `User` linked by `jellyfinUserId` (tag derived from the display name).
- **Roles [M6 ✅]:** Jellyfin's `Policy.IsAdministrator` → Filmstrip admin, cached on the session.
  Admins get settings, user management, and global sync; any authenticated user can manage lists and
  read sync history. The deletion queue is ownership-scoped rather than admin-only: a non-admin sees
  and can approve/keep only requests for films that only their own lists ever added
  (`getSoleOwnerUserId`, §5); an admin sees/resolves everything. Scoping *lists themselves* to only
  their own owner (a non-admin currently sees every list) is a tracked refinement, not yet enforced.
  (§6 has the deletion-queue scoping detail.)
- Identity (Jellyfin) is separate from the **Letterboxd handle**, which each user sets in profile.

The middleware (`src/server/auth.ts`) gates everything under `/api` except `/api/health` and
`POST /api/auth/login`.

## 10. Open questions / later

- Notifications (Discord/ntfy) on adds, sync failures, and **new pending deletions** to review.
- Three-tier config inheritance (List → User → Settings) so a user's lists default to *their*
  quality profile/root, not just a tag.
- RSS-based scraping where Letterboxd offers it (more robust than HTML).
- Per-list grace-period auto-approval (§6).

## 11. Status

The initial build-out (multi-list core → normalized films/provenance → reconcile + deletion
approval → Jellyfin integration → REST API → React GUI + auth → single-container Docker build) is
complete. This doc owns the *what/how*; **[CLAUDE.md](./CLAUDE.md)** tracks current status,
conventions, and the remaining follow-ups.

## 12. Shared lists: members

A list has one **owner** (`List.user`) and any number of **members** (`ListMember`, one row per
other user who has joined). The owner alone controls the list's settings. A member changes only one
thing: *whose watched state the list consults*.

| Decision | Owner only | With members |
| :-- | :-- | :-- |
| `unwatchedOnly` (what to add) | skip a film the owner has seen | skip it only if the owner **and every member** has seen it |
| `removeOnWatch` (what to drop) | drop once the owner diary-logs it after the list tracked it | drop once **anyone** on the list does so **and everyone** has seen it at some point |
| Radarr tags on new adds | owner tag | owner tag + each member's tag |
| Settings, sync, delete | owner or admin | unchanged — members cannot edit the list |
| Jellyfin collection | one BoxSet | unchanged — BoxSets are server-wide |

"Everyone must have seen it" is deliberately the only rule. It holds on to more than the
owner-only behaviour in every case but one: a member's fresh watch can be the trigger for a film
the owner had only seen earlier (see `removeOnWatch` below). An "anyone has watched it" mode (a
shared movie-night list) is a plausible later per-list switch; it is not built.

- **Who counts** — `getListWatcherIds` (`src/watched`): the owner, plus members whose `User` is
  enabled. A disabled user's watched cache is never refreshed again, so counting them would freeze
  the list. It queries the DB on every call rather than trusting a pre-loaded `list.members`, so a
  caller that forgets an include cannot fall back to consulting the owner alone (the unsafe
  direction).
- **`removeOnWatch`** — a film is dropped when **(1)** at least one person on the list has
  diary-logged it on or after the day the list started tracking it, and **(2)** everyone on the
  list has seen it — at any time, by any source (diary, watched tick, Jellyfin). (1) is the
  trigger: something new happened. (2) is the hold: nobody is left who hasn't seen it. In effect a
  member is treated as though the list were `unwatchedOnly` for them — a film they had already
  seen before joining *releases*, a film they haven't seen *holds*. For a list with no members
  this is exactly the owner-only rule of §7.
  Implementation: `getListDiaryWatchedDates(list)` returns, for films everyone has seen, the
  *latest* diary date any of them logged. `reconcileWatched` (§7) is unchanged and unaware of
  members — its existing "date must not predate `firstSeenAt`" test applied to the latest date is
  condition (1). Consequences worth knowing: the trigger can be a *member's* fresh watch while the
  owner's own watch is old or undated (so a film the owner listed to rewatch can be queued once a
  member watches it — it still needs approval in the review queue); a film everyone has seen but
  nobody has diary-logged since tracking is never dropped; and a member with no watched history
  yet holds everything.
- **`unwatchedOnly`** — `getListWatchedTmdbIds(list, settings)`: the owner's set exactly as before
  (the live scrape, §7), intersected with each member's `WatchedFilm` cache (presence, any source).
  Members are read from the cache because one more live profile scrape per member per sync is the
  request pattern Letterboxd blocks. A member with an empty cache has seen "nothing", so nothing is
  skipped.
- **Joining** — `List.shareable` is the owner's per-list switch, off by default. Any user may join a
  shareable list as themselves; an admin may add anyone to any list. Turning `shareable` back off
  stops new joins and keeps existing members. Joining can only make the list hold on to more,
  and that includes films already in the review queue: `handleMemberJoined` (`src/reconcile`)
  re-runs the `removeOnWatch` test above with the newcomer counted, for every pending `watched`
  request *this list* raised, and withdraws the ones that no longer pass — the films the newcomer
  has never seen
  (re-monitored in Radarr, back to `added`, a `deletion_queue_cancelled` event naming who joined).
  Requests for films the newcomer has seen stay queued. Requests already approved are gone
  — joining does not bring a deleted film back. Only this list's own requests are touched: if a
  *different* `removeOnWatch` list also claims the film and all of its watchers have seen it, that
  list queues it again at its next sync, since two `removeOnWatch` lists have never protected a
  film from each other (`hasOrdinaryClaim`, §5).
- **Leaving** — the member themselves, the list's owner, or an admin. Because the person who left
  may have been the only one who hadn't watched something, an enabled `removeOnWatch` list is
  re-checked immediately (`reconcileListWatched`) instead of at its next sync.
- **Tags** — a member's tag is applied to films the list adds *after* they join. Films already in
  Radarr are not retagged, and a member's tag is not removed when they leave.
- **Unchanged on purpose** — the claim model (§5) is still per list, not per person; and the
  deletion queue's non-admin scoping (`getSoleOwnerUserId`) still looks at list *owners* only, so a
  member does not gain approve/keep rights over a shared list's films.
