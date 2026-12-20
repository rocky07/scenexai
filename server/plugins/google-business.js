// Google Business Profile plugin. Connects the Google account that manages a business and creates one
// connection per location. Lets the company read and answer reviews, and publish updates, events and offers.
// Google must approve API access for the Cloud project first (Business Profile APIs access request).
import { getConfig, updateConnectionToken } from './shared.js';

const SCOPE = 'https://www.googleapis.com/auth/business.manage';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ACCOUNTS_API = 'https://mybusinessaccountmanagement.googleapis.com/v1';
const INFO_API = 'https://mybusinessbusinessinformation.googleapis.com/v1';
const REVIEWS_API = 'https://mybusiness.googleapis.com/v4'; // reviews and local posts are still served here

const STARS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
const POST_TYPES = ['STANDARD', 'EVENT', 'OFFER'];
const BUTTON_TYPES = ['LEARN_MORE', 'BOOK', 'ORDER', 'SHOP', 'SIGN_UP', 'CALL'];
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_SUMMARY = 1500;
const MAX_REPLY = 4096;
const MAX_EVENT_TITLE = 58;

// A login that must be renewed by the person (the routes return needs_reconnect).
const reconnectError = (message) => Object.assign(new Error(message), { reconnect: true });
// Input the service would reject. The routes return 400 for these.
const badInput = (message) => Object.assign(new Error(message), { badInput: true });
const RECONNECT_MESSAGE = 'Google rejected the saved login. Reconnect Google Business Profile on the Setup tab.';

function withParams(url, params = {}) {
  const u = new URL(url);
  for (const [key, value] of Object.entries(params)) u.searchParams.set(key, String(value));
  return u.toString();
}

const lastSegment = (name) => String(name || '').split('/').pop();

function checkId(id) {
  if (!ID_PATTERN.test(String(id || ''))) throw badInput('That item id is not valid.');
}

// One HTTP call. Returns the status and the parsed body; callers decide what an error means.
async function call(url, { method = 'GET', token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form);
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(20_000) });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

// Google Business Profile API call. Throws a readable error, or a reconnect error when the login is refused.
async function gbp(url, options) {
  const { res, data } = await call(url, options);
  if (res.status === 401) throw reconnectError(RECONNECT_MESSAGE);
  if (res.status === 403) {
    throw new Error(`Google Business Profile: ${data.error?.message || 'this app does not have access to the Business Profile APIs yet.'}`);
  }
  if (!res.ok) {
    throw new Error(`Google Business Profile: ${data.error?.message || `request failed (${res.status})`}`);
  }
  return data;
}

