import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { formatDate } from './Search.jsx';

const TYPES = [
  ['STANDARD', 'Update'],
  ['EVENT', 'Event'],
  ['OFFER', 'Offer'],
];
const BUTTONS = [
  ['NONE', 'No button'],
  ['LEARN_MORE', 'Learn more'],
  ['BOOK', 'Book'],
  ['ORDER', 'Order online'],
  ['SHOP', 'Shop'],
  ['SIGN_UP', 'Sign up'],
  ['CALL', 'Call'],
];
const EMPTY = {
  type: 'STANDARD',
  summary: '',
  event_title: '',
  start_date: '',
  end_date: '',
  start_time: '',
  end_time: '',
  coupon_code: '',
  redeem_url: '',
  terms: '',
  action_type: 'NONE',
  action_url: '',
  photo_url: '',
};
const TYPE_LABEL = Object.fromEntries(TYPES);

// Updates, events and offers shown on a location's Google profile. Posts can be edited or removed here.
export default function Updates({ plugin }) {
  const accounts = plugin.connections;
  const [connectionId, setConnectionId] = useState(accounts[0]?.id || '');
  const [posts, setPosts] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [editingId, setEditingId] = useState(null); // id of the post being edited, or null for a new post
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reconnect, setReconnect] = useState(false);

  const editing = editingId !== null;
  const isEvent = form.type !== 'STANDARD';
  const isOffer = form.type === 'OFFER';
  const needsLink = form.action_type !== 'NONE' && form.action_type !== 'CALL';

  function fail(err) {
    setError(err.message);
    setReconnect(Boolean(err.data?.needs_reconnect));
  }

  async function load(id) {
    if (!id) return;
    try {
      const data = await api(`/plugins/${plugin.id}/connections/${id}/updates`);
      setPosts(data.posts);
    } catch (err) {
      setPosts([]);
      fail(err);
    }
  }

  useEffect(() => {
    // Switching location leaves edit mode, so a post is never saved to the wrong location.
    setEditingId(null);
    setForm(EMPTY);
    setError('');
    setNotice('');
    load(connectionId);
  }, [connectionId]);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  function startEdit(post) {
    setEditingId(post.id);
    setForm({
      type: post.type,
      summary: post.summary,
      event_title: post.event?.title || '',
      start_date: post.event?.start_date || '',
      end_date: post.event?.end_date || '',
      start_time: post.event?.start_time || '',
      end_time: post.event?.end_time || '',
      coupon_code: post.offer?.coupon_code || '',
      redeem_url: post.offer?.redeem_url || '',
      terms: post.offer?.terms || '',
      action_type: post.action?.type || 'NONE',
      action_url: post.action?.url || '',
      photo_url: post.photo_url || '',
    });
    setError('');
    setNotice('');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function cancelEdit() {
    setEditingId(null);
    setForm(EMPTY);
  }

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    setReconnect(false);
    const base = `/plugins/${plugin.id}/connections/${connectionId}/updates`;
    try {
      if (editing) {
        await api(`${base}/${editingId}`, { method: 'PATCH', body: form });
        setNotice(`${TYPE_LABEL[form.type]} updated on ${plugin.name}.`);
        setEditingId(null);
      } else {
        await api(base, { method: 'POST', body: form });
        setNotice(`${TYPE_LABEL[form.type]} posted to ${plugin.name}.`);
      }
      setForm(EMPTY);
      await load(connectionId);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function remove(post) {
    if (!window.confirm('Delete this post from Google? It disappears from the profile.')) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api(`/plugins/${plugin.id}/connections/${connectionId}/updates/${post.id}`, { method: 'DELETE' });
      if (editingId === post.id) cancelEdit();
      await load(connectionId);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  if (accounts.length === 0) {
    return <p className="muted">Connect {plugin.name} on the Setup tab to post updates.</p>;
  }

  return (
    <section className="updates">
      {notice && <div className="success">{notice}</div>}
      {error && (
        <div className="error">
          {error}
          {reconnect && <div className="hint">Use the Setup tab to connect {plugin.name} again.</div>}
        </div>
      )}

      <form className="publish-form" onSubmit={submit}>
        <div className="posts-head">
          <h3 className="section-label-lg">{editing ? 'Edit post' : 'New post'}</h3>
          {accounts.length > 1 && (
            <select value={connectionId} onChange={(e) => setConnectionId(e.target.value)} aria-label="Location">
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="segmented" role="group" aria-label="Post type">
          {TYPES.map(([key, label]) => (
            <button
              type="button"
              key={key}
              className={form.type === key ? 'active' : ''}
              disabled={editing}
              title={editing ? 'A post keeps its type. Delete it and create a new one to change the type.' : undefined}
              onClick={() => setForm((f) => ({ ...f, type: key }))}
            >
              {label}
            </button>
          ))}
        </div>

        <textarea
          value={form.summary}
          onChange={set('summary')}
          placeholder={isEvent ? 'Describe the event' : 'What is new at your business?'}
          rows={4}
          maxLength={1500}
          aria-label="Post text"
        />
        <span className="hint">{form.summary.length}/1500</span>

        {isEvent && (
          <>
            <label>
              Title
              <input value={form.event_title} onChange={set('event_title')} maxLength={58} placeholder="Summer tasting night" />
            </label>
            <div className="update-grid">
              <label>
                Start date
                <input type="date" value={form.start_date} onChange={set('start_date')} />
              </label>
              <label>
                End date
                <input type="date" value={form.end_date} onChange={set('end_date')} />
              </label>
              <label>
                Start time <span className="hint">(optional)</span>
                <input type="time" value={form.start_time} onChange={set('start_time')} />
              </label>
              <label>
                End time <span className="hint">(optional)</span>
                <input type="time" value={form.end_time} onChange={set('end_time')} />
              </label>
            </div>
          </>
        )}

        {isOffer && (
          <div className="update-grid">
            <label>
              Coupon code <span className="hint">(optional)</span>
              <input value={form.coupon_code} onChange={set('coupon_code')} maxLength={58} />
            </label>
            <label>
              Redeem link <span className="hint">(optional, https)</span>
              <input type="url" value={form.redeem_url} onChange={set('redeem_url')} placeholder="https://" />
            </label>
            <label className="update-wide">
              Terms <span className="hint">(optional)</span>
              <input value={form.terms} onChange={set('terms')} maxLength={1000} />
            </label>
          </div>
        )}

        <div className="update-grid">
          <label>
            Button
            <select value={form.action_type} onChange={set('action_type')}>
              {BUTTONS.map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {needsLink && (
            <label>
              Button link
              <input type="url" value={form.action_url} onChange={set('action_url')} placeholder="https://" />
            </label>
          )}
        </div>

        <label>
          Photo link <span className="hint">(optional, public https link to a JPG or PNG; Google checks the size)</span>
          <input type="url" value={form.photo_url} onChange={set('photo_url')} placeholder="https://" />
        </label>

        <div className="integration-actions">
          {editing && (
            <button type="button" className="btn small ghost" onClick={cancelEdit} disabled={busy}>
              Cancel
            </button>
          )}
          <button
            className="btn primary"
            disabled={busy || !form.summary.trim() || (isEvent && (!form.event_title.trim() || !form.start_date))}
          >
            {busy ? 'Saving…' : editing ? 'Save changes' : `Post ${TYPE_LABEL[form.type].toLowerCase()}`}
          </button>
        </div>
      </form>

      <h3 className="section-label-lg">Posted on Google</h3>
      {posts === null && <p className="muted">Loading…</p>}
      {posts && posts.length === 0 && !error && <p className="muted">Nothing posted yet.</p>}
      <ul className="draft-list">
        {(posts || []).map((post) => {
          const editable = Boolean(TYPE_LABEL[post.type]);
          return (
            <li key={post.id} className={`draft-card${editingId === post.id ? ' is-editing' : ''}`}>
              <div className="post-stats">
                <strong>{TYPE_LABEL[post.type] || 'Update'}</strong>
                {post.state && <span className="status-pill">{post.state.toLowerCase()}</span>}
                {post.created_time && <span className="muted">{formatDate(post.created_time)}</span>}
              </div>
              {post.event && (
                <p className="hint">
                  {post.event.title} · {post.event.start_date}
                  {post.event.end_date && post.event.end_date !== post.event.start_date ? ` to ${post.event.end_date}` : ''}
                </p>
              )}
              {post.offer?.coupon_code && <p className="hint">Code: {post.offer.coupon_code}</p>}
              {post.photo_url && <img className="update-photo" src={post.photo_url} alt="" loading="lazy" />}
              <p className="draft-text">{post.summary}</p>
              <div className="draft-actions">
                <span />
                <div className="draft-buttons">
                  {editable && (
                    <button className="btn small ghost" onClick={() => startEdit(post)} disabled={busy}>
                      Edit
                    </button>
                  )}
                  <button className="btn small ghost" onClick={() => remove(post)} disabled={busy}>
                    Delete
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
