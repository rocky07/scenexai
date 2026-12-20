// Generic routes for integration plugins. Each plugin declares its config fields and optional inbox and webhook.
import crypto from 'node:crypto';
import { plugins, pluginById as byId } from './plugins/index.js';
import { encryptionReady } from './crypto.js';
import { requireAdmin } from './auth.js';
import { route } from './db.js';
import {
  publicConfig,
  isConfigured,
  getConfig,
  saveConfig,
  connectionsFor,
  publicConnection,
  addConnections,
  removeConnection,
  connectionWithToken,
} from './plugins/shared.js';

const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || '').replace(/\/$/, '');
const FRONTEND_URL = process.env.FRONTEND_URL || (process.env.CORS_ORIGIN || 'http://localhost:5173').split(',')[0].trim();
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_REPLY_CHARS = 2000;

// Login "state" values, kept in memory. They only need to survive the login redirect.
const pendingLogins = new Map();

const redirectUriFor = (plugin) => `${PUBLIC_API_URL}/api/plugins/${plugin.id}/callback`;

// What a user may see about an integration. App settings and redirect details are for admins only.
async function summary(companyId, plugin, isAdmin) {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    capabilities: plugin.capabilities,
    configured: await isConfigured(companyId, plugin),
    can_configure: isAdmin,
    fields: isAdmin ? await publicConfig(companyId, plugin) : [],
    redirect_uri: isAdmin && PUBLIC_API_URL ? redirectUriFor(plugin) : null,
    connections: (await connectionsFor(companyId, plugin.id)).map(publicConnection),
  };
}

