import type { AccessLevel } from '../config.js';
import type { Grant, MailAccount, User } from './store.js';
import { SCOPE_DESCRIPTIONS, SCOPES } from './oauth.js';

export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface PageOptions {
  title: string;
  user?: User;
  csrf: string;
  error?: string;
  notice?: string;
}

export function page(opts: PageOptions, body: string): string {
  const nav = opts.user
    ? `<nav class="d-flex flex-wrap align-items-center gap-2" aria-label="Account navigation">
       <a class="btn btn-outline-secondary" href="/account">Dashboard</a>
       ${opts.user.role === 'ADMIN' ? '<a class="btn btn-outline-secondary" href="/admin/users">Users</a><a class="btn btn-outline-secondary" href="/admin/scheduled-mail">Mail queue admin</a>' : ''}
       <span class="text-body-secondary small text-break" title="${esc(opts.user.username)}">${esc(opts.user.username)}</span>
       <form method="post" action="/logout" class="d-inline"><input type="hidden" name="csrf" value="${esc(opts.csrf)}">
       <button class="btn btn-outline-secondary" type="submit">Log out</button></form></nav>`
    : '<nav class="d-flex flex-wrap align-items-center gap-2" aria-label="Account navigation"><a class="btn btn-outline-secondary" href="/login">Sign in</a></nav>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)} · mcp-imap</title><link rel="stylesheet" href="/static/bootstrap.min.css"></head>
<body data-bs-theme="light"><div class="d-flex flex-column min-vh-100">
<header class="border-bottom bg-body"><div class="container-xl d-flex flex-column flex-md-row align-items-start align-items-md-center justify-content-between gap-3 py-3">
<a class="d-inline-flex align-items-center gap-2 text-decoration-none text-body fw-bold" href="/account" aria-label="MCP IMAP home"><span class="badge text-bg-primary fs-5" aria-hidden="true">✉</span><span>MCP IMAP <small class="d-block text-body-secondary fw-normal">Mail integration</small></span></a>
${nav}</div></header>
<main id="main-content" class="container-xl flex-grow-1 py-4">${opts.error ? `<div class="alert alert-danger" role="alert">${esc(opts.error)}</div>` : ''}${
    opts.notice ? `<div class="alert alert-success" role="status">${esc(opts.notice)}</div>` : ''
  }${body}</main>
<footer class="border-top bg-body-tertiary mt-auto"><div class="container-xl d-flex flex-column flex-md-row justify-content-between gap-2 py-3 small text-body-secondary"><span>© ${new Date().getFullYear()} MCP IMAP</span><span>Secure mailbox integrations</span><a href="#main-content">Back to top ↑</a></div></footer>
</div></body></html>`;
}

function signInContext(host: string, clientName?: string): string {
  return `<p>Server <code>${esc(host)}</code></p>${
    clientName ? `<p>Sign in to connect <strong>${esc(clientName)}</strong> to your mailboxes.</p>` : ''
  }<p class="text-body-secondary small">Use your mcp-imap account (created by the server administrator), not the password of your email account.</p>`;
}

export function loginPage(
  opts: PageOptions & { next: string; username?: string; allowRegistration: boolean; host: string; clientName?: string },
): string {
  return page(
    opts,
    `<div class="card p-3 p-md-4 mb-3 mx-auto col-12 col-md-8 col-lg-6"><h1>Sign in to mcp-imap</h1>${signInContext(opts.host, opts.clientName)}
<form method="post" action="/login">
<input type="hidden" name="csrf" value="${esc(opts.csrf)}"><input type="hidden" name="next" value="${esc(opts.next)}">
<label for="username">Username</label><input class="form-control" id="username" type="text" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus value="${esc(opts.username)}">
<label for="password">Password</label><input class="form-control" id="password" type="password" name="password" autocomplete="current-password" required>
<div class="d-flex flex-wrap gap-2 mt-3"><button class="btn btn-primary" type="submit">Sign in</button></div></form>
${
  opts.allowRegistration
    ? `<p class="text-body-secondary small">No account yet? <a href="/register?next=${encodeURIComponent(opts.next)}">Create one</a>.</p>`
    : ''
}</div>`,
  );
}

export function registerPage(opts: PageOptions & { next: string; username?: string; host: string; clientName?: string }): string {
  return page(
    opts,
    `<div class="card p-3 p-md-4 mb-3 mx-auto col-12 col-md-8 col-lg-6"><h1>Create an mcp-imap account</h1>${signInContext(opts.host, opts.clientName)}
<form method="post" action="/register">
<input type="hidden" name="csrf" value="${esc(opts.csrf)}"><input type="hidden" name="next" value="${esc(opts.next)}">
<label for="username">Username</label><input class="form-control" id="username" type="text" name="username" autocomplete="username" required value="${esc(opts.username)}">
<label for="password">Password (min. 10 characters)</label><input class="form-control" id="password" type="password" name="password" autocomplete="new-password" minlength="10" required>
<label for="password2">Repeat password</label><input class="form-control" id="password2" type="password" name="password2" autocomplete="new-password" minlength="10" required>
<div class="d-flex flex-wrap gap-2 mt-3"><button class="btn btn-primary" type="submit">Create account</button></div></form>
<p class="text-body-secondary small">Already registered? <a href="/login?next=${encodeURIComponent(opts.next)}">Sign in</a>.</p></div>`,
  );
}

export function consentPage(
  opts: PageOptions & {
    requestId: string;
    clientName: string;
    redirectHost: string;
    requested: string[];
    available: string[];
    accountCount: number;
  },
): string {
  const checks = opts.available
    .map((scope) => {
      const required = scope === SCOPES.read;
      const checked = required || opts.requested.includes(scope);
      return `<label class="form-check d-flex align-items-start gap-2"><input class="form-check-input" type="checkbox" name="scope" value="${esc(scope)}"${checked ? ' checked' : ''}${
        required ? ' disabled' : ''
      }><span><strong>${esc(SCOPE_DESCRIPTIONS[scope] ?? scope)}</strong><br><span class="text-body-secondary small">${esc(scope)}</span></span></label>`;
    })
    .join('');
  return page(
    opts,
    `<div class="card p-3 p-md-4 mb-3 mx-auto col-12 col-md-8 col-lg-6"><h1>Authorize access</h1>
<p><strong>${esc(opts.clientName)}</strong> wants to access your mailboxes.</p>
<p class="text-body-secondary small">After approval you will be redirected to <code>${esc(opts.redirectHost)}</code>.</p>
${
  opts.accountCount === 0
    ? `<div class="alert alert-danger">You have not added a mail account yet. <a href="/account">Add one</a> first, or approve now and add it later.</div>`
    : ''
}
<form method="post" action="/oauth/consent">
<input type="hidden" name="csrf" value="${esc(opts.csrf)}"><input type="hidden" name="request" value="${esc(opts.requestId)}">
<input type="hidden" name="scope" value="${SCOPES.read}">
<fieldset><legend>Permissions</legend>${checks}</fieldset>
<p class="text-body-secondary small">The permission level of each mail account still applies on top of this (see your account page).</p>
<div class="d-flex flex-wrap gap-2 mt-3"><button class="btn btn-primary" type="submit" name="action" value="approve">Allow</button>
<button class="btn btn-outline-secondary" type="submit" name="action" value="deny">Deny</button></div></form></div>`,
  );
}

export const ACCESS_LABELS: Record<AccessLevel, { title: string; text: string }> = {
  read: { title: 'Read only', text: 'Messages can be listed, searched and read. Nothing is changed.' },
  organize: {
    title: 'Organize',
    text: 'Additionally flag, copy and move messages (verified), create/rename folders, save drafts. No deleting, no sending.',
  },
  'organize-send': { title: 'Organize + send', text: 'Like Organize, plus sending emails. No deleting.' },
  full: { title: 'Full access', text: 'Everything, including deleting messages and folders.' },
};

const ACCESS_ORDER: AccessLevel[] = ['read', 'organize', 'organize-send', 'full'];

function accessFieldset(current: AccessLevel): string {
  return `<fieldset><legend>Permissions for this mailbox</legend>
<p class="text-body-secondary small">The most any connected app may do with this mailbox. Apps get the smaller of this level and the
permissions you grant when connecting them. Every change is recorded in the “MCP Log” folder.</p>
${ACCESS_ORDER.map(
  (level) => `<label class="form-check d-flex align-items-start gap-2"><input type="radio" name="access" value="${level}"${level === current ? ' checked' : ''}>
<span><strong>${esc(ACCESS_LABELS[level].title)}</strong><br><span class="text-body-secondary small">${esc(ACCESS_LABELS[level].text)}</span></span></label>`,
).join('\n')}
</fieldset>`;
}

function accountForm(csrf: string, account?: MailAccount): string {
  const s = account?.settings;
  const action = account ? `/account/mail/${account.id}` : '/account/mail';
  const v = (value: unknown) => esc(value ?? '');
  const checked = (value: boolean | undefined, fallback: boolean) => ((value ?? fallback) ? ' checked' : '');
  return `<form method="post" action="${action}">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<label>Account name</label><input class="form-control" type="text" name="name" required pattern="[A-Za-z0-9._-]{1,50}" value="${v(account?.name ?? (account ? '' : 'default'))}">
<span class="text-body-secondary small">Letters, digits, dot, dash, underscore. Used as <code>account</code> argument in tools.</span>
<fieldset><legend>IMAP</legend>
<div class="row row-cols-1 row-cols-sm-2 g-3"><div><label>Host</label><input class="form-control" type="text" name="imap_host" required value="${v(s?.imap.host)}"></div>
<div><label>Port</label><input class="form-control" type="number" name="imap_port" min="1" max="65535" value="${v(s?.imap.port ?? 993)}"></div></div>
<label class="form-check d-flex align-items-start gap-2"><input class="form-check-input" type="checkbox" name="imap_secure" value="1"${checked(s?.imap.secure, true)}> Use TLS (port 993). Without it, STARTTLS is used when offered.</label>
<label>Username</label><input class="form-control" type="text" name="imap_user" required autocomplete="off" value="${v(s?.imap.user)}">
<label>Password${account ? ' <span class="text-body-secondary small">(leave empty to keep)</span>' : ''}</label><input class="form-control" type="password" name="imap_password" autocomplete="new-password"${account ? '' : ' required'}>
<label class="form-check d-flex align-items-start gap-2"><input class="form-check-input" type="checkbox" name="imap_tls_insecure" value="1"${checked(s ? !s.imap.tlsRejectUnauthorized : false, false)}> Accept self-signed certificates</label>
</fieldset>
<fieldset><legend>SMTP (optional, for sending)</legend>
<div class="row row-cols-1 row-cols-sm-2 g-3"><div><label>Host</label><input class="form-control" type="text" name="smtp_host" value="${v(s?.smtp?.host)}"></div>
<div><label>Port</label><input class="form-control" type="number" name="smtp_port" min="1" max="65535" value="${v(s?.smtp?.port ?? 465)}"></div></div>
<label class="form-check d-flex align-items-start gap-2"><input class="form-check-input" type="checkbox" name="smtp_secure" value="1"${checked(s?.smtp?.secure, true)}> Use TLS (port 465). Without it, STARTTLS is used (port 587).</label>
<label>Username <span class="text-body-secondary small">(empty = IMAP username)</span></label><input class="form-control" type="text" name="smtp_user" autocomplete="off" value="${v(
    s?.smtp && s.smtp.user !== s.imap.user ? s.smtp.user : '',
  )}">
