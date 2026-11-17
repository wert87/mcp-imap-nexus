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

export const STYLE = `
:root { color-scheme: light dark; --bs-body-bg: #f5f7fb; --bs-body-color:#18243a; --brand:#4256d6; }
body { background:var(--bs-body-bg); color:var(--bs-body-color); font-family:system-ui,-apple-system,"Segoe UI",sans-serif; }
header { background:var(--bs-body-bg); border-bottom:1px solid var(--bs-border-color); }
header .brand { font-size:1.1rem; font-weight:750; letter-spacing:-.02em; text-decoration:none; color:var(--bs-body-color); }
main { max-width:1120px; margin:0 auto; padding:1.5rem 1rem 4rem; }
.card { background:var(--bs-body-bg); border:1px solid var(--bs-border-color); border-radius:1rem; padding:1.5rem; margin-bottom:1.25rem; box-shadow:0 4px 18px rgba(21,37,80,.035); }
.narrow { max-width:470px; margin:3rem auto; }
h1 { font-size:1.65rem; font-weight:750; letter-spacing:-.035em; margin-bottom:1rem; }
h2 { font-size:1.15rem; font-weight:700; margin-bottom:1rem; }
label { display:block; font-weight:600; margin:.85rem 0 .3rem; }
input[type=text], input[type=password], input[type=number], input[type=email], select { display:block; width:100%; min-height:44px; padding:.65rem .8rem; border:1px solid var(--bs-border-color); border-radius:.6rem; background:var(--bs-body-bg); color:var(--bs-body-color); }
input:focus-visible, select:focus-visible, button:focus-visible, a:focus-visible { outline:3px solid rgba(66,86,214,.45); outline-offset:2px; }
.check { display:flex; gap:.75rem; align-items:flex-start; margin:.7rem 0; font-weight:400; }
.check input { margin-top:.35rem; flex-shrink:0; }
.grid { display:grid; grid-template-columns:1fr; gap:0 1rem; }
button, .button { display:inline-block; border:1px solid var(--brand); background:var(--brand); color:#fff; min-height:44px; padding:.6rem 1rem; border-radius:.6rem; text-decoration:none; font-weight:600; cursor:pointer; }
button:hover, .button:hover { filter:brightness(.93); color:#fff; }
button.secondary, .button.secondary { background:transparent; color:var(--bs-body-color); border-color:var(--bs-border-color); }
button.danger { background:transparent; color:#c13e4d; border-color:#e3a3a9; }
.row-actions { text-align:right; white-space:nowrap; }
.actions { display:flex; flex-wrap:wrap; gap:.55rem; margin-top:1rem; align-items:center; }
.inline { display:inline; }
.muted { color:var(--bs-secondary-color); font-size:.9rem; }
.error { padding:1rem; border-radius:.75rem; border:1px solid #ed9ba3; background:rgba(220,53,69,.08); color:var(--bs-body-color); margin-bottom:1rem; }
.notice { padding:1rem; border-radius:.75rem; border:1px solid #87c6a2; background:rgba(25,135,84,.09); margin-bottom:1rem; }
table { width:100%; border-collapse:collapse; }
td, th { padding:.85rem .55rem; border-bottom:1px solid var(--bs-border-color); vertical-align:middle; text-align:left; }
code { background:var(--bs-tertiary-bg); padding:.2rem .4rem; border-radius:.4rem; overflow-wrap:anywhere; }
fieldset { border:1px solid var(--bs-border-color); border-radius:.8rem; padding:1rem; margin:1.25rem 0; min-width:0; }
legend { float:none; width:auto; padding:0 .4rem; font-size:1rem; font-weight:700; }
.app-nav { display:flex; gap:.5rem; overflow-x:auto; margin-bottom:1.5rem; }
.app-nav a { padding:.5rem .85rem; border:1px solid var(--bs-border-color); border-radius:99px; color:var(--bs-body-color); text-decoration:none; font-size:.9rem; }
.app-nav a:hover { background:var(--bs-tertiary-bg); }
.stats { display:grid; grid-template-columns:1fr; gap:1rem; }
.stat { background:var(--bs-tertiary-bg); border-radius:.8rem; padding:1.15rem; }
.stat strong { display:block; font-size:1.65rem; line-height:1.3; }
.section-head { display:flex; justify-content:space-between; gap:1rem; align-items:center; flex-wrap:wrap; }
.status-pill { display:inline-block; border-radius:99px; background:rgba(25,135,84,.12); color:var(--bs-success-text-emphasis); padding:.25rem .65rem; font-size:.8rem; font-weight:700; }
details > summary { cursor:pointer; font-weight:650; padding:.4rem 0; }
details[open] > summary { margin-bottom:1rem; }
.table-scroll { overflow:visible; }
.mobile-records table,.mobile-records tbody,.mobile-records tr,.mobile-records td { display:block; width:100%; }
.mobile-records thead { display:none; }
.mobile-records tr { border:1px solid var(--bs-border-color); border-radius:.8rem; padding:.75rem; margin-bottom:.75rem; }
.mobile-records td { border:0; padding:.35rem 0; overflow-wrap:anywhere; }
.mobile-records td[data-label]::before { content:attr(data-label); display:block; font-size:.75rem; font-weight:700; color:var(--bs-secondary-color); }
.mobile-records .row-actions { display:flex; flex-wrap:wrap; gap:.5rem; text-align:left; white-space:normal; border-top:1px solid var(--bs-border-color); padding-top:.65rem; }
.mobile-records .row-actions button,.mobile-records .row-actions .button { min-height:44px; }
header .container-fluid { display:flex; gap:.5rem; flex-wrap:wrap; }
header .container-fluid > div { display:flex; flex-wrap:wrap; gap:.5rem; }
@media (min-width:576px) { .grid { grid-template-columns:minmax(0,1fr) 130px; } .stats { grid-template-columns:repeat(3,minmax(0,1fr)); } }
@media (min-width:768px) { .app-nav { flex-wrap:wrap; overflow:visible; } .mobile-records table { display:table; } .mobile-records tbody { display:table-row-group; } .mobile-records tr { display:table-row; border:0; padding:0; margin:0; } .mobile-records td { display:table-cell; width:auto; padding:.85rem .55rem; border-bottom:1px solid var(--bs-border-color); } .mobile-records thead { display:table-header-group; } .mobile-records td[data-label]::before { display:none; } .mobile-records .row-actions { display:table-cell; border-top:0; padding:.85rem .55rem; text-align:right; } }


/* Mobile-first application shell, with no client-side JavaScript dependency. */
.site-shell { min-height:100vh; display:flex; flex-direction:column; }
.site-header { background:var(--bs-body-bg); border-bottom:1px solid var(--bs-border-color); }
.site-header-inner { width:100%; max-width:1120px; margin:auto; padding:.85rem .75rem; display:flex; flex-direction:column; align-items:stretch; gap:.85rem; }
.site-brand { display:inline-flex; align-items:center; gap:.65rem; color:var(--bs-body-color); font-weight:750; font-size:1.05rem; text-decoration:none; line-height:1.15; width:max-content; }
.site-brand:hover { color:var(--bs-body-color); }
.site-brand small { display:block; font-size:.7rem; font-weight:500; color:var(--bs-secondary-color); margin-top:.15rem; }
.site-brand-icon { width:40px; height:40px; display:inline-flex; justify-content:center; align-items:center; border-radius:.8rem; background:#4256d6; color:white; font-size:1.2rem; }
.site-user-nav { display:flex; align-items:center; flex-wrap:wrap; gap:.5rem; min-width:0; }
.site-nav-link { display:inline-flex; align-items:center; min-height:44px; padding:.5rem .7rem; text-decoration:none; border-radius:.6rem; color:var(--bs-body-color); font-weight:600; }
.site-nav-link:hover { background:var(--bs-tertiary-bg); }
.site-user-name { font-size:.85rem; color:var(--bs-secondary-color); overflow-wrap:anywhere; min-width:0; }
.site-logout { min-height:44px; }
.site-shell > main { flex:1 0 auto; width:100%; }
.site-footer { border-top:1px solid var(--bs-border-color); background:var(--bs-body-bg); color:var(--bs-secondary-color); font-size:.8rem; }
.site-footer-inner { max-width:1120px; margin:auto; padding:1.15rem .75rem; display:flex; flex-direction:column; gap:.45rem; }
.site-footer a { color:inherit; text-decoration:underline; text-underline-offset:3px; }
@media (min-width:768px) {
  .site-header-inner { flex-direction:row; align-items:center; justify-content:space-between; padding:1rem; }
  .site-user-nav { justify-content:flex-end; }
  .site-footer-inner { flex-direction:row; align-items:center; justify-content:space-between; padding:1.15rem 1rem; }
}
`;

