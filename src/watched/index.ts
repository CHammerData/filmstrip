import { Settings, User } from '@prisma/client';
import prisma from '../db/client';
import { fetchMoviesFromUrl, LetterboxdMovie } from '../scraper';
import { DiaryScraper, DiaryEntry } from '../scraper/diary';
import { createJellyfinClient, getWatchedTmdbIds as getJellyfinWatchedTmdbIds } from '../api/jellyfin';
import { createFilmCache } from '../films/cache';
import logger from '../util/logger';

/** This user's Letterboxd watched set, scraped from their public /films/ page. Empty (not
 *  thrown) if the username isn't set or the scrape fails -- watched-state is supplementary,
 *  never something that should block a list's Radarr sync. */
async function getLetterboxdWatchedTmdbIds(user: User, settings: Settings): Promise<Set<number>> {
  if (!user.letterboxdUsername) return new Set();
  try {
    const movies = await fetchMoviesFromUrl(
      `https://letterboxd.com/${user.letterboxdUsername}/films/`,
      undefined,
      undefined,
      { flaresolverrUrl: settings.flaresolverrUrl, filmCache: createFilmCache() }
    );
    return new Set(
      movies
        .filter((m: LetterboxdMovie) => m.tmdbId)
        .map((m: LetterboxdMovie) => parseInt(m.tmdbId!))
    );
  } catch (e: any) {
    logger.error(`Error scraping Letterboxd watched films for "${user.letterboxdUsername}": ${e?.message ?? e}`);
    return new Set();
  }
}

/** This user's Letterboxd diary -- the only source with a real per-film watched date. Empty (not
 *  thrown) if the username isn't set or the scrape fails, same as the aggregate scrape above. */
async function getLetterboxdDiaryEntries(user: User, settings: Settings): Promise<DiaryEntry[]> {
  if (!user.letterboxdUsername) return [];
  try {
    return await new DiaryScraper(user.letterboxdUsername, {
      flaresolverrUrl: settings.flaresolverrUrl,
      filmCache: createFilmCache(),
    }).getEntries();
  } catch (e: any) {
    logger.error(`Error scraping Letterboxd diary for "${user.letterboxdUsername}": ${e?.message ?? e}`);
    return [];
  }
}

async function getJellyfinWatchedTmdbIdsForUser(user: User, settings: Settings): Promise<Set<number>> {
  if (!user.jellyfinUserId || !settings.jellyfinUrl || !settings.jellyfinApiKey) return new Set();
  const client = createJellyfinClient({ url: settings.jellyfinUrl, apiKey: settings.jellyfinApiKey });
  return getJellyfinWatchedTmdbIds(client, user.jellyfinUserId);
}

/**
 * A user's full watched set (DESIGN.md §7): Letterboxd diary/watched ∪ Jellyfin playback, as TMDB
 * ids. Either source is silently empty if unconfigured.
 *
 * @deprecated live, per-call scrape -- kept only until the scheduler's unwatchedOnly check is
 * rewired onto the cached WatchedFilm table (a following change). New code should read
 * WatchedFilm instead of calling this.
 */
export async function getOwnerWatchedTmdbIds(user: User, settings: Settings): Promise<Set<number>> {
  const [letterboxd, jellyfin] = await Promise.all([
    getLetterboxdWatchedTmdbIds(user, settings),
    getJellyfinWatchedTmdbIdsForUser(user, settings),
  ]);
  return new Set([...letterboxd, ...jellyfin]);
}

/**
 * This user's diary-logged watch dates (DESIGN.md §7) -- only letterboxd_diary rows carry a real
 * date; aggregate/jellyfin rows are presence-only and never trigger removeOnWatch (a
 * watched-but-undiaried film can't be told "just watched" from "watched years ago"). Reads the
 * WatchedFilm cache (refreshed independently on Settings.watchedRefreshIntervalMin), not a live
 * scrape.
 */
export async function getDiaryWatchedDates(userId: number): Promise<Map<number, Date>> {
  const rows = await prisma.watchedFilm.findMany({
    where: { userId, source: 'letterboxd_diary', watchedAt: { not: null } },
    select: { tmdbId: true, watchedAt: true },
  });
  return new Map(rows.map((r) => [r.tmdbId, r.watchedAt!]));
}

/**
 * Everyone whose watched state a list consults (DESIGN.md §12): the owner, then every member whose
 * user is still enabled. A disabled user's watched cache is never refreshed again, so counting them
 * would freeze the list -- nothing could ever be "watched by everyone" -- hence they are left out
 * until re-enabled. Read from the DB on every call, never from a pre-loaded list object, so no
 * caller can forget an include and end up consulting the owner alone (which would delete *more*).
 */
