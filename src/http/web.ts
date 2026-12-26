import express, { type Request, type Response, type Router } from 'express';
import { readFileSync } from 'node:fs';
import { rateLimit } from 'express-rate-limit';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { ACCESS_LEVELS, levelAllows, type AccessLevel } from '../config.js';
import type { HttpConfig } from './config.js';
import { enqueueScheduled } from '../scheduled-mail/module.js';
import type { ScheduledMailQueue } from '../scheduled-mail/queue.js';
import { randomToken, safeEqual } from './crypto.js';
import { grantableScopes, normalizeScopes, SCOPES } from './oauth.js';
import type { MailAccountSettings, Store, User, UserRole } from './store.js';
import {
  accountPage,
  adminUsersPage,
  adminUserPage,
  consentPage,
  editAccountPage,
  loginPage,
  messagePage,
  registerPage,
  scheduledMailPage,
} from './views.js';

interface WebOptions {
  store: Store;
  config: HttpConfig;
  scheduledQueue?: ScheduledMailQueue;
  /** Called whenever the mail accounts or grants of a user change. */
  onUserChanged: (userId: number) => void;
}

const SESSION_TTL = 7 * 24 * 3600;

function parseCookies(req: Request): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    try {
      result[key] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      // ignore malformed cookies
    }
  }
  return result;
}

/** Only allow local redirects after login, never to other hosts. */
function safeNext(value: unknown): string {
  const next = typeof value === 'string' ? value : '';
  return next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/account';
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  return typeof value === 'string' ? [value] : [];
}

function parsePort(value: unknown, fallback: number): number {
  const n = Number.parseInt(str(value), 10);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

/** Builds account settings from the form. Empty password fields keep the previous values. */
function settingsFromForm(body: Record<string, unknown>, previous?: MailAccountSettings): { name: string; settings: MailAccountSettings } {
  const name = str(body.name);
  if (!/^[A-Za-z0-9._-]{1,50}$/.test(name)) throw new Error('Invalid account name.');
  const imapSecure = body.imap_secure === '1';
  const imapPassword = typeof body.imap_password === 'string' && body.imap_password ? body.imap_password : previous?.imap.password;
  const imap = {
    host: str(body.imap_host),
    port: parsePort(body.imap_port, imapSecure ? 993 : 143),
    secure: imapSecure,
    user: str(body.imap_user),
    password: imapPassword ?? '',
    tlsRejectUnauthorized: body.imap_tls_insecure !== '1',
  };
  if (!imap.host || !imap.user || !imap.password) throw new Error('IMAP host, username and password are required.');

  let smtp: MailAccountSettings['smtp'];
  const smtpHost = str(body.smtp_host);
  if (smtpHost) {
    const smtpSecure = body.smtp_secure === '1';
    const smtpUser = str(body.smtp_user) || imap.user;
    const newPassword = typeof body.smtp_password === 'string' ? body.smtp_password : '';
    // Keep a previously stored separate SMTP password, otherwise fall back to the IMAP password.
    const prevSmtpPassword = previous?.smtp && previous.smtp.password !== previous.imap.password ? previous.smtp.password : undefined;
    smtp = {
      host: smtpHost,
      port: parsePort(body.smtp_port, smtpSecure ? 465 : 587),
      secure: smtpSecure,
      user: smtpUser,
      password: newPassword || prevSmtpPassword || imap.password,
      from: str(body.smtp_from) || smtpUser,
      tlsRejectUnauthorized: imap.tlsRejectUnauthorized,
      saveToSent: body.smtp_save_to_sent === '1',
    };
  }
  const access = (ACCESS_LEVELS as string[]).includes(String(body.access)) ? (body.access as AccessLevel) : 'organize';
  return { name, settings: { imap, smtp, access } };
}

async function testAccount(settings: MailAccountSettings): Promise<string> {
  const { imap } = settings;
  const client = new ImapFlow({
    host: imap.host,
    port: imap.port,
    secure: imap.secure,
    auth: { user: imap.user, pass: imap.password },
    tls: { rejectUnauthorized: imap.tlsRejectUnauthorized },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
  });
  client.on('error', () => undefined);
  await client.connect();
  const boxes = await client.list();
  await client.logout();
  let result = `IMAP login successful (${boxes.length} mailboxes).`;
  if (settings.smtp) {
    const smtp = settings.smtp;
    const transport = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: smtp.user ? { user: smtp.user, pass: smtp.password ?? '' } : undefined,
      tls: { rejectUnauthorized: smtp.tlsRejectUnauthorized },
      connectionTimeout: 15_000,
    });
    try {
      await transport.verify();
      result += ' SMTP login successful.';
    } finally {
      transport.close();
    }
  }
  return result;
}