interface PageOptions {
  title: string;
  user?: User;
  csrf: string;
  error?: string;
  notice?: string;
}

export function page(opts: PageOptions, body: string): string {
  const nav = opts.user
    ? `<nav class="site-user-nav" aria-label="Account navigation">
       <a class="site-nav-link" href="/account">Dashboard</a>
       ${opts.user.role === 'ADMIN' ? '<a class="site-nav-link" href="/admin/users">Users</a>' : ''}
       <span class="site-user-name" title="${esc(opts.user.username)}">${esc(opts.user.username)}</span>
       <form method="post" action="/logout" class="inline"><input type="hidden" name="csrf" value="${esc(opts.csrf)}">
       <button class="secondary site-logout" type="submit">Log out</button></form></nav>`
    : '<nav class="site-user-nav" aria-label="Account navigation"><a class="site-nav-link" href="/login">Sign in</a></nav>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)} · mcp-imap</title><link rel="stylesheet" href="/static/bootstrap.min.css"><link rel="stylesheet" href="/static/style.css"></head>
<body data-bs-theme="light"><div class="site-shell">
<header class="site-header"><div class="site-header-inner">
<a class="site-brand" href="/account" aria-label="MCP IMAP home"><span class="site-brand-icon" aria-hidden="true">✉</span><span>MCP IMAP<small>Mail integration</small></span></a>
${nav}</div></header>
<main id="main-content">${opts.error ? `<div class="error" role="alert">${esc(opts.error)}</div>` : ''}${
    opts.notice ? `<div class="notice" role="status">${esc(opts.notice)}</div>` : ''
  }${body}</main>
<footer class="site-footer"><div class="site-footer-inner"><span>© ${new Date().getFullYear()} MCP IMAP</span><span>Secure mailbox integrations</span><a href="#main-content">Back to top ↑</a></div></footer>
</div></body></html>`;
}

function signInContext(host: string, clientName?: string): string {
  return `<p>Server <code>${esc(host)}</code></p>${
    clientName ? `<p>Sign in to connect <strong>${esc(clientName)}</strong> to your mailboxes.</p>` : ''
  }<p class="muted">Use your mcp-imap account (created by the server administrator), not the password of your email account.</p>`;
}

export function loginPage(
  opts: PageOptions & { next: string; username?: string; allowRegistration: boolean; host: string; clientName?: string },
): string {
  return page(
    opts,
    `<div class="card narrow"><h1>Sign in to mcp-imap</h1>${signInContext(opts.host, opts.clientName)}
<form method="post" action="/login">
<input type="hidden" name="csrf" value="${esc(opts.csrf)}"><input type="hidden" name="next" value="${esc(opts.next)}">
<label for="username">Username</label><input id="username" type="text" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus value="${esc(opts.username)}">
<label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required>
<div class="actions"><button type="submit">Sign in</button></div></form>
${
  opts.allowRegistration
    ? `<p class="muted">No account yet? <a href="/register?next=${encodeURIComponent(opts.next)}">Create one</a>.</p>`
    : ''
}</div>`,
  );
}

export function registerPage(opts: PageOptions & { next: string; username?: string; host: string; clientName?: string }): string {
  return page(
    opts,
    `<div class="card narrow"><h1>Create an mcp-imap account</h1>${signInContext(opts.host, opts.clientName)}
<form method="post" action="/register">
<input type="hidden" name="csrf" value="${esc(opts.csrf)}"><input type="hidden" name="next" value="${esc(opts.next)}">
<label for="username">Username</label><input id="username" type="text" name="username" autocomplete="username" required value="${esc(opts.username)}">
<label for="password">Password (min. 10 characters)</label><input id="password" type="password" name="password" autocomplete="new-password" minlength="10" required>
<label for="password2">Repeat password</label><input id="password2" type="password" name="password2" autocomplete="new-password" minlength="10" required>
<div class="actions"><button type="submit">Create account</button></div></form>
<p class="muted">Already registered? <a href="/login?next=${encodeURIComponent(opts.next)}">Sign in</a>.</p></div>`,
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
      return `<label class="check"><input type="checkbox" name="scope" value="${esc(scope)}"${checked ? ' checked' : ''}${
        required ? ' disabled' : ''
      }><span><strong>${esc(SCOPE_DESCRIPTIONS[scope] ?? scope)}</strong><br><span class="muted">${esc(scope)}</span></span></label>`;
    })
    .join('');
  return page(
    opts,
    `<div class="card narrow"><h1>Authorize access</h1>
<p><strong>${esc(opts.clientName)}</strong> wants to access your mailboxes.</p>
<p class="muted">After approval you will be redirected to <code>${esc(opts.redirectHost)}</code>.</p>
${
  opts.accountCount === 0
    ? `<div class="error">You have not added a mail account yet. <a href="/account">Add one</a> first, or approve now and add it later.</div>`
    : ''
}
<form method="post" action="/oauth/consent">
<input type="hidden" name="csrf" value="${esc(opts.csrf)}"><input type="hidden" name="request" value="${esc(opts.requestId)}">
<input type="hidden" name="scope" value="${SCOPES.read}">
<fieldset><legend>Permissions</legend>${checks}</fieldset>
<p class="muted">The permission level of each mail account still applies on top of this (see your account page).</p>
<div class="actions"><button type="submit" name="action" value="approve">Allow</button>
<button class="secondary" type="submit" name="action" value="deny">Deny</button></div></form></div>`,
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
<p class="muted">The most any connected app may do with this mailbox. Apps get the smaller of this level and the
permissions you grant when connecting them. Every change is recorded in the “MCP Log” folder.</p>
${ACCESS_ORDER.map(
  (level) => `<label class="check"><input type="radio" name="access" value="${level}"${level === current ? ' checked' : ''}>
<span><strong>${esc(ACCESS_LABELS[level].title)}</strong><br><span class="muted">${esc(ACCESS_LABELS[level].text)}</span></span></label>`,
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
<label>Account name</label><input type="text" name="name" required pattern="[A-Za-z0-9._-]{1,50}" value="${v(account?.name ?? (account ? '' : 'default'))}">
<span class="muted">Letters, digits, dot, dash, underscore. Used as <code>account</code> argument in tools.</span>
<fieldset><legend>IMAP</legend>
<div class="grid"><div><label>Host</label><input type="text" name="imap_host" required value="${v(s?.imap.host)}"></div>
<div><label>Port</label><input type="number" name="imap_port" min="1" max="65535" value="${v(s?.imap.port ?? 993)}"></div></div>
<label class="check"><input type="checkbox" name="imap_secure" value="1"${checked(s?.imap.secure, true)}> Use TLS (port 993). Without it, STARTTLS is used when offered.</label>
<label>Username</label><input type="text" name="imap_user" required autocomplete="off" value="${v(s?.imap.user)}">
<label>Password${account ? ' <span class="muted">(leave empty to keep)</span>' : ''}</label><input type="password" name="imap_password" autocomplete="new-password"${account ? '' : ' required'}>
<label class="check"><input type="checkbox" name="imap_tls_insecure" value="1"${checked(s ? !s.imap.tlsRejectUnauthorized : false, false)}> Accept self-signed certificates</label>
</fieldset>
<fieldset><legend>SMTP (optional, for sending)</legend>
<div class="grid"><div><label>Host</label><input type="text" name="smtp_host" value="${v(s?.smtp?.host)}"></div>
<div><label>Port</label><input type="number" name="smtp_port" min="1" max="65535" value="${v(s?.smtp?.port ?? 465)}"></div></div>
<label class="check"><input type="checkbox" name="smtp_secure" value="1"${checked(s?.smtp?.secure, true)}> Use TLS (port 465). Without it, STARTTLS is used (port 587).</label>
<label>Username <span class="muted">(empty = IMAP username)</span></label><input type="text" name="smtp_user" autocomplete="off" value="${v(
    s?.smtp && s.smtp.user !== s.imap.user ? s.smtp.user : '',
  )}">
<label>Password <span class="muted">(empty = ${account ? 'keep / ' : ''}IMAP password)</span></label><input type="password" name="smtp_password" autocomplete="new-password">
<label>From address</label><input type="text" name="smtp_from" placeholder="Jane Doe &lt;jane@example.com&gt;" value="${v(s?.smtp?.from)}">
<label class="check"><input type="checkbox" name="smtp_save_to_sent" value="1"${checked(s?.smtp?.saveToSent, true)}> Save sent messages to the Sent folder (disable for Gmail)</label>
</fieldset>
${accessFieldset(s?.access ?? 'organize')}
<div class="actions"><button type="submit">${account ? 'Save' : 'Add account'}</button>${
    account ? '<a class="button secondary" href="/account">Cancel</a>' : ''
  }</div></form>`;
}