<label>Password <span class="text-body-secondary small">(empty = ${account ? 'keep / ' : ''}IMAP password)</span></label><input class="form-control" type="password" name="smtp_password" autocomplete="new-password">
<label>From address</label><input class="form-control" type="text" name="smtp_from" placeholder="Jane Doe &lt;jane@example.com&gt;" value="${v(s?.smtp?.from)}">
<label class="form-check d-flex align-items-start gap-2"><input class="form-check-input" type="checkbox" name="smtp_save_to_sent" value="1"${checked(s?.smtp?.saveToSent, true)}> Save sent messages to the Sent folder (disable for Gmail)</label>
</fieldset>
${accessFieldset(s?.access ?? 'organize')}
<div class="d-flex flex-wrap gap-2 mt-3"><button class="btn btn-primary" type="submit">${account ? 'Save' : 'Add account'}</button>${
    account ? '<a class="btn btn-outline-secondary" href="/account">Cancel</a>' : ''
  }</div></form>`;
}

export function accountPage(
  opts: PageOptions & { accounts: MailAccount[]; grants: (Grant & { client_name?: string })[]; apiTokens: Array<{ id: number; name: string; scopes: string; created_at: number; expires_at: number | null; last_used_at: number | null; revoked_at: number | null }>; mcpUrl: string; mode: string; availableTokenScopes: string[] },
): string {
  const csrf = esc(opts.csrf);
  const activeTokens = opts.apiTokens.filter(t => !t.revoked_at && (t.expires_at === null || t.expires_at > Date.now() / 1000)).length;
  const accounts = opts.accounts.length
    ? `<table class="table table-striped table-hover align-middle"><thead><tr><th>Name / permissions</th><th>Login</th><th>Actions</th></tr></thead><tbody>${opts.accounts
        .map(
          (a) => `<tr><td data-label="Mailbox"><strong>${esc(a.name)}</strong><br><span class="text-body-secondary small">${esc(ACCESS_LABELS[a.settings.access].title)}</span></td>
<td data-label="Login">${esc(a.settings.imap.user)}<br><span class="text-body-secondary small">${esc(a.settings.imap.host)}${a.settings.smtp ? ' · SMTP ' + esc(a.settings.smtp.host) : ''}</span></td>
<td data-label="Actions" class="d-flex flex-wrap gap-2 justify-content-md-end">
<form method="post" action="/account/mail/${a.id}/test" class="d-inline"><input type="hidden" name="csrf" value="${csrf}"><button class="btn btn-outline-secondary" type="submit">Test</button></form>
<a class="btn btn-outline-secondary" href="/account/mail/${a.id}">Edit</a>
<form method="post" action="/account/mail/${a.id}/delete" class="d-inline"><input type="hidden" name="csrf" value="${csrf}"><button class="btn btn-outline-danger" type="submit">Delete</button></form>
</td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="text-body-secondary small">No mail accounts yet.</p>';

  const grants = opts.grants.length
    ? `<table class="table table-striped table-hover align-middle"><thead><tr><th>Application</th><th>Permissions</th><th>Actions</th></tr></thead><tbody>${opts.grants
        .map(
          (g) => `<tr><td data-label="Application">${esc(g.client_name || g.client_id)}<br><span class="text-body-secondary small">since ${esc(
            new Date(g.created_at * 1000).toISOString().slice(0, 10),
          )}${g.last_used_at ? ', last refresh ' + esc(new Date(g.last_used_at * 1000).toISOString().slice(0, 10)) : ''}</span></td>
<td data-label="Permissions">${g.scopes.map((s) => `<code>${esc(s)}</code>`).join(' ')}</td>
<td data-label="Actions" class="d-flex flex-wrap gap-2 justify-content-md-end"><form method="post" action="/account/grants/${g.id}/revoke" class="d-inline"><input type="hidden" name="csrf" value="${csrf}"><button class="btn btn-outline-danger" type="submit">Revoke</button></form></td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="text-body-secondary small">No OAuth applications authorized.</p>';

  const timestamp = (value: number | null): string =>
    value === null ? 'Never used' : new Date(value * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const tokenState = (token: (typeof opts.apiTokens)[number]): 'Revoked' | 'Expired' | 'Active' =>
    token.revoked_at ? 'Revoked' : token.expires_at !== null && token.expires_at <= Date.now() / 1000 ? 'Expired' : 'Active';
  const statusBadge = (state: string): string =>
    `<span class="badge ${state === 'Active' ? 'text-bg-success' : state === 'Expired' ? 'text-bg-warning' : 'text-bg-secondary'}">${esc(state)}</span>`;
  const recentActivity = (lastUsed: number | null, state: string): string => {
    if (state !== 'Active') return '<span class="badge text-bg-secondary">Not available</span>';
    if (lastUsed === null) return '<span class="badge text-bg-light border text-dark">No recorded activity</span>';
    const age = Date.now() / 1000 - lastUsed;
    const recent = age >= 0 && age <= 5 * 60;
    return recent
      ? `<span class="badge text-bg-success">Active in last 5 min</span>`
      : `<span class="badge text-bg-secondary">No recent activity</span>`;
  };

  const integrations = [
    ...opts.apiTokens.map(t => ({
      type: 'Bearer token', name: t.name, scopes: t.scopes.split(' '), status: tokenState(t),
      lastUsed: t.last_used_at, expires: t.expires_at, created: t.created_at,
      action: t.revoked_at ? '' : `<form method="post" action="/account/api-tokens/${t.id}/revoke"><input type="hidden" name="csrf" value="${csrf}"><button class="btn btn-outline-danger btn-sm" type="submit">Revoke</button></form>`,
    })),
    ...opts.grants.map(g => ({
      type: 'OAuth', name: g.client_name || g.client_id, scopes: g.scopes, status: 'Active',
      lastUsed: g.last_used_at, expires: null, created: g.created_at,
      action: `<form method="post" action="/account/grants/${g.id}/revoke"><input type="hidden" name="csrf" value="${csrf}"><button class="btn btn-outline-danger btn-sm" type="submit">Revoke</button></form>`,
    })),
  ].sort((a, b) => b.created - a.created);
  const integrationsTable = integrations.length
    ? `<div class="table-responsive"><table class="table table-striped table-hover align-middle">
      <thead><tr><th>Integration</th><th>Authentication</th><th>Permissions</th><th>Status</th><th>Recent activity</th><th>Last use</th><th>Expires</th><th>Actions</th></tr></thead>
      <tbody>${integrations.map(item => `<tr><td><strong>${esc(item.name)}</strong></td>
      <td><span class="badge text-bg-light border">${esc(item.type)}</span></td>
      <td>${item.scopes.map(scope => `<code class="me-1">${esc(scope)}</code>`).join('')}</td>
      <td>${statusBadge(item.status)}</td><td>${recentActivity(item.lastUsed, item.status)}</td><td>${esc(timestamp(item.lastUsed))}</td>
      <td>${item.expires === null ? 'Not specified' : esc(new Date(item.expires * 1000).toISOString().slice(0, 10))}</td>
      <td>${item.action}</td></tr>`).join('')}</tbody></table></div>`
    : '<p class="text-body-secondary">No MCP integrations configured yet.</p>';

  const apiTokens = opts.apiTokens.length
    ? `<table class="table table-striped table-hover align-middle"><thead><tr><th>Name</th><th>Expires</th><th>Status</th><th>Recent activity</th><th>Last use</th><th>Actions</th></tr></thead><tbody>${opts.apiTokens.map(t =>
      `<tr><td data-label="Token"><strong>${esc(t.name)}</strong><br><span class="text-body-secondary small">${esc(t.scopes)}</span></td>
      <td data-label="Expires">${t.expires_at === null ? 'Never' : esc(new Date(t.expires_at * 1000).toISOString().slice(0, 10))}</td>
      <td data-label="Status">${statusBadge(tokenState(t))}</td>
      <td data-label="Recent activity">${recentActivity(t.last_used_at, tokenState(t))}</td>
      <td data-label="Last use">${esc(timestamp(t.last_used_at))}</td><td data-label="Actions">${t.revoked_at ? '' : `<form method="post" action="/account/api-tokens/${t.id}/revoke">
      <input type="hidden" name="csrf" value="${csrf}"><button class="btn btn-outline-danger" type="submit">Revoke</button></form>`}</td></tr>`
    ).join('')}</tbody></table>`
    : '<p class="text-body-secondary small">No API tokens yet.</p>';

  return page(
    opts,
    `<div class="mb-4"><h1 class="mb-2">Your mail integration workspace</h1><p class="text-body-secondary small">Manage email connections, API tokens and application permissions from one place.</p></div>
<nav class="d-flex flex-wrap gap-2 mb-4" aria-label="Account sections"><a href="#overview">Overview</a><a href="#mailboxes">Mailboxes</a><a href="#tokens">API tokens</a><a href="#integrations">Integrations</a><a href="#applications">OAuth applications</a><a href="#security">Security</a></nav>
<div class="row row-cols-1 row-cols-sm-3 g-3 mb-4"><div class="col"><div class="card p-3 h-100"><strong class="fs-3">${opts.accounts.length}</strong><span class="text-body-secondary small">Mailboxes</span></div></div><div class="col"><div class="card p-3 h-100"><strong class="fs-3">${activeTokens}</strong><span class="text-body-secondary small">Active API tokens</span></div></div><div class="col"><div class="card p-3 h-100"><strong class="fs-3">${opts.grants.length}</strong><span class="text-body-secondary small">OAuth authorizations</span></div></div></div>
<div class="card p-3 p-md-4 mb-3" id="overview"><div class="d-flex flex-wrap justify-content-between align-items-center gap-2"><h2 class="mb-0">Server connection</h2><span class="badge text-bg-success">${esc(opts.mode)}</span></div>
<p>Add this URL as a remote MCP server / custom connector in Claude or another MCP client:</p>
<p><code>${esc(opts.mcpUrl)}</code></p>
<p class="text-body-secondary small">Server mode: <strong>${esc(opts.mode)}</strong>.</p>
<p class="text-body-secondary small">Permissions work in two layers: each <strong>mail account</strong> has an upper limit (change it with
<em>Edit</em>), and each <strong>connected application</strong> gets the permissions you tick when connecting it. An
app can never do more than both allow. To change an app’s permissions, revoke it below and connect it again.</p></div>
<div class="card p-3 p-md-4 mb-3" id="mailboxes"><div class="d-flex flex-wrap justify-content-between align-items-center gap-2"><h2>Mail accounts</h2><a class="btn btn-outline-secondary" href="#add-mailbox">+ Add mailbox</a></div><div class="table-responsive">${accounts}</div></div>
<div class="card p-3 p-md-4 mb-3" id="add-mailbox"><details><summary>+ Configure a new mailbox</summary><p class="text-body-secondary small">First enter the IMAP settings. SMTP is optional and required only to send email.</p>${accountForm(opts.csrf)}</details></div>
<div class="card p-3 p-md-4 mb-3" id="integrations"><h2>MCP integrations</h2><p class="text-body-secondary small">Bearer tokens and OAuth authorizations in one place. Active means the credential is valid, not that a client is currently connected. Recent activity indicates recorded activity in the last 5 minutes, not a persistent online connection. Bearer token use is recorded on successful authentication; OAuth last use reflects refresh activity.</p>${integrationsTable}</div>
<div class="card p-3 p-md-4 mb-3" id="tokens"><h2>Personal API tokens</h2>
<p class="text-body-secondary small">Use these Bearer tokens for MCP clients that cannot perform OAuth login. Tokens are limited to your own mailboxes, selected permissions and mailbox access levels. The token value is displayed once after creation.</p>
<div class="table-responsive">${apiTokens}</div>
<details><summary>+ Create personal API token</summary><form method="post" action="/account/api-tokens">
<input type="hidden" name="csrf" value="${csrf}">
<label>Token name</label><input class="form-control" type="text" name="name" maxlength="100" required placeholder="Grok Bot">
<label>Expiration</label><select class="form-select" name="duration" required>
<option value="30d">30 days</option><option value="90d">90 days</option>
<option value="365d" selected>1 year</option><option value="never">Never (use with care)</option>
</select>
<fieldset><legend>Token permissions</legend>
${opts.availableTokenScopes.map(scope => `<label class="form-check d-flex align-items-start gap-2"><input class="form-check-input" type="checkbox" name="scope" value="${esc(scope)}"${scope === SCOPES.read ? ' checked disabled' : ''}><span><strong>${esc(SCOPE_DESCRIPTIONS[scope] ?? scope)}</strong><br><span class="text-body-secondary small">${esc(scope)}</span></span></label>`).join('')}
<input type="hidden" name="scope" value="mail:read">
</fieldset>
<p class="text-body-secondary small">Sending requires SMTP and organize-send or full mailbox access. Existing tokens keep their original permissions.</p>
<div class="d-flex flex-wrap gap-2 mt-3"><button class="btn btn-primary" type="submit">Create token</button></div></form></details></div>
<div class="card p-3 p-md-4 mb-3" id="applications"><h2>OAuth applications</h2><p class="text-body-secondary small">Only applications authorized using OAuth appear here. Clients using Bearer tokens are listed under MCP integrations and API tokens.</p><div class="table-responsive">${grants}</div></div>
<div class="card p-3 p-md-4 mb-3" id="security"><details><summary>Change account password</summary>
<form method="post" action="/account/password"><input type="hidden" name="csrf" value="${csrf}">
<label>Current password</label><input class="form-control" type="password" name="current" autocomplete="current-password" required>
<label>New password (min. 10 characters)</label><input class="form-control" type="password" name="password" autocomplete="new-password" minlength="10" required>
<div class="d-flex flex-wrap gap-2 mt-3"><button class="btn btn-primary" type="submit">Change password</button></div></form></details></div>`,
  );
}

export function editAccountPage(opts: PageOptions & { account: MailAccount }): string {
  return page(opts, `<div class="card p-3 p-md-4 mb-3"><h1>Edit ${esc(opts.account.name)}</h1>${accountForm(opts.csrf, opts.account)}</div>`);
}

export function messagePage(opts: PageOptions & { heading: string; text: string }): string {
  return page(opts, `<div class="card p-3 p-md-4 mb-3 mx-auto col-12 col-md-8 col-lg-6"><h1>${esc(opts.heading)}</h1><p>${esc(opts.text)}</p></div>`);
}

export function adminUsersPage(opts: PageOptions, users: User[]): string {
  const rows = users.map(user => `<tr><td>${esc(user.username)}</td><td>${esc(user.role)}</td>
    <td>${user.active ? 'Active' : 'Inactive'}</td><td><a href="/admin/users/${user.id}">Manage</a></td></tr>`);
  return page(opts, `<section class="card p-3 p-md-4 mb-3">
    <h1>Manage users</h1>
    <table class="table table-striped table-hover align-middle"><thead><tr><th>Username</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>${rows.join('')}</tbody></table>
    <div class="d-flex flex-wrap gap-2 mt-3"><a class="btn btn-primary" href="/admin/users/new">Create user</a></div>
  </section>`);
}

export function adminUserPage(opts: PageOptions & { managedTokens?: Array<{ id: number; name: string; scopes: string; expires_at: number | null; revoked_at: number | null }>; availableTokenScopes?: string[] }, target?: User): string {
  const action = target ? `/admin/users/${target.id}` : '/admin/users/new';
  const csrf = `<input type="hidden" name="csrf" value="${esc(opts.csrf)}">`;
  const password = `<label>New password <input class="form-control" name="password" type="password" autocomplete="new-password" required></label>
    <label>Confirm password <input class="form-control" name="password2" type="password" autocomplete="new-password" required></label>`;

  return page(opts, `<p><a href="/admin/users">Back to users</a></p>
    <section class="card p-3 p-md-4 mb-3">
      <h1>${esc(opts.title)}</h1>
      <form method="post" action="${action}">${csrf}
        <label>Username <input class="form-control" name="username" type="text" value="${esc(target?.username)}" maxlength="100" required></label>
        <label>Role <select class="form-select" name="role">
          <option value="USER">User</option>
          <option value="ADMIN"${target?.role === 'ADMIN' ? ' selected' : ''}>Administrator</option>
        </select></label>
        ${target ? '' : password}
        <div class="d-flex flex-wrap gap-2 mt-3"><button class="btn btn-primary" name="action" value="edit">${target ? 'Save changes' : 'Create user'}</button></div>
      </form>
    </section>
    ${target ? `<section class="card p-3 p-md-4 mb-3" id="managed-tokens">
      <h2>Manage MCP tokens for ${esc(target.username)}</h2>
      <p class="text-body-secondary small">Administrator delegated access: create or revoke tokens for this user without signing in as them. The token belongs to the selected user and is displayed only once.</p>
      ${!target.active ? '<p class="alert alert-danger">This account is inactive. Activate it before creating tokens.</p>' : ''}
      <div class="table-responsive"><table class="table table-striped table-hover align-middle"><thead><tr><th>Name</th><th>Scopes</th><th>Expiry</th><th>Action</th></tr></thead><tbody>
      ${(opts.managedTokens ?? []).map(t => `<tr><td data-label="Name">${esc(t.name)}</td><td data-label="Scopes">${esc(t.scopes)}</td><td data-label="Expiry">${t.expires_at ? esc(new Date(t.expires_at * 1000).toISOString().slice(0, 10)) : 'Never'}</td><td data-label="Action">${t.revoked_at ? 'Revoked' : `<form method="post" action="/admin/users/${target.id}/api-tokens/${t.id}/revoke">${csrf}<button class="btn btn-outline-danger" type="submit">Revoke</button></form>`}</td></tr>`).join('')}
      </tbody></table></div>
      ${target.active ? `<form method="post" action="/admin/users/${target.id}/api-tokens">${csrf}
      <label>Token name<input class="form-control" type="text" name="name" maxlength="100" required placeholder="MCP integration"></label>
      <label>Expiration<select class="form-select" name="duration" required><option value="30d">30 days</option><option value="90d">90 days</option><option value="365d" selected>1 year</option><option value="never">Never</option></select></label>
      <fieldset><legend>Permissions</legend>${(opts.availableTokenScopes ?? []).map(scope => `<label class="form-check d-flex align-items-start gap-2"><input class="form-check-input" type="checkbox" name="scope" value="${esc(scope)}" ${scope === SCOPES.read ? 'checked disabled' : ''}><span>${esc(SCOPE_DESCRIPTIONS[scope] ?? scope)}</span></label>`).join('')}<input type="hidden" name="scope" value="mail:read"></fieldset>
      <button class="btn btn-primary" type="submit">Create token for ${esc(target.username)}</button></form>` : ''}
    </section>
    <section class="card p-3 p-md-4 mb-3">
      <h2>Reset password</h2>
      <p>Resetting the password revokes existing sessions, OAuth authorizations and API tokens.</p>
      <form method="post" action="${action}">${csrf}${password}
        <div class="d-flex flex-wrap gap-2 mt-3"><button class="btn btn-primary" name="action" value="reset">Reset password</button></div>
      </form>
    </section>
    <section class="card p-3 p-md-4 mb-3">
      <h2>Account access</h2>
      <p>Status: ${target.active ? 'Active' : 'Inactive'}</p>
      <form method="post" action="${action}">${csrf}
        <button class="btn btn-outline-secondary" name="action" value="${target.active ? 'deactivate' : 'activate'}">${target.active ? 'Deactivate' : 'Activate'}</button>
      </form>
    </section>
    <section class="card p-3 p-md-4 mb-3">
      <h2>Delete user</h2>
      <p>Delete sign-in access and retain the stored mailboxes and their credentials.</p>
      <form method="post" action="${action}">${csrf}
        <label class="form-check d-flex align-items-start gap-2"><input class="form-check-input" type="checkbox" name="confirm" value="1" required> Confirm deletion of ${esc(target.username)}</label>
        <button class="btn btn-outline-danger" name="action" value="delete">Delete user</button>
      </form>
    </section>` : ''}`);
}

/** Display scheduled instants in the Italian civil timezone, including DST transitions. */
export function formatScheduledMailRomeTime(epochSeconds:number):string {
  const date=new Date(epochSeconds*1000);
  const formatter=new Intl.DateTimeFormat('it-IT',{
    timeZone:'Europe/Rome',year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZoneName:'short',
  });
  return formatter.format(date);
}

export function scheduledMailPage(opts: PageOptions & {
  jobs: import('../scheduled-mail/queue.js').ScheduledEmail[];
  counts: Array<{status:string;total:number}>;
  enabled: boolean;
  admin?:boolean;
  mailboxes?:string[];
  paused?:boolean;
  notice?:string;
}):string {
  const csrf=esc(opts.csrf);
  const cards=opts.counts.map(c=>`<div class="col-6 col-lg-3"><div class="card h-100 p-3"><div class="text-body-secondary small">${esc(c.status)}</div><div class="fs-4 fw-semibold">${c.total}</div></div></div>`).join('');
  const rows=opts.jobs.map(j=>`<tr>
    <td><code>${esc(j.id)}</code></td>${opts.admin?`<td>${j.userId}</td>`:''}<td>${esc(j.account)}</td>
    <td>${esc(formatScheduledMailRomeTime(j.sendAt))}</td>
    <td><span class="badge text-bg-secondary">${j.delivery?.outcome === 'partial' ? 'partial' : esc(j.status)}</span></td><td>${j.attempts}</td>
    <td class="text-break">${esc(j.lastError??'')}</td>
    <td>${!opts.admin && ['scheduled','retry_wait'].includes(j.status)?`<form method="post" action="/scheduled-mail/${encodeURIComponent(j.id)}/cancel"><input type="hidden" name="csrf" value="${csrf}"><button class="btn btn-outline-danger btn-sm" type="submit">Cancel</button></form>`:''}</td>
  </tr>`).join('');
  const mailboxOptions=(opts.mailboxes??[]).map(name=>`<option value="${esc(name)}">${esc(name)}</option>`).join('');
  const form=opts.admin ? `<section class="card p-3 mb-4"><h2 class="h5">Module settings</h2><p class="text-body-secondary">The Docker environment variable is the master switch. Pausing here preserves existing jobs and prevents new jobs from being scheduled. Jobs already sending may finish.</p>
  <form method="post" action="/admin/scheduled-mail/settings"><input type="hidden" name="csrf" value="${csrf}">
  <input type="hidden" name="enabled" value="${opts.paused?'true':'false'}">
  <button type="submit" class="btn ${opts.paused?'btn-success':'btn-outline-danger'}" ${!opts.enabled?'disabled':''}>${opts.paused?'Resume scheduled mail':'Pause scheduled mail'}</button></form></section>`
  : opts.enabled && !opts.paused && mailboxOptions ? `<section class="card p-3 mb-4"><h2 class="h5">Schedule an email</h2>
  <form method="post" action="/scheduled-mail/new" class="row g-3">
  <input type="hidden" name="csrf" value="${csrf}">
  <div class="col-md-6"><label class="form-label" for="schedule-account">From mailbox</label><select required class="form-select" id="schedule-account" name="account">${mailboxOptions}</select></div>
  <div class="col-md-6"><label class="form-label" for="schedule-at">Send at (ISO 8601 with timezone)</label><input required class="form-control" id="schedule-at" name="send_at" placeholder="2026-11-19T10:30:00+01:00" pattern=".{20,40}" maxlength="40"><div class="form-text">Include an explicit timezone offset, e.g. +01:00.</div></div>
  <div class="col-12"><label class="form-label" for="schedule-to">To</label><input required class="form-control" id="schedule-to" name="to" type="text" maxlength="2000" placeholder="person@example.com"></div>
  <div class="col-md-6"><label class="form-label" for="schedule-cc">Cc (optional)</label><input class="form-control" id="schedule-cc" name="cc" maxlength="2000"></div>
  <div class="col-md-6"><label class="form-label" for="schedule-bcc">Bcc (optional)</label><input class="form-control" id="schedule-bcc" name="bcc" maxlength="2000"></div>
  <div class="col-12"><label class="form-label" for="schedule-subject">Subject</label><input required class="form-control" id="schedule-subject" name="subject" maxlength="500"></div>
  <div class="col-12"><label class="form-label" for="schedule-text">Message (plain text)</label><textarea required class="form-control" id="schedule-text" name="text" rows="7" maxlength="40000"></textarea></div>
  <div class="col-12"><button type="submit" class="btn btn-primary">Schedule email</button></div></form></section>`
  : opts.admin?'':`<div class="alert alert-secondary">Scheduling is unavailable or no send-enabled mailbox is configured.</div>`;
  return page(opts,`<div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3"><h1 class="h3 mb-0">Scheduled Mail</h1><span class="badge ${opts.enabled?'text-bg-success':'text-bg-secondary'}">${opts.enabled?'Enabled':'Disabled'}</span></div>
    <p class="text-body-secondary">Queue status. Delivery is handled by the server even if your computer disconnects.</p>
    ${opts.paused?'<div class="alert alert-warning">Scheduled Mail is paused. Existing queued messages are retained.</div>':''}
    ${opts.notice?`<div class="alert alert-success">${esc(opts.notice)}</div>`:''}
    ${form}
    <div class="row g-3 mb-4">${cards}</div>
    <div class="table-responsive"><table class="table table-striped table-hover align-middle"><thead><tr><th>Job</th>${opts.admin?'<th>User ID</th>':''}<th>Mailbox</th><th>Send at (Europe/Rome)</th><th>Status</th><th>Attempts</th><th>Last error</th><th>Action</th></tr></thead><tbody>${rows||'<tr><td colspan="${opts.admin?8:7}">No scheduled messages</td></tr>'}</tbody></table></div>`);
}