// Reads every page of a list endpoint and returns the items under `key`.
async function allPages(url, key, token, params = {}) {
  const items = [];
  let pageToken;
  do {
    const next = withParams(url, { ...params, ...(pageToken ? { pageToken } : {}) });
    const data = await gbp(next, { token });
    items.push(...(data[key] || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return items;
}

// Access tokens last about an hour. The stored token holds the refresh token too, so the app can renew it
// without the person logging in again. Renewed tokens are saved back to the connection.
async function accessToken(conn) {
  const saved = JSON.parse(conn.token);
  const expiry = conn.expires_at ? new Date(conn.expires_at).getTime() : 0;
  if (saved.access_token && expiry - 60_000 > Date.now()) return saved.access_token;
  if (!saved.refresh_token) throw reconnectError(RECONNECT_MESSAGE);

  const config = await getConfig(conn.company_id, googleBusiness);
  const { res, data } = await call(TOKEN_URL, {
    method: 'POST',
    form: {
      grant_type: 'refresh_token',
      refresh_token: saved.refresh_token,
      client_id: config.client_id,
      client_secret: config.client_secret,
    },
  });
  if (!res.ok || !data.access_token) {
    if (data.error === 'invalid_grant') throw reconnectError(RECONNECT_MESSAGE);
    throw new Error(`Google: could not renew access (${data.error_description || res.status}).`);
  }

  const next = JSON.stringify({ access_token: data.access_token, refresh_token: saved.refresh_token });
  const expiresAt = new Date(Date.now() + (data.expires_in || 3600) * 1000).toISOString();
  await updateConnectionToken(conn.id, next, expiresAt);
  conn.token = next;
  conn.expires_at = expiresAt;
  return data.access_token;
}

function mapReview(r) {
  return {
    id: r.reviewId || lastSegment(r.name),
    reviewer: r.reviewer?.displayName || 'Google user',
    photo_url: r.reviewer?.profilePhotoUrl || null,
    rating: STARS[r.starRating] || 0,
    comment: r.comment || '',
    created_time: r.createTime || null,
    updated_time: r.updateTime || null,
    reply: r.reviewReply
      ? { comment: r.reviewReply.comment || '', updated_time: r.reviewReply.updateTime || null }
      : null,
  };
}

const pad = (n) => String(n).padStart(2, '0');
const formatDay = (d) => (d ? `${d.year}-${pad(d.month)}-${pad(d.day)}` : null);

const formatClock = (t) => (t ? `${pad(t.hours)}:${pad(t.minutes)}` : '');

function mapPost(p) {
  const schedule = p.event?.schedule;
  return {
    id: lastSegment(p.name),
    type: p.topicType || 'STANDARD',
    summary: p.summary || '',
    state: p.state || '',
    created_time: p.createTime || null,
    url: p.searchUrl || null,
    photo_url: p.media?.[0]?.sourceUrl || p.media?.[0]?.googleUrl || null,
    action: p.callToAction ? { type: p.callToAction.actionType || '', url: p.callToAction.url || '' } : null,
    event: p.event
      ? {
          title: p.event.title || '',
          start_date: formatDay(schedule?.startDate),
          end_date: formatDay(schedule?.endDate),
          start_time: formatClock(schedule?.startTime),
          end_time: formatClock(schedule?.endTime),
        }
      : null,
    offer: p.offer
      ? { coupon_code: p.offer.couponCode || '', redeem_url: p.offer.redeemOnlineUrl || '', terms: p.offer.termsConditions || '' }
      : null,
  };
}

const text = (value) => String(value ?? '').trim();

function parseDay(value, label) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text(value));
  if (!m) throw badInput(`${label} is required, in the form YYYY-MM-DD.`);
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function parseClock(value) {
  if (!text(value)) return null;
  const m = /^(\d{2}):(\d{2})$/.exec(text(value));
  if (!m) throw badInput('Times must look like 09:30.');
  return { hours: Number(m[1]), minutes: Number(m[2]) };
}

function requireHttps(url, label) {
  if (!url) return '';
  if (!/^https:\/\/\S+$/.test(url)) throw badInput(`${label} must start with https://`);
  return url;
}

// Builds the local post body Google expects from the form fields.
function buildLocalPost(input) {
  const type = text(input.type) || 'STANDARD';
  if (!POST_TYPES.includes(type)) throw badInput('Choose Update, Event or Offer.');

  const summary = text(input.summary);
  if (!summary) throw badInput('Write the text for this post.');
  if (summary.length > MAX_SUMMARY) throw badInput(`Posts are limited to ${MAX_SUMMARY} characters.`);

  const body = { languageCode: text(input.language_code) || 'en-US', topicType: type, summary };

  if (type !== 'STANDARD') {
    const title = text(input.event_title);
    if (!title) throw badInput('Give the event or offer a title.');
    if (title.length > MAX_EVENT_TITLE) throw badInput(`Titles are limited to ${MAX_EVENT_TITLE} characters.`);
    const startDate = parseDay(input.start_date, 'Start date');
    const endDate = parseDay(input.end_date || input.start_date, 'End date');
    const schedule = { startDate, endDate };
    const startTime = parseClock(input.start_time);
    const endTime = parseClock(input.end_time);
    if (startTime) schedule.startTime = startTime;
    if (endTime) schedule.endTime = endTime;
    body.event = { title, schedule };
  }

  if (type === 'OFFER') {
    const offer = {
      couponCode: text(input.coupon_code),
      redeemOnlineUrl: requireHttps(text(input.redeem_url), 'Redeem link'),
      termsConditions: text(input.terms),
    };
    body.offer = Object.fromEntries(Object.entries(offer).filter(([, v]) => v));
  }

  const actionType = text(input.action_type);
  if (actionType && actionType !== 'NONE') {
    if (!BUTTON_TYPES.includes(actionType)) throw badInput('That button type is not supported.');
    const callToAction = { actionType };
    if (actionType !== 'CALL') {
      callToAction.url = requireHttps(text(input.action_url), 'Button link');
      if (!callToAction.url) throw badInput('Add a link for the button.');
    }
    body.callToAction = callToAction;
  }

  // Optional photo. Google fetches it from this public https address, so it must be reachable from the internet.
  const photo = requireHttps(text(input.photo_url), 'Photo link');
  if (photo) body.media = [{ mediaFormat: 'PHOTO', sourceUrl: photo }];

  return body;
}

const googleBusiness = {
  id: 'google-business',
  name: 'Google Business Profile',
  description:
    'Manage reviews and publish updates, events and offers for your locations on Google Search and Maps.',
  fields: [
    { key: 'client_id', label: 'Client ID', help: 'Google Cloud Console → APIs & Services → Credentials → OAuth client (Web application).' },
    { key: 'client_secret', label: 'Client secret', secret: true },
  ],
  capabilities: { inbox: false, webhook: false, publish: true, feed: false, reviews: true, updates: true },

  loginUrl({ config, redirectUri, state }) {
    const url = new URL(AUTH_URL);
    url.searchParams.set('client_id', config.client_id);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', `openid email ${SCOPE}`);
    url.searchParams.set('access_type', 'offline'); // gives a refresh token
    url.searchParams.set('prompt', 'consent'); // makes Google return the refresh token on every login
    url.searchParams.set('state', state);
    return url.toString();
  },

  // Trades the login code for tokens, then creates one connection per location under every account.
  async exchange({ config, redirectUri, code }) {
    const { res, data: tokens } = await call(TOKEN_URL, {
      method: 'POST',
      form: {
        grant_type: 'authorization_code',
        code,
        client_id: config.client_id,
        client_secret: config.client_secret,
        redirect_uri: redirectUri,
      },
    });
    if (!res.ok || !tokens.access_token) {
      throw new Error(`Google: ${tokens.error_description || `token request failed (${res.status})`}`);
    }
    if (!tokens.refresh_token) {
      throw new Error('Google did not return a refresh token. Connect again and approve access.');
    }

    const stored = JSON.stringify({ access_token: tokens.access_token, refresh_token: tokens.refresh_token });
    const expiresAt = new Date(Date.now() + (tokens.expires_in || 3600) * 1000).toISOString();
    const accounts = await allPages(`${ACCOUNTS_API}/accounts`, 'accounts', tokens.access_token);

    const connections = [];
    for (const account of accounts) {
      const locations = await allPages(`${INFO_API}/${account.name}/locations`, 'locations', tokens.access_token, {
        readMask: 'name,title',
        pageSize: 100,
      });
      for (const location of locations) {
        const locationName = location.name.startsWith('accounts/') ? location.name : `${account.name}/${location.name}`;
        connections.push({
          external_id: locationName,
          name: location.title || 'Business location',
          token: stored,
          expires_at: expiresAt,
        });
      }
    }
    if (connections.length === 0) {
      throw new Error('No Business Profile locations were found for this Google account.');
    }
    return connections;
  },

  // Plain text publish, used by the Publish tab's drafts. Creates a standard update.
  async publish(conn, postText) {
    const post = await googleBusiness.updates.create(conn, { type: 'STANDARD', summary: postText });
    return { post_id: post.id };
  },

  // Reviews for one location, newest first, and the average rating.
  reviews: {
    async list(conn, pageSize = 50) {
      const token = await accessToken(conn);
      const data = await gbp(withParams(`${REVIEWS_API}/${conn.external_id}/reviews`, { pageSize, orderBy: 'updateTime desc' }), { token });
      return {
        reviews: (data.reviews || []).map(mapReview),
        average_rating: data.averageRating ?? null,
        total: Number(data.totalReviewCount || 0),
      };
    },

    async reply(conn, reviewId, comment) {
      checkId(reviewId);
      const reply = text(comment);
      if (!reply) throw badInput('Reply is empty.');
      if (reply.length > MAX_REPLY) throw badInput(`Replies are limited to ${MAX_REPLY} characters.`);
      const token = await accessToken(conn);
      const data = await gbp(`${REVIEWS_API}/${conn.external_id}/reviews/${reviewId}/reply`, {
        method: 'PUT',
        token,
        body: { comment: reply },
      });
      return { comment: data.comment || reply, updated_time: data.updateTime || null };
    },

    async deleteReply(conn, reviewId) {
      checkId(reviewId);
      const token = await accessToken(conn);
      await gbp(`${REVIEWS_API}/${conn.external_id}/reviews/${reviewId}/reply`, { method: 'DELETE', token });
      return { ok: true };
    },
  },

  // Updates, events and offers shown on the location's Google profile.
  updates: {
    async list(conn) {
      const token = await accessToken(conn);
      const data = await gbp(withParams(`${REVIEWS_API}/${conn.external_id}/localPosts`, { pageSize: 100 }), { token });
      return (data.localPosts || []).map(mapPost);
    },

    async create(conn, input) {
      const body = buildLocalPost(input);
      const token = await accessToken(conn);
      const post = await gbp(`${REVIEWS_API}/${conn.external_id}/localPosts`, { method: 'POST', token, body });
      return mapPost(post);
    },

    // Changes the text, event, offer, photo and button of an existing post. Google does not allow changing its type.
    async update(conn, postId, input) {
      checkId(postId);
      const token = await accessToken(conn);
      const current = await gbp(`${REVIEWS_API}/${conn.external_id}/localPosts/${postId}`, { token });
      const existingType = current.topicType || 'STANDARD';

      const body = buildLocalPost({ ...input, type: input.type || existingType });
      if (body.topicType !== existingType) {
        throw badInput('A post cannot change type. Delete it and create a new one instead.');
      }

      // Always send callToAction so removing the button clears it. Photo is sent only when one is given.
      const fields = ['summary', 'callToAction'];
      if (body.event) fields.push('event');
      if (body.offer) fields.push('offer');
      if (body.media) fields.push('media');

      const updated = await gbp(
        withParams(`${REVIEWS_API}/${conn.external_id}/localPosts/${postId}`, { updateMask: fields.join(',') }),
        { method: 'PATCH', token, body },
      );
      return mapPost(updated);
    },

    async remove(conn, postId) {
      checkId(postId);
      const token = await accessToken(conn);
      await gbp(`${REVIEWS_API}/${conn.external_id}/localPosts/${postId}`, { method: 'DELETE', token });
      return { ok: true };
    },
  },
};

export default googleBusiness;