export function accountPage(
  opts: PageOptions & { accounts: MailAccount[]; grants: (Grant & { client_name?: string })[]; apiTokens: Array<{ id: number; name: string; scopes: string; created_at: number; expires_at: number | null; last_used_at: number | null; revoked_at: number | null }>; mcpUrl: string; mode: string; availableTokenScopes: string[] },
): string {
  const csrf = esc(opts.csrf);
  const activeTokens = opts.apiTokens.filter(t => !t.revoked_at && (t.expires_at === null || t.expires_at > Date.now() / 1000)).length;
  const accounts = opts.accounts.length
    ? `<table><thead><tr><th>Name / permissions</th><th>Login</th><th>Actions</th></tr></thead><tbody>${opts.accounts
        .map(
          (a) => `<tr><td data-label="Mailbox"><strong>${esc(a.name)}</strong><br><span class="muted">${esc(ACCESS_LABELS[a.settings.access].title)}</span></td>
<td data-label="Login">${esc(a.settings.imap.user)}<br><span class="muted">${esc(a.settings.imap.host)}${a.settings.smtp ? ' · SMTP ' + esc(a.settings.smtp.host) : ''}</span></td>
<td data-label="Actions" class="row-actions">
<form method="post" action="/account/mail/${a.id}/test" class="inline"><input type="hidden" name="csrf" value="${csrf}"><button class="secondary" type="submit">Test</button></form>
<a class="button secondary" href="/account/mail/${a.id}">Edit</a>
<form method="post" action="/account/mail/${a.id}/delete" class="inline"><input type="hidden" name="csrf" value="${csrf}"><button class="danger" type="submit">Delete</button></form>
</td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="muted">No mail accounts yet.</p>';

  const grants = opts.grants.length
    ? `<table><thead><tr><th>Application</th><th>Permissions</th><th>Actions</th></tr></thead><tbody>${opts.grants
        .map(
          (g) => `<tr><td data-label="Application">${esc(g.client_name || g.client_id)}<br><span class="muted">since ${esc(
            new Date(g.created_at * 1000).toISOString().slice(0, 10),
          )}${g.last_used_at ? ', last refresh ' + esc(new Date(g.last_used_at * 1000).toISOString().slice(0, 10)) : ''}</span></td>
<td data-label="Permissions">${g.scopes.map((s) => `<code>${esc(s)}</code>`).join(' ')}</td>
<td data-label="Actions" class="row-actions"><form method="post" action="/account/grants/${g.id}/revoke" class="inline"><input type="hidden" name="csrf" value="${csrf}"><button class="danger" type="submit">Revoke</button></form></td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="muted">No applications connected.</p>';

  const apiTokens = opts.apiTokens.length
    ? `<table><thead><tr><th>Name</th><th>Expires</th><th>Status</th><th>Actions</th></tr></thead><tbody>${opts.apiTokens.map(t =>
      `<tr><td data-label="Token"><strong>${esc(t.name)}</strong><br><span class="muted">${esc(t.scopes)}</span></td>
      <td data-label="Expires">${t.expires_at === null ? 'Never' : esc(new Date(t.expires_at * 1000).toISOString().slice(0, 10))}</td>
      <td data-label="Status">${t.revoked_at ? 'Revoked' : t.expires_at !== null && t.expires_at <= Date.now() / 1000 ? 'Expired' : 'Active'}</td>
      <td data-label="Actions">${t.revoked_at ? '' : `<form method="post" action="/account/api-tokens/${t.id}/revoke">
      <input type="hidden" name="csrf" value="${csrf}"><button class="danger" type="submit">Revoke</button></form>`}</td></tr>`
    ).join('')}</tbody></table>`
    : '<p class="muted">No API tokens yet.</p>';

  return page(
    opts,
    `<div class="mb-4"><h1 class="mb-2">Your mail integration workspace</h1><p class="muted">Manage email connections, API tokens and application permissions from one place.</p></div>
<nav class="app-nav" aria-label="Account sections"><a href="#overview">Overview</a><a href="#mailboxes">Mailboxes</a><a href="#tokens">API tokens</a><a href="#applications">Applications</a><a href="#security">Security</a></nav>
<div class="stats mb-4"><div class="stat"><strong>${opts.accounts.length}</strong><span class="muted">Mailboxes</span></div><div class="stat"><strong>${activeTokens}</strong><span class="muted">Active API tokens</span></div><div class="stat"><strong>${opts.grants.length}</strong><span class="muted">Connected applications</span></div></div>
<div class="card" id="overview"><div class="section-head"><h2 class="mb-0">Server connection</h2><span class="status-pill">${esc(opts.mode)}</span></div>
<p>Add this URL as a remote MCP server / custom connector in Claude or another MCP client:</p>
<p><code>${esc(opts.mcpUrl)}</code></p>
<p class="muted">Server mode: <strong>${esc(opts.mode)}</strong>.</p>
<p class="muted">Permissions work in two layers: each <strong>mail account</strong> has an upper limit (change it with
<em>Edit</em>), and each <strong>connected application</strong> gets the permissions you tick when connecting it. An
app can never do more than both allow. To change an app’s permissions, revoke it below and connect it again.</p></div>
<div class="card" id="mailboxes"><div class="section-head"><h2>Mail accounts</h2><a class="button secondary" href="#add-mailbox">+ Add mailbox</a></div><div class="table-scroll mobile-records">${accounts}</div></div>
<div class="card" id="add-mailbox"><details><summary>+ Configure a new mailbox</summary><p class="muted">First enter the IMAP settings. SMTP is optional and required only to send email.</p>${accountForm(opts.csrf)}</details></div>
<div class="card" id="tokens"><h2>Personal API tokens</h2>
<p class="muted">Use these Bearer tokens for MCP clients that cannot perform OAuth login. Tokens are limited to your own mailboxes, selected permissions and mailbox access levels. The token value is displayed once after creation.</p>
<div class="table-scroll mobile-records">${apiTokens}</div>
<details><summary>+ Create personal API token</summary><form method="post" action="/account/api-tokens">
<input type="hidden" name="csrf" value="${csrf}">
<label>Token name</label><input type="text" name="name" maxlength="100" required placeholder="Grok Bot">
<label>Expiration</label><select name="duration" required>
<option value="30d">30 days</option><option value="90d">90 days</option>
<option value="365d" selected>1 year</option><option value="never">Never (use with care)</option>
</select>
<fieldset><legend>Token permissions</legend>
${opts.availableTokenScopes.map(scope => `<label class="check"><input type="checkbox" name="scope" value="${esc(scope)}"${scope === SCOPES.read ? ' checked disabled' : ''}><span><strong>${esc(SCOPE_DESCRIPTIONS[scope] ?? scope)}</strong><br><span class="muted">${esc(scope)}</span></span></label>`).join('')}
<input type="hidden" name="scope" value="mail:read">
</fieldset>
<p class="muted">Sending requires SMTP and organize-send or full mailbox access. Existing tokens keep their original permissions.</p>
<div class="actions"><button type="submit">Create token</button></div></form></details></div>
<div class="card" id="applications"><h2>Connected applications</h2><div class="table-scroll mobile-records">${grants}</div></div>
<div class="card" id="security"><details><summary>Change account password</summary>
<form method="post" action="/account/password"><input type="hidden" name="csrf" value="${csrf}">
<label>Current password</label><input type="password" name="current" autocomplete="current-password" required>
<label>New password (min. 10 characters)</label><input type="password" name="password" autocomplete="new-password" minlength="10" required>
<div class="actions"><button type="submit">Change password</button></div></form></details></div>`,
  );
}

