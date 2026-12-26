import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { readZip, routeMatches, validateStaticWebAppConfig } from '../../azure-data-plane/src/static-web-apps-router.mjs';
import { deploy, group, send, startEnvironment, zip } from './static-web-apps-support.mjs';

const config = {
  routes: [
    { route: '/old-page', redirect: '/new-page', statusCode: 301 },
    { route: '/temp', redirect: '/new-page' },
    { route: '/profile', rewrite: '/profile.html', headers: { 'cache-control': 'no-store' } },
    { route: '/admin/*', allowedRoles: ['admin'] },
    { route: '/members/*', allowedRoles: ['authenticated'] },
    { route: '/api/admin/*', allowedRoles: ['admin'] },
    { route: '/hidden', statusCode: 404 },
    { route: '/images/*.{png,gif}', headers: { 'x-image': 'yes' } },
    { route: '/submit', methods: ['POST'], rewrite: '/api/submit' },
    { route: '/.auth/login/twitter', statusCode: 404 },
  ],
  navigationFallback: { rewrite: '/index.html', exclude: ['/images/*.{png,jpg,gif}', '/css/*'] },
  responseOverrides: {
    401: { redirect: '/.auth/login/github?post_login_redirect_uri=.referrer', statusCode: 302 },
    403: { rewrite: '/forbidden.html' },
    404: { rewrite: '/404.html' },
  },
  globalHeaders: { 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'" },
  mimeTypes: { '.custom': 'text/x-custom', json: 'text/json' },
  platform: { apiRuntime: 'node:18' },
};

const files = {
  'index.html': '<h1>home</h1>',
  'new-page.html': 'new page',
  'profile.html': 'profile',
  'admin/index.html': 'admin area',
  'members/index.html': 'members area',
  'forbidden.html': 'custom forbidden',
  '404.html': 'custom not found',
  'images/logo.png': 'png-bytes',
  'css/site.css': 'body{}',
  'data/file.custom': 'custom',
  'data/info.json': '{"a":1}',
  'docs/guide/index.html': 'guide',
  'staticwebapp.config.json': config,
};

async function createSite(env, name, sku = 'Free') {
  const id = `${group}/providers/Microsoft.Web/staticSites/${name}`;
  const site = (await env.armCall('PUT', id, { location: 'westus2', sku: { name: sku }, properties: {} }, 200)).body;
  return { id, host: site.properties.defaultHostname };
}

async function login(env, host, provider, userDetails) {
  const response = await send(env.swa, { host, path: `/.auth/login/${provider}`, method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `userDetails=${encodeURIComponent(userDetails)}&post_login_redirect_uri=%2Fadmin%2F` });
  assert.equal(response.status, 302);
  assert.equal(response.headers.location, '/admin/');
  return response.headers['set-cookie'][0].split(';')[0];
}

test('zip reader, route patterns and config validation follow Static Web Apps rules', () => {
  const files = readZip(zip({ 'a/b.txt': 'hello', 'c.txt': '' }), { maxBytes: 100 });
  assert.equal(files.get('a/b.txt').toString(), 'hello');
  assert.equal(files.get('c.txt').length, 0);
  assert.throws(() => readZip(zip({ '../evil.txt': 'x' }), { maxBytes: 100 }), /unsafe path/);
  assert.throws(() => readZip(zip({ 'big.txt': 'x'.repeat(200) }), { maxBytes: 100 }), /plan limit/);
  assert.throws(() => readZip(Buffer.from('not a zip'), { maxBytes: 100 }), /not a zip/);

  assert.ok(routeMatches('/admin/*', '/admin'));
  assert.ok(routeMatches('/admin/*', '/Admin/Users/1'));
  assert.ok(!routeMatches('/admin/*', '/administrator'));
  assert.ok(routeMatches('/profile', '/profile/'));
  assert.ok(routeMatches('/images/*.{png,gif}', '/images/a/b.GIF'));
  assert.ok(!routeMatches('/images/*.{png,gif}', '/images/a.jpg'));
  assert.ok(routeMatches('/calendar*', '/calendar-2026'));
  assert.ok(routeMatches('*', '/anything'));

  assert.deepEqual(validateStaticWebAppConfig(config), []);
  assert.equal(validateStaticWebAppConfig({ routes: [{ route: 'nope' }] }).length, 1);
  assert.equal(validateStaticWebAppConfig({ responseOverrides: { 500: { rewrite: '/x' } } }).length, 1);
  assert.equal(validateStaticWebAppConfig({ trailingSlash: 'sometimes' }).length, 1);
  assert.equal(validateStaticWebAppConfig({ platform: { apiRuntime: 'ruby:3' } }).length, 1);
  assert.equal(validateStaticWebAppConfig({ routes: [{ route: '/a', redirect: '/b', statusCode: 200 }] }).length, 1);
});

test('route patterns are bounded so a deployed configuration cannot stall the host', () => {
  assert.ok(routeMatches('/{a,b}', '/{a,b}'));
  assert.ok(!routeMatches('/{a,b}', '/a'));
  assert.ok(routeMatches('/x*/{a,b}.{c,d}', '/xyz/b.c'));
  assert.ok(!routeMatches('/x*/{a,b}.{c,d}', '/xyz/b.e'));
  assert.ok(routeMatches('/docs/*', '/docs/'));
  assert.ok(!routeMatches('/docs/*', '/doc'));
  assert.ok(routeMatches('/profile///', '/profile'));
  assert.ok(routeMatches('/dbl//*', '/dbl/file.txt'));
  assert.ok(routeMatches('/x*//y', '/xa/y'));
  assert.ok(routeMatches('/Files/*.{PNG,a*b}', '/files/x.a*b'));
  assert.ok(!routeMatches('/files/*.{png,a*b}', '/files/x.axb'));
  assert.ok(routeMatches('/x*{,s}/{}end', '/xs/end'));
  assert.ok(routeMatches('/x*/{a{b}c', '/xy/a{bc'));
  assert.ok(routeMatches('/x*/{open', '/xy/{open'));

  const started = performance.now();
  for (let count = 0; count < 64; count++) assert.ok(!routeMatches(`/${'*a'.repeat(100)}*b*a`, `/${'a'.repeat(16000)}`));
  assert.ok(performance.now() - started < 2000, `took ${performance.now() - started} ms`);

  const longest = `/${'a'.repeat(255)}`;
  assert.ok(routeMatches(longest, longest));
  assert.ok(!routeMatches(`${longest}*`, `${longest}a`));
  assert.ok(!routeMatches('/*{a,b}{a,b}{a,b}{a,b}{a,b}', '/xaaaaa'));

  assert.ok(routeMatches('/*.{css,js,png,jpg,svg,ico,woff,woff2,webp}', '/site.webp'));
  assert.ok(routeMatches('/*{a,b}{a,b}{a,b}{a,b}', '/xabab'));
  assert.deepEqual(validateStaticWebAppConfig({ routes: [{ route: longest }, { route: '/*{a,b}{a,b}{a,b}{a,b}' }, ...Array(62).fill({ route: '/a' })],
    navigationFallback: { rewrite: '/index.html', exclude: [longest, ...Array(63).fill('/a')] } }), []);
  for (const [config, problem] of [
    [{ routes: [{ route: `${longest}a` }] }, /routes\[0\]\.route is longer than the 256 characters GlobalStack accepts/],
    [{ routes: [{ route: '/*.{a,b,c}{a,b,c}{a,b}' }] }, /routes\[0\]\.route has more than the 16 alternatives GlobalStack accepts/],
    // Lower-casing this letter doubles its length, so the pattern is past the bound as matched.
    [{ routes: [{ route: `/${'\u0130'.repeat(130)}/*`, allowedRoles: ['admin'] }] }, /routes\[0\]\.route is longer than the 256 characters/],
    [{ routes: Array(65).fill({ route: '/a' }) }, /routes has more than the 64 entries GlobalStack accepts/],
    [{ navigationFallback: { rewrite: '/index.html', exclude: ['/ok/*', `${longest}a`] } }, /navigationFallback\.exclude\[1\] is longer/],
    [{ navigationFallback: { rewrite: '/index.html', exclude: Array(65).fill('/a') } }, /navigationFallback\.exclude has more than the 64 entries/],
  ]) {
    const problems = validateStaticWebAppConfig(config);
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0], problem);
  }
});

