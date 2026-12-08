import { List, Settings, User, Movie } from '@prisma/client';

const mockPrisma = {
  settings: { findUnique: jest.fn() },
  listMovie: { findMany: jest.fn() },
  movie: { update: jest.fn() },
  list: { update: jest.fn() },
};

jest.mock('../db/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../api/jellyfin', () => ({
  __esModule: true,
  createJellyfinClient: jest.fn(() => ({})),
  getAllMovieProviderIds: jest.fn(),
  findCollectionByName: jest.fn(),
  getCollectionById: jest.fn(),
  createCollection: jest.fn(),
  renameCollection: jest.fn(),
  getCollectionItemIds: jest.fn(),
  addToCollection: jest.fn(),
  removeFromCollection: jest.fn(),
}));
jest.mock('../util/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import { syncCollection } from './index';
import {
  getAllMovieProviderIds,
  findCollectionByName,
  getCollectionById,
  createCollection,
  renameCollection,
  getCollectionItemIds,
  addToCollection,
  removeFromCollection,
} from '../api/jellyfin';
import { ListWithUser } from '../db/config';

const now = new Date('2026-01-01T00:00:00Z');

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    id: 1,
    radarrUrl: 'http://radarr:7878',
    radarrApiKey: 'key',
    jellyfinUrl: 'http://jellyfin:8096',
    jellyfinApiKey: 'jf-key',
    flaresolverrUrl: null,
    defaultQualityProfile: 'HD-1080p',
    defaultRootFolderId: null,
    defaultMinimumAvailability: 'released',
    defaultCheckIntervalMin: 60,
    dryRun: false,
    watchedRefreshIntervalMin: 1440,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeList(overrides: Partial<List> = {}): ListWithUser {
  const user: User = {
    id: 1,
    name: 'Chris',
    tag: 'chris',
    enabled: true,
    letterboxdUsername: null,
    jellyfinUserId: null,
    lastWatchedRefreshAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const list: List = {
    id: 10,
    userId: 1,
    url: 'https://letterboxd.com/chris/watchlist/',
    listType: 'watchlist',
    label: "Chris's watchlist",
    enabled: true,
    qualityProfile: null,
    rootFolderId: null,
    minimumAvailability: null,
    monitored: true,
    extraTags: null,
    takeAmount: null,
    takeStrategy: null,
    checkIntervalMin: null,
    permanence: false,
    unwatchedOnly: false,
    removeOnWatch: false,
    makeCollection: true,
    collectionNameOverride: null,
    shareable: false,
    jellyfinCollectionId: null,
    lastSyncedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  return { ...list, user };
}

function makeMovie(overrides: Partial<Movie> = {}): Movie {
  return {
    id: 1,
    tmdbId: 100,
    imdbId: null,
    title: 'A Movie',
    year: 2020,
    state: 'added',
    radarrMovieId: 500,
    jellyfinItemId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('syncCollection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.settings.findUnique.mockResolvedValue(makeSettings());
    mockPrisma.movie.update.mockResolvedValue({});
    mockPrisma.list.update.mockResolvedValue({});
    (getAllMovieProviderIds as jest.Mock).mockResolvedValue([{ id: 'jf-1', tmdbId: 100 }]);
  });

  it('warns and skips when Jellyfin is not configured', async () => {
    mockPrisma.settings.findUnique.mockResolvedValue(makeSettings({ jellyfinUrl: null }));
    mockPrisma.listMovie.findMany.mockResolvedValue([{ movie: makeMovie() }]);

    await syncCollection(makeList(), "Chris's watchlist");

    expect(getCollectionById).not.toHaveBeenCalled();
    expect(findCollectionByName).not.toHaveBeenCalled();
  });

  it('creates a new collection when none exists and persists its id', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([{ movie: makeMovie() }]);
    (findCollectionByName as jest.Mock).mockResolvedValue(null);
    (createCollection as jest.Mock).mockResolvedValue({ id: 'col-1' });

    await syncCollection(makeList(), "Chris's watchlist");

    expect(createCollection).toHaveBeenCalledWith(expect.anything(), "Chris's watchlist", ['jf-1']);
    expect(mockPrisma.list.update).toHaveBeenCalledWith({
      where: { id: 10 },
      data: { jellyfinCollectionId: 'col-1' },
    });
    expect(mockPrisma.movie.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { jellyfinItemId: 'jf-1' },
    });
  });

  it('does not create an empty collection', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([]);
    (findCollectionByName as jest.Mock).mockResolvedValue(null);

    await syncCollection(makeList(), "Chris's watchlist");

    expect(createCollection).not.toHaveBeenCalled();
  });

  it('looks up by the stored jellyfinCollectionId instead of searching by name', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([
      { movie: makeMovie({ id: 1, tmdbId: 100, jellyfinItemId: 'jf-1' }) },
    ]);
    (getCollectionById as jest.Mock).mockResolvedValue({ id: 'col-1', name: "Chris's watchlist" });
    (getCollectionItemIds as jest.Mock).mockResolvedValue(['jf-1']);

    await syncCollection(makeList({ jellyfinCollectionId: 'col-1' }), "Chris's watchlist");

    expect(getCollectionById).toHaveBeenCalledWith(expect.anything(), 'col-1');
    expect(findCollectionByName).not.toHaveBeenCalled();
    expect(mockPrisma.list.update).not.toHaveBeenCalled(); // id unchanged -- nothing to persist
    expect(renameCollection).not.toHaveBeenCalled(); // name unchanged -- nothing to rename
  });

  it('renames the existing collection in place when the list label/override changed, instead of creating a duplicate', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([
      { movie: makeMovie({ id: 1, tmdbId: 100, jellyfinItemId: 'jf-1' }) },
    ]);
    (getCollectionById as jest.Mock).mockResolvedValue({ id: 'col-1', name: 'Old Name' });
    (getCollectionItemIds as jest.Mock).mockResolvedValue(['jf-1']);

    await syncCollection(makeList({ jellyfinCollectionId: 'col-1' }), 'New Name');

    expect(renameCollection).toHaveBeenCalledWith(expect.anything(), 'col-1', 'New Name');
    expect(createCollection).not.toHaveBeenCalled();
    expect(findCollectionByName).not.toHaveBeenCalled();
  });

  it('falls back to a name search and adopts the match when the stored id no longer resolves', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([
      { movie: makeMovie({ id: 1, tmdbId: 100, jellyfinItemId: 'jf-1' }) },
    ]);
    (getCollectionById as jest.Mock).mockResolvedValue(null); // e.g. deleted directly in Jellyfin
    (findCollectionByName as jest.Mock).mockResolvedValue({ id: 'col-new', name: "Chris's watchlist" });
    (getCollectionItemIds as jest.Mock).mockResolvedValue(['jf-1']);

    await syncCollection(makeList({ jellyfinCollectionId: 'col-stale' }), "Chris's watchlist");

    expect(createCollection).not.toHaveBeenCalled();
    expect(mockPrisma.list.update).toHaveBeenCalledWith({
      where: { id: 10 },
      data: { jellyfinCollectionId: 'col-new' },
    });
  });

  it('diffs membership against an existing collection', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([
      { movie: makeMovie({ id: 1, tmdbId: 100, jellyfinItemId: 'jf-1' }) },
    ]);
    (findCollectionByName as jest.Mock).mockResolvedValue({ id: 'col-1', name: "Chris's watchlist" });
    (getCollectionItemIds as jest.Mock).mockResolvedValue(['jf-1', 'jf-stale']);

    await syncCollection(makeList(), "Chris's watchlist");

    // jf-1 already a member (no add); jf-stale no longer belongs (remove).
    expect(addToCollection).toHaveBeenCalledWith(expect.anything(), 'col-1', []);
    expect(removeFromCollection).toHaveBeenCalledWith(expect.anything(), 'col-1', ['jf-stale']);
  });

  it('keeps a cached jellyfinItemId that is still live, without rewriting it', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([
      { movie: makeMovie({ jellyfinItemId: 'jf-cached' }) },
    ]);
    // Two Jellyfin items for the same film (multiple versions): the cached one stays put.
    (getAllMovieProviderIds as jest.Mock).mockResolvedValue([
      { id: 'jf-cached', tmdbId: 100 },
      { id: 'jf-other-version', tmdbId: 100 },
    ]);
    (findCollectionByName as jest.Mock).mockResolvedValue({ id: 'col-1', name: "Chris's watchlist" });
    (getCollectionItemIds as jest.Mock).mockResolvedValue(['jf-cached']);

    await syncCollection(makeList(), "Chris's watchlist");

    expect(mockPrisma.movie.update).not.toHaveBeenCalled();
    // Membership already matches -- no-op, no add/remove calls.
    expect(addToCollection).not.toHaveBeenCalled();
    expect(removeFromCollection).not.toHaveBeenCalled();
  });

  it('replaces a cached jellyfinItemId that no longer exists (file re-downloaded under a new path)', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([
      { movie: makeMovie({ id: 1, tmdbId: 100, jellyfinItemId: 'jf-dead' }) },
      { movie: makeMovie({ id: 2, tmdbId: 200, jellyfinItemId: null }) },
    ]);
    (getAllMovieProviderIds as jest.Mock).mockResolvedValue([
      { id: 'jf-reborn', tmdbId: 100 },
      { id: 'jf-2', tmdbId: 200 },
    ]);
    (findCollectionByName as jest.Mock).mockResolvedValue({ id: 'col-1', name: "Chris's watchlist" });
    (getCollectionItemIds as jest.Mock).mockResolvedValue([]);

    await syncCollection(makeList(), "Chris's watchlist");

    // The dead id is never sent -- Jellyfin 400s the whole add request over one unknown id,
    // which used to take the other film's add down with it.
    expect(addToCollection).toHaveBeenCalledWith(expect.anything(), 'col-1', ['jf-reborn', 'jf-2']);
    expect(mockPrisma.movie.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { jellyfinItemId: 'jf-reborn' } });
  });

  it('clears a cached jellyfinItemId when the film is gone from Jellyfin', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([
      { movie: makeMovie({ id: 1, tmdbId: 100, jellyfinItemId: 'jf-dead' }) },
    ]);
    (getAllMovieProviderIds as jest.Mock).mockResolvedValue([{ id: 'jf-unrelated', tmdbId: 999 }]);
    (findCollectionByName as jest.Mock).mockResolvedValue({ id: 'col-1', name: "Chris's watchlist" });
    (getCollectionItemIds as jest.Mock).mockResolvedValue([]);

    await syncCollection(makeList(), "Chris's watchlist");

    expect(mockPrisma.movie.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { jellyfinItemId: null } });
    expect(addToCollection).not.toHaveBeenCalled();
  });

  it('touches nothing when the Jellyfin library listing fails', async () => {
    mockPrisma.listMovie.findMany.mockResolvedValue([
      { movie: makeMovie({ jellyfinItemId: 'jf-cached' }) },
    ]);
    (getAllMovieProviderIds as jest.Mock).mockRejectedValue(new Error('network error'));

    await expect(syncCollection(makeList(), "Chris's watchlist")).rejects.toThrow('network error');

    // A failed listing must not read as "every film is gone".
    expect(mockPrisma.movie.update).not.toHaveBeenCalled();
    expect(addToCollection).not.toHaveBeenCalled();
    expect(removeFromCollection).not.toHaveBeenCalled();
  });
});