export async function getListWatcherIds(list: { id: number; userId: number }): Promise<number[]> {
  const members = await prisma.listMember.findMany({
    where: { listId: list.id, user: { enabled: true } },
    select: { userId: true },
  });
  return [...new Set([list.userId, ...members.map((m) => m.userId)])];
}

/** Every film this user is known to have watched, from the WatchedFilm cache -- presence only, any
 *  source. Empty for a user whose cache has never been refreshed. */
export async function getCachedWatchedTmdbIds(userId: number): Promise<Set<number>> {
  const rows = await prisma.watchedFilm.findMany({ where: { userId }, select: { tmdbId: true } });
  return new Set(rows.map((r) => r.tmdbId));
}

/**
 * What `unwatchedOnly` subtracts for a list (DESIGN.md §7, §12): the films the owner *and every
 * member* has already seen. With no members this is exactly the owner's set, fetched the way it
 * always was (`getOwnerWatchedTmdbIds`, a live scrape). Members are read from the WatchedFilm cache
 * instead -- one more live profile scrape per member per sync is the request pattern Letterboxd
 * blocks. A member with an empty cache has seen "nothing", so nothing is skipped: the list
 * downloads more, never less.
 */
export async function getListWatchedTmdbIds(
  list: { id: number; userId: number; user: User },
  settings: Settings
): Promise<Set<number>> {
  const watcherIds = await getListWatcherIds(list);
  let watched = await getOwnerWatchedTmdbIds(list.user, settings);
  for (const userId of watcherIds) {
    if (userId === list.userId) continue;
    if (watched.size === 0) break;
    const theirs = await getCachedWatchedTmdbIds(userId);
    watched = new Set([...watched].filter((tmdbId) => theirs.has(tmdbId)));
  }
  return watched;
}

/**
 * What `removeOnWatch` reads for a list (DESIGN.md §7, §12). A film is in the map when **everyone
 * on the list has seen it** -- at any time, by any source (diary, watched tick, Jellyfin) -- and at
 * least one of them has a dated diary entry for it. The value is the *latest* of those dates.
 *
 * `reconcileWatched` then requires that date to be on or after the day the list started tracking
 * the film, which with "latest" reads as: *somebody* logged a watch since the list tracked it.
 * Together: one fresh watch triggers the drop, and nobody is left who hasn't seen the film. A
 * member is treated as if the list were `unwatchedOnly` for them -- a film they had already seen
 * before joining releases, a film they haven't seen holds.
 *
 * With no members this is the owner's diary map unchanged (everyone = the owner, whose diary
 * entries are by definition films they've seen).
 */
export async function getListDiaryWatchedDates(list: { id: number; userId: number }): Promise<Map<number, Date>> {
  const watcherIds = await getListWatcherIds(list);
  if (watcherIds.length === 1) return getDiaryWatchedDates(watcherIds[0]);

  // Latest dated diary watch per film, across everyone.
  const latest = new Map<number, Date>();
  for (const userId of watcherIds) {
    for (const [tmdbId, watchedAt] of await getDiaryWatchedDates(userId)) {
      const current = latest.get(tmdbId);
      if (!current || watchedAt > current) latest.set(tmdbId, watchedAt);
    }
  }

  // ...kept only where every one of them has seen the film at all.
  for (const userId of watcherIds) {
    if (latest.size === 0) break;
    const seen = await getCachedWatchedTmdbIds(userId);
    for (const tmdbId of [...latest.keys()]) {
      if (!seen.has(tmdbId)) latest.delete(tmdbId);
    }
  }
  return latest;
}

/**
 * Refresh one user's cached watched-state (DESIGN.md §7): diary (dated) + aggregate watched-films
 * (presence only) + Jellyfin playback (presence only), upserted into WatchedFilm. A diary date
 * always wins over a presence-only record for the same film -- it's the only reliable "when," and
 * the only thing removeOnWatch is ever allowed to compare against (a watched-but-undiaried film
 * can raise unwatchedOnly's presence check, but never removeOnWatch's date check). A film logged
 * more than once in the diary (a rewatch) keeps its most recent date.
 *
 * The two Letterboxd-hitting fetches (diary, aggregate) are run one after another, not
 * concurrently. Confirmed live: firing both at once at this account's own profile pages
 * (`/diary/` and `/films/`) got both 403'd within ~350ms of each other, while either one run in
 * isolation (no concurrent request to the same account) succeeds reliably -- two simultaneous
 * requests to the same profile is a pattern a real browser session never produces, and it
 * apparently reads as bot traffic even though a single request doesn't. Jellyfin is a different
 * host entirely, so it still runs concurrently with the Letterboxd fetches -- no shared rate limit
 * to collide with.
 */
