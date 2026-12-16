import crypto from 'node:crypto';
import express from 'express';
import { query, tx, route } from './db.js';
import { hashPassword, verifyPassword, createSession, deleteSession, requireAuth, publicUser } from './auth.js';
import { providerStatus, complete } from './ai.js';
import { publicCompany, companyAnthropicKey } from './accounts.js';
import { mountAdmin } from './admin-routes.js';
import { mountPlugins } from './plugin-routes.js';
import { mountDrafts } from './drafts.js';
import { tasksFor, updateTask, briefingsFor, runTask, search, startScheduler } from './workspace.js';

const PORT = process.env.PORT || 4000;
// Comma-separated list of front-end origins allowed to call the API, e.g. https://main.d1234.amplifyapp.com
const CORS_ORIGINS = (process.env.CORS_ORIGIN || 'http://localhost:5173').split(',').map((o) => o.trim());
const app = express();
// Keep the raw body too: Facebook webhook signatures are computed over the exact bytes.
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const id = () => crypto.randomUUID();

const PROFILE_FIELDS = ['name', 'products', 'brand_voice', 'target_audience'];

async function seedFirstUser() {
  const { rows } = await query('select count(*)::int as n from users');
  if (rows[0].n > 0) return;

  await tx(async (client) => {
    const { rows: companies } = await client.query(
      "insert into companies (id, name, products, brand_voice, target_audience, active, auto_post_allowed) values ($1, 'My Company', '', '', '', true, false) returning id",
      [id()],
    );
    await client.query(
      "insert into users (id, company_id, email, name, password, role, active) values ($1, $2, $3, 'Demo User', $4, 'admin', true)",
      [id(), companies[0].id, process.env.SEED_EMAIL || 'demo@scenex.local', hashPassword(process.env.SEED_PASSWORD || 'changeme123')],
    );
  });
  console.log(`Seeded login: ${process.env.SEED_EMAIL || 'demo@scenex.local'} (set SEED_PASSWORD to change the password)`);
}

// ---- Auth -----------------------------------------------------------------

app.post('/api/auth/login', route(async (req, res) => {
  const { email = '', password = '' } = req.body;
  const { rows } = await query('select * from users where lower(email) = lower($1)', [email.trim()]);
  const user = rows[0];
  if (!user || !verifyPassword(password, user.password)) {
    return res.status(401).json({ error: 'Wrong email or password.' });
  }
  const { rows: companies } = await query('select * from companies where id = $1', [user.company_id]);
  const company = companies[0];
  if (user.active === false) return res.status(403).json({ error: 'This account has been disabled.' });
  if (company?.active === false) return res.status(403).json({ error: 'This company account has been disabled.' });
  const token = await createSession(user.id);
  res.json({ token, user: publicUser(user), company: company && publicCompany(company) });
}));

app.post('/api/auth/logout', requireAuth, route(async (req, res) => {
  await deleteSession(req.token);
  res.json({ ok: true });
}));

// Lets a customer replace a temporary password. Also signs out their other sessions.
app.post('/api/auth/change-password', requireAuth, route(async (req, res) => {
  const current = String(req.body?.current_password || '');
  const next = String(req.body?.new_password || '');
  const { rows } = await query('select password from users where id = $1', [req.user.id]);
  if (!rows[0] || !verifyPassword(current, rows[0].password)) {
    return res.status(400).json({ error: 'Your current password is not right.' });
  }
  if (next.length < 8) return res.status(400).json({ error: 'Passwords need at least 8 characters.' });
  if (next === current) return res.status(400).json({ error: 'Choose a password different from the temporary one.' });

  await query('update users set password = $2, must_change_password = false where id = $1', [req.user.id, hashPassword(next)]);
  await query('delete from sessions where user_id = $1 and token <> $2', [req.user.id, req.token]);
  res.json({ ok: true, user: publicUser({ ...req.user, must_change_password: false }) });
}));

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user), company: publicCompany(req.company) });
});

