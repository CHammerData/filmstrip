import prisma from '../db/client';
import { resolveListConfig, ListWithUser, LIST_SYNC_INCLUDE } from '../db/config';
import { fetchMoviesFromUrl, LetterboxdMovie } from '../scraper';
import { createRadarrClient, upsertMovies } from '../api/radarr';
import { createFilmCache } from '../films/cache';
import { reconcileList, reconcileWatched, applyPermanenceClaims } from '../reconcile';
import { getListWatchedTmdbIds, getListDiaryWatchedDates, refreshWatchedState } from '../watched';
import { syncCollection } from '../collections';
import { transitionMovie, logMovieEvent } from '../movieState';
import logger from '../util/logger';

export interface SyncResult {
  listId: number;
  status: 'success' | 'partial' | 'failed';
  found: number;
  added: number;
  skipped: number;
  failed: number;
  error?: string;
  dryRun: boolean;
}

/**
 * Sync a single list end-to-end: scrape -> dedup against ListMovie -> ensure each attempted
 * movie has a Movie/ListMovie row at state 'wanted' -> upsert to Radarr -> transition each to its
 * outcome -> record a SyncRun. Never throws; failures are captured on the returned result and the
 * SyncRun row.
 */
export async function syncList(list: ListWithUser): Promise<SyncResult> {
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  if (!settings) {
    throw new Error('Settings row (id=1) is missing. Seed Settings before syncing.');
  }

  const run = await prisma.syncRun.create({
    data: { listId: list.id, status: 'running', dryRun: settings.dryRun },
  });

  try {
    const config = resolveListConfig(list, settings);
    logger.info(`Syncing list "${config.label}" (${config.url})${config.dryRun ? ' [DRY RUN]' : ''}`);

    const scraped = await fetchMoviesFromUrl(config.url, config.take, config.strategy, {
      flaresolverrUrl: settings.flaresolverrUrl,
      filmCache: createFilmCache(),
    });

    // Watched-state (DESIGN.md §7) is only fetched if a toggle actually needs it. unwatchedOnly
    // still reads the live-scrape/Jellyfin union (presence only, no dates); removeOnWatch reads
    // the diary-date cache instead (it needs a real date to tell "just watched" from "watched
    // years ago" — DESIGN.md §7). A failure here degrades to "nothing watched" rather than
    // failing the sync; it's supplementary to the core Radarr push. Both are list-wide: a film
    // counts as watched only when the owner and every member has watched it (DESIGN.md §12).
    let watchedTmdbIds = new Set<number>();
    if (config.unwatchedOnly) {
      try {
        watchedTmdbIds = await getListWatchedTmdbIds(list, settings);
      } catch (e: any) {
        logger.error(`Failed to resolve watched state for list id=${list.id}: ${e?.message ?? e}`);
      }
    }
    let diaryWatchedDates = new Map<number, Date>();
    if (config.removeOnWatch) {
      try {
        diaryWatchedDates = await getListDiaryWatchedDates(list);
      } catch (e: any) {
        logger.error(`Failed to resolve diary watch dates for list id=${list.id}: ${e?.message ?? e}`);
      }
    }

    // unwatchedOnly filters what we attempt to add; it does NOT affect currentTmdbIds below,
    // since whether a film is still actually on the Letterboxd list is a separate question
    // from whether this list wants to (re-)add it right now.
    const movies = config.unwatchedOnly
      ? scraped.filter((m: LetterboxdMovie) => !m.tmdbId || !watchedTmdbIds.has(parseInt(m.tmdbId)))
      : scraped;
    const unwatchedExcluded = scraped.length - movies.length;

    // Dedup: skip movies already resolved for this list (by tmdbId) -- added/pre_existing/
    // deletion_queued/deleted/kept. A movie still 'wanted' (a previous add attempt failed) is
    // retried every sync until it resolves. Movies without a tmdbId can't be identified across
    // runs, so they're always retried — cheap, since upsertMovies short-circuits them without
    // calling Radarr.
    const seen = await prisma.listMovie.findMany({
      where: { listId: list.id },
      select: { movie: { select: { tmdbId: true, state: true } } },
    });
    const resolvedTmdbIds = new Set(
      seen.filter((s) => s.movie.state !== 'wanted').map((s) => s.movie.tmdbId)
    );
    const newMovies = movies.filter(
      (m: LetterboxdMovie) => !m.tmdbId || !resolvedTmdbIds.has(parseInt(m.tmdbId))
    );
    const alreadySynced = movies.length - newMovies.length;

    // Ensure every movie about to be attempted has a Movie/ListMovie row at state 'wanted' before
    // touching Radarr — this is what makes a failed add finally visible (previously a 'failed'
    // outcome was never persisted at all, silently retried forever with zero trace) and it's what
    // lets the dedup above naturally retry a still-'wanted' movie next sync. Skipped in dry-run so
    // nothing is persisted. Sequential: SQLite is single-writer, so a Promise.all fan-out here made
    // a large list (e.g. a ~79-film watchlist -> ~158 concurrent writes) contend for the write lock
    // until Prisma gave up with "Socket timeout".
    if (!config.dryRun) {
      for (const m of newMovies) {
        if (!m.tmdbId) continue;
        const tmdbId = parseInt(m.tmdbId);
        await prisma.$transaction(async (tx) => {
          const movie = await tx.movie.upsert({
            where: { tmdbId },
            update: {},
            create: { tmdbId, title: m.name, year: m.publishedYear ?? null },
          });
          const existingListMovie = await tx.listMovie.findUnique({
            where: { listId_movieId: { listId: list.id, movieId: movie.id } },
          });
          if (!existingListMovie) {
            await logMovieEvent(tx, movie.id, { type: 'seen_on_list', listId: list.id });
          }
          await tx.listMovie.upsert({
            where: { listId_movieId: { listId: list.id, movieId: movie.id } },
            update: { presentOnList: true, lastSeenAt: new Date() },
            create: { listId: list.id, movieId: movie.id, status: 'pending' },
          });
        });
      }
    }

    const client = createRadarrClient({ url: config.radarrUrl, apiKey: config.radarrApiKey });
    const summary = await upsertMovies(client, newMovies, {
      qualityProfile: config.qualityProfile,
      rootFolderId: config.rootFolderId,
      minimumAvailability: config.minimumAvailability,
      monitored: config.monitored,
      tags: config.tags,
      dryRun: config.dryRun,
    });

    if (!config.dryRun) {
      // Transition each attempted movie to its outcome. Movies without a tmdbId were never given
      // a row above and have no stable identity, so they're skipped here too. Only transition the
      // overall Movie state (vs. just this list's ListMovie.status) when it's still 'wanted' --
      // if another list already resolved this same movie first, its state is left alone here,
      // matching how ListMovie is a per-list fact but Movie.state is shared across lists.
      for (const r of summary.results) {
        if (!r.movie.tmdbId) continue;
        const tmdbId = parseInt(r.movie.tmdbId);
        const movie = await prisma.movie.findUnique({ where: { tmdbId } });
        if (!movie) continue;
        await prisma.$transaction(async (tx) => {
          await tx.listMovie.update({
            where: { listId_movieId: { listId: list.id, movieId: movie.id } },
            data: { status: r.status, lastSeenAt: new Date() },
          });
          if (r.status === 'added') {
            if (r.radarrMovieId) {
              await tx.movie.update({ where: { id: movie.id }, data: { radarrMovieId: r.radarrMovieId } });
            }
            if (movie.state === 'wanted') {
              await transitionMovie(tx, movie.id, 'added', { type: 'added_to_radarr' });
            }
          } else if (r.status === 'skipped') {
            if (movie.state === 'wanted') {
              await transitionMovie(tx, movie.id, 'pre_existing', { type: 'already_in_radarr' });
            }
          } else if (r.status === 'failed') {
            await logMovieEvent(tx, movie.id, { type: 'radarr_add_failed', detail: r.reason });
          }
        });
      }

      // Reconcile: anything that fell off this list since the last sync runs through the
      // keeper-rule (DESIGN.md §5). Based on the raw scrape, not the unwatchedOnly-filtered
      // set — leaving the list and being filtered out by unwatchedOnly are different things.
      // Never blocks the sync result on failure.
      const currentTmdbIds = new Set(
        scraped.filter((m: LetterboxdMovie) => m.tmdbId).map((m: LetterboxdMovie) => parseInt(m.tmdbId!))
      );
      try {
        await reconcileList(list, currentTmdbIds);
      } catch (e: any) {
        logger.error(`Reconcile failed for list id=${list.id}: ${e?.message ?? e}`);
      }

      // removeOnWatch: queue review for anything still on this list that the owner and every
      // member has now watched
      // (diary-date-driven — see reconcileWatched).
      if (config.removeOnWatch) {
        try {
          await reconcileWatched(list, diaryWatchedDates);
        } catch (e: any) {
          logger.error(`Reconcile (watched) failed for list id=${list.id}: ${e?.message ?? e}`);
        }
      }

      // permanence: a live, continuous guarantee (DESIGN.md §4/§6) -- pin anything this list
      // currently claims that's added/deletion_queued, every sync, not just at list-deletion time.
      // Runs after reconcileList/reconcileWatched so it sees this tick's fully-settled claims.
      if (list.permanence) {
        try {
          await applyPermanenceClaims(list);
        } catch (e: any) {
          logger.error(`Permanence pinning failed for list id=${list.id}: ${e?.message ?? e}`);
        }
      }

      // makeCollection: mirror this list's current films into a Jellyfin collection.
      if (config.makeCollection) {
        try {
          await syncCollection(list, config.collectionName);
        } catch (e: any) {
          logger.error(`Collection sync failed for list id=${list.id}: ${e?.message ?? e}`);
        }
      }
    }

    const status: SyncResult['status'] = summary.failed > 0 ? 'partial' : 'success';
    const skipped = summary.skipped + alreadySynced + unwatchedExcluded;

    await prisma.syncRun.update({
      where: { id: run.id },
      data: {
        status,
        finishedAt: new Date(),
        moviesFound: scraped.length,
        moviesAdded: summary.added,
        moviesSkipped: skipped,
        moviesFailed: summary.failed,
      },
    });
    await prisma.list.update({ where: { id: list.id }, data: { lastSyncedAt: new Date() } });

    logger.info(
      `List "${config.label}" ${status}: found=${scraped.length} added=${summary.added} ` +
        `skipped=${skipped} failed=${summary.failed}`
    );

    return {
      listId: list.id,
      status,
      found: scraped.length,
      added: summary.added,
      skipped,
      failed: summary.failed,
      dryRun: config.dryRun,
    };
  } catch (e: any) {
    const message = e?.message ?? 'unknown error';
    logger.error(`Sync failed for list id=${list.id}: ${message}`);
    await prisma.syncRun.update({
      where: { id: run.id },
      data: { status: 'failed', finishedAt: new Date(), error: message },
    });
    // Advance lastSyncedAt so a broken list isn't retried every tick.
    await prisma.list.update({ where: { id: list.id }, data: { lastSyncedAt: new Date() } });
    return {
      listId: list.id,
      status: 'failed',
      found: 0,
      added: 0,
      skipped: 0,
      failed: 0,
      error: message,
      dryRun: settings.dryRun,
    };
  }
}

