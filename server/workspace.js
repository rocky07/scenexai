// Scheduled briefings (daily briefing, weekly review, content ideas) and search across the workspace.
import crypto from 'node:crypto';
import { query, likeEscape } from './db.js';
import { complete } from './ai.js';
import { plugins } from './plugins/index.js';
import { connectionsFor, connectionWithToken } from './plugins/shared.js';
import { publishToTargets } from './drafts.js';
import { companyAnthropicKey } from './accounts.js';

// Times use the server's clock. Set TZ in the environment (for example TZ=America/New_York) to match your team.
export const KINDS = {
  daily_briefing: {
    title: 'Daily briefing',
    frequency: 'daily',
    hour: 8,
    weekday: null,
    prompt:
      'Write today\'s briefing for the team in under 250 words. Cover: which messages need a reply first, what changed since yesterday, and three priorities for today.',
  },
  weekly_review: {
    title: 'Weekly review',
    frequency: 'weekly',
    hour: 9,
    weekday: 1,
    prompt:
      'Write a weekly review in under 300 words. Cover: what went well, what needs attention, and the three things to focus on next week.',
  },
  content_ideas: {
    title: 'Content ideas',
    frequency: 'weekly',
    hour: 9,
    weekday: 3,
    prompt:
      'Write three social media posts for the coming week that fit the brand voice. Reply with only a JSON array, ' +
      'no other text. Each item must be an object with "hook" (a short title) and "text" (the ready-to-publish post, ' +
      'under 280 characters, no hashtags unless they fit naturally).',
  },
};

const TASK_ORDER = "case kind when 'daily_briefing' then 1 when 'weekly_review' then 2 else 3 end";

function nextRun(frequency, hour, weekday, from = new Date()) {
  const d = new Date(from);
  d.setHours(hour, 0, 0, 0);
  if (frequency === 'daily') {
    if (d <= from) d.setDate(d.getDate() + 1);
  } else {
    d.setDate(d.getDate() + ((weekday - d.getDay() + 7) % 7));
    if (d <= from) d.setDate(d.getDate() + 7);
  }
  return d.toISOString();
}

// Creates the three default tasks for a company the first time they're needed, then returns them.
export async function tasksFor(companyId) {
  for (const [kind, def] of Object.entries(KINDS)) {
    await query(
      `insert into scheduled (id, company_id, kind, enabled, frequency, hour, weekday, next_run_at)
       values ($1, $2, $3, true, $4, $5, $6, $7)
       on conflict (company_id, kind) do nothing`,
      [crypto.randomUUID(), companyId, kind, def.frequency, def.hour, JSON.stringify(def.weekday), nextRun(def.frequency, def.hour, def.weekday)],
    );
  }
  const { rows } = await query(`select * from scheduled where company_id = $1 order by ${TASK_ORDER}`, [companyId]);
  return rows;
}

export async function updateTask(companyId, taskId, { enabled, hour, weekday }) {
  const task = (await tasksFor(companyId)).find((t) => t.id === taskId);
  if (!task) return null;
  const next = { enabled: task.enabled, hour: task.hour, weekday: task.weekday };
  if (typeof enabled === 'boolean') next.enabled = enabled;
  if (Number.isInteger(hour) && hour >= 0 && hour <= 23) next.hour = hour;
  if (task.frequency === 'weekly' && Number.isInteger(weekday) && weekday >= 0 && weekday <= 6) next.weekday = weekday;
  const nextAt = nextRun(task.frequency, next.hour, next.weekday);
  const { rows } = await query(
    'update scheduled set enabled = $2, hour = $3, weekday = $4, next_run_at = $5 where id = $1 returning *',
    [task.id, next.enabled, next.hour, JSON.stringify(next.weekday), nextAt],
  );
  return rows[0];
}

export async function briefingsFor(companyId, limit = 30) {
  const { rows } = await query('select * from briefings where company_id = $1 order by created_at desc limit $2', [companyId, limit]);
  return rows;
}