// ---- Company profile ------------------------------------------------------

app.put('/api/company', requireAuth, route(async (req, res) => {
  const body = req.body || {};
  if (!String(body.name || '').trim()) {
    return res.status(400).json({ error: 'Company name is required.' });
  }
  const values = PROFILE_FIELDS.map((field) => String(body[field] || '').trim());
  const { rows } = await query(
    `update companies set name = $2, products = $3, brand_voice = $4, target_audience = $5, updated_at = now()
     where id = $1 returning *`,
    [req.company.id, ...values],
  );
  res.json({ company: publicCompany(rows[0]) });
}));

// ---- Chats ----------------------------------------------------------------

async function ownChat(req, res) {
  const { rows } = await query('select * from chats where id = $1 and company_id = $2', [req.params.id, req.company.id]);
  if (!rows[0]) res.status(404).json({ error: 'Chat not found.' });
  return rows[0] || null;
}

app.get('/api/providers', requireAuth, route(async (req, res) => {
  res.json({ providers: await providerStatus(companyAnthropicKey(req.company)) });
}));

app.get('/api/chats', requireAuth, route(async (req, res) => {
  const { rows } = await query('select * from chats where company_id = $1 order by updated_at desc', [req.company.id]);
  res.json({ chats: rows });
}));

app.post('/api/chats', requireAuth, route(async (req, res) => {
  const { rows } = await query(
    "insert into chats (id, company_id, user_id, title) values ($1, $2, $3, 'New chat') returning *",
    [id(), req.company.id, req.user.id],
  );
  res.status(201).json({ chat: rows[0] });
}));

app.get('/api/chats/:id', requireAuth, route(async (req, res) => {
  const chat = await ownChat(req, res);
  if (!chat) return;
  const { rows: messages } = await query(
    `select id, chat_id, role, content, provider, status, error, created_at from messages
     where chat_id = $1 order by created_at, (role = 'user') desc`,
    [chat.id],
  );
  res.json({ chat, messages });
}));

app.delete('/api/chats/:id', requireAuth, route(async (req, res) => {
  const chat = await ownChat(req, res);
  if (!chat) return;
  await query('delete from chats where id = $1', [chat.id]); // messages are removed by the cascade
  res.json({ ok: true });
}));

function systemPrompt(company) {
  const lines = [
    `You are a helpful assistant for ${company.name}.`,
    'Answer the question or follow the request in the user\'s message. Be direct and natural, and keep answers focused.',
    'Only write marketing copy (captions, hashtags, ads) when the user asks for it. Nothing is published without the owner approving it.',
  ];
  if (company.products) lines.push(`Products and services:\n${company.products}`);
  if (company.brand_voice) lines.push(`Brand voice:\n${company.brand_voice}`);
  if (company.target_audience) lines.push(`Target audience:\n${company.target_audience}`);
  return lines.join('\n\n');
}

// The reply is written in the background. This request returns straight away, because API Gateway
// gives up after 29 seconds and a local model can take longer. The browser checks the chat until the reply is ready.
app.post('/api/chats/:id/messages', requireAuth, route(async (req, res) => {
  const chat = await ownChat(req, res);
  if (!chat) return;

  const content = String(req.body.content || '').trim();
  const provider = req.body.provider === 'claude' ? 'claude' : 'local';
  if (!content) return res.status(400).json({ error: 'Message is empty.' });

  const title = chat.title === 'New chat' ? content.slice(0, 60) : chat.title;
  const { userMessage, assistantMessage, updatedChat } = await tx(async (client) => {
    const { rows: userRows } = await client.query(
      "insert into messages (id, chat_id, role, content, status) values ($1, $2, 'user', $3, 'done') returning *",
      [id(), chat.id, content],
    );
    const { rows: assistantRows } = await client.query(
      "insert into messages (id, chat_id, role, content, provider, status) values ($1, $2, 'assistant', '', $3, 'pending') returning *",
      [id(), chat.id, provider],
    );
    const { rows: chatRows } = await client.query(
      'update chats set title = $2, updated_at = now() where id = $1 returning *',
      [chat.id, title],
    );
    return { userMessage: userRows[0], assistantMessage: assistantRows[0], updatedChat: chatRows[0] };
  });

  res.status(202).json({ userMessage, assistantMessage, chat: updatedChat });
  writeReply(req.company, chat.id, assistantMessage.id, provider).catch((err) =>
    console.error('Reply failed:', err.message),
  );
}));