export function webRouter({ store, config, onUserChanged, scheduledQueue }: WebOptions): Router {
  const router = express.Router();
  const secure = config.publicUrl.protocol === 'https:';
  // __Host- cookies are bound to this exact origin; they require the Secure attribute.
  const SESSION_COOKIE = secure ? '__Host-mcpimap_session' : 'mcpimap_session';
  const CSRF_COOKIE = secure ? '__Host-mcpimap_csrf' : 'mcpimap_csrf';
  const mcpUrl = new URL('/mcp', config.publicUrl).href;

  router.use(express.urlencoded({ extended: false, limit: '100kb' }));
  router.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    });
    next();
  });

  const setCookie = (res: Response, name: string, value: string, maxAge: number) => {
    res.cookie(name, value, { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: maxAge * 1000 });
  };

  /** Double-submit CSRF token: the cookie value must be echoed in each form. */
  const csrfToken = (req: Request, res: Response): string => {
    let token = parseCookies(req)[CSRF_COOKIE];
    if (!token || token.length < 20) {
      token = randomToken(24);
      setCookie(res, CSRF_COOKIE, token, SESSION_TTL);
    }
    return token;
  };
  const checkCsrf = (req: Request): boolean => {
    const cookie = parseCookies(req)[CSRF_COOKIE];
    const sent = typeof req.body?.csrf === 'string' ? req.body.csrf : '';
    return Boolean(cookie && sent && safeEqual(cookie, sent));
  };
  const currentUser = (req: Request): User | undefined => {
    const sid = parseCookies(req)[SESSION_COOKIE];
    return sid ? store.sessionUser(sid) : undefined;
  };

  const render = (res: Response, html: string, status = 200) => res.status(status).type('html').send(html);

  /** Where the user signs in: server host and, during an OAuth flow, the requesting application. */
  const signInContext = (next: string) => {
    let clientName: string | undefined;
    const url = new URL(next, config.publicUrl);
    const requestId = url.pathname === '/oauth/consent' ? url.searchParams.get('request') : null;
    const request = requestId ? store.getAuthRequest(requestId) : undefined;
    if (request) clientName = store.getClient(request.clientId)?.client_name || request.clientId;
    return { host: config.publicUrl.host, clientName };
  };

  const forbidden = (req: Request, res: Response) =>
    render(res, messagePage({ title: 'Error', csrf: csrfToken(req, res), heading: 'Request rejected', text: 'Invalid or missing form token. Please go back, reload the page and try again.' }), 403);

  /** Route wrapper that requires a logged-in user (and a valid CSRF token for POST). */
  const authed =
    (fn: (req: Request, res: Response, user: User) => unknown) => async (req: Request, res: Response) => {
      const user = currentUser(req);
      if (!user) return res.redirect(303, `/login?next=${encodeURIComponent(req.method === 'GET' ? req.originalUrl : '/account')}`);
      if (req.method === 'POST' && !checkCsrf(req)) return forbidden(req, res);
      try {
        await fn(req, res, user);
      } catch (err) {
        render(res, messagePage({ title: 'Error', user, csrf: csrfToken(req, res), heading: 'Something went wrong', text: (err as Error).message }), 400);
      }
    };

  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });

  router.get('/static/bootstrap.min.css', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=86400').type('css').send(readFileSync(new URL('./assets/bootstrap.min.css', import.meta.url), 'utf8'));
  });

  router.get('/', (_req, res) => res.redirect(302, '/account'));

  // ---- login / logout / registration ----------------------------------------------------------

  router.get('/login', (req, res) => {
    const next = safeNext(req.query.next);
    if (currentUser(req)) return res.redirect(303, next);
    render(res, loginPage({ title: 'Sign in', csrf: csrfToken(req, res), next, allowRegistration: config.allowRegistration, ...signInContext(next) }));
  });

  router.post('/login', loginLimiter, async (req, res) => {
    const next = safeNext(req.body?.next);
    if (!checkCsrf(req)) return forbidden(req, res);
    const username = str(req.body?.username);
    const user = await store.authenticate(username, typeof req.body?.password === 'string' ? req.body.password : '');
    if (!user) {
      return render(
        res,
        loginPage({ title: 'Sign in', csrf: csrfToken(req, res), next, username, allowRegistration: config.allowRegistration, error: 'Invalid username or password.', ...signInContext(next) }),
        401,
      );
    }
    const old = parseCookies(req)[SESSION_COOKIE];
    if (old) store.deleteSession(old);
    setCookie(res, SESSION_COOKIE, store.createSession(user.id, SESSION_TTL), SESSION_TTL);
    res.redirect(303, next);
  });

  router.post('/logout', (req, res) => {
    if (!checkCsrf(req)) return forbidden(req, res);
    const sid = parseCookies(req)[SESSION_COOKIE];
    if (sid) store.deleteSession(sid);
    res.clearCookie(SESSION_COOKIE, { path: '/', secure, httpOnly: true, sameSite: 'lax' });
    res.redirect(303, '/login');
  });

  router.get('/register', (req, res) => {
    if (!config.allowRegistration) return res.redirect(303, '/login');
    const next = safeNext(req.query.next);
    render(res, registerPage({ title: 'Create account', csrf: csrfToken(req, res), next, ...signInContext(next) }));
  });

  router.post('/register', loginLimiter, async (req, res) => {
    if (!config.allowRegistration) return res.redirect(303, '/login');
    if (!checkCsrf(req)) return forbidden(req, res);
    const next = safeNext(req.body?.next);
    const username = str(req.body?.username);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    try {
      if (password !== req.body?.password2) throw new Error('Passwords do not match.');
      const user = await store.createUser(username, password);
      setCookie(res, SESSION_COOKIE, store.createSession(user.id, SESSION_TTL), SESSION_TTL);
      res.redirect(303, next);
    } catch (err) {
      render(res, registerPage({ title: 'Create account', csrf: csrfToken(req, res), next, username, error: (err as Error).message, ...signInContext(next) }), 400);
    }
  });

  const admin = (fn: (req: Request, res: Response, user: User) => unknown) =>
    authed((req, res, user) => {
      if (user.role !== 'ADMIN') {
        return render(res, messagePage({
          title: 'Access denied', user, csrf: csrfToken(req, res),
          heading: 'Access denied', text: 'Administrator access required.',
        }), 403);
      }
      return fn(req, res, user);
    });

  const userRole = (value: unknown): UserRole => {
    if (value !== 'ADMIN' && value !== 'USER') throw new Error('Select a valid role.');
    return value;
  };

  const newPassword = (req: Request): string => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (password !== req.body?.password2) throw new Error('Passwords do not match.');
    return password;
  };

  router.get('/admin/users', admin((req, res, user) => {
    render(res, adminUsersPage({ title: 'Manage users', user, csrf: csrfToken(req, res) }, store.listUsers()));
  }));

  router.get('/admin/users/new', admin((req, res, user) => {
    render(res, adminUserPage({ title: 'Create user', user, csrf: csrfToken(req, res) }));
  }));

  router.post('/admin/users/new', admin(async (req, res, user) => {
    await store.createUser(str(req.body?.username), newPassword(req), userRole(req.body?.role), user.id);
    res.redirect(303, '/admin/users');
  }));

  router.get('/admin/users/:id', admin((req, res, user) => {
    const target = store.listUsers().find(candidate => candidate.id === Number(req.params.id));
    if (!target) {
      return render(res, messagePage({
        title: 'User not found', user, csrf: csrfToken(req, res),
        heading: 'User not found', text: 'This user is unavailable.',
      }), 404);
    }
    return render(res, adminUserPage({ title: 'Edit user', user, csrf: csrfToken(req, res), managedTokens: store.listApiTokens(target.id), availableTokenScopes: grantableScopes(config) }, target));
  }));

  router.post('/admin/users/:id', admin(async (req, res, user) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid user ID.');
    switch (req.body?.action) {
      case 'edit':
        store.updateUser(user.id, id, str(req.body?.username), userRole(req.body?.role));
        break;
      case 'reset':
        await store.setPassword(id, newPassword(req), user.id);
        onUserChanged(id);
        break;
      case 'activate':
        store.setUserActive(user.id, id, true);
        break;
      case 'deactivate':
        store.setUserActive(user.id, id, false);
        onUserChanged(id);
        break;
      case 'delete':
        if (req.body?.confirm !== '1') throw new Error('Confirm user deletion.');
        store.deleteUser(id, user.id);
        onUserChanged(id);
        break;
      default:
        throw new Error('Unknown user action.');
    }
    res.redirect(303, '/admin/users');
  }));

  // Delegated token administration is explicit and does not alter the admin's login session.
  // Every operation resolves its target from the URL and rechecks ADMIN authorization + CSRF.
  router.post('/admin/users/:id/api-tokens', admin((req, res, actor) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid user ID.');
    const target = store.getUser(id);
    if (!target || !target.active) throw new Error('Target user is unavailable or inactive.');
    const durations: Record<string, number | null> = {
      '30d': 30 * 86400, '90d': 90 * 86400, '365d': 365 * 86400, never: null,
    };
    const duration = str(req.body?.duration);
    if (!Object.prototype.hasOwnProperty.call(durations, duration)) throw new Error('Invalid token duration.');
    const available = grantableScopes(config);
    const requested = list(req.body?.scope);
    if (!requested.length || requested.some(scope => !available.includes(scope))) throw new Error('Invalid token permissions.');
    const scopes = normalizeScopes([SCOPES.read, ...requested]);
    if (scopes.some(scope => !available.includes(scope))) throw new Error('Token permissions exceed server limits.');
    const token = store.createApiToken(target.id, str(req.body?.name), durations[duration], scopes);
    render(res, messagePage({
      title: 'User API token created', user: actor, csrf: csrfToken(req, res),
      heading: `MCP token created for ${target.username}`,
      text: 'Copy this token now. It is shown only once and belongs to the selected user: ' + token,
    }));
  }));

  router.post('/admin/users/:id/api-tokens/:tokenId/revoke', admin((req, res) => {
    const id = Number(req.params.id);
    const tokenId = Number(req.params.tokenId);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(tokenId) || tokenId < 1) throw new Error('Invalid identifier.');
    if (!store.getUser(id)) throw new Error('Target user not found.');
    store.revokeApiToken(id, tokenId);
    res.redirect(303, `/admin/users/${id}#managed-tokens`);
  }));

  // ---- OAuth consent --------------------------------------------------------------------------

  router.get('/oauth/consent', (req, res) => {
    const requestId = str(req.query.request);
    const request = store.getAuthRequest(requestId);
    if (!request) {
      return render(res, messagePage({ title: 'Expired', csrf: csrfToken(req, res), heading: 'Authorization request expired', text: 'Please start the connection from your MCP client again.' }), 400);
    }
    const user = currentUser(req);
    if (!user) return res.redirect(303, `/login?next=${encodeURIComponent(req.originalUrl)}`);
    const client = store.getClient(request.clientId);
    render(
      res,
      consentPage({
        title: 'Authorize',
        user,
        csrf: csrfToken(req, res),
        requestId,
        clientName: client?.client_name || request.clientId,
        redirectHost: new URL(request.redirectUri).host || request.redirectUri,
        requested: normalizeScopes(request.scopes),
        available: grantableScopes(config),
        accountCount: store.listMailAccounts(user.id).length,
      }),
    );
  });

  router.post(
    '/oauth/consent',
    authed((req, res, user) => {
      const requestId = str(req.body?.request);
      const request = store.getAuthRequest(requestId);
      if (!request) throw new Error('Authorization request expired. Please start again from your MCP client.');
      store.deleteAuthRequest(requestId);

      const target = new URL(request.redirectUri);
      if (request.state !== undefined) target.searchParams.set('state', request.state);
      if (req.body?.action !== 'approve') {
        target.searchParams.set('error', 'access_denied');
        target.searchParams.set('error_description', 'The user denied the request');
        return res.redirect(303, target.href);
      }
      const available = grantableScopes(config);
      // Delete and send imply organize; anything not offered by the server is dropped.
      const scopes = normalizeScopes(list(req.body?.scope)).filter((s) => available.includes(s));
      const code = store.createAuthCode({ ...request, scopes, userId: user.id });
      target.searchParams.set('code', code);
      res.redirect(303, target.href);
    }),
  );

  router.get('/admin/scheduled-mail',authed((req,res,user)=>{
    if(user.role!=='ADMIN') return res.status(403).send('Forbidden');
    render(res,scheduledMailPage({title:'Scheduled Mail administration',user,csrf:csrfToken(req,res),
      jobs:scheduledQueue?.listAll()??[],counts:scheduledQueue?.countsAll()??[],
      enabled:Boolean(scheduledQueue),paused:scheduledQueue ? !scheduledQueue.isEnabled() : false,admin:true}));
  }));
  router.post('/admin/scheduled-mail/settings',authed((req,res,user)=>{
    if(user.role!=='ADMIN') return res.status(403).send('Forbidden');
    if(!scheduledQueue) throw new Error('Scheduled Mail is disabled by server configuration');
    const enabled=str(req.body?.enabled);
    if(enabled!=='true' && enabled!=='false') throw new Error('Invalid module state');
    scheduledQueue.setEnabled(enabled==='true');
    res.redirect(303,'/admin/scheduled-mail');
  }));
  router.get('/scheduled-mail',authed((req,res,user)=>{
    const mailboxes=store.accountConfigs(user.id).filter(a=>a.smtp && levelAllows(a.access,'send')).map(a=>a.name);
    render(res,scheduledMailPage({title:'Scheduled Mail',user,csrf:csrfToken(req,res),
      jobs:scheduledQueue?.list(user.id,undefined,100)??[],
      counts:scheduledQueue?.counts(user.id)??[],enabled:Boolean(scheduledQueue),
      paused:scheduledQueue ? !scheduledQueue.isEnabled() : false,mailboxes}));
  }));
  router.post('/scheduled-mail/new',authed(async (req,res,user)=>{
    if(!scheduledQueue || !scheduledQueue.isEnabled()) throw new Error('Scheduled Mail is not enabled');
    const account=str(req.body?.account);
    const parseRecipients=(field:string):string[]=>{
      const value=str(req.body?.[field]).trim();
      if(!value)return [];
      const items=value.split(',').map(v=>v.trim());
      if(items.length>50 || items.some(v=>! /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(v)))
        throw new Error('Invalid email address in '+field);
      return items;
    };
    const to=parseRecipients('to'),cc=parseRecipients('cc'),bcc=parseRecipients('bcc');
    if(!to.length)throw new Error('At least one To recipient is required');
    const subject=str(req.body?.subject).trim(),text=str(req.body?.text);
    if(!subject || subject.length>500 || !text.trim() || text.length>40000)throw new Error('Invalid subject or message');
    const dateString=str(req.body?.send_at);
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(dateString))throw new Error('Send time must be ISO 8601 with timezone');
    const ms=Date.parse(dateString);
    if(!Number.isFinite(ms))throw new Error('Invalid send time');
    await enqueueScheduled(store, scheduledQueue, config, user.id, store.listMailAccounts(user.id),
      { kind: 'web' }, `Web user ${user.username}`, { account, to, cc, bcc, subject, text, send_at: dateString, save_to_sent: true });
    res.redirect(303,'/scheduled-mail');
  }));
  router.post('/scheduled-mail/:id/cancel',authed((req,res,user)=>{
    if (!scheduledQueue) throw new Error('Scheduled Mail is disabled');
    scheduledQueue.cancel(user.id,str(req.params.id));
    res.redirect(303,'/scheduled-mail');
  }));

  // ---- account management ---------------------------------------------------------------------

  const showAccount = (req: Request, res: Response, user: User, extra: { error?: string; notice?: string } = {}, status = 200) =>
    render(
      res,
      accountPage({
        title: 'Account',
        user,
        csrf: csrfToken(req, res),
        accounts: store.listMailAccounts(user.id),
        grants: store.listGrants(user.id),
        apiTokens: store.listApiTokens(user.id),
        mcpUrl,
        mode: config.mode,
        availableTokenScopes: grantableScopes(config),
        ...extra,
      }),
      status,
    );

  router.get(
    '/account',
    authed((req, res, user) => {
      const notice = typeof req.query.notice === 'string' ? req.query.notice.slice(0, 300) : undefined;
      showAccount(req, res, user, { notice });
    }),
  );

  router.post(
    '/account/mail',
    authed((req, res, user) => {
      try {
        const { name, settings } = settingsFromForm(req.body ?? {});
        store.saveMailAccount(user.id, undefined, name, settings);
        onUserChanged(user.id);
        res.redirect(303, `/account?notice=${encodeURIComponent(`Account "${name}" added.`)}`);
      } catch (err) {
        showAccount(req, res, user, { error: (err as Error).message }, 400);
      }
    }),
  );

  router.get(
    '/account/mail/:id',
    authed((req, res, user) => {
      const account = store.getMailAccount(user.id, Number(req.params.id));
      if (!account) return res.redirect(303, '/account');
      render(res, editAccountPage({ title: 'Edit account', user, csrf: csrfToken(req, res), account }));
    }),
  );

  router.post(
    '/account/mail/:id',
    authed((req, res, user) => {
      const account = store.getMailAccount(user.id, Number(req.params.id));
      if (!account) return res.redirect(303, '/account');
      try {
        const { name, settings } = settingsFromForm(req.body ?? {}, account.settings);
        store.saveMailAccount(user.id, account.id, name, settings);
        onUserChanged(user.id);
        res.redirect(303, `/account?notice=${encodeURIComponent(`Account "${name}" saved.`)}`);
      } catch (err) {
        render(res, editAccountPage({ title: 'Edit account', user, csrf: csrfToken(req, res), account, error: (err as Error).message }), 400);
      }
    }),
  );

  router.post(
    '/account/mail/:id/delete',
    authed((req, res, user) => {
      store.deleteMailAccount(user.id, Number(req.params.id));
      onUserChanged(user.id);
      res.redirect(303, `/account?notice=${encodeURIComponent('Account deleted.')}`);
    }),
  );

  router.post(
    '/account/mail/:id/test',
    authed(async (req, res, user) => {
      const account = store.getMailAccount(user.id, Number(req.params.id));
      if (!account) return res.redirect(303, '/account');
      try {
        const result = await testAccount(account.settings);
        showAccount(req, res, user, { notice: `${account.name}: ${result}` });
      } catch (err) {
        const e = err as { message?: string; responseText?: string };
        showAccount(req, res, user, { error: `${account.name}: connection failed – ${e.responseText || e.message}` }, 400);
      }
    }),
  );

  router.post(
    '/account/grants/:id/revoke',
    authed((req, res, user) => {
      store.deleteGrant(user.id, Number(req.params.id));
      onUserChanged(user.id);
      res.redirect(303, `/account?notice=${encodeURIComponent('Access revoked.')}`);
    }),
  );

  router.post(
    '/account/api-tokens',
    authed((req, res, user) => {
      const name = str(req.body?.name);
      const duration = str(req.body?.duration);
      const durations: Record<string, number | null> = {
        '30d': 30 * 86400,
        '90d': 90 * 86400,
        '365d': 365 * 86400,
        never: null,
      };
      if (!Object.prototype.hasOwnProperty.call(durations, duration)) {
        return showAccount(req, res, user, { error: 'Invalid token duration.' }, 400);
      }
      const requested = list(req.body?.scope);
      const available = grantableScopes(config);
      if (!requested.length || requested.some((scope) => !available.includes(scope))) {
        return showAccount(req, res, user, { error: 'Invalid or unavailable token permissions.' }, 400);
      }
      const scopes = normalizeScopes([SCOPES.read, ...requested]);
      if (scopes.some((scope) => !available.includes(scope))) {
        return showAccount(req, res, user, { error: 'Token permissions exceed server limits.' }, 400);
      }
      let token: string;
      try {
        token = store.createApiToken(user.id, name, durations[duration], scopes);
      } catch (err) {
        return showAccount(req, res, user, { error: (err as Error).message }, 400);
      }
      // Never put the secret in a URL, cookie, or persistent database field.
      render(res, messagePage({
        title: 'API token created',
        user,
        csrf: csrfToken(req, res),
        heading: 'Copy your new API token',
        text: 'This token is shown only once. Keep it secret: ' + token,
      }));
    }),
  );

  router.post(
    '/account/api-tokens/:id/revoke',
    authed((req, res, user) => {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) return showAccount(req, res, user, { error: 'Invalid token ID.' }, 400);
      store.revokeApiToken(user.id, id);
      res.redirect(303, '/account?notice=API%20token%20revoked');
    }),
  );

  router.post(
    '/account/password',
    authed(async (req, res, user) => {
      const current = typeof req.body?.current === 'string' ? req.body.current : '';
      if (!(await store.authenticate(user.username, current))) {
        return showAccount(req, res, user, { error: 'Current password is wrong.' }, 400);
      }
      try {
        await store.setPassword(user.id, typeof req.body?.password === 'string' ? req.body.password : '');
      } catch (err) {
        return showAccount(req, res, user, { error: (err as Error).message }, 400);
      }
      store.deleteSessionsOfUser(user.id, parseCookies(req)[SESSION_COOKIE]);
      res.redirect(303, `/account?notice=${encodeURIComponent('Password changed. Other sessions were signed out.')}`);
    }),
  );

  return router;
}