// Gathers what the model should look at: company profile, connected inboxes, recent chats.
async function gatherContext(company) {
  const lines = [];
  for (const field of ['products', 'brand_voice', 'target_audience']) {
    if (company[field]) lines.push(`${field.replace('_', ' ')}: ${company[field]}`);
  }

  for (const plugin of plugins.filter((p) => p.capabilities.inbox)) {
    for (const account of await connectionsFor(company.id, plugin.id)) {
      const conn = await connectionWithToken(company.id, plugin.id, account.id);
      try {
        const conversations = await plugin.inbox.conversations(conn);
        lines.push(`${plugin.name} – ${account.name}: ${conversations.length} recent conversations`);
        for (const conv of conversations.slice(0, 10)) {
          lines.push(`- ${conv.customer?.name || 'Customer'} (${conv.updated_time}): "${conv.snippet}"`);
        }
      } catch (err) {
        lines.push(`${plugin.name} – ${account.name}: messages could not be loaded (${err.message})`);
      }
    }
  }

  for (const plugin of plugins.filter((p) => p.capabilities.feed)) {
    for (const account of await connectionsFor(company.id, plugin.id)) {
      const conn = await connectionWithToken(company.id, plugin.id, account.id);
      try {
        const posts = (await plugin.feed.posts(conn, 10)).slice(0, 5);
        lines.push(`${plugin.name} – ${account.name}: top recent posts by engagement`);
        for (const post of posts) {
          const top = post.top_comments[0];
          lines.push(
            `- "${post.text.slice(0, 200)}" (${post.reactions} reactions, ${post.comments} comments)` +
              (top ? ` Top comment: "${top.text.slice(0, 120)}"` : ''),
          );
        }
      } catch (err) {
        lines.push(`${plugin.name} – ${account.name}: posts could not be loaded (${err.message})`);
      }
    }
  }

  const { rows: recentChats } = await query(
    'select title from chats where company_id = $1 order by updated_at desc limit 8',
    [company.id],
  );
  if (recentChats.length) lines.push(`Recent chats: ${recentChats.map((c) => `"${c.title}"`).join(', ')}`);

  return lines.join('\n').slice(0, 6000) || 'No connected accounts or recent activity yet.';
}

// Pulls the structured posts out of a content-ideas reply. Returns [] if the reply isn't valid JSON.
export function parsePosts(text) {
  const match = String(text).match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    return JSON.parse(match[0])
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .slice(0, 5)
      .map((item) => ({ hook: String(item.hook || '').slice(0, 120), text: item.text.trim().slice(0, 1000) }));
  } catch {
    return [];
  }
}

function readable(posts, fallback) {
  if (!posts.length) return fallback;
  return posts.map((p, i) => `${i + 1}. ${p.hook}\n${p.text}`).join('\n\n');
}

// Tries Claude first when a key is set, then falls back to the local model if Claude fails.
async function generate(company, kind) {
  const context = await gatherContext(company);
  const system = [
    `You are the marketing assistant for ${company.name}.`,
    'Write plain text with short headings. Nothing is published without the owner approving it.',
  ].join(' ');
  const messages = [{ role: 'user', content: `${KINDS[kind].prompt}\n\nContext:\n${context}` }];

  const anthropicKey = companyAnthropicKey(company);
  const order = anthropicKey || process.env.ANTHROPIC_API_KEY ? ['claude', 'local'] : ['local'];
  const errors = [];
  for (const provider of order) {
    try {
      const content = await complete({ provider, system, messages, anthropicKey });
      return { content, provider, fellBack: errors.length > 0 };
    } catch (err) {
      errors.push(`${provider}: ${err.message}`);
    }
  }
  throw new Error(errors.join(' | '));
}

const MAX_AUTO_POSTS = 3;

// Publishes up to MAX_AUTO_POSTS posts from a briefing to the owner's chosen accounts.
async function autoPublish(company, briefing) {
  for (const post of briefing.posts.slice(0, MAX_AUTO_POSTS)) {
    await publishToTargets(company.id, post.text, company.auto_post.targets, { auto: true });
  }
}

