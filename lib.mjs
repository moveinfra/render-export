// Read a Render project through the public REST API (v1) and turn it into an inventory
// you can read, diff, or use as the starting point of a move to another host.
// Read-only: every call below is a GET. Nothing is created, changed or deleted on Render.

import { classify, dbImage, maskVars, plainSafe, ref, secret, tfName, HIDDEN } from 'paas-export-core';
import { createRequire } from 'node:module';
const VERSION = createRequire(import.meta.url)('./package.json').version;

export const API = (process.env.RENDER_API_URL || 'https://api.render.com/v1').replace(/\/+$/, '');

// Same variable the Render CLI and the Render Terraform provider read.
function apiKey() {
  const k = process.env.RENDER_API_KEY;
  if (!k) throw new Error('No Render API key. Set RENDER_API_KEY (Render dashboard > Account Settings > API Keys).');
  return k;
}

export async function get(path, query = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'render-export', authorization: `Bearer ${apiKey()}` } });
    if (res.status === 429 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 1000 * (Number(res.headers.get('retry-after')) || 2 ** attempt)));
      continue;
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(`Render API ${path}: ${body?.message || `HTTP ${res.status}`}`), { status: res.status });
    return body;
  }
}

// List endpoints return [{ cursor, <key>: {...} }]. Follow the cursor of the last item until a page is empty.
export async function list(path, key, query = {}) {
  const out = [];
  let cursor;
  for (let page = 0; page < 1000; page++) {
    const items = await get(path, { ...query, limit: 100, cursor });
    if (!Array.isArray(items) || !items.length) break;
    out.push(...items.map((i) => i[key]));
    const next = items[items.length - 1].cursor;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return out;
}

const UNGROUPED = 'ungrouped';

async function owners() {
  return list('/owners', 'owner');
}

async function ungroupedOwners() {
  const [svcs, pgs, kvs] = await Promise.all([
    list('/services', 'service', { includePreviews: false }),
    list('/postgres', 'postgres').catch(() => []),
    list('/key-value', 'keyValue').catch(() => []),
  ]);
  const ids = new Set();
  for (const s of svcs) if (!s.environmentId) ids.add(s.ownerId);
  for (const d of [...pgs, ...kvs]) if (!d.environmentId) ids.add(d.owner?.id);
  return ids;
}

export async function listProjects() {
  const [projects, ws, loose] = await Promise.all([list('/projects', 'project'), owners(), ungroupedOwners()]);
  const out = projects.map((p) => ({ id: p.id, name: p.name, workspace: p.owner?.name || null }));
  const looseWs = ws.filter((w) => loose.has(w.id));
  // Services outside any project: one pseudo-project per workspace (plain "ungrouped" when there is only one).
  for (const w of looseWs) out.push({ id: looseWs.length > 1 ? `${UNGROUPED}:${w.id}` : UNGROUPED, name: `${UNGROUPED} (services outside projects)`, workspace: w.name });
  return out;
}

// Platform-injected variables (render.com/docs/environment-variables). The API does not list them, skip in case.
const SKIP = /^(RENDER|IS_PULL_REQUEST|RENDER_(SERVICE_ID|SERVICE_NAME|SERVICE_TYPE|EXTERNAL_HOSTNAME|EXTERNAL_URL|GIT_BRANCH|GIT_COMMIT|GIT_REPO_SLUG|INSTANCE_ID|DISCOVERY_SERVICE|CPU_COUNT|WEB_CONCURRENCY))$/;

const KIND_BY_TYPE = { web_service: 'web', private_service: 'private', background_worker: 'worker', cron_job: 'cron', static_site: 'static' };

// Split "ghcr.io/acme/worker:1.4" into url and tag (a port in the registry host is not a tag).
function splitImage(path) {
  if (!path) return { url: null, tag: null };
  const at = path.indexOf('@');
  if (at > 0) return { url: path.slice(0, at), tag: null, digest: path.slice(at + 1) };
  const i = path.lastIndexOf(':');
  return i > path.lastIndexOf('/') ? { url: path.slice(0, i), tag: path.slice(i + 1) } : { url: path, tag: null };
}

const host = (u) => { try { return new URL(u).hostname; } catch { return u; } };

async function resolveProject(id) {
  if (!id) throw new Error('projectId is required (list them with the projects command)');
  if (id === UNGROUPED || id.startsWith(`${UNGROUPED}:`)) return null;
  if (/^prj-/.test(id)) {
    try { return await get(`/projects/${encodeURIComponent(id)}`); } catch (e) { if (e.status !== 404) throw e; }
  }
  const all = await list('/projects', 'project');
  const p = all.find((x) => x.id === id) || all.find((x) => x.name === id) || all.find((x) => x.name.toLowerCase() === String(id).toLowerCase());
  if (!p) throw new Error(`No Render project "${id}" visible to this API key (list them with the projects command)`);
  return p;
}

export async function inventory(projectId, { environment, showValues = false } = {}) {
  const project = await resolveProject(projectId);
  const notes = [];
  let envs;
  let ownerId;
  let workspace;
  const [allServices, allPg, allKv, allGroups, ws] = await Promise.all([
    list('/services', 'service', { includePreviews: false, ...(project ? { ownerId: project.owner.id } : {}) }),
    list('/postgres', 'postgres', project ? { ownerId: project.owner.id } : {}),
    list('/key-value', 'keyValue', project ? { ownerId: project.owner.id } : {}).catch(() => { notes.push('Key Value instances could not be listed.'); return []; }),
    list('/env-groups', 'envGroup', project ? { ownerId: project.owner.id } : {}),
    owners(),
  ]);
  if (project) {
    ownerId = project.owner.id;
    workspace = project.owner.name;
    envs = await list('/environments', 'environment', { projectId: project.id });
    if (environment) {
      envs = envs.filter((e) => e.name === environment || e.id === environment);
      if (!envs.length) throw new Error(`No environment "${environment}" in ${project.name}`);
    }
  } else {
    const wanted = projectId.includes(':') ? projectId.split(':')[1] : null;
    const inScope = (o) => !wanted || o === wanted;
    ownerId = wanted || ([...new Set(allServices.filter((s) => !s.environmentId).map((s) => s.ownerId))].length === 1 ? allServices.find((s) => !s.environmentId)?.ownerId : null);
    workspace = ws.filter((w) => inScope(w.id)).map((w) => w.name).join(', ') || null;
    envs = [{ id: null, name: 'default', protectedStatus: 'unprotected', networkIsolationEnabled: false, _filter: inScope }];
  }
  const inEnv = (env, envId, owner) => (env.id ? envId === env.id : !envId && env._filter(owner));

  const result = {
    exportedAt: new Date().toISOString(),
    project: project
      ? { id: project.id, name: project.name, description: null, workspace, ownerId, createdAt: project.createdAt, updatedAt: project.updatedAt }
      : { id: projectId, name: UNGROUPED, description: 'Render services, databases and Key Value instances that are not in any project.', workspace, ownerId, createdAt: null, updatedAt: null },
    valuesShown: showValues,
    notes,
    environments: [],
  };
  notes.push('The Render API reports disk sizes, not how much is used; check usage in the dashboard before planning the copy.');

  for (const env of envs) {
    const svcs = allServices.filter((s) => inEnv(env, s.environmentId, s.ownerId));
    const pgs = allPg.filter((d) => inEnv(env, d.environmentId, d.owner?.id) && d.role !== 'replica');
    const kvs = allKv.filter((d) => inEnv(env, d.environmentId, d.owner?.id));
    const svcIds = new Set(svcs.map((s) => s.id));
    const groupsMeta = allGroups.filter((g) => (env.id && g.environmentId === env.id) || g.serviceLinks.some((l) => svcIds.has(l.id)));

    // Connection info, read only to recognise variables that point at a database (Render's fromDatabase).
    const pgConn = Object.fromEntries(await Promise.all(pgs.map(async (d) => [d.id, await get(`/postgres/${d.id}/connection-info`).catch(() => null)])));
    const kvConn = Object.fromEntries(await Promise.all(kvs.map(async (d) => [d.id, await get(`/key-value/${d.id}/connection-info`).catch(() => null)])));
    const links = []; // [{ match(value) -> canonical | null, link }]
    for (const d of pgs) {
      const c = pgConn[d.id];
      if (!c) { notes.push(`${d.name}: connection info not readable, so variables that point at it are not recognised.`); continue; }
      // Internal and external addresses both become ${{db.DATABASE_URL}}: on the new host there is one address.
      const pairs = [[c.internalConnectionString, 'DATABASE_URL', 'internal_connection_string'], [c.externalConnectionString, 'DATABASE_URL', 'external_connection_string'],
        [c.internalConnectionPoolString, 'DATABASE_URL', null, 'a connection pooler URL'], [c.externalConnectionPoolString, 'DATABASE_URL', null, 'a connection pooler URL'], [c.password, 'POSTGRES_PASSWORD', 'password']];
      for (const [val, key, attr, what] of pairs) if (val && val.length >= 8) links.push({ val, canon: `\${{${d.name}.${key}}}`, link: attr ? { type: 'postgres', name: d.name, attr } : null, what: what || (attr === 'external_connection_string' ? 'the external address' : null), db: d.name });
    }
    for (const d of kvs) {
      const c = kvConn[d.id];
      if (!c) { notes.push(`${d.name}: connection info not readable, so variables that point at it are not recognised.`); continue; }
      if (c.internalConnectionString) links.push({ val: c.internalConnectionString, canon: `\${{${d.name}.REDIS_URL}}`, link: { type: 'keyvalue', name: d.name, attr: 'internal_connection_string' } });
      if (c.externalConnectionString) links.push({ val: c.externalConnectionString, canon: `\${{${d.name}.REDIS_URL}}`, link: { type: 'keyvalue', name: d.name, attr: 'external_connection_string' }, what: 'the external address', db: d.name });
    }
    // Render's fromService host / hostport: the service's internal hostname is its slug.
    const hostOf = svcs.filter((s) => ['web_service', 'private_service'].includes(s.type)).map((s) => ({ slug: s.slug, name: s.name, type: s.type }));
    const linkValue = (v) => {
      const l = links.find((x) => x.val === v);
      if (l) return l;
      for (const h of hostOf) {
        if (v === h.slug) return { canon: `\${{${h.name}.PRIVATE_HOST}}`, link: { type: h.type, name: h.name, attr: 'slug', suffix: '' } };
        const m = v.match(/^([a-z0-9-]+):(\d{1,5})$/);
        if (m && m[1] === h.slug) return { canon: `\${{${h.name}.PRIVATE_HOST}}:${m[2]}`, link: { type: h.type, name: h.name, attr: 'slug', suffix: `:${m[2]}` } };
      }
      return null;
    };

    // Env groups: their variables become shared variables, linked services get ${{shared.KEY}}.
    const groups = [];
    const shared = {};
    for (const gm of groupsMeta) {
      const g = await get(`/env-groups/${gm.id}`).catch(() => null);
      if (!g) { notes.push(`Env group ${gm.name}: could not be read.`); continue; }
      const raw = Object.fromEntries((g.envVars || []).map((v) => [v.key, v.value]));
      const vars = maskVars(raw, showValues, { skip: SKIP });
      for (const [k, v] of Object.entries(vars)) {
        if (k in shared && shared[k] !== v) notes.push(`Variable ${k} is set in more than one env group with different values; shared variables show the first.`);
        if (!(k in shared)) shared[k] = v;
      }
      groups.push({ id: g.id, name: g.name, environmentId: g.environmentId || null, variables: vars, secretFiles: (g.secretFiles || []).map((f) => f.name), serviceIds: g.serviceLinks.map((l) => l.id), outsideServices: g.serviceLinks.filter((l) => !svcIds.has(l.id)).map((l) => l.name) });
    }

    const services = [];
    for (const s of svcs) {
      const d = s.serviceDetails || {};
      const esd = d.envSpecificDetails || {};
      const runtime = d.runtime || d.env || (s.type === 'static_site' ? 'static' : null);
      const [rawVars, files, domains, deploys, routes, headers] = await Promise.all([
        list(`/services/${s.id}/env-vars`, 'envVar').catch(() => null),
        s.type === 'static_site' ? [] : list(`/services/${s.id}/secret-files`, 'secretFile').catch(() => null),
        ['web_service', 'static_site'].includes(s.type) ? list(`/services/${s.id}/custom-domains`, 'customDomain').catch(() => []) : [],
        get(`/services/${s.id}/deploys`, { limit: 1 }).catch(() => []),
        s.type === 'static_site' ? list(`/services/${s.id}/routes`, 'route').catch(() => []) : [],
        s.type === 'static_site' ? list(`/services/${s.id}/headers`, 'header').catch(() => []) : [],
      ]);
      const sNotes = [];
      if (!rawVars) sNotes.push('Environment variables could not be read.');
      const vars = {};
      const envLinks = {};
      for (const { key, value } of rawVars || []) {
        const l = typeof value === 'string' ? linkValue(value) : null;
        if (l) {
          vars[key] = l.canon;
          if (l.link) envLinks[key] = l.link;
          if (l.what) sNotes.push(`${key} uses ${l.what} of ${l.db}${l.link ? '' : '; the Terraform keeps it as a secret'}.`);
        }
        else vars[key] = value;
      }
      const masked = maskVars(vars, showValues, { skip: SKIP });
      const myGroups = groups.filter((g) => g.serviceIds.includes(s.id));
      const groupKeys = [];
      for (const g of myGroups) for (const k of Object.keys(g.variables)) if (!(k in masked)) { masked[k] = `\${{shared.${k}}}`; groupKeys.push(k); }
      if (myGroups.length) sNotes.push(`Env groups: ${myGroups.map((g) => g.name).join(', ')} (their variables appear as \${{shared.KEY}}).`);
      if (files === null) sNotes.push('Secret files could not be read.');
      else if (files.length) sNotes.push(`Secret files (contents not exported): ${files.map((f) => f.name).join(', ')}.`);
      const dep = Array.isArray(deploys) ? deploys[0]?.deploy : null;
      const img = splitImage(s.imagePath);
      const c = s.type === 'cron_job' ? { kind: 'cron' } : s.type === 'static_site' ? { kind: 'static-site' } : classify({ image: runtime === 'image' ? s.imagePath : null, repo: s.repo });
      if (c.image) c.kind = 'app-from-image'; // an app image that happens to match a database name is still the user's app
      const startCommand = (runtime === 'docker' || runtime === 'image' ? esd.dockerCommand : esd.startCommand) || null;
      if (d.autoscaling?.enabled) sNotes.push(`Autoscaling ${d.autoscaling.min}-${d.autoscaling.max} instances (CPU ${d.autoscaling.criteria?.cpu?.enabled ? d.autoscaling.criteria.cpu.percentage + '%' : 'off'}, memory ${d.autoscaling.criteria?.memory?.enabled ? d.autoscaling.criteria.memory.percentage + '%' : 'off'}).`);
      if (s.type === 'private_service') sNotes.push(`Private service: reachable only inside Render at ${s.slug}${d.openPorts?.length ? ':' + d.openPorts.map((p) => p.port).join(', ') : ''}.`);
      if (s.type === 'background_worker') sNotes.push('Background worker: no inbound traffic.');
      if (s.suspended === 'suspended') sNotes.push(`Suspended (${(s.suspenders || []).join(', ') || 'unknown reason'}).`);
      if (d.maintenanceMode?.enabled) sNotes.push('Maintenance mode is on.');
      if (s.type === 'static_site') sNotes.push(`Publishes \`${d.publishPath || 'public'}\`${routes.length ? `; ${routes.length} redirect/rewrite rules` : ''}${headers.length ? `; ${headers.length} response headers` : ''}.`);
      if (d.plan === 'free' && s.type === 'web_service') sNotes.push('Free plan: spins down after 15 minutes without traffic.');
      if (s.buildSourceId) sNotes.push(`Builds from a Render build source (${s.buildSourceId}).`);
      const openPort = d.openPorts?.find((p) => p.protocol === 'TCP')?.port ?? null;
      services.push({
        id: s.id,
        name: s.name,
        kind: c.kind,
        managed: false,
        plan: d.plan || null,
        suggestedImage: null,
        source: { repo: s.repo || null, branch: s.branch || null, image: s.imagePath || null, rootDirectory: s.rootDir || null, dockerfilePath: runtime === 'docker' ? esd.dockerfilePath || null : null, configFile: null },
        build: { builder: runtime, buildCommand: (s.type === 'static_site' ? d.buildCommand : esd.buildCommand) || null },
        run: {
          startCommand, preDeployCommand: esd.preDeployCommand || null, cronSchedule: d.schedule || null,
          replicas: d.autoscaling?.enabled ? d.autoscaling.min : d.numInstances ?? 1, region: d.region || null,
          sleepWhenIdle: d.plan === 'free' && s.type === 'web_service', healthcheckPath: d.healthCheckPath || null, restart: null, restartMaxRetries: null,
        },
        status: s.suspended === 'suspended' ? 'SUSPENDED' : (dep?.status || 'NEVER_DEPLOYED').toUpperCase(),
        lastDeployAt: dep?.finishedAt || dep?.createdAt || null,
        domains: {
          platform: d.url && s.type !== 'private_service' ? [{ domain: host(d.url), port: s.type === 'web_service' ? openPort : null }] : [],
          custom: domains.map((x) => ({ domain: x.name, port: s.type === 'web_service' ? openPort : null, ...(x.redirectForName ? { redirectFor: x.redirectForName } : {}), verified: x.verificationStatus === 'verified' })),
          tcp: [],
        },
        volumes: d.disk ? [{ name: d.disk.name, mountPath: d.disk.mountPath, sizeMB: d.disk.sizeGB * 1024, usedMB: null }] : [],
        variables: masked,
        notes: sNotes,
        fromTemplate: false,
        // Render settings the inventory format has no field for; used by the Terraform writer.
        render: {
          type: s.type, runtime, slug: s.slug, autoDeploy: s.autoDeploy, autoDeployTrigger: s.autoDeployTrigger || null, buildFilter: s.buildFilter || null,
          registryCredentialId: s.registryCredential?.id || null, image: img, dockerContext: esd.dockerContext || null,
          autoscaling: d.autoscaling || null, previews: d.previews?.generation || null, maxShutdownDelaySeconds: d.maxShutdownDelaySeconds ?? null,
          publishPath: d.publishPath || null, routes: routes.sort((a, b) => a.priority - b.priority).map((r) => ({ type: r.type, source: r.source, destination: r.destination })),
          headers: headers.map((h) => ({ path: h.path, name: h.name, value: h.value })), secretFiles: (files || []).map((f) => f.name),
          envLinks, groupKeys, envGroupIds: myGroups.map((g) => g.id), ipAllowList: d.ipAllowList || null,
        },
      });
    }

    for (const d of pgs) {
      const c = pgConn[d.id];
      const vars = maskVars({
        POSTGRES_USER: d.databaseUser, POSTGRES_PASSWORD: c?.password ?? HIDDEN, POSTGRES_DB: d.databaseName,
        DATABASE_URL: 'postgresql://${{POSTGRES_USER}}:${{POSTGRES_PASSWORD}}@${{PRIVATE_HOST}}:5432/${{POSTGRES_DB}}',
      }, showValues);
      const pNotes = [];
      if (d.readReplicas?.length) pNotes.push(`Read replicas: ${d.readReplicas.map((r) => r.name).join(', ')}.`);
      if (d.highAvailabilityEnabled) pNotes.push('High availability (standby) is on.');
      if (d.expiresAt) pNotes.push(`Free database, expires ${d.expiresAt.slice(0, 10)}.`);
      if (d.diskAutoscalingEnabled) pNotes.push('Disk autoscaling is on.');
      if (c?.externalConnectionString) pNotes.push(`External address: ${host(c.externalConnectionString.replace(/^postgres(ql)?:/, 'http:'))}.`);
      services.push({
        id: d.id, name: d.name, kind: 'postgres', managed: true, plan: d.plan, suggestedImage: dbImage('postgres', d.version),
        source: { repo: null, branch: null, image: null, rootDirectory: null, dockerfilePath: null, configFile: null },
        build: { builder: 'render-postgres', buildCommand: null },
        run: { startCommand: null, preDeployCommand: null, cronSchedule: null, replicas: 1, region: d.region, sleepWhenIdle: false, healthcheckPath: null, restart: null, restartMaxRetries: null },
        status: d.suspended === 'suspended' ? 'SUSPENDED' : String(d.status || 'unknown').toUpperCase(), lastDeployAt: null,
        domains: { platform: [], custom: [], tcp: [] },
        volumes: d.diskSizeGB ? [{ name: `${d.name}-data`, mountPath: '/var/lib/postgresql/data', sizeMB: d.diskSizeGB * 1024, usedMB: null }] : [],
        variables: vars, notes: pNotes, fromTemplate: false,
        render: { type: 'postgres', version: d.version, databaseName: d.databaseName, databaseUser: d.databaseUser, diskSizeGB: d.diskSizeGB ?? null, highAvailability: !!d.highAvailabilityEnabled, readReplicas: (d.readReplicas || []).map((r) => r.name), ipAllowList: d.ipAllowList || null },
      });
    }
    for (const d of kvs) {
      const c = kvConn[d.id];
      const vars = maskVars({ REDIS_URL: 'redis://${{PRIVATE_HOST}}:6379' }, showValues);
      const ver = String(d.version || '').match(/^\d+(\.\d+)?/)?.[0];
      services.push({
        id: d.id, name: d.name, kind: 'redis', managed: true, plan: d.plan, suggestedImage: ver && Number(ver) >= 8 ? `valkey/valkey:${ver}` : dbImage('redis', d.version),
        source: { repo: null, branch: null, image: null, rootDirectory: null, dockerfilePath: null, configFile: null },
        build: { builder: 'render-key-value', buildCommand: null },
        run: { startCommand: null, preDeployCommand: null, cronSchedule: null, replicas: 1, region: d.region, sleepWhenIdle: false, healthcheckPath: null, restart: null, restartMaxRetries: null },
        status: String(d.status || 'unknown').toUpperCase(), lastDeployAt: null,
        domains: { platform: [], custom: [], tcp: [] },
        volumes: [],
        variables: vars,
        notes: [`Key Value ${d.version || ''}, maxmemory policy ${d.options?.maxmemoryPolicy || 'default'}, persistence ${d.options?.persistenceMode || 'default'}.`, ...(c?.externalConnectionString ? [`External address: ${host(c.externalConnectionString.replace(/^rediss?:/, 'http:'))}.`] : [])],
        fromTemplate: false,
        render: { type: 'keyvalue', version: d.version, maxmemoryPolicy: d.options?.maxmemoryPolicy || null, persistenceMode: d.options?.persistenceMode || null, ipAllowList: d.ipAllowList || null },
      });
    }

    for (const g of groups) if (g.outsideServices.length) notes.push(`Env group ${g.name} is also linked to services outside this export: ${g.outsideServices.join(', ')}.`);
    result.environments.push({
      id: env.id, name: env.name, sharedVariables: shared, buckets: [], services,
      render: { protectedStatus: env.protectedStatus || 'unprotected', networkIsolated: !!env.networkIsolationEnabled, ipAllowList: env.ipAllowList || null,
        envGroups: groups.map(({ outsideServices, ...g }) => g) },
    });
  }
  return result;
}

// ---------------------------------------------------------------- Terraform
// render-oss/render provider. Nested settings are attributes (runtime_source = { ... }), not blocks.
const TF_TYPE = { web_service: 'render_web_service', private_service: 'render_private_service', background_worker: 'render_background_worker', cron_job: 'render_cron_job', static_site: 'render_static_site', postgres: 'render_postgres', keyvalue: 'render_keyvalue' };
const LINK_TYPE = { postgres: 'postgres', keyvalue: 'keyvalue', web_service: 'web_service', private_service: 'private_service' };

export function terraform(inv) {
  const R = [];
  const notes = [];
  const p = inv.project;
  const isProject = !String(p.id).startsWith(UNGROUPED);
  const multi = inv.environments.length > 1;
  const used = new Set();
  const nameFor = (type, n) => { let x = tfName(n); while (used.has(`${type}.${x}`)) x += '_2'; used.add(`${type}.${x}`); return x; };
  const projectName = isProject ? nameFor('render_project', p.name) : null;

  if (isProject) {
    const environments = {};
    for (const e of inv.environments) {
      environments[e.name] = {
        name: e.name, protected_status: e.render?.protectedStatus || 'unprotected', network_isolated: e.render?.networkIsolated ?? undefined,
        ip_allow_list: e.render?.ipAllowList?.length ? e.render.ipAllowList.map((x) => ({ cidr_block: x.cidrBlock, description: x.description })) : undefined,
      };
    }
    R.push({ type: 'render_project', name: projectName, importId: p.id, comment: `Workspace: ${p.workspace || 'n/a'}. Environment keys must match the environment names for the import to line up.`, body: { name: p.name, environments } });
  } else {
    notes.push('These resources are not in a Render project, so no render_project is written and they have no environment_id.');
  }

  // Resource names per environment are fixed first, so references between resources can be written.
  const addr = new Map(); // `${envName}/${serviceName}` -> address
  for (const e of inv.environments) {
    for (const s of e.services) {
      const type = TF_TYPE[s.render?.type];
      if (!type) continue;
      addr.set(`${e.name}/${s.name}`, `${type}.${nameFor(type, multi ? `${e.name}_${s.name}` : s.name)}`);
    }
  }

  for (const e of inv.environments) {
    const prefix = multi ? `${e.name}_` : '';
    const envId = isProject ? ref(`render_project.${projectName}.environments[${JSON.stringify(e.name)}].id`) : undefined;
    const val = (secretName, k, v) => {
      if (v === HIDDEN) return secret(tfName(secretName), '');
      if (inv.valuesShown && !String(v).includes('${{') && !plainSafe(k, v)) return secret(tfName(secretName), v);
      return v;
    };
    const varValue = (s, k, v) => {
      const l = s.render.envLinks?.[k];
      const target = l && addr.get(`${e.name}/${l.name}`);
      if (target) {
        if (l.attr === 'slug') return { value: ref(l.suffix ? `"\${${target}.slug}${l.suffix}"` : `${target}.slug`) };
        return { value: ref(`${target}.connection_info.${l.attr}`) };
      }
      if (String(v).includes('${{')) notes.push(`${s.name}: ${k} = ${v} could not be expressed as a reference; it is written as literal text.`);
      return { value: val(`${prefix}${s.name}_${k}`, k, v) };
    };
    for (const s of e.services) {
      const r = s.render;
      const type = TF_TYPE[r?.type];
      if (!type) continue;
      const address = addr.get(`${e.name}/${s.name}`);
      const name = address.split('.')[1];
      if (r.type === 'postgres') {
        if (r.readReplicas.length) notes.push(`${s.name}: read replicas are written as read_replicas names only; their parameter overrides are not read.`);
        R.push({ type, name, importId: s.id, comment: `Managed PostgreSQL ${r.version}`, body: {
          name: s.name, plan: s.plan, region: s.run.region, version: String(r.version), database_name: r.databaseName || undefined, database_user: r.databaseUser || undefined,
          disk_size_gb: r.diskSizeGB ?? undefined, high_availability_enabled: r.highAvailability, environment_id: envId,
          ip_allow_list: r.ipAllowList?.length ? r.ipAllowList.map((x) => ({ cidr_block: x.cidrBlock, description: x.description })) : undefined,
          read_replicas: r.readReplicas.length ? r.readReplicas.map((n) => ({ name: n })) : undefined,
        } });
        continue;
      }
      if (r.type === 'keyvalue') {
        if (!r.maxmemoryPolicy) notes.push(`${s.name}: maxmemory policy not reported by the API; set to "allkeys_lru", check it.`);
        R.push({ type, name, importId: s.id, comment: `Key Value ${r.version || ''}`.trim(), body: {
          name: s.name, plan: s.plan || undefined, region: s.run.region, max_memory_policy: (r.maxmemoryPolicy || 'allkeys_lru').replace(/-/g, '_'), persistence_mode: r.persistenceMode || undefined, environment_id: envId,
          ip_allow_list: r.ipAllowList?.length ? r.ipAllowList.map((x) => ({ cidr_block: x.cidrBlock, description: x.description })) : undefined,
        } });
        continue;
      }
      const envVars = {};
      for (const [k, v] of Object.entries(s.variables)) {
        if (r.groupKeys?.includes(k)) continue; // comes from an env group, linked below
        envVars[k] = varValue(s, k, v);
      }
      const secretFiles = Object.fromEntries((r.secretFiles || []).map((f) => [f, { content: secret(tfName(`${prefix}${s.name}_file_${f}`), '') }]));
      if (r.secretFiles?.length) notes.push(`${s.name}: secret file contents are not exported; fill them in terraform.tfvars (${r.secretFiles.join(', ')}).`);
      const deployTrigger = r.autoDeployTrigger ? { auto_deploy_trigger: r.autoDeployTrigger } : { auto_deploy: r.autoDeploy === 'yes' };
      const buildFilter = r.buildFilter && (r.buildFilter.paths?.length || r.buildFilter.ignoredPaths?.length) ? { paths: r.buildFilter.paths || [], ignored_paths: r.buildFilter.ignoredPaths || [] } : undefined;
      const customDomains = s.domains.custom.filter((d) => !d.redirectFor).map((d) => ({ name: d.domain }));
      if (s.source.repo && !s.source.branch) notes.push(`${s.name}: deploy branch not reported, set to "main"; check it.`);
      const branch = s.source.branch || 'main';

      if (r.type === 'static_site') {
        R.push({ type, name, importId: s.id, comment: 'Static site. DNS for custom domains stays wherever it is hosted today.', body: {
          name: s.name, repo_url: s.source.repo || '', branch, build_command: s.build.buildCommand || '', publish_path: r.publishPath || undefined,
          root_directory: s.source.rootDirectory || undefined, ...deployTrigger, build_filter: buildFilter, environment_id: envId,
          previews: r.previews ? { generation: r.previews } : undefined,
          custom_domains: customDomains.length ? customDomains : undefined,
          env_vars: Object.keys(envVars).length ? envVars : undefined,
          routes: r.routes.length ? r.routes : undefined,
          headers: r.headers.length ? r.headers : undefined,
          ip_allow_list: r.ipAllowList?.length ? r.ipAllowList.map((x) => ({ cidr_block: x.cidrBlock, description: x.description })) : undefined,
        } });
        continue;
      }

      let runtimeSource;
      if (r.runtime === 'image') {
        runtimeSource = { image: { image_url: r.image.url || '', tag: r.image.tag || undefined, digest: r.image.digest || undefined, registry_credential_id: r.registryCredentialId || undefined } };
        if (r.registryCredentialId) notes.push(`${s.name}: pulls with registry credential ${r.registryCredentialId}; the credential itself (render_registry_credential) is not exported.`);
      } else if (r.runtime === 'docker') {
        runtimeSource = { docker: { repo_url: s.source.repo || '', branch, dockerfile_path: s.source.dockerfilePath || undefined, context: r.dockerContext || undefined, ...deployTrigger, build_filter: buildFilter, registry_credential_id: r.registryCredentialId || undefined } };
      } else {
        if (!s.build.buildCommand) notes.push(`${s.name}: no build command reported; the provider requires one, written as "".`);
        runtimeSource = { native_runtime: { repo_url: s.source.repo || '', branch, build_command: s.build.buildCommand || '', runtime: r.runtime, ...deployTrigger, build_filter: buildFilter } };
      }
      const body = {
        name: s.name, plan: s.plan, region: s.run.region, environment_id: envId,
        start_command: s.run.startCommand || undefined,
        pre_deploy_command: r.type !== 'cron_job' ? s.run.preDeployCommand || undefined : undefined,
        root_directory: s.source.rootDirectory || undefined,
        runtime_source: runtimeSource,
      };
      if (r.type === 'cron_job') body.schedule = s.run.cronSchedule;
      else {
        if (r.autoscaling?.enabled) {
          body.autoscaling = { enabled: true, min: r.autoscaling.min, max: r.autoscaling.max, criteria: {
            cpu: { enabled: !!r.autoscaling.criteria?.cpu?.enabled, percentage: r.autoscaling.criteria?.cpu?.percentage ?? 70 },
            memory: { enabled: !!r.autoscaling.criteria?.memory?.enabled, percentage: r.autoscaling.criteria?.memory?.percentage ?? 70 },
          } };
        } else body.num_instances = s.run.replicas;
        if (r.maxShutdownDelaySeconds != null) body.max_shutdown_delay_seconds = r.maxShutdownDelaySeconds;
        if (r.previews) body.previews = { generation: r.previews };
        const v = s.volumes[0];
        if (v) body.disk = { name: v.name, mount_path: v.mountPath, size_gb: Math.round(v.sizeMB / 1024) };
      }
      if (r.type === 'web_service') {
        body.health_check_path = s.run.healthcheckPath || undefined;
        if (customDomains.length) body.custom_domains = customDomains;
        if (r.ipAllowList?.length) body.ip_allow_list = r.ipAllowList.map((x) => ({ cidr_block: x.cidrBlock, description: x.description }));
      }
      if (Object.keys(envVars).length) body.env_vars = envVars;
      if (Object.keys(secretFiles).length) body.secret_files = secretFiles;
      R.push({ type, name, importId: s.id, comment: `${s.kind}${s.run.cronSchedule ? `, cron ${s.run.cronSchedule}` : ''}${customDomains.length ? '. DNS for custom domains stays wherever it is hosted today.' : ''}`, body });
    }

    for (const g of e.render?.envGroups || []) {
      if (R.some((x) => x.type === 'render_env_group' && x.importId === g.id)) continue; // workspace-level group seen in an earlier environment
      const gname = nameFor('render_env_group', g.name);
      const envVars = Object.fromEntries(Object.entries(g.variables).map(([k, v]) => [k, { value: val(`group_${g.name}_${k}`, k, v) }]));
      const files = Object.fromEntries(g.secretFiles.map((f) => [f, { content: secret(tfName(`group_${g.name}_file_${f}`), '') }]));
      if (g.secretFiles.length) notes.push(`Env group ${g.name}: secret file contents are not exported; fill them in terraform.tfvars (${g.secretFiles.join(', ')}).`);
      R.push({ type: 'render_env_group', name: gname, importId: g.id, body: {
        name: g.name, environment_id: g.environmentId && g.environmentId === e.id ? envId : undefined,
        env_vars: Object.keys(envVars).length ? envVars : undefined, secret_files: Object.keys(files).length ? files : undefined,
      } });
      const targets = [];
      for (const ev of inv.environments) for (const s of ev.services) if (g.serviceIds.includes(s.id) && addr.get(`${ev.name}/${s.name}`)) targets.push(ref(`${addr.get(`${ev.name}/${s.name}`)}.id`));
      if (targets.length) R.push({ type: 'render_env_group_link', name: gname, importId: g.id, comment: 'Lists every service linked to the group; a service missing here would be unlinked on apply.', body: { env_group_id: ref(`render_env_group.${gname}.id`), service_ids: targets } });
    }
  }
  notes.push('Not read and not written: notification and log stream overrides, maintenance mode, dedicated IPs, webhooks, registry credentials, deploy hooks.');
  if (inv.notes?.some((n) => n.includes('outside this export'))) notes.push('An env group linked to services outside this export: add those services to its render_env_group_link before applying, or apply would unlink them.');
  return {
    provider: { name: 'render', source: 'render-oss/render', version: '~> 1.9', tokenEnv: 'RENDER_API_KEY', config: p.ownerId ? { owner_id: p.ownerId } : {} },
    resources: R,
    notes: [...new Set(notes)],
  };
}

export default {
  platform: 'render', title: 'Render', tool: 'render-export', version: VERSION,
  auth: 'RENDER_API_KEY (Render dashboard > Account Settings > API Keys).',
  listProjects, inventory, terraform,
};