export async function refreshWatchedState(user: User, settings: Settings): Promise<void> {
  const jellyfinPromise = getJellyfinWatchedTmdbIdsForUser(user, settings);
  const diaryEntries = await getLetterboxdDiaryEntries(user, settings);
  const aggregateIds = await getLetterboxdWatchedTmdbIds(user, settings);
  const jellyfinIds = await jellyfinPromise;

  const byTmdbId = new Map<number, { watchedAt: Date | null; source: string }>();
  for (const tmdbId of aggregateIds) byTmdbId.set(tmdbId, { watchedAt: null, source: 'letterboxd_aggregate' });
  for (const tmdbId of jellyfinIds) byTmdbId.set(tmdbId, { watchedAt: null, source: 'jellyfin' });
  for (const entry of diaryEntries) {
    const tmdbId = parseInt(entry.tmdbId, 10);
    if (isNaN(tmdbId)) continue;
    const existing = byTmdbId.get(tmdbId);
    if (!existing || !existing.watchedAt || entry.watchedAt > existing.watchedAt) {
      byTmdbId.set(tmdbId, { watchedAt: entry.watchedAt, source: 'letterboxd_diary' });
    }
  }

  // Sequential: SQLite is single-writer (see scheduler's upsert loop for the same reasoning) --
  // a large watched history fanned out with Promise.all would contend for the write lock.
  for (const [tmdbId, { watchedAt, source }] of byTmdbId) {
    await prisma.watchedFilm.upsert({
      where: { userId_tmdbId: { userId: user.id, tmdbId } },
      update: { watchedAt, source },
      create: { userId: user.id, tmdbId, watchedAt, source },
    });
  }

  await prisma.user.update({ where: { id: user.id }, data: { lastWatchedRefreshAt: new Date() } });
  logger.info(`Refreshed watched state for user "${user.name}": ${byTmdbId.size} film(s) known watched.`);
}

/** Enabled users due for a watched-state refresh, per Settings.watchedRefreshIntervalMin. */
function isDue(user: User, intervalMin: number, now: Date): boolean {
  if (!user.lastWatchedRefreshAt) return true;
  const intervalMs = intervalMin * 60 * 1000;
  return now.getTime() - user.lastWatchedRefreshAt.getTime() >= intervalMs;
}

/** Refresh every enabled user whose watched-state is due, per the global interval. Decoupled from
 *  any list's own sync -- runs once per user regardless of how many lists they own. Never throws;
 *  one user's failure is logged and the rest still run. */
export async function refreshDueUsers(): Promise<void> {
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  if (!settings) {
    logger.warn('No Settings row; skipping watched-state refresh tick.');
    return;
  }
  const now = new Date();
  const users = (await prisma.user.findMany({ where: { enabled: true } })).filter((u) =>
    isDue(u, settings.watchedRefreshIntervalMin, now)
  );
  for (const user of users) {
    try {
      await refreshWatchedState(user, settings);
    } catch (e: any) {
      logger.error(`Watched-state refresh failed for user id=${user.id}: ${e?.message ?? e}`);
    }
  }
}

/** How often (minutes) to check which users are due -- independent of, and much more frequent
 *  than, Settings.watchedRefreshIntervalMin itself (the per-user interval this tick checks
 *  against), the same relationship SCHEDULER_TICK_MINUTES has to a list's own checkIntervalMin. */
export const WATCHED_STATE_TICK_MINUTES = 15;

/** Start the watched-state refresh scheduler. Returns the timer so callers can stop it. */
export function startWatchedStateScheduler(): NodeJS.Timeout {
  const tickMs = WATCHED_STATE_TICK_MINUTES * 60 * 1000;
  logger.info(
    `Starting watched-state scheduler (tick every ${WATCHED_STATE_TICK_MINUTES}m; ` +
      `per-user interval from Settings.watchedRefreshIntervalMin).`
  );
  refreshDueUsers().catch((e: any) => logger.error(`Watched-state scheduler tick failed: ${e?.message ?? e}`));
  return setInterval(() => {
    refreshDueUsers().catch((e: any) => logger.error(`Watched-state scheduler tick failed: ${e?.message ?? e}`));
  }, tickMs);
}