/** Load an enabled list (with enabled owner) by id, or null. */
async function loadSyncableList(listId: number): Promise<ListWithUser | null> {
  const list = await prisma.list.findUnique({ where: { id: listId }, include: LIST_SYNC_INCLUDE });
  if (!list || !list.enabled || !list.user.enabled) return null;
  return list;
}

/** Sync one list by id (used by the "sync now" CLI/API). */
export async function syncListById(listId: number): Promise<SyncResult> {
  const list = await loadSyncableList(listId);
  if (!list) {
    throw new Error(`List id=${listId} not found, disabled, or owner disabled.`);
  }
  return syncList(list);
}

/** All enabled lists owned by enabled users. */
async function loadEnabledLists(): Promise<ListWithUser[]> {
  return prisma.list.findMany({
    where: { enabled: true, user: { enabled: true } },
    include: LIST_SYNC_INCLUDE,
  });
}

/** Is a list due for sync, given its effective interval and last run time? */
function isDue(list: ListWithUser, defaultIntervalMin: number, now: Date): boolean {
  if (!list.lastSyncedAt) return true;
  const intervalMs = (list.checkIntervalMin ?? defaultIntervalMin) * 60 * 1000;
  return now.getTime() - list.lastSyncedAt.getTime() >= intervalMs;
}

