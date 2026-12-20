// Plugin configuration and connected accounts, stored in PostgreSQL.
import crypto from 'node:crypto';
import { query, tx } from '../db.js';
import { encrypt, decrypt } from '../crypto.js';

// App settings (Meta app ID and secret, LinkedIn client ID and secret) belong to Scenex AI, not to each company.
// They are stored once, under this owner id. Company arguments are kept for the callers' benefit and ignored.
const PLATFORM = 'platform';

export async function platformConfigRow(pluginId) {
  const { rows } = await query('select * from plugin_configs where company_id = $1 and plugin_id = $2', [PLATFORM, pluginId]);
  return rows[0] || null;
}

// Returns the company's values for a plugin. Secret fields are decrypted here, on the server only.
export async function getConfig(_companyId, plugin) {
  const row = await platformConfigRow(plugin.id);
  const values = {};
  for (const field of plugin.fields) {
    const raw = row?.values?.[field.key];
    values[field.key] = raw ? (field.secret ? decrypt(raw) : raw) : '';
  }
  return values;
}

// What the settings page may show: plain values, and only "is set" for secrets.
export async function publicConfig(_companyId, plugin) {
  const row = await platformConfigRow(plugin.id);
  return plugin.fields.map((field) => ({
    key: field.key,
    label: field.label,
    help: field.help || '',
    secret: Boolean(field.secret),
    value: field.secret ? '' : row?.values?.[field.key] || '',
    is_set: Boolean(row?.values?.[field.key]),
  }));
}

export async function isConfigured(companyId, plugin) {
  const config = await getConfig(companyId, plugin);
  return plugin.fields.every((field) => Boolean(config[field.key]));
}

// Blank secret input means "keep the saved value", so the page never has to resend secrets.
export async function saveConfig(_companyId, plugin, incoming) {
  const row = await platformConfigRow(plugin.id);
  const values = { ...(row?.values || {}) };
  for (const field of plugin.fields) {
    if (!(field.key in incoming)) continue;
    const value = String(incoming[field.key] ?? '').trim();
    if (field.secret) {
      if (value) values[field.key] = encrypt(value);
    } else {
      values[field.key] = value;
    }
  }
  await query(
    `insert into plugin_configs (company_id, plugin_id, values, updated_at) values ($1, $2, $3, now())
     on conflict (company_id, plugin_id) do update set values = excluded.values, updated_at = now()`,
    [PLATFORM, plugin.id, JSON.stringify(values)],
  );
}

export async function connectionsFor(companyId, pluginId) {
  const { rows } = await query(
    'select * from plugin_connections where company_id = $1 and plugin_id = $2 order by connected_at',
    [companyId, pluginId],
  );
  return rows;
}

export function publicConnection(c) {
  return { id: c.id, external_id: c.external_id, name: c.name, connected_at: c.connected_at };
}

// Replaces an earlier connection to the same external account (for example, the same Facebook Page).
export async function addConnections(companyId, plugin, accounts) {
  await tx(async (client) => {
    for (const account of accounts) {
      await client.query(
        'delete from plugin_connections where company_id = $1 and plugin_id = $2 and external_id = $3',
        [companyId, plugin.id, account.external_id],
      );
      await client.query(
        `insert into plugin_connections (id, company_id, plugin_id, external_id, name, token_enc, expires_at, connected_at)
         values ($1, $2, $3, $4, $5, $6, $7, now())`,
        [
          crypto.randomUUID(),
          companyId,
          plugin.id,
          account.external_id,
          account.name,
          encrypt(account.token),
          account.expires_at || null,
        ],
      );
    }
  });
}

export async function removeConnection(companyId, pluginId, connectionId) {
  await query('delete from plugin_connections where id = $1 and company_id = $2 and plugin_id = $3', [
    connectionId,
    companyId,
    pluginId,
  ]);
}

// Finds one of the company's connections with its decrypted token.
export async function connectionWithToken(companyId, pluginId, connectionId) {
  const { rows } = await query('select * from plugin_connections where id = $1 and company_id = $2 and plugin_id = $3', [
    connectionId,
    companyId,
    pluginId,
  ]);
  const row = rows[0];
  if (!row) return null;
  return {
    ...publicConnection(row),
    id: row.id,
    company_id: row.company_id,
    external_id: row.external_id,
    expires_at: row.expires_at,
    token: decrypt(row.token_enc),
  };
}

// Stores a refreshed token for a connection (used by plugins whose access tokens expire).
export async function updateConnectionToken(connectionId, token, expiresAt) {
  await query(
    'update plugin_connections set token_enc = $2, expires_at = $3, updated_at = now() where id = $1',
    [connectionId, encrypt(token), expiresAt],
  );
}

// Used by webhooks: which company owns this external account?
export async function findByExternal(pluginId, externalId) {
  const { rows } = await query('select * from plugin_connections where plugin_id = $1 and external_id = $2 limit 1', [
    pluginId,
    externalId,
  ]);
  return rows[0] || null;
}
