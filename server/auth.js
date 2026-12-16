import crypto from 'node:crypto';
import { query, route } from './db.js';

const SESSION_DAYS = 7;
const PASSWORD_CHANGE_ALLOWED = new Set(['/api/me', '/api/auth/logout', '/api/auth/change-password']);

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await query('insert into sessions (token, user_id, expires) values ($1, $2, now() + make_interval(days => $3))', [
    token,
    userId,
    SESSION_DAYS,
  ]);
  return token;
}

export async function deleteSession(token) {
  await query('delete from sessions where token = $1', [token]);
}

// Express middleware: expects "Authorization: Bearer <token>" and sets req.user / req.company.
export const requireAuth = route(async (req, res, next) => {
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  const { rows: sessions } = await query('select user_id from sessions where token = $1 and expires > now()', [token]);
  if (!sessions.length) return res.status(401).json({ error: 'Please log in again.' });

  const { rows: users } = await query(
    'select id, company_id, email, name, role, active, must_change_password from users where id = $1',
    [sessions[0].user_id],
  );
  const user = users[0];
  if (!user) return res.status(401).json({ error: 'Please log in again.' });
  if (user.active === false) return res.status(403).json({ error: 'This account has been disabled.' });
  // Until a temporary password is replaced, only these calls are allowed.
  if (user.must_change_password && !PASSWORD_CHANGE_ALLOWED.has(req.path)) {
    return res.status(403).json({ error: 'You must choose a new password first.', code: 'password_change_required' });
  }

  const { rows: companies } = await query('select * from companies where id = $1', [user.company_id]);
  const company = companies[0];
  if (company?.active === false) return res.status(403).json({ error: 'This company account has been disabled.' });

  req.token = token;
  req.user = user;
  req.company = company;
  next();
});

// For admin screens: the signed-in user must have the admin role.
export const requireAdmin = (req, res, next) =>
  requireAuth(req, res, (err) => {
    if (err) return next(err);
    if (res.headersSent) return undefined;
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only.' });
    next();
  });

export function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    company_id: user.company_id,
    role: user.role || 'customer',
    must_change_password: Boolean(user.must_change_password),
  };
}