/** Sync every enabled list immediately, regardless of schedule. */
export async function syncAll(): Promise<SyncResult[]> {
  const lists = await loadEnabledLists();
  const results: SyncResult[] = [];
  for (const list of lists) {
    results.push(await syncList(list));
  }
  return results;
}

/** Sync only the enabled lists whose interval has elapsed. */
export async function syncDue(): Promise<SyncResult[]> {
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  if (!settings) {
    logger.warn('No Settings row; skipping scheduler tick.');
    return [];
  }
  const now = new Date();
  const lists = (await loadEnabledLists()).filter((l) =>
    isDue(l, settings.defaultCheckIntervalMin, now)
  );
  const results: SyncResult[] = [];
  for (const list of lists) {
    results.push(await syncList(list));
  }
  return results;
}

export interface ForceReconcileWatchedResult {
  userId: number;
  /** Total WatchedFilm rows now cached for this user, across all sources (diary/aggregate/Jellyfin). */
  filmsKnownWatched: number;
  /** ids of the enabled removeOnWatch lists this run actually reconciled. */
  listsReconciled: number[];
}

/**
 * Force one user's watched-state cache to refresh right now -- bypassing
 * Settings.watchedRefreshIntervalMin's due-check (see `isDue` in src/watched/index.ts) -- then
 * immediately reconcile every enabled removeOnWatch list they own *or are a member of* against the
 * now-current diary dates (each list's own combined view -- a member's fresh watch can be the one
 * that completes "everyone has seen it", DESIGN.md §12). This is the "check watched now" action a human triggers (e.g. the Users page), so they
 * don't have to wait for the next scheduled refresh tick *and* that list's own next sync to
 * notice a watch. A refresh failure throws (the admin needs to see it); one list's reconcile
 * failing is logged and the rest still run, same as `syncList`'s own removeOnWatch step.
 */