// Fills in a pending reply. Failures are stored on the message, so the browser can show them.
async function writeReply(company, chatId, messageId, provider) {
  // Keep the last 30 finished messages as context so long chats stay within the model's limits.
  const { rows: history } = await query(
    `select role, content from messages
     where chat_id = $1 and id <> $2 and (status is null or status not in ('pending', 'error'))
     order by created_at desc, (role = 'user') asc limit 30`,
    [chatId, messageId],
  );
  history.reverse();

  let update;
  try {
    const content = await complete({
      provider,
      system: systemPrompt(company),
      messages: history,
      anthropicKey: companyAnthropicKey(company),
    });
    update = { content, status: 'done', error: null };
  } catch (err) {
    update = { content: '', status: 'error', error: err.message };
  }
  await query('update messages set content = $2, status = $3, error = $4 where id = $1', [
    messageId,
    update.content,
    update.status,
    update.error,
  ]);
}

// ---- Scheduled briefings and search ----------------------------------------

app.get('/api/scheduled', requireAuth, route(async (req, res) => {
  res.json({
    tasks: await tasksFor(req.company.id),
    briefings: await briefingsFor(req.company.id),
    auto_post: req.company.auto_post || { enabled: false, targets: [] },
    auto_post_allowed: Boolean(req.company.auto_post_allowed),
  });
}));

app.put('/api/scheduled/:id', requireAuth, route(async (req, res) => {
  const task = await updateTask(req.company.id, req.params.id, req.body || {});
  if (!task) return res.status(404).json({ error: 'Task not found.' });
  res.json({ task });
}));

app.post('/api/scheduled/:id/run', requireAuth, route(async (req, res) => {
  const task = (await tasksFor(req.company.id)).find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found.' });
  try {
    const briefing = await runTask(req.company.id, task);
    res.json({ briefing });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
}));

app.delete('/api/briefings/:id', requireAuth, route(async (req, res) => {
  const { rowCount } = await query('delete from briefings where id = $1 and company_id = $2', [req.params.id, req.company.id]);
  if (rowCount === 0) return res.status(404).json({ error: 'Briefing not found.' });
  res.json({ ok: true });
}));

app.get('/api/search', requireAuth, route(async (req, res) => {
  res.json(await search(req.company.id, String(req.query.q || '')));
}));

// ---- Integrations (plugins) -----------------------------------------------

mountPlugins(app, requireAuth);
mountDrafts(app, requireAuth);
mountAdmin(app);

// Any error from an async route ends up here instead of crashing the server.
app.use((err, req, res, next) => {
  console.error('Request failed:', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

// ---- Start ----------------------------------------------------------------

async function start() {
  await seedFirstUser();

  // Accounts created before admins existed: the first user becomes the admin, so someone can manage the platform.
  await query(
    `update users set role = 'admin'
     where id = (select id from users order by created_at limit 1)
       and not exists (select 1 from users where role = 'admin')`,
  );

  // A reply that was still being written when the server stopped can't finish now. Mark it so the browser stops waiting.
  await query(
    `update messages set status = 'error',
       error = 'The server restarted before this reply finished. Please send the message again.'
     where status = 'pending'`,
  );

  startScheduler();
  app.listen(PORT, () => console.log(`Scenex AI API on http://localhost:${PORT}`));
}

start().catch((err) => {
  console.error('Startup failed:', err.message);
  process.exit(1);
});
