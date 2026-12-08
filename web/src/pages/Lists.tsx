import { Fragment, FormEvent, useState } from 'react';
import { get, post, patch, del, ApiError, List, User, Me, SyncResult, RadarrOptions, JoinResult } from '../api';
import { useLoad } from '../useLoad';
import { useAuth } from '../auth';
import {
  ListSettingsFields,
  ListSettingsForm,
  EMPTY_LIST_SETTINGS,
  settingsPayload,
} from '../listFields';
import { LetterboxdPrompt } from '../LetterboxdPrompt';

/** Did this change turn on a toggle that needs a watched-history source? */
function enablesWatchedFeature(patch: Partial<ListSettingsForm>): boolean {
  return patch.unwatchedOnly === true || patch.removeOnWatch === true;
}

export default function Lists() {
  const { me } = useAuth();
  const lists = useLoad<List[]>(() => get('/lists'));
  const users = useLoad<User[]>(() => (me?.isAdmin ? get('/users') : Promise.resolve([])));
  const radarr = useLoad<RadarrOptions>(() => get('/radarr/options'));
  const [editing, setEditing] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Mirrors the backend rule: you can edit/sync a list if you own it, or if you're an admin.
  const canManage = (l: List) => !!me && (me.isAdmin || l.userId === me.user.id);

  async function syncNow(id: number) {
    setNotice(null);
    setError(null);
    try {
      const r = await post<SyncResult>(`/lists/${id}/sync`);
      setNotice(`Sync ${r.status}: found ${r.found}, added ${r.added}, skipped ${r.skipped}, failed ${r.failed}.`);
      lists.reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Sync failed.');
    }
  }

  const isMember = (l: List) => !!me && (l.members ?? []).some((m) => m.userId === me.user.id);
  // You can join someone else's list once its owner has opened it (an admin can join any list).
  const canJoin = (l: List) =>
    !!me && l.userId !== me.user.id && !isMember(l) && (l.shareable || me.isAdmin);

  /** Users an admin could still add to this list: everyone but its owner and current members. */
  const addable = (l: List) =>
    (users.data ?? []).filter((u) => u.id !== l.userId && !(l.members ?? []).some((m) => m.userId === u.id));

  // No `user` = join as yourself; an admin passes someone else to add them.
  async function join(l: List, user?: User) {
    setNotice(null);
    setError(null);
    try {
      const r = await post<JoinResult>(`/lists/${l.id}/members`, user ? { userId: user.id } : undefined);
      const who = user ? `${user.name} was added to` : 'You joined';
      const whose = user ? 'their' : 'your';
      const rescued =
        r.deletionsCancelled > 0
          ? ` ${r.deletionsCancelled} film${r.deletionsCancelled === 1 ? '' : 's'} came back out of the deletion queue.`
          : '';
      setNotice(`${who} "${l.label}". It now checks ${whose} watched history as well.${rescued}`);
      lists.reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not join the list.');
    }
  }

  async function removeMember(l: List, userId: number, name: string) {
    const self = me?.user.id === userId;
    const question = self
      ? `Leave "${l.label}"? Films it was holding only for you may be queued for deletion review.`
      : `Remove ${name} from "${l.label}"? Films it was holding only for them may be queued for deletion review.`;
    if (!confirm(question)) return;
    setNotice(null);
    setError(null);
    try {
      await del(`/lists/${l.id}/members/${userId}`);
      lists.reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not remove the member.');
    }
  }

  async function remove(id: number) {
    if (!confirm('Delete this list? Films it added stay in Radarr until reconciled.')) return;
    try {
      await del(`/lists/${id}`);
      lists.reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Delete failed.');
    }
  }

  return (
    <div>
      <h1>Lists</h1>
      {notice && <div className="panel" style={{ borderColor: 'var(--ok)' }}>{notice}</div>}
      {error && <div className="error">{error}</div>}

      {me && (
        <AddList me={me} users={users.data ?? []} radarrOptions={radarr.data ?? null} onAdded={lists.reload} />
      )}

      {lists.loading && <p className="muted">Loading…</p>}
      {lists.error && <div className="error">{lists.error}</div>}
      {lists.data && lists.data.length === 0 && <p className="muted">No lists yet.</p>}

      {lists.data && lists.data.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Label</th>
                <th>Type</th>
                <th>Owner / members</th>
                <th>Enabled</th>
                <th>Last synced</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {lists.data.map((l) => (
                <Fragment key={l.id}>
                  <tr>
                    <td>
                      {l.label}
                      <div className="muted" style={{ fontSize: 12 }}>
                        {l.url}
                      </div>
                    </td>
                    <td>{l.listType}</td>
                    <td>
                      {l.user?.name ?? l.userId}
                      {(l.members ?? []).map((m) => (
                        <div key={m.id} className="muted" style={{ fontSize: 12 }}>
                          + {m.user?.name ?? m.userId}
                          {canManage(l) && me?.user.id !== m.userId && (
                            <button
                              className="link"
                              style={{ marginLeft: 6, fontSize: 12 }}
                              title={`Remove ${m.user?.name ?? 'this member'} from the list`}
                              onClick={() => removeMember(l, m.userId, m.user?.name ?? 'this member')}
                            >
                              remove
                            </button>
                          )}
                        </div>
                      ))}
                      {me?.isAdmin && addable(l).length > 0 && (
                        <select
                          aria-label={`Add a member to ${l.label}`}
                          value=""
                          style={{ fontSize: 12, marginTop: 4, width: 'auto' }}
                          onChange={(e) => {
                            const u = addable(l).find((x) => x.id === Number(e.target.value));
                            if (u) join(l, u);
                          }}
                        >
                          <option value="">+ add member…</option>
                          {addable(l).map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td>{l.enabled ? 'yes' : 'no'}</td>
                    <td className="muted">{l.lastSyncedAt ? new Date(l.lastSyncedAt).toLocaleString() : 'never'}</td>
                    <td>
                      <div className="actions">
                        {canJoin(l) && (
                          <button className="secondary" onClick={() => join(l)}>
                            Join
                          </button>
                        )}
                        {isMember(l) && (
                          <button className="secondary" onClick={() => removeMember(l, me!.user.id, me!.user.name)}>
                            Leave
                          </button>
                        )}
                        {canManage(l) && (
                          <button className="secondary" onClick={() => syncNow(l.id)}>
                            Sync
                          </button>
                        )}
                        {canManage(l) && (
                          <button className="secondary" onClick={() => setEditing(editing === l.id ? null : l.id)}>
                            Edit
                          </button>
                        )}
                        {canManage(l) && (
                          <button className="danger" onClick={() => remove(l.id)}>
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {editing === l.id && (
                    <tr key={`${l.id}-edit`}>
                      <td colSpan={6}>
                        <EditList
                          list={l}
                          radarrOptions={radarr.data ?? null}
                          onSaved={() => {
                            setEditing(null);
                            lists.reload();
                          }}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function AddList({
  me,
  users,
  radarrOptions,
  onAdded,
}: {
  me: Me;
  users: User[];
  radarrOptions: RadarrOptions | null;
  onAdded: () => void;
}) {
  // Admins can create a list for anyone (owner dropdown); a non-admin can only create lists they
  // own, so the owner is fixed to themselves and the dropdown is hidden (matches the backend rule).
  const isAdmin = me.isAdmin;
  const [userId, setUserId] = useState(isAdmin ? '' : String(me.user.id));
  const [url, setUrl] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [form, setForm] = useState<ListSettingsForm>(EMPTY_LIST_SETTINGS);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Letterboxd usernames linked via the prompt this session, so we don't re-prompt after saving.
  const [linked, setLinked] = useState<Record<number, string>>({});
  const [promptUser, setPromptUser] = useState<User | null>(null);

  const owner = isAdmin ? users.find((u) => u.id === Number(userId)) ?? null : me.user;
  // Letterboxd is the only meaningful "already seen it" signal for these toggles (Jellyfin
  // playback only tells us what to delete after a watch), so prompt whenever it's missing.
  const ownerHasLetterboxd = (u: User | null) => !!(u && (u.letterboxdUsername || linked[u.id]));

  const set = (patch: Partial<ListSettingsForm>) => {
    setForm((f) => ({ ...f, ...patch }));
    if (enablesWatchedFeature(patch) && owner && !ownerHasLetterboxd(owner)) setPromptUser(owner);
  };

  function onOwnerChange(id: string) {
    setUserId(id);
    const u = users.find((x) => x.id === Number(id)) ?? null;
    if ((form.unwatchedOnly || form.removeOnWatch) && u && !ownerHasLetterboxd(u)) setPromptUser(u);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      // Only send overrides that were actually touched; a blank label lets the backend
      // auto-generate one (createSchema rejects an empty label).
      const { label, ...overrides } = settingsPayload(form);
      const body: Record<string, unknown> = { userId: Number(userId), url, ...overrides };
      if (label.trim()) body.label = label;
      await post('/lists', body);
      setUrl('');
      setForm(EMPTY_LIST_SETTINGS);
      setAdvanced(false);
      onAdded();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add list.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel" onSubmit={submit}>
      <h2>Add a list</h2>
      {error && <div className="error">{error}</div>}
      <div className="row">
        <label>
          <span>Owner</span>
          {isAdmin ? (
            <select value={userId} onChange={(e) => onOwnerChange(e.target.value)} required>
              <option value="" disabled>
                Select user…
              </option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          ) : (
            <input value={me.user.name} disabled title="You can only add lists you own." />
          )}
        </label>
        <label style={{ flex: 3 }}>
          <span>Letterboxd URL</span>
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://letterboxd.com/user/watchlist/" required />
        </label>
        <button type="submit" disabled={busy || !userId || !url} style={{ flex: 'none' }}>
          Add
        </button>
      </div>

      <button
        type="button"
        className="link"
        onClick={() => setAdvanced((a) => !a)}
        style={{ marginTop: 4 }}
      >
        {advanced ? '▾ Advanced settings' : '▸ Advanced settings'}
      </button>

      {advanced && (
        <div style={{ marginTop: 12 }}>
          {radarrOptions && !radarrOptions.configured && (
            <p className="muted" style={{ fontSize: 12 }}>
              Radarr isn’t connected, so profile/folder/tags are free-text. Connect it in Settings for
              dropdowns.
            </p>
          )}
          <ListSettingsFields form={form} set={set} radarrOptions={radarrOptions} />
        </div>
      )}

      {promptUser && (
        <LetterboxdPrompt
          user={promptUser}
          onSaved={(username) => {
            setLinked((m) => ({ ...m, [promptUser!.id]: username }));
            setPromptUser(null);
          }}
          onClose={() => setPromptUser(null)}
        />
      )}
    </form>
  );
}

function EditList({
  list,
  radarrOptions,
  onSaved,
}: {
  list: List;
  radarrOptions: RadarrOptions | null;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<ListSettingsForm>(list);
  const [owner, setOwner] = useState<User | null>(list.user ?? null);
  const [prompt, setPrompt] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const ownerHasLetterboxd = !!(owner && owner.letterboxdUsername);

  const set = (patch: Partial<ListSettingsForm>) => {
    setForm((f) => ({ ...f, ...patch }));
    if (enablesWatchedFeature(patch) && owner && !ownerHasLetterboxd) setPrompt(true);
  };

  async function save() {
    setError(null);
    setBusy(true);
    try {
      // A blank label would fail server validation (label must be non-empty); omit it so saving
      // just keeps the existing label rather than surfacing a raw validation error.
      const { label, ...rest } = settingsPayload(form);
      const body: Record<string, unknown> = { ...rest };
      if (label.trim()) body.label = label;
      await patch(`/lists/${list.id}`, body);
      onSaved();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Save failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel" style={{ background: 'var(--panel-2)' }}>
      {error && <div className="error">{error}</div>}
      {radarrOptions && !radarrOptions.configured && (
        <p className="muted" style={{ fontSize: 12 }}>
          Radarr isn’t connected, so profile/folder/tags are free-text. Connect it in Settings for
          dropdowns.
        </p>
      )}
      <ListSettingsFields form={form} set={set} radarrOptions={radarrOptions} />
      <button onClick={save} disabled={busy} style={{ marginTop: 12 }}>
        {busy ? 'Saving…' : 'Save'}
      </button>

      {prompt && owner && (
        <LetterboxdPrompt
          user={owner}
          onSaved={(username) => {
            setOwner({ ...owner!, letterboxdUsername: username });
            setPrompt(false);
          }}
          onClose={() => setPrompt(false)}
        />
      )}
    </div>
  );
}
