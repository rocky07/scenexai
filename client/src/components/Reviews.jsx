import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { formatDate } from './Search.jsx';

const stars = (n) => '★'.repeat(n) + '☆'.repeat(Math.max(0, 5 - n));

// Google reviews for one location: read them, answer them, edit or delete a reply.
export default function Reviews({ plugin }) {
  const accounts = plugin.connections;
  const [connectionId, setConnectionId] = useState(accounts[0]?.id || '');
  const [data, setData] = useState(null); // { reviews, average_rating, total }
  const [filter, setFilter] = useState('all');
  const [replyingTo, setReplyingTo] = useState(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reconnect, setReconnect] = useState(false);

  function fail(err) {
    setError(err.message);
    setReconnect(Boolean(err.data?.needs_reconnect));
  }

  async function load(id) {
    if (!id) return;
    setLoading(true);
    setError('');
    setReconnect(false);
    try {
      setData(await api(`/plugins/${plugin.id}/connections/${id}/reviews`));
    } catch (err) {
      setData({ reviews: [], average_rating: null, total: 0 });
      fail(err);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setReplyingTo(null);
    load(connectionId);
  }, [connectionId]);

  async function saveReply(review) {
    const comment = draft.trim();
    if (!comment) return;
    setBusy(true);
    setError('');
    setReconnect(false);
    try {
      await api(`/plugins/${plugin.id}/connections/${connectionId}/reviews/${review.id}/reply`, {
        method: 'PUT',
        body: { comment },
      });
      setReplyingTo(null);
      setDraft('');
      await load(connectionId);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function deleteReply(review) {
    if (!window.confirm('Delete your reply to this review? The review itself stays.')) return;
    setBusy(true);
    setError('');
    try {
      await api(`/plugins/${plugin.id}/connections/${connectionId}/reviews/${review.id}/reply`, { method: 'DELETE' });
      await load(connectionId);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  function startReply(review) {
    setReplyingTo(review.id);
    setDraft(review.reply?.comment || '');
    setError('');
  }

  if (accounts.length === 0) {
    return <p className="muted">Connect {plugin.name} on the Setup tab to see your reviews.</p>;
  }

  const reviews = data?.reviews || [];
  const visible = filter === 'unanswered' ? reviews.filter((r) => !r.reply) : reviews;

  return (
    <section className="posts">
      <div className="posts-head">
        {accounts.length > 1 ? (
          <select value={connectionId} onChange={(e) => setConnectionId(e.target.value)} aria-label="Location">
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        ) : (
          <strong>{accounts[0].name}</strong>
        )}
        {data?.average_rating != null && (
          <span className="muted">
            ★ {Number(data.average_rating).toFixed(1)} · {data.total} reviews
          </span>
        )}
        <div className="segmented" role="tablist">
          {[
            ['all', 'All'],
            ['unanswered', 'Unanswered'],
          ].map(([key, label]) => (
            <button key={key} className={filter === key ? 'active' : ''} onClick={() => setFilter(key)}>
              {label}
            </button>
          ))}
        </div>
        <button className="btn small ghost" onClick={() => load(connectionId)} disabled={loading}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div className="error">
          {error}
          {reconnect && <div className="hint">Use the Setup tab to connect {plugin.name} again.</div>}
        </div>
      )}

      {data && visible.length === 0 && !error && (
        <p className="muted">{filter === 'unanswered' ? 'Every review has a reply.' : 'No reviews yet.'}</p>
      )}

      <ul className="draft-list">
        {visible.map((review) => (
          <li key={review.id} className="draft-card">
            <div className="post-stats">
              <strong>{review.reviewer}</strong>
              <span aria-label={`${review.rating} of 5 stars`}>{stars(review.rating)}</span>
              {review.created_time && <span className="muted">{formatDate(review.created_time)}</span>}
            </div>
            <p className="draft-text">{review.comment || <em className="muted">(no written review)</em>}</p>

            {review.reply && replyingTo !== review.id && (
              <div className="post-comments">
                <span className="section-label-lg">Your reply</span>
                <p className="draft-text">{review.reply.comment}</p>
              </div>
            )}

            {replyingTo === review.id ? (
              <div className="publish-form">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="Write a reply"
                  rows={3}
                  maxLength={4096}
                  aria-label="Reply text"
                />
                <div className="integration-actions">
                  <span className="hint">{draft.length}/4096</span>
                  <button className="btn small ghost" onClick={() => setReplyingTo(null)} disabled={busy}>
                    Cancel
                  </button>
                  <button className="btn small primary" onClick={() => saveReply(review)} disabled={busy || !draft.trim()}>
                    {busy ? 'Saving…' : 'Post reply'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="draft-actions">
                {review.updated_time && <span className="hint">Updated {formatDate(review.updated_time)}</span>}
                <div className="draft-buttons">
                  <button className="btn small ghost" onClick={() => startReply(review)} disabled={busy}>
                    {review.reply ? 'Edit reply' : 'Reply'}
                  </button>
                  {review.reply && (
                    <button className="btn small ghost" onClick={() => deleteReply(review)} disabled={busy}>
                      Delete reply
                    </button>
                  )}
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