test('deployment token authorises zip uploads per environment', async t => {
  const env = await startEnvironment(t);
  const site = await createSite(env, 'tokens');
  const other = await createSite(env, 'other');
  assert.equal((await send(env.swa, { host: site.host })).body.includes('waiting for your content'), true);
  for (const token of [undefined, 'wrong-token']) {
    const denied = await send(env.swa, { path: '/_globalstack/staticsites/deploy', method: 'POST', headers: token ? { authorization: token } : {}, body: zip({ 'index.html': 'x' }) });
    assert.equal(denied.status, 401);
    assert.equal(JSON.parse(denied.body).error.code, 'Unauthorized');
  }
  const otherToken = (await env.armCall('POST', `${other.id}/listSecrets`, undefined, 200)).body.properties.apiKey;
  const result = await deploy(env, site.id, { 'index.html': 'tokens prod' });
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body).environment, 'default');
  assert.equal((await send(env.swa, { host: site.host })).body, 'tokens prod');
  assert.equal((await send(env.swa, { host: other.host })).body.includes('waiting for your content'), true, 'a token deploys only its own site');
  assert.equal((await deploy(env, other.id, { 'index.html': 'other' }, { token: otherToken })).status, 200);
  assert.equal((await send(env.swa, { host: site.host })).body, 'tokens prod');

  const preview = JSON.parse((await deploy(env, site.id, { 'index.html': 'tokens preview' }, { environment: 'staging' })).body);
  assert.equal(preview.environment, 'staging');
  assert.equal((await send(env.swa, { host: preview.hostname })).body, 'tokens preview');
  assert.equal((await send(env.swa, { host: `${site.host}.localhost:4280` })).body, 'tokens prod', 'the .localhost alias serves the site');
  for (const name of ['2', '3']) assert.equal((await deploy(env, site.id, { 'index.html': name }, { environment: name })).status, 200);
  const limited = await deploy(env, site.id, { 'index.html': 'x' }, { environment: '4' });
  assert.equal(limited.status, 400);
  assert.equal(JSON.parse(limited.body).error.code, 'StagingEnvironmentLimitReached');
  const invalid = await deploy(env, site.id, { 'index.html': 'x', 'staticwebapp.config.json': '{ broken' });
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(invalid.body).error.code, 'InvalidConfiguration');
  assert.equal((await send(env.swa, { host: site.host })).body, 'tokens prod', 'a failed deployment leaves content unchanged');
  await env.armCall('PUT', `${site.id}/customDomains/www.tokens.test`, { properties: {} }, 200);
  assert.equal((await send(env.swa, { host: 'www.tokens.test' })).body, 'tokens prod');
  assert.equal((await send(env.swa, { host: 'unknown.example' })).status, 403, 'unregistered hosts stay behind the allowlist');
});