export function editAccountPage(opts: PageOptions & { account: MailAccount }): string {
  return page(opts, `<div class="card"><h1>Edit ${esc(opts.account.name)}</h1>${accountForm(opts.csrf, opts.account)}</div>`);
}

export function messagePage(opts: PageOptions & { heading: string; text: string }): string {
  return page(opts, `<div class="card narrow"><h1>${esc(opts.heading)}</h1><p>${esc(opts.text)}</p></div>`);
}

export function adminUsersPage(opts: PageOptions, users: User[]): string {
  const rows = users.map(user => `<tr><td>${esc(user.username)}</td><td>${esc(user.role)}</td>
    <td>${user.active ? 'Active' : 'Inactive'}</td><td><a href="/admin/users/${user.id}">Manage</a></td></tr>`);
  return page(opts, `<section class="card">
    <h1>Manage users</h1>
    <table><thead><tr><th>Username</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>${rows.join('')}</tbody></table>
    <div class="actions"><a class="button" href="/admin/users/new">Create user</a></div>
  </section>`);
}

export function adminUserPage(opts: PageOptions & { managedTokens?: Array<{ id: number; name: string; scopes: string; expires_at: number | null; revoked_at: number | null }>; availableTokenScopes?: string[] }, target?: User): string {
  const action = target ? `/admin/users/${target.id}` : '/admin/users/new';
  const csrf = `<input type="hidden" name="csrf" value="${esc(opts.csrf)}">`;
  const password = `<label>New password <input name="password" type="password" autocomplete="new-password" required></label>
    <label>Confirm password <input name="password2" type="password" autocomplete="new-password" required></label>`;

  return page(opts, `<p><a href="/admin/users">Back to users</a></p>
    <section class="card">
      <h1>${esc(opts.title)}</h1>
      <form method="post" action="${action}">${csrf}
        <label>Username <input name="username" type="text" value="${esc(target?.username)}" maxlength="100" required></label>
        <label>Role <select name="role">
          <option value="USER">User</option>
          <option value="ADMIN"${target?.role === 'ADMIN' ? ' selected' : ''}>Administrator</option>
        </select></label>
        ${target ? '' : password}
        <div class="actions"><button name="action" value="edit">${target ? 'Save changes' : 'Create user'}</button></div>
      </form>
    </section>
    ${target ? `<section class="card" id="managed-tokens">
      <h2>Manage MCP tokens for ${esc(target.username)}</h2>
      <p class="muted">Administrator delegated access: create or revoke tokens for this user without signing in as them. The token belongs to the selected user and is displayed only once.</p>
      ${!target.active ? '<p class="error">This account is inactive. Activate it before creating tokens.</p>' : ''}
      <div class="table-scroll mobile-records"><table><thead><tr><th>Name</th><th>Scopes</th><th>Expiry</th><th>Action</th></tr></thead><tbody>
      ${(opts.managedTokens ?? []).map(t => `<tr><td data-label="Name">${esc(t.name)}</td><td data-label="Scopes">${esc(t.scopes)}</td><td data-label="Expiry">${t.expires_at ? esc(new Date(t.expires_at * 1000).toISOString().slice(0, 10)) : 'Never'}</td><td data-label="Action">${t.revoked_at ? 'Revoked' : `<form method="post" action="/admin/users/${target.id}/api-tokens/${t.id}/revoke">${csrf}<button class="danger" type="submit">Revoke</button></form>`}</td></tr>`).join('')}
      </tbody></table></div>
      ${target.active ? `<form method="post" action="/admin/users/${target.id}/api-tokens">${csrf}
      <label>Token name<input type="text" name="name" maxlength="100" required placeholder="MCP integration"></label>
      <label>Expiration<select name="duration" required><option value="30d">30 days</option><option value="90d">90 days</option><option value="365d" selected>1 year</option><option value="never">Never</option></select></label>
      <fieldset><legend>Permissions</legend>${(opts.availableTokenScopes ?? []).map(scope => `<label class="check"><input type="checkbox" name="scope" value="${esc(scope)}" ${scope === SCOPES.read ? 'checked disabled' : ''}><span>${esc(SCOPE_DESCRIPTIONS[scope] ?? scope)}</span></label>`).join('')}<input type="hidden" name="scope" value="mail:read"></fieldset>
      <button type="submit">Create token for ${esc(target.username)}</button></form>` : ''}
    </section>
    <section class="card">
      <h2>Reset password</h2>
      <p>Resetting the password revokes existing sessions, OAuth authorizations and API tokens.</p>
      <form method="post" action="${action}">${csrf}${password}
        <div class="actions"><button name="action" value="reset">Reset password</button></div>
      </form>
    </section>
    <section class="card">
      <h2>Account access</h2>
      <p>Status: ${target.active ? 'Active' : 'Inactive'}</p>
      <form method="post" action="${action}">${csrf}
        <button class="secondary" name="action" value="${target.active ? 'deactivate' : 'activate'}">${target.active ? 'Deactivate' : 'Activate'}</button>
      </form>
    </section>
    <section class="card">
      <h2>Delete user</h2>
      <p>Delete sign-in access and retain the stored mailboxes and their credentials.</p>
      <form method="post" action="${action}">${csrf}
        <label class="check"><input type="checkbox" name="confirm" value="1" required> Confirm deletion of ${esc(target.username)}</label>
        <button class="danger" name="action" value="delete">Delete user</button>
      </form>
    </section>` : ''}`);
}
