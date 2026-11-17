import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { STYLE, accountPage, adminUserPage, loginPage } from '../dist/http/views.js';

const bootstrapPath = fileURLToPath(new URL('../dist/http/assets/bootstrap.min.css', import.meta.url));

test('Bootstrap 5 is bundled locally, not loaded from CDN', () => {
  const css = readFileSync(bootstrapPath, 'utf8');
  assert.match(css, /Bootstrap\s+v5\.3\.3/);
  const login = loginPage({ title: 'Sign in', csrf: 'csrf', next: '/account', allowRegistration: false, host: 'localhost' });
  assert.match(login, /href="\/static\/bootstrap\.min\.css"/);
  assert.doesNotMatch(login, /cdn\.jsdelivr\.net|unpkg\.com/);
  assert.match(login, /name="viewport" content="width=device-width, initial-scale=1"/);
});

test('mobile-first styles have base single-column layout and progressive breakpoints', () => {
  assert.match(STYLE, /\.stats\s*\{[^}]*grid-template-columns:\s*1fr/);
  assert.match(STYLE, /\.grid\s*\{[^}]*grid-template-columns:\s*1fr/);
  assert.match(STYLE, /@media\s*\(min-width:576px\)/);
  assert.match(STYLE, /@media\s*\(min-width:768px\)/);
  assert.match(STYLE, /min-height:44px/);
  assert.match(STYLE, /\.mobile-records thead\s*\{\s*display:none/);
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
  assert.match(html, /class="table-scroll mobile-records"/);
  assert.match(html, /action="\/account\/mail"/);
  assert.match(html, /action="\/account\/api-tokens"/);
  assert.match(html, /name="scope" value="mail:send"/);
  assert.match(html, /name="csrf" value="csrf"/);
});

test('header and footer remain accessible on login and account pages', () => {
  const login = loginPage({ title: 'Sign in', csrf: 'csrf', next: '/account', allowRegistration: false, host: 'localhost' });
  assert.match(login, /<header class="site-header">/);
  assert.match(login, /<footer class="site-footer">/);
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
  assert.match(STYLE, /\.site-header-inner\s*\{[^}]*flex-direction:column/);
  assert.match(STYLE, /@media\s*\(min-width:768px\)/);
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