test('staticwebapp.config.json routes, fallback, overrides, headers and mime types', async t => {
  const env = await startEnvironment(t);
  const site = await createSite(env, 'routing');
  assert.equal((await deploy(env, site.id, files)).status, 200);
  const get = (path, options = {}) => send(env.swa, { host: site.host, path, ...options });

  const home = await get('/');
  assert.equal(home.body, '<h1>home</h1>');
  assert.equal(home.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(home.headers['x-frame-options'], 'DENY');
  assert.equal(home.headers['content-security-policy'], "default-src 'self'");
  assert.equal((await get('/', { headers: { 'if-none-match': home.headers.etag } })).status, 304);

  const moved = await get('/old-page?x=1');
  assert.equal(moved.status, 301);
  assert.equal(moved.headers.location, '/new-page');
  assert.equal((await get('/temp')).status, 302);
  const rewritten = await get('/profile');
  assert.equal(rewritten.status, 200);
  assert.equal(rewritten.body, 'profile');
  assert.equal(rewritten.headers['cache-control'], 'no-store');

  const fallback = await get('/app/route/42');
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body, '<h1>home</h1>');
  const excluded = await get('/images/missing.png');
  assert.equal(excluded.status, 404);
  assert.equal(excluded.body, 'custom not found');
  assert.equal((await get('/css/missing.css')).body, 'custom not found');
  const hidden = await get('/hidden');
  assert.equal(hidden.status, 404);
  assert.equal(hidden.body, 'custom not found');

  const image = await get('/images/logo.png');
  assert.equal(image.headers['content-type'], 'image/png');
  assert.equal(image.headers['x-image'], 'yes');
  assert.equal((await get('/data/file.custom')).headers['content-type'], 'text/x-custom');
  assert.equal((await get('/data/info.json')).headers['content-type'], 'text/json');
  assert.equal((await get('/staticwebapp.config.json')).body, '<h1>home</h1>', 'the config file is not served');
  assert.equal((await get('/docs/guide')).body, 'guide');

  const anonymous = await get('/admin/', { headers: { referer: `http://${site.host}/` } });
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.location, '/.auth/login/github?post_login_redirect_uri=.referrer');
  const blockedProvider = await get('/.auth/login/twitter');
  assert.equal(blockedProvider.status, 404);

  const cookie = await login(env, site.host, 'github', 'reader');
  const forbidden = await get('/admin/', { headers: { cookie } });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body, 'custom forbidden');
  assert.equal((await get('/members/', { headers: { cookie } })).body, 'members area');

  await env.armCall('POST', `${site.id}/createUserInvitation`, { properties: { domain: site.host, provider: 'github', userDetails: 'boss', roles: 'admin' } }, 200);
  const admin = await login(env, site.host, 'github', 'Boss');
  const allowed = await get('/admin/', { headers: { cookie: admin } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body, 'admin area');
  assert.equal((await get('/admin/', { headers: { cookie: (await login(env, site.host, 'aad', 'boss')) } })).status, 403, 'roles are per provider');
});