export async function runTask(companyId, task) {
  const { rows: companies } = await query('select * from companies where id = $1', [companyId]);
  const company = companies[0];
  const nextAt = () => nextRun(task.frequency, task.hour, task.weekday);
  try {
    const { content, provider, fellBack } = await generate(company, task.kind);
    const posts = task.kind === 'content_ideas' ? parsePosts(content) : [];
    const { rows: briefingRows } = await query(
      `insert into briefings (id, company_id, kind, title, content, posts, provider, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, now()) returning *`,
      [crypto.randomUUID(), companyId, task.kind, KINDS[task.kind].title, readable(posts, content), JSON.stringify(posts), provider],
    );
    const briefing = briefingRows[0];
    // Keep the newest 500 briefings per company.
    await query(
      `delete from briefings where company_id = $1 and id not in
         (select id from briefings where company_id = $1 order by created_at desc limit 500)`,
      [companyId],
    );
    // Auto-post runs only if the owner turned it on for this company.
    if (posts.length && company.auto_post?.enabled && company.auto_post.targets?.length) {
      autoPublish(company, briefing).catch((err) => console.error('Auto-post failed:', err.message));
    }
    // Say so when the local model wrote it, so the owner knows why it differs.
    const note = fellBack ? 'Claude was unavailable, so the local model wrote the last briefing.' : null;
    await query(
      'update scheduled set note = $2, last_error = null, last_run_at = now(), next_run_at = $3 where id = $1',
      [task.id, note, nextAt()],
    );
    return briefing;
  } catch (err) {
    // Still move the schedule forward so a failing provider doesn't retry every minute.
    await query('update scheduled set last_error = $2, last_run_at = now(), next_run_at = $3 where id = $1', [
      task.id,
      err.message,
      nextAt(),
    ]);
    throw err;
  }
}

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const { rows: due } = await query('select * from scheduled where enabled and next_run_at <= now()');
    for (const task of due) {
      try {
        await runTask(task.company_id, task);
      } catch (err) {
        console.error(`Scheduled ${task.kind} failed:`, err.message);
      }
    }
  } finally {
    ticking = false;
  }
}

export function startScheduler() {
  setInterval(() => tick().catch((err) => console.error('Scheduler error:', err.message)), 60_000);
}

// ---- Search ----------------------------------------------------------------

export async function search(companyId, q) {
  const needle = q.trim();
  if (!needle) return { chats: [], briefings: [], plugins: [], accounts: [] };
  const pattern = `%${likeEscape(needle)}%`;
  const lower = needle.toLowerCase();
  const has = (text) => String(text || '').toLowerCase().includes(lower);

  const { rows: chatRows } = await query(
    `select id, title, updated_at from chats c
     where company_id = $1 and (title ilike $2 or exists (
       select 1 from messages m where m.chat_id = c.id and m.content ilike $2))
     order by updated_at desc limit 10`,
    [companyId, pattern],
  );
  const chats = chatRows.map((c) => ({ id: c.id, title: c.title, updated_at: c.updated_at }));

  const { rows: briefingRows } = await query(
    `select id, title, created_at from briefings
     where company_id = $1 and (title ilike $2 or content ilike $2)
     order by created_at desc limit 10`,
    [companyId, pattern],
  );
  const briefings = briefingRows.map((b) => ({ id: b.id, title: b.title, created_at: b.created_at }));

  const pluginHits = plugins
    .filter((p) => has(p.name) || has(p.description))
    .map((p) => ({ id: p.id, name: p.name }));

  const accountHits = [];
  for (const p of plugins) {
    for (const c of await connectionsFor(companyId, p.id)) {
      if (has(c.name)) accountHits.push({ plugin_id: p.id, plugin_name: p.name, id: c.id, name: c.name });
    }
  }

  return { chats, briefings, plugins: pluginHits, accounts: accountHits };
}
