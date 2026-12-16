// Admin screens for Scenex AI staff: create companies and users, set each company's Anthropic key,
// and switch companies, users, and auto-post on or off.
import crypto from 'node:crypto';
import { query, tx, route } from './db.js';
import { hashPassword, requireAdmin } from './auth.js';
import { publicCompany, publicUserRecord, anthropicKeyColumns } from './accounts.js';

const MIN_PASSWORD = 8;
const newId = () => crypto.randomUUID();
const normalizeEmail = (email) => String(email || '').trim().toLowerCase();

async function findCompany(id) {
  const { rows } = await query('select * from companies where id = $1', [id]);
  return rows[0] || null;
}

function passwordError(password) {
  return String(password || '').length < MIN_PASSWORD ? `Passwords need at least ${MIN_PASSWORD} characters.` : null;
}

async function emailTaken(email) {
  const { rows } = await query('select 1 from users where lower(email) = $1', [normalizeEmail(email)]);
  return rows.length > 0;
}

// Builds an UPDATE for the given columns and returns the updated row.
async function updateRow(table, id, changes) {
  const cols = Object.keys(changes);
  const sets = cols.map((c, i) => `${c} = $${i + 2}`);
  const values = cols.map((c) => {
    const v = changes[c];
    if (v instanceof Date || v === null || typeof v !== 'object') return v;
    return JSON.stringify(v); // plain objects and arrays go to jsonb columns
  });
  const { rows } = await query(`update ${table} set ${sets.join(', ')} where id = $1 returning *`, [id, ...values]);
  return rows[0];
}

export function mountAdmin(app) {
  // All companies, with their users and key status (never the key itself).
  app.get('/api/admin/companies', requireAdmin, route(async (req, res) => {
    const { rows: companies } = await query('select * from companies order by created_at');
    const { rows: users } = await query('select * from users order by created_at');
    res.json({
      companies: companies.map((c) => ({
        ...publicCompany(c),
        users: users.filter((u) => u.company_id === c.id).map(publicUserRecord),
      })),
    });
  }));

  // Creates a company and its first login.
  app.post('/api/admin/companies', requireAdmin, route(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const ownerName = String(req.body?.owner_name || '').trim();
    const email = normalizeEmail(req.body?.owner_email);
    const password = String(req.body?.owner_password || '');
    if (!name) return res.status(400).json({ error: 'Company name is required.' });
    if (!ownerName) return res.status(400).json({ error: 'The first user needs a name.' });
    if (!email.includes('@')) return res.status(400).json({ error: 'Enter a valid email for the first user.' });
    if (await emailTaken(email)) return res.status(400).json({ error: 'That email already has an account.' });
    const pwError = passwordError(password);
    if (pwError) return res.status(400).json({ error: pwError });

    const company = await tx(async (client) => {
      const { rows } = await client.query(
        'insert into companies (id, name) values ($1, $2) returning *',
        [newId(), name],
      );
      await client.query(
        'insert into users (id, company_id, email, name, password, role, active, must_change_password) values ($1, $2, $3, $4, $5, $6, true, true)',
        [newId(), rows[0].id, email, ownerName, hashPassword(password), 'customer'],
      );
      return rows[0];
    });
    res.status(201).json({ company: publicCompany(company) });
  }));

  // Turn a company on or off, allow auto-post, or change its name.
  app.put('/api/admin/companies/:id', requireAdmin, route(async (req, res) => {
    const company = await findCompany(req.params.id);
    if (!company) return res.status(404).json({ error: 'Company not found.' });
    const body = req.body || {};
    const changes = { updated_at: new Date() };

    if (typeof body.name === 'string' && body.name.trim()) changes.name = body.name.trim();
    if (typeof body.active === 'boolean') changes.active = body.active;
    if (typeof body.auto_post_allowed === 'boolean') {
      changes.auto_post_allowed = body.auto_post_allowed;
      // Taking the permission away also switches auto-post off straight away.
      if (!body.auto_post_allowed && company.auto_post?.enabled) {
        changes.auto_post = { ...company.auto_post, enabled: false };
      }
    }
    const updated = await updateRow('companies', company.id, changes);
    res.json({ company: publicCompany(updated) });
  }));

  // Set or clear the company's Anthropic API key. An empty value clears it.
  app.put('/api/admin/companies/:id/anthropic-key', requireAdmin, route(async (req, res) => {
    const company = await findCompany(req.params.id);
    if (!company) return res.status(404).json({ error: 'Company not found.' });
    const key = String(req.body?.api_key || '').trim();
    if (key && (key.length < 20 || /\s/.test(key))) {
      return res.status(400).json({ error: 'That does not look like an Anthropic API key.' });
    }
    let columns;
    try {
      columns = anthropicKeyColumns(key);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
    const updated = await updateRow('companies', company.id, { ...columns, updated_at: new Date() });
    res.json({ company: publicCompany(updated) });
  }));

  // Add another login to an existing company.
  app.post('/api/admin/companies/:id/users', requireAdmin, route(async (req, res) => {
    const company = await findCompany(req.params.id);
    if (!company) return res.status(404).json({ error: 'Company not found.' });
    const name = String(req.body?.name || '').trim();
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || '');
    if (!name) return res.status(400).json({ error: 'Name is required.' });
    if (!email.includes('@')) return res.status(400).json({ error: 'Enter a valid email.' });
    if (await emailTaken(email)) return res.status(400).json({ error: 'That email already has an account.' });
    const pwError = passwordError(password);
    if (pwError) return res.status(400).json({ error: pwError });

    const { rows } = await query(
      'insert into users (id, company_id, email, name, password, role, active, must_change_password) values ($1, $2, $3, $4, $5, $6, true, true) returning *',
      [newId(), company.id, email, name, hashPassword(password), 'customer'],
    );
    res.status(201).json({ user: publicUserRecord(rows[0]) });
  }));

  // Enable or disable a login, or set a temporary password. The customer must choose a new one at next login.
  app.put('/api/admin/users/:id', requireAdmin, route(async (req, res) => {
    const { rows } = await query('select * from users where id = $1', [req.params.id]);
    const user = rows[0];
    if (!user) return res.status(404).json({ error: 'User not found.' });
    const body = req.body || {};

    if (user.id === req.user.id && body.active === false) {
      return res.status(400).json({ error: 'You cannot disable your own login.' });
    }
    const changes = {};
    if (typeof body.active === 'boolean') changes.active = body.active;
    if (body.password) {
      const pwError = passwordError(body.password);
      if (pwError) return res.status(400).json({ error: pwError });
      changes.password = hashPassword(String(body.password));
      changes.must_change_password = true;
    }
    const updated = Object.keys(changes).length ? await updateRow('users', user.id, changes) : user;
    res.json({ user: publicUserRecord(updated) });
  }));
}