export function mountPlugins(app, requireAuth) {
  // Routes that call the external service need the encryption key and the plugin's own config.
  // Returns { status, error } when something is missing, or null when the connection can be made.
  const setupProblem = async (companyId, plugin) => {
    if (!encryptionReady()) return { status: 503, error: 'ENCRYPTION_KEY is not set on the server.' };
    if (!PUBLIC_API_URL) return { status: 503, error: 'PUBLIC_API_URL is not set on the server.' };
    if (!(await isConfigured(companyId, plugin))) {
      return { status: 400, error: `Save the ${plugin.name} settings first.` };
    }
    return null;
  };

  const pluginOr404 = (req, res) => {
    const plugin = byId(req.params.pluginId);
    if (!plugin) res.status(404).json({ error: 'Unknown integration.' });
    return plugin;
  };

  app.get('/api/plugins', requireAuth, route(async (req, res) => {
    const isAdmin = req.user.role === 'admin';
    res.json({ plugins: await Promise.all(plugins.map((p) => summary(req.company.id, p, isAdmin))) });
  }));

  // App settings are the platform's, so only Scenex AI admins can change them.
  app.put('/api/plugins/:pluginId/config', requireAdmin, route(async (req, res) => {
    const plugin = pluginOr404(req, res);
    if (!plugin) return;
    if (!encryptionReady()) return res.status(503).json({ error: 'ENCRYPTION_KEY is not set on the server.' });
    try {
      await saveConfig(req.company.id, plugin, req.body || {});
      res.json({ plugin: await summary(req.company.id, plugin, true) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }));

  app.get('/api/plugins/:pluginId/connect', requireAuth, route(async (req, res) => {
    const plugin = pluginOr404(req, res);
    if (!plugin) return;
    const problem = await setupProblem(req.company.id, plugin);
    if (problem) return res.status(problem.status).json({ error: problem.error });
    const state = crypto.randomBytes(24).toString('hex');
    pendingLogins.set(state, { companyId: req.company.id, pluginId: plugin.id, expires: Date.now() + STATE_TTL_MS });
    const config = await getConfig(req.company.id, plugin);
    res.json({ url: plugin.loginUrl({ config, redirectUri: redirectUriFor(plugin), state }) });
  }));

  // The service redirects the browser here, so there is no session header. The state value is the check.
  app.get('/api/plugins/:pluginId/callback', route(async (req, res) => {
    const plugin = byId(req.params.pluginId);
    const back = (params) => res.redirect(`${FRONTEND_URL}/?${new URLSearchParams({ plugin: req.params.pluginId, ...params })}`);
    if (!plugin) return res.redirect(`${FRONTEND_URL}/`);

    const pending = pendingLogins.get(req.query.state);
    pendingLogins.delete(req.query.state);
    if (!pending || pending.pluginId !== plugin.id || pending.expires < Date.now()) {
      return back({ status: 'error', reason: 'expired' });
    }
    if (req.query.error || !req.query.code) return back({ status: 'error', reason: 'denied' });

    try {
      const config = await getConfig(pending.companyId, plugin);
      const accounts = await plugin.exchange({ config, redirectUri: redirectUriFor(plugin), code: req.query.code });
      await addConnections(pending.companyId, plugin, accounts);
      back({ status: 'connected', count: String(accounts.length) });
    } catch (err) {
      console.error(`${plugin.name} connect failed:`, err.message);
      back({ status: 'error', reason: 'failed' });
    }
  }));

  app.delete('/api/plugins/:pluginId/connections/:connectionId', requireAuth, route(async (req, res) => {
    const plugin = pluginOr404(req, res);
    if (!plugin) return;
    await removeConnection(req.company.id, plugin.id, req.params.connectionId);
    res.json({ ok: true });
  }));

  // ---- Inbox (plugins that declare capabilities.inbox) ----

  const inboxConnection = async (req, res) => {
    const plugin = pluginOr404(req, res);
    if (!plugin) return null;
    if (!plugin.capabilities.inbox) {
      res.status(404).json({ error: `${plugin.name} has no inbox.` });
      return null;
    }
    const conn = await connectionWithToken(req.company.id, plugin.id, req.params.connectionId);
    if (!conn) {
      res.status(404).json({ error: 'Account not found.' });
      return null;
    }
    return { plugin, conn };
  };

  app.get('/api/plugins/:pluginId/connections/:connectionId/conversations', requireAuth, route(async (req, res) => {
    const own = await inboxConnection(req, res);
    if (!own) return;
    try {
      res.json({ conversations: await own.plugin.inbox.conversations(own.conn) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  }));

  app.get('/api/plugins/:pluginId/connections/:connectionId/conversations/:conversationId/messages', requireAuth, route(async (req, res) => {
    const own = await inboxConnection(req, res);
    if (!own) return;
    try {
      res.json({ messages: await own.plugin.inbox.messages(own.conn, req.params.conversationId) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  }));

  app.post('/api/plugins/:pluginId/connections/:connectionId/reply', requireAuth, route(async (req, res) => {
    const own = await inboxConnection(req, res);
    if (!own) return;
    const text = String(req.body.text || '').trim();
    const recipientId = String(req.body.recipient_id || '');
    if (!text) return res.status(400).json({ error: 'Reply is empty.' });
    if (text.length > MAX_REPLY_CHARS) return res.status(400).json({ error: `Replies are limited to ${MAX_REPLY_CHARS} characters.` });
    if (!recipientId) return res.status(400).json({ error: 'Choose a conversation to reply to.' });
    try {
      res.json(await own.plugin.inbox.reply(own.conn, recipientId, text));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  }));

  // ---- Posts (plugins that declare capabilities.feed) ----

  app.get('/api/plugins/:pluginId/connections/:connectionId/posts', requireAuth, route(async (req, res) => {
    const plugin = pluginOr404(req, res);
    if (!plugin) return;
    if (!plugin.capabilities.feed) return res.status(404).json({ error: `${plugin.name} has no posts feed.` });
    const conn = await connectionWithToken(req.company.id, plugin.id, req.params.connectionId);
    if (!conn) return res.status(404).json({ error: 'Account not found.' });
    try {
      res.json({ posts: await plugin.feed.posts(conn, 10) });
    } catch (err) {
      res.status(err.reconnect ? 401 : 502).json({ error: err.message, needs_reconnect: Boolean(err.reconnect) });
    }
  }));

  // ---- Reviews and updates (plugins that declare capabilities.reviews or capabilities.updates) ----

  const capabilityConnection = async (req, res, capability) => {
    const plugin = pluginOr404(req, res);
    if (!plugin) return null;
    if (!plugin.capabilities[capability]) {
      res.status(404).json({ error: `${plugin.name} has no ${capability}.` });
      return null;
    }
    const conn = await connectionWithToken(req.company.id, plugin.id, req.params.connectionId);
    if (!conn) {
      res.status(404).json({ error: 'Account not found.' });
      return null;
    }
    return { plugin, conn };
  };

  // 401: the person must reconnect. 400: the service would reject this input. 502: anything else.
  const sendPluginError = (res, err) =>
    res.status(err.reconnect ? 401 : err.badInput ? 400 : 502).json({
      error: err.message,
      needs_reconnect: Boolean(err.reconnect),
    });

  const connBase = '/api/plugins/:pluginId/connections/:connectionId';

  app.get(`${connBase}/reviews`, requireAuth, route(async (req, res) => {
    const own = await capabilityConnection(req, res, 'reviews');
    if (!own) return;
    try {
      res.json(await own.plugin.reviews.list(own.conn));
    } catch (err) {
      sendPluginError(res, err);
    }
  }));

  app.put(`${connBase}/reviews/:reviewId/reply`, requireAuth, route(async (req, res) => {
    const own = await capabilityConnection(req, res, 'reviews');
    if (!own) return;
    try {
      res.json(await own.plugin.reviews.reply(own.conn, req.params.reviewId, req.body?.comment));
    } catch (err) {
      sendPluginError(res, err);
    }
  }));

  app.delete(`${connBase}/reviews/:reviewId/reply`, requireAuth, route(async (req, res) => {
    const own = await capabilityConnection(req, res, 'reviews');
    if (!own) return;
    try {
      res.json(await own.plugin.reviews.deleteReply(own.conn, req.params.reviewId));
    } catch (err) {
      sendPluginError(res, err);
    }
  }));

  app.get(`${connBase}/updates`, requireAuth, route(async (req, res) => {
    const own = await capabilityConnection(req, res, 'updates');
    if (!own) return;
    try {
      res.json({ posts: await own.plugin.updates.list(own.conn) });
    } catch (err) {
      sendPluginError(res, err);
    }
  }));

  app.post(`${connBase}/updates`, requireAuth, route(async (req, res) => {
    const own = await capabilityConnection(req, res, 'updates');
    if (!own) return;
    try {
      res.status(201).json({ post: await own.plugin.updates.create(own.conn, req.body || {}) });
    } catch (err) {
      sendPluginError(res, err);
    }
  }));

  app.patch(`${connBase}/updates/:postId`, requireAuth, route(async (req, res) => {
    const own = await capabilityConnection(req, res, 'updates');
    if (!own) return;
    try {
      res.json({ post: await own.plugin.updates.update(own.conn, req.params.postId, req.body || {}) });
    } catch (err) {
      sendPluginError(res, err);
    }
  }));

  app.delete(`${connBase}/updates/:postId`, requireAuth, route(async (req, res) => {
    const own = await capabilityConnection(req, res, 'updates');
    if (!own) return;
    try {
      res.json(await own.plugin.updates.remove(own.conn, req.params.postId));
    } catch (err) {
      sendPluginError(res, err);
    }
  }));

  // ---- Webhooks (plugins that declare capabilities.webhook) ----

  app.get('/api/plugins/:pluginId/webhook', route(async (req, res) => {
    const plugin = pluginOr404(req, res);
    if (!plugin?.webhook) return;
    const challenge = await plugin.webhook.verify(req.query);
    if (challenge === null) return res.sendStatus(403);
    res.status(200).send(challenge);
  }));

  app.post('/api/plugins/:pluginId/webhook', route(async (req, res) => {
    const plugin = pluginOr404(req, res);
    if (!plugin?.webhook) return;
    const signature = req.get('x-hub-signature-256') || '';
    const result = await plugin.webhook.handle(req.body, req.rawBody || Buffer.alloc(0), signature);
    res.sendStatus(result.ok ? 200 : 401);
  }));
}
