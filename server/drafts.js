// Drafts: write a post once, then publish it to any connected account whose plugin supports publishing.
import crypto from 'node:crypto';
import { query, route } from './db.js';
import { pluginById } from './plugins/index.js';
import { connectionWithToken } from './plugins/shared.js';

const MAX_CHARS = 3000;

const ownDraft = async (companyId, draftId) => {
  const { rows } = await query('select * from drafts where id = $1 and company_id = $2', [draftId, companyId]);
  return rows[0] || null;
};

function cleanText(value) {
  const text = String(value || '').trim();
  if (!text) return { error: 'Write something before saving.' };
  if (text.length > MAX_CHARS) return { error: `Drafts are limited to ${MAX_CHARS} characters.` };
  return { text };
}

// Posts text to each target account and keeps a draft record of the result, including failures.
// Used for manual posts from content ideas and for auto-posting.
export async function publishToTargets(companyId, text, targets, { auto = false } = {}) {
  const publications = [];
  const errors = [];
  for (const target of targets) {
    const plugin = pluginById(String(target.plugin_id || ''));
    if (!plugin?.capabilities?.publish) continue;
    const conn = await connectionWithToken(companyId, plugin.id, String(target.connection_id || ''));
    if (!conn) {
      errors.push({ plugin_id: plugin.id, account: 'Unknown account', message: 'Account is no longer connected.' });
      continue;
    }
    try {
      const { post_id } = await plugin.publish(conn, text);
      publications.push({ plugin_id: plugin.id, account: conn.name, post_id, published_at: new Date().toISOString() });
    } catch (err) {
      errors.push({ plugin_id: plugin.id, account: conn.name, message: err.message });
    }
  }
  const { rows } = await query(
    `insert into drafts (id, company_id, text, source, publications, errors, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, now(), now()) returning *`,
    [crypto.randomUUID(), companyId, text, auto ? 'auto' : 'idea', JSON.stringify(publications), JSON.stringify(errors)],
  );
  return rows[0];
}

// Publishes an existing draft to each target and records every result on the draft.
async function publishDraftTo(companyId, draft, targets) {
  const failures = [];
  const publications = [...(draft.publications || [])];
  let published = 0;
  for (const target of targets) {
    const plugin = pluginById(String(target.plugin_id || ''));
    if (!plugin?.capabilities?.publish) {
      failures.push({ plugin_id: target.plugin_id, account: '', message: 'That account cannot publish posts.' });
      continue;
    }
    const conn = await connectionWithToken(companyId, plugin.id, String(target.connection_id || ''));
    if (!conn) {
      failures.push({ plugin_id: plugin.id, account: '', message: 'Account not found. Connect it on the Setup tab.' });
      continue;
    }
    try {
      const { post_id } = await plugin.publish(conn, draft.text);
      publications.push({ plugin_id: plugin.id, account: conn.name, post_id, published_at: new Date().toISOString() });
      published += 1;
    } catch (err) {
      failures.push({ plugin_id: plugin.id, account: conn.name, message: err.message, needs_reconnect: Boolean(err.reconnect) });
    }
  }
  const { rows } = await query(
    'update drafts set publications = $2, errors = $3, updated_at = now() where id = $1 returning *',
    [draft.id, JSON.stringify(publications), JSON.stringify(failures)],
  );
  return { draft: rows[0], published, failures };
}

export function mountDrafts(app, requireAuth) {
  // Post one content idea from a briefing to chosen accounts.
  app.post('/api/briefings/:id/posts/:index/publish', requireAuth, route(async (req, res) => {
    const { rows } = await query('select * from briefings where id = $1 and company_id = $2', [req.params.id, req.company.id]);
    const briefing = rows[0];
    const post = briefing?.posts?.[Number(req.params.index)];
    if (!post) return res.status(404).json({ error: 'Post not found.' });
    const targets = Array.isArray(req.body?.targets) ? req.body.targets.slice(0, 10) : [];
    if (targets.length === 0) return res.status(400).json({ error: 'Choose at least one account.' });
    const draft = await publishToTargets(req.company.id, post.text, targets, { auto: false });
    res.json({ draft });
  }));

  // Auto-post settings for the company: on/off and which accounts receive posts.
  app.get('/api/auto-post', requireAuth, (req, res) => {
    res.json({ auto_post: req.company.auto_post || { enabled: false, targets: [] } });
  });

  app.put('/api/auto-post', requireAuth, route(async (req, res) => {
    // Auto-post is switched on by Scenex AI admins for each company.
    if (req.body?.enabled && !req.company.auto_post_allowed) {
      return res.status(403).json({ error: 'Auto-post is not enabled for your account. Contact Scenex AI to turn it on.' });
    }
    const requested = Array.isArray(req.body?.targets) ? req.body.targets : [];
    const valid = [];
    for (const t of requested) {
      const plugin = pluginById(String(t?.plugin_id || ''));
      if (plugin?.capabilities?.publish && (await connectionWithToken(req.company.id, plugin.id, String(t.connection_id || '')))) {
        valid.push({ plugin_id: t.plugin_id, connection_id: t.connection_id });
      }
    }
    const autoPost = { enabled: Boolean(req.body?.enabled) && valid.length > 0, targets: valid };
    await query('update companies set auto_post = $2 where id = $1', [req.company.id, JSON.stringify(autoPost)]);
    res.json({ auto_post: autoPost });
  }));

  app.get('/api/drafts', requireAuth, route(async (req, res) => {
    const { rows } = await query('select * from drafts where company_id = $1 order by updated_at desc', [req.company.id]);
    res.json({ drafts: rows });
  }));

  app.post('/api/drafts', requireAuth, route(async (req, res) => {
    const { text, error } = cleanText(req.body?.text);
    if (error) return res.status(400).json({ error });
    const source = ['chat', 'idea'].includes(req.body?.source) ? req.body.source : 'manual';
    const { rows } = await query(
      `insert into drafts (id, company_id, text, source, publications, errors, created_at, updated_at)
       values ($1, $2, $3, $4, '[]'::jsonb, '[]'::jsonb, now(), now()) returning *`,
      [crypto.randomUUID(), req.company.id, text, source],
    );
    res.status(201).json({ draft: rows[0] });
  }));

  app.put('/api/drafts/:id', requireAuth, route(async (req, res) => {
    const draft = await ownDraft(req.company.id, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found.' });
    const { text, error } = cleanText(req.body?.text);
    if (error) return res.status(400).json({ error });
    const { rows } = await query('update drafts set text = $2, updated_at = now() where id = $1 returning *', [draft.id, text]);
    res.json({ draft: rows[0] });
  }));

  app.delete('/api/drafts/:id', requireAuth, route(async (req, res) => {
    await query('delete from drafts where id = $1 and company_id = $2', [req.params.id, req.company.id]);
    res.json({ ok: true });
  }));

  app.post('/api/drafts/:id/publish', requireAuth, route(async (req, res) => {
    const draft = await ownDraft(req.company.id, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found.' });

    // Accepts { targets: [{ plugin_id, connection_id }, ...] }, or one target as plugin_id + connection_id.
    const targets = Array.isArray(req.body?.targets)
      ? req.body.targets
      : req.body?.plugin_id
        ? [{ plugin_id: req.body.plugin_id, connection_id: req.body.connection_id }]
        : [];
    if (targets.length === 0) return res.status(400).json({ error: 'Choose at least one account.' });

    const results = await publishDraftTo(req.company.id, draft, targets.slice(0, 10));
    res.json(results);
  }));
}
