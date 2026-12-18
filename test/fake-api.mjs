// Fake Render API v1 with a typical project, for tests. Shapes follow the public OpenAPI spec
// (api-docs.render.com/openapi/render-public-api-1.json): list endpoints return [{ cursor, <item> }].
// Pages hold at most 2 items, so the client's cursor handling is exercised.
import { createServer } from 'node:http';

const owner = { id: 'tea-acme01', name: 'Acme', email: 'ops@acme.test', type: 'team', twoFactorAuthEnabled: true };
const T = '2026-12-10T10:00:00Z';
const PROD = 'evm-prod01';
const PG_PASS = 'FAKE0pgpassword0for0tests';
const KV_PASS = 'FAKE0kvpassword0for0tests';
const pgInternal = `postgresql://shop_user:${PG_PASS}@dpg-shop01-a/shop`;
const pgExternal = `postgresql://shop_user:${PG_PASS}@dpg-shop01-a.frankfurt-postgres.render.com/shop`;

const projects = [{ id: 'prj-shop01', name: 'Shop', owner, environmentIds: [PROD], createdAt: '2025-03-01T00:00:00Z', updatedAt: T }];
const environments = [{ id: PROD, name: 'production', projectId: 'prj-shop01', databasesIds: ['dpg-shop01'], redisIds: ['red-cache01'], serviceIds: ['srv-web01', 'srv-search01', 'srv-worker01', 'crn-report01', 'srv-docs01'], envGroupIds: ['evg-common01'], protectedStatus: 'protected', networkIsolationEnabled: false }];

const svc = (o) => ({ autoDeploy: 'yes', autoDeployTrigger: 'commit', createdAt: T, updatedAt: T, dashboardUrl: `https://dashboard.render.com/web/${o.id}`, notifyOnFail: 'default', ownerId: owner.id, rootDir: '', suspended: 'not_suspended', suspenders: [], environmentId: PROD, ...o });
const native = (o) => ({ buildPlan: 'starter', env: 'node', runtime: 'node', numInstances: 1, openPorts: [], region: 'frankfurt', plan: 'starter', pullRequestPreviewsEnabled: 'no', previews: { generation: 'off' }, ...o });
const services = [
  svc({ id: 'srv-web01', name: 'web', slug: 'web-ab12', type: 'web_service', repo: 'https://github.com/acme/shop', branch: 'main', buildFilter: { paths: [], ignoredPaths: [] },
    serviceDetails: native({ plan: 'standard', numInstances: 2, healthCheckPath: '/healthz', url: 'https://web-ab12.onrender.com', openPorts: [{ port: 10000, protocol: 'TCP' }],
      envSpecificDetails: { buildCommand: 'npm ci && npm run build', startCommand: 'node dist/server.js', preDeployCommand: 'npx prisma migrate deploy' }, maxShutdownDelaySeconds: 30, renderSubdomainPolicy: 'enabled' }) }),
  svc({ id: 'srv-search01', name: 'search', slug: 'search-x1y2', type: 'private_service', repo: 'https://github.com/acme/search', branch: 'main',
    serviceDetails: native({ env: 'docker', runtime: 'docker', url: 'search-x1y2:10000', openPorts: [{ port: 10000, protocol: 'TCP' }], disk: { id: 'dsk-search01', name: 'search-data', sizeGB: 10, mountPath: '/var/lib/search' },
      envSpecificDetails: { dockerCommand: '', dockerContext: '.', dockerfilePath: './Dockerfile' } }) }),
  svc({ id: 'srv-worker01', name: 'worker', slug: 'worker-c3d4', type: 'background_worker', imagePath: 'ghcr.io/acme/worker:1.4.2', autoDeploy: 'no', autoDeployTrigger: 'off',
    serviceDetails: native({ env: 'image', runtime: 'image', autoscaling: { enabled: true, min: 1, max: 3, criteria: { cpu: { enabled: true, percentage: 70 }, memory: { enabled: false, percentage: 80 } } },
      envSpecificDetails: { dockerCommand: 'python -m worker', dockerContext: '', dockerfilePath: '' } }) }),
  svc({ id: 'crn-report01', name: 'nightly-report', slug: 'nightly-report-e5f6', type: 'cron_job', repo: 'https://github.com/acme/shop', branch: 'release', rootDir: 'jobs',
    serviceDetails: { env: 'node', runtime: 'node', plan: 'starter', region: 'frankfurt', schedule: '0 3 * * *', buildPlan: 'starter', lastSuccessfulRunAt: T,
      envSpecificDetails: { buildCommand: 'npm ci', startCommand: 'node report.js' } } }),
  svc({ id: 'srv-docs01', name: 'docs', slug: 'docs-g7h8', type: 'static_site', repo: 'https://github.com/acme/docs', branch: 'main',
    serviceDetails: { buildCommand: 'npm run build', publishPath: 'dist', url: 'https://docs-g7h8.onrender.com', buildPlan: 'starter', pullRequestPreviewsEnabled: 'no', previews: { generation: 'off' } } }),
  svc({ id: 'srv-legacy01', name: 'legacy-api', slug: 'legacy-api-z9', type: 'web_service', repo: 'https://github.com/acme/legacy', branch: 'master', environmentId: undefined,
    serviceDetails: native({ env: 'ruby', runtime: 'ruby', plan: 'free', region: 'oregon', healthCheckPath: '', url: 'https://legacy-api-z9.onrender.com', openPorts: [{ port: 10000, protocol: 'TCP' }],
      envSpecificDetails: { buildCommand: 'bundle install', startCommand: 'bundle exec puma' } }) }),
];
const postgres = [{ id: 'dpg-shop01', name: 'shop-db', owner, createdAt: T, updatedAt: T, databaseName: 'shop', databaseUser: 'shop_user', environmentId: PROD, highAvailabilityEnabled: false,
  plan: 'basic_1gb', diskSizeGB: 15, region: 'frankfurt', readReplicas: [], role: 'primary', status: 'available', version: '16', suspended: 'not_suspended', suspenders: [],
  dashboardUrl: 'https://dashboard.render.com/d/dpg-shop01', diskAutoscalingEnabled: false, connectionPool: 'disabled', ipAllowList: [] }];
