import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { accountPage, adminUserPage, loginPage } from '../dist/http/views.js';

const bootstrapPath = fileURLToPath(new URL('../dist/http/assets/bootstrap.min.css', import.meta.url));

test('Bootstrap 5 is bundled locally, not loaded from CDN', () => {
  const css = readFileSync(bootstrapPath, 'utf8');
  assert.match(css, /Bootstrap\s+v5\.3\.3/);
  const login = loginPage({ title: 'Sign in', csrf: 'csrf', next: '/account', allowRegistration: false, host: 'localhost' });
  assert.match(login, /href="\/static\/bootstrap\.min\.css"/);
  assert.doesNotMatch(login, /cdn\.jsdelivr\.net|unpkg\.com/);
  assert.match(login, /name="viewport" content="width=device-width, initial-scale=1"/);
});

test('Bootstrap-only responsive layout without custom stylesheet', () => {
  const html = loginPage({ title: 'Sign in', csrf: 'csrf', next: '/account', allowRegistration: false, host: 'localhost' });
  assert.doesNotMatch(html, /\/static\/style\.css/);
  assert.match(html, /flex-md-row/);
  assert.match(html, /form-control/);
  assert.match(html, /btn btn-primary/);
});

test('account dashboard renders mobile cards, accessible sections and existing form actions', () => {
  const html = accountPage({
    title: 'Account', csrf: 'csrf',
    user: { id: 1, username: 'tester', role: 'USER' },
    accounts: [], grants: [], apiTokens: [], mcpUrl: 'https://example.test/mcp',
    mode: 'read-write', availableTokenScopes: ['mail:read', 'mail:organize', 'mail:send'],
  });
  for (const id of ['overview', 'mailboxes', 'tokens', 'applications', 'security']) {
    assert.match(html, new RegExp('id="' + id + '"'));
  }
  assert.match(html, /class="table-responsive"/);
  assert.match(html, /action="\/account\/mail"/);
  assert.match(html, /action="\/account\/api-tokens"/);
  assert.match(html, /name="scope" value="mail:send"/);
  assert.match(html, /name="csrf" value="csrf"/);
});

test('header and footer remain accessible on login and account pages', () => {
  const login = loginPage({ title: 'Sign in', csrf: 'csrf', next: '/account', allowRegistration: false, host: 'localhost' });
  assert.match(login, /<header class="border-bottom bg-body">/);
  assert.match(login, /<footer class="border-top bg-body-tertiary mt-auto">/);
  assert.match(login, /id="main-content"/);
  assert.match(login, /href="\/login">Sign in/);
  const account = accountPage({
    title: 'Account', csrf: 'csrf',
    user: { id: 1, username: 'tester', role: 'USER' },
    accounts: [], grants: [], apiTokens: [], mcpUrl: 'https://example.test/mcp',
    mode: 'read-write', availableTokenScopes: ['mail:read'],
  });
  assert.match(account, /action="\/logout"/);
  assert.match(account, /name="csrf" value="csrf"/);
  assert.match(account, /href="#main-content"/);
  assert.match(login, /flex-column flex-md-row/);
});

test('admin user page exposes delegated MCP token management without switching sessions', () => {
  const html = adminUserPage({
    title: 'Edit user', csrf: 'csrf',
    user: { id: 1, username: 'admin', role: 'ADMIN' },
    managedTokens: [{ id: 42, name: 'Bot', scopes: 'mail:read', expires_at: null, revoked_at: null }],
    availableTokenScopes: ['mail:read', 'mail:send'],
  }, { id: 2, username: 'mail-user', role: 'USER', active: true });
  assert.match(html, /id="managed-tokens"/);
  assert.match(html, /action="\/admin\/users\/2\/api-tokens"/);
  assert.match(html, /action="\/admin\/users\/2\/api-tokens\/42\/revoke"/);
  assert.match(html, /name="csrf" value="csrf"/);
  assert.match(html, /name="scope" value="mail:send"/);
});

test('unified integrations distinguish Bearer tokens from OAuth and show recorded usage', () => {
  const html = accountPage({
    title: 'Account', csrf: 'csrf',
    user: { id: 1, username: 'tester', role: 'USER' },
    accounts: [],
    grants: [{ id: 4, client_id: 'oauth-app', client_name: 'OAuth Client', scopes: ['mail:read'], created_at: 1700000000, last_used_at: null }],
    apiTokens: [{ id: 5, name: 'Grok Bot', scopes: 'mail:read mail:send', created_at: 1700000000, expires_at: 1900000000, last_used_at: 1700000100, revoked_at: null }],
    mcpUrl: 'https://example.test/mcp', mode: 'read-write', availableTokenScopes: ['mail:read', 'mail:send'],
  });
  assert.match(html, /id="integrations"/);
  assert.match(html, /Grok Bot/);
  assert.match(html, /Bearer token/);
  assert.match(html, /OAuth Client/);
  assert.match(html, /OAuth applications/);
  assert.match(html, /Last use/);
  assert.match(html, /2023-11-14 22:15 UTC/);
});

test('MCP integrations distinguish valid credentials from recent activity', () => {
  const originalNow = Date.now;
  Date.now = () => 1_800_000_000_000;
  try {
    const html = accountPage({
      title: 'Account', csrf: 'csrf',
      user: { id: 1, username: 'tester', role: 'USER' },
      accounts: [], grants: [],
      apiTokens: [
        { id: 1, name: 'Recent bot', scopes: 'mail:read', created_at: 1799999000, expires_at: 1900000000, last_used_at: 1799999900, revoked_at: null },
        { id: 2, name: 'Idle bot', scopes: 'mail:read', created_at: 1799999000, expires_at: 1900000000, last_used_at: 1799990000, revoked_at: null },
        { id: 3, name: 'Unused bot', scopes: 'mail:read', created_at: 1799999000, expires_at: 1900000000, last_used_at: null, revoked_at: null },
      ],
      mcpUrl: 'https://example.test/mcp', mode: 'read-write', availableTokenScopes: ['mail:read'],
    });
    assert.match(html, /Recent activity/);
    assert.match(html, /Active in last 5 min/);
    assert.match(html, /No recent activity/);
    assert.match(html, /No recorded activity/);
    assert.match(html, /not a persistent online connection/);
    assert.doesNotMatch(html, /\/static\/style\.css/);
  } finally {
    Date.now = originalNow;
  }
});