test('trailingSlash rules redirect with 301', async t => {
  const env = await startEnvironment(t);
  const always = await createSite(env, 'always');
  const never = await createSite(env, 'never');
  const content = { 'index.html': 'i', 'about/index.html': 'about', 'contact.html': 'contact' };
  await deploy(env, always.id, { ...content, 'staticwebapp.config.json': { trailingSlash: 'always' } });
  await deploy(env, never.id, { ...content, 'staticwebapp.config.json': { trailingSlash: 'never' } });
  const a = await send(env.swa, { host: always.host, path: '/about?q=1' });
  assert.equal(a.status, 301);
  assert.equal(a.headers.location, '/about/?q=1');
  assert.equal((await send(env.swa, { host: always.host, path: '/about/' })).body, 'about');
  assert.equal((await send(env.swa, { host: always.host, path: '/contact.html' })).body, 'contact');
  const n = await send(env.swa, { host: never.host, path: '/contact/' });
  assert.equal(n.status, 301);
  assert.equal(n.headers.location, '/contact');
  assert.equal((await send(env.swa, { host: never.host, path: '/contact' })).body, 'contact');
});

test('a role rule applies to the path as the file, API and auth steps read it', async t => {
  const calls = [];
  const backend = createServer((req, res) => { calls.push(req.url); res.writeHead(200); res.end('api'); });
  await new Promise(done => backend.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => backend.close(done)));
  const env = await startEnvironment(t, { staticWebAppsApiOrigin: `http://127.0.0.1:${backend.address().port}` });
  const site = await createSite(env, 'guarded');
  const street = 'ΟΔΟΣ', streetOne = 'ΟΔΟΣΑ';
  await deploy(env, site.id, { 'index.html': 'home', 'admin/index.html': 'secret', [`${streetOne}/index.html`]: 'secret', 'staticwebapp.config.json': { routes: [
    { route: '/admin/*', allowedRoles: ['admin'] }, { route: `/${street}*`, allowedRoles: ['admin'] },
    { route: '/api/admin/*', allowedRoles: ['admin'] }, { route: '/.auth/login/twitter', statusCode: 404 }] } });
  const get = (path, options = {}) => send(env.swa, { host: site.host, path, ...options });

  for (const path of ['/admin/index.html', '/%2Fadmin/index.html', '/%2F%2Fadmin/index.html', '/%2fAdmin/index.html', '/admin%2F%2Findex.html',
    `/${encodeURIComponent(streetOne)}/index.html`, `/${encodeURIComponent(streetOne.toLowerCase())}/index.html`,
    '/api//admin/x', '/api/%2Fadmin/x', '/api%2F%2Fadmin/x']) {
    const answer = await get(path);
    assert.equal(answer.status, 401, path);
    assert.ok(!answer.body.includes('secret'), path);
  }
  for (const path of ['/api/.%2Fadmin/x', '/api/pub/..%2Fadmin/x', '/%2E%2E%2Fadmin/index.html']) assert.equal((await get(path)).status, 400, path);
  assert.deepEqual(calls, []);
  for (const path of ['/.auth/login/twitter', '/.auth//login/twitter', '/.auth/login%2F%2Ftwitter']) assert.equal((await get(path)).status, 404, path);
  assert.equal((await get('/%2Findex.html')).body, 'home');
  assert.equal((await get('/api%2F%2Fpublic/x')).body, 'api');
  assert.deepEqual(calls, ['/api/public/x']);

  // The user key keeps the store's plain lower case, so an invited name ending in sigma is still found.
  await env.armCall('POST', `${site.id}/createUserInvitation`, { properties: { domain: site.host, provider: 'github', userDetails: 'ΝΙΚΟΣ', roles: 'admin' } }, 200);
  const cookie = await login(env, site.host, 'github', 'ΝΙΚΟΣ');
  assert.equal((await get('/admin/index.html', { headers: { cookie } })).body, 'secret');
  // A file is found under either sigma form of its name.
  for (const name of [streetOne, 'οδοσα', 'οδοςα']) assert.equal((await get(`/${encodeURIComponent(name)}/index.html`, { headers: { cookie } })).body, 'secret', name);
});