const keyValues = [{ id: 'red-cache01', name: 'cache', owner, createdAt: T, updatedAt: T, status: 'available', region: 'frankfurt', plan: 'starter', environmentId: PROD,
  options: { maxmemoryPolicy: 'allkeys_lru', persistenceMode: 'off' }, ipAllowList: [], version: '8.1.4', dashboardUrl: 'https://dashboard.render.com/r/red-cache01' }];
const envGroups = [{ id: 'evg-common01', name: 'common', ownerId: owner.id, createdAt: T, updatedAt: T, environmentId: PROD,
  serviceLinks: [{ id: 'srv-web01', name: 'web', type: 'web' }, { id: 'srv-worker01', name: 'worker', type: 'worker' }],
  envVars: [{ key: 'LOG_LEVEL', value: 'info' }, { key: 'MAILER_API_KEY', value: 'FAKE0mailer0key0for0tests' }], secretFiles: [{ name: 'gcp.json', content: '{"private_key":"FAKE0secretfile0for0tests"}' }] }];

const envVars = {
  'srv-web01': { DATABASE_URL: pgInternal, REDIS_URL: 'redis://red-cache01:6379', SEARCH_URL: 'search-x1y2:10000', STRIPE_SECRET_KEY: 'FAKE0secret0value0for0tests', ADMIN: 'hunter2', NODE_ENV: 'production', PORT: '10000' },
  'srv-search01': { INDEX_DIR: '/var/lib/search', SEARCH_ADMIN_TOKEN: 'FAKE0search0token0for0tests' },
  'srv-worker01': { DATABASE_URL: pgInternal, SENTRY_DSN: 'https://FAKE0sentry0dsn0for0tests@o1.ingest.sentry.io/1', CONCURRENCY: '4' },
  'crn-report01': { DATABASE_URL: pgExternal, REPORT_TO: 'ops@acme.test' },
  'srv-docs01': { NODE_VERSION: '22' },
  'srv-legacy01': { SECRET_KEY_BASE: 'FAKE0rails0secret0for0tests', RAILS_ENV: 'production' },
};
const secretFiles = { 'srv-web01': [{ name: '.npmrc', content: '//npm.pkg.github.com/:_authToken=FAKE0npm0token0for0tests' }] };
const customDomains = {
  'srv-web01': [{ id: 'cdm-1', name: 'shop.example.com', domainType: 'apex', publicSuffix: 'example.com', redirectForName: '', verificationStatus: 'verified', createdAt: T },
    { id: 'cdm-2', name: 'www.shop.example.com', domainType: 'subdomain', publicSuffix: 'example.com', redirectForName: 'shop.example.com', verificationStatus: 'verified', createdAt: T }],
  'srv-docs01': [{ id: 'cdm-3', name: 'docs.example.com', domainType: 'subdomain', publicSuffix: 'example.com', redirectForName: '', verificationStatus: 'verified', createdAt: T }],
};
const routes = { 'srv-docs01': [{ id: 'rdr-1', type: 'rewrite', source: '/*', destination: '/index.html', priority: 0 }] };
const headers = { 'srv-docs01': [{ id: 'hdr-1', path: '/*', name: 'X-Frame-Options', value: 'DENY' }] };