export async function forceReconcileWatched(userId: number): Promise<ForceReconcileWatchedResult> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new Error(`User id=${userId} not found.`);
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  if (!settings) throw new Error('Settings row (id=1) is missing. Seed Settings before refreshing.');

  await refreshWatchedState(user, settings);

  const lists = await prisma.list.findMany({
    where: {
      enabled: true,
      removeOnWatch: true,
      OR: [{ userId }, { members: { some: { userId } } }],
    },
    include: { user: true },
  });

  const listsReconciled: number[] = [];
  for (const list of lists) {
    try {
      await reconcileWatched(list, await getListDiaryWatchedDates(list));
      listsReconciled.push(list.id);
    } catch (e: any) {
      logger.error(`Force-reconcile-watched: failed for list id=${list.id}: ${e?.message ?? e}`);
    }
  }

  const filmsKnownWatched = await prisma.watchedFilm.count({ where: { userId } });
  return { userId, filmsKnownWatched, listsReconciled };
}

/** Default scheduler tick: how often we check for due lists (minutes). */
export const SCHEDULER_TICK_MINUTES = 1;

/**
 * Start the DB-driven scheduler: a periodic tick that syncs any list whose
 * per-list interval has elapsed. Returns the timer so callers can stop it.
 */
export function startScheduler(): NodeJS.Timeout {
  const tickMs = SCHEDULER_TICK_MINUTES * 60 * 1000;
  logger.info(`Starting scheduler (tick every ${SCHEDULER_TICK_MINUTES}m; per-list intervals honored).`);

  // Fire once on boot, then on the tick.
  syncDue().catch((e) => logger.error(`Scheduler tick failed: ${e?.message ?? e}`));
  return setInterval(() => {
    syncDue().catch((e) => logger.error(`Scheduler tick failed: ${e?.message ?? e}`));
  }, tickMs);
}