test('redirects keep the query and stay on the site', async t => {
  const env = await startEnvironment(t);
  const never = await createSite(env, 'never-out');
  const always = await createSite(env, 'always-out');
  await deploy(env, never.id, { 'index.html': 'i', 'staticwebapp.config.json': { trailingSlash: 'never' } });
  await deploy(env, always.id, { 'index.html': 'i', 'staticwebapp.config.json': { trailingSlash: 'always' } });
  const location = async (site, path) => {
    const answer = await send(env.swa, { host: site.host, path });
    assert.equal(answer.status, 301, path);
    assert.equal(new URL(answer.headers.location, `http://${site.host}`).host, site.host, path);
    return answer.headers.location;
  };
  assert.equal(await location(never, '/%2Fother.example/?q=1'), '/other.example?q=1');
  assert.equal(await location(never, '/%5Cother.example/'), '/%5Cother.example');
  assert.equal(await location(never, '/%09%2Fother.example/'), '/%09/other.example');
  assert.equal(await location(never, '/%CE%A9/'), '/%CE%A9');
  assert.equal(await location(never, '/a%3Fb/'), '/a%3Fb');
  assert.equal(await location(never, '/a%25b/'), '/a%25b');
  assert.equal(await location(never, '/a///'), '/a');
  assert.equal(await location(always, '/%5Cother.example%2Fa'), '/%5Cother.example/a/');

  for (const target of ['/\t/other.example/', '/\\other.example/', '//other.example/', 'https://other.example/']) {
    const out = await send(env.swa, { host: never.host, path: `/.auth/logout?post_logout_redirect_uri=${encodeURIComponent(target)}` });
    assert.equal(out.headers.location, '/', JSON.stringify(target));
  }
  const logout = (target, host = never.host) => send(env.swa, { host, path: `/.auth/logout?post_logout_redirect_uri=${encodeURIComponent(target)}` });
  assert.equal((await logout('/bye')).headers.location, '/bye');
  assert.equal((await logout(`https://${never.host.toUpperCase()}/bye`)).headers.location, `https://${never.host.toUpperCase()}/bye`);
});