const page = (items, key, q) => {
  const limit = Math.min(Number(q.get('limit') || 20), 2);
  const start = q.get('cursor') ? Number(q.get('cursor')) + 1 : 0;
  return items.slice(start, start + limit).map((x, i) => ({ cursor: String(start + i), [key]: x }));
};
const strip = ({ envVars: _e, secretFiles: _s, ...g }) => g;
const inList = (q, name, v) => !q.get(name) || q.get(name).split(',').includes(v);

export function start(port = 0) {
  return new Promise((res) => {
    const srv = createServer((req, rsp) => {
      const send = (code, body) => { rsp.writeHead(code, { 'content-type': 'application/json' }); rsp.end(JSON.stringify(body)); };
      if (req.method !== 'GET') return send(405, { message: 'read-only fake' });
      if (!/^Bearer \S+/.test(req.headers.authorization || '')) return send(401, { message: 'Unauthorized' });
      const u = new URL(req.url, 'http://x');
      const q = u.searchParams;
      const p = u.pathname.replace(/^\/v1/, '');
      let m;
      if (p === '/owners') return send(200, page([owner], 'owner', q));
      if (p === '/projects') return send(200, page(projects.filter((x) => inList(q, 'ownerId', x.owner.id)), 'project', q));
      if ((m = p.match(/^\/projects\/([^/]+)$/))) { const x = projects.find((y) => y.id === m[1]); return x ? send(200, x) : send(404, { message: 'not found' }); }
      if (p === '/environments') return send(200, page(environments.filter((x) => inList(q, 'projectId', x.projectId)), 'environment', q));
      if (p === '/services') return send(200, page(services.filter((x) => inList(q, 'ownerId', x.ownerId) && (!q.get('environmentId') || inList(q, 'environmentId', x.environmentId))), 'service', q));
      if (p === '/postgres') return send(200, page(postgres.filter((x) => inList(q, 'ownerId', x.owner.id)), 'postgres', q));
      if (p === '/key-value') return send(200, page(keyValues.filter((x) => inList(q, 'ownerId', x.owner.id)), 'keyValue', q));
      if (p === '/env-groups') return send(200, page(envGroups.map(strip), 'envGroup', q));
      if ((m = p.match(/^\/env-groups\/([^/]+)$/))) { const x = envGroups.find((y) => y.id === m[1]); return x ? send(200, x) : send(404, { message: 'not found' }); }
      if ((m = p.match(/^\/postgres\/([^/]+)\/connection-info$/))) return send(200, { password: PG_PASS, internalConnectionString: pgInternal, externalConnectionString: pgExternal, psqlCommand: `PGPASSWORD=${PG_PASS} psql -h dpg-shop01-a.frankfurt-postgres.render.com -U shop_user shop` });
      if ((m = p.match(/^\/key-value\/([^/]+)\/connection-info$/))) return send(200, { internalConnectionString: 'redis://red-cache01:6379', externalConnectionString: `rediss://red-cache01:${KV_PASS}@frankfurt-keyvalue.render.com:6379`, cliCommand: `redis-cli --user red-cache01 --pass ${KV_PASS} -h frankfurt-keyvalue.render.com -p 6379 --tls` });
      if ((m = p.match(/^\/services\/([^/]+)\/(env-vars|secret-files|custom-domains|deploys|routes|headers)$/))) {
        const id = m[1];
        if (!services.some((s) => s.id === id)) return send(404, { message: 'not found' });
        if (m[2] === 'env-vars') return send(200, page(Object.entries(envVars[id] || {}).map(([key, value]) => ({ key, value })), 'envVar', q));
        if (m[2] === 'secret-files') return send(200, page(secretFiles[id] || [], 'secretFile', q));
        if (m[2] === 'custom-domains') return send(200, page(customDomains[id] || [], 'customDomain', q));
        if (m[2] === 'routes') return send(200, page(routes[id] || [], 'route', q));
        if (m[2] === 'headers') return send(200, page(headers[id] || [], 'header', q));
        return send(200, [{ cursor: '0', deploy: { id: 'dep-1', status: 'live', trigger: 'new_commit', createdAt: T, finishedAt: T, commit: { id: 'abc123', message: 'release' } } }]);
      }
      send(404, { message: `no fake for ${p}` });
    }).listen(port, '127.0.0.1', () => res(srv));
  });
}

export const FAKE_SECRETS = ['FAKE0secret0value0for0tests', 'hunter2', PG_PASS, KV_PASS, 'FAKE0mailer0key0for0tests', 'FAKE0secretfile0for0tests', 'FAKE0npm0token0for0tests', 'FAKE0sentry0dsn0for0tests', 'FAKE0search0token0for0tests', 'FAKE0rails0secret0for0tests'];