test('auth endpoints expose the client principal and forward it to the API', async t => {
  const calls = [];
  const backend = createServer((req, res) => {
    calls.push({ url: req.url, method: req.method, headers: req.headers });
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json', 'x-backend': 'local' }); res.end(JSON.stringify({ echo: body })); });
  });
  await new Promise(done => backend.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => backend.close(done)));
  const env = await startEnvironment(t, { staticWebAppsApiOrigin: `http://127.0.0.1:${backend.address().port}` });
  const site = await createSite(env, 'auth');
  await deploy(env, site.id, files);
  const get = (path, options = {}) => send(env.swa, { host: site.host, path, ...options });

  const me = await get('/.auth/me');
  assert.equal(me.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(JSON.parse(me.body), { clientPrincipal: null });
  const form = await get('/.auth/login/github?post_login_redirect_uri=https://evil.example/');
  assert.equal(form.status, 200);
  assert.match(form.body, /<form method="post">/);
  assert.match(form.body, /name="post_login_redirect_uri" value="\/"/, 'cross-site redirects fall back to /');
  assert.equal((await get('/.auth/login/unknown')).status, 404);

  await env.armCall('POST', `${site.id}/createUserInvitation`, { properties: { domain: site.host, provider: 'aad', userDetails: 'ada@contoso.test', roles: 'admin,auditor' } }, 200);
  const cookie = await login(env, site.host, 'aad', 'ada@contoso.test');
  const principal = JSON.parse((await get('/.auth/me', { headers: { cookie } })).body).clientPrincipal;
  assert.equal(principal.identityProvider, 'aad');
  assert.equal(principal.userDetails, 'ada@contoso.test');
  assert.match(principal.userId, /^[0-9a-f]{32}$/);
  assert.deepEqual(principal.userRoles, ['anonymous', 'authenticated', 'admin', 'auditor']);

  const forged = Buffer.from(JSON.stringify({ userRoles: ['admin'] })).toString('base64');
  const anonymousApi = await get('/api/items?top=1', { headers: { 'x-ms-client-principal': forged } });
  assert.equal(anonymousApi.status, 201);
  assert.equal(anonymousApi.headers['x-backend'], 'local');
  assert.equal(anonymousApi.headers['x-frame-options'], 'DENY');
  assert.equal(calls.at(-1).url, '/api/items?top=1');
  assert.equal(calls.at(-1).headers['x-ms-client-principal'], undefined, 'caller-supplied principals are stripped');
  assert.equal(calls.at(-1).headers['x-forwarded-host'], site.host);

  const posted = await get('/api/items', { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: 'payload' });
  assert.deepEqual(JSON.parse(posted.body), { echo: 'payload' });
  const header = JSON.parse(Buffer.from(calls.at(-1).headers['x-ms-client-principal'], 'base64').toString('utf8'));
  assert.equal(header.userDetails, 'ada@contoso.test');
  assert.deepEqual(header.userRoles, ['anonymous', 'authenticated', 'admin', 'auditor']);

  assert.equal((await get('/submit', { method: 'POST', body: 'x' })).status, 201);
  assert.equal(calls.at(-1).url, '/api/submit', 'route rewrites reach the API');
  const before = calls.length;
  assert.equal((await get('/api/admin/stats')).status, 302, 'API routes honour allowedRoles');
  assert.equal(calls.length, before);
  assert.equal((await get('/api/admin/stats', { headers: { cookie } })).status, 201);

  const logout = await get('/.auth/logout?post_logout_redirect_uri=/bye', { headers: { cookie } });
  assert.equal(logout.status, 302);
  assert.equal(logout.headers.location, '/bye');
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
  assert.deepEqual(JSON.parse((await get('/.auth/me', { headers: { cookie } })).body), { clientPrincipal: null });
});

test('API requests forward to a linked Function App or return the SWA 404', async t => {
  const calls = [];
  const functionsHost = createServer((req, res) => { calls.push(req.headers); res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`functions:${req.url}`); });
  await new Promise(done => functionsHost.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => functionsHost.close(done)));
  const env = await startEnvironment(t, { functionsOrigin: () => `http://127.0.0.1:${functionsHost.address().port}` });
  const linked = await createSite(env, 'linked', 'Standard');
  const plain = await createSite(env, 'plain');
  await deploy(env, linked.id, { 'index.html': 'linked' });
  await deploy(env, plain.id, { 'index.html': 'plain', 'staticwebapp.config.json': { navigationFallback: { rewrite: '/index.html' } } });

  const missing = await send(env.swa, { host: plain.host, path: '/api/hello' });
  assert.equal(missing.status, 404);
  assert.match(missing.body, /404: Not found/);
  assert.equal(missing.headers['content-type'], 'text/html; charset=utf-8');

  await env.armCall('PUT', `${group}/providers/Microsoft.Web/serverfarms/plan`, { location: 'westus2', sku: { name: 'Y1', tier: 'Dynamic' }, properties: {} });
  const app = (await env.armCall('PUT', `${group}/providers/Microsoft.Web/sites/linked-api`, { location: 'westus2', kind: 'functionapp',
    properties: { serverFarmId: `${group}/providers/Microsoft.Web/serverfarms/plan` } })).body;
  await env.armCall('PUT', `${linked.id}/linkedBackends/backend`, { properties: { backendResourceId: app.id, region: 'westus2' } }, 200);
  const forwarded = await send(env.swa, { host: linked.host, path: '/api/hello%20world?name=x' });
  assert.equal(forwarded.status, 200);
  assert.equal(forwarded.body, 'functions:/api/hello%20world?name=x');
  assert.equal(calls.at(-1).host, app.properties.defaultHostName);
  assert.equal((await send(env.swa, { host: plain.host, path: '/api/hello' })).status, 404, 'only the linked site forwards');

  await env.armCall('DELETE', `${group}/providers/Microsoft.Web/sites/linked-api`, undefined, 200);
  assert.equal((await send(env.swa, { host: linked.host, path: '/api/hello' })).status, 502);
});
