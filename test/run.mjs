// End-to-end: CLI against the fake API. Asserts secrets never leak without --show-values.
import { start, FAKE_SECRETS } from './fake-api.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import assert from 'node:assert/strict';
const exec = promisify(execFile);
const srv = await start();
const env = { ...process.env, RENDER_API_URL: `http://127.0.0.1:${srv.address().port}/v1`, RENDER_API_KEY: 'rnd_test' };
const run = async (...a) => (await exec('node', ['cli.mjs', ...a], { env, encoding: 'utf8' })).stdout;
const out = new URL('./out/', import.meta.url).pathname;
const allFiles = (dir) => readdirSync(dir).flatMap((f) => (statSync(dir + f).isDirectory() ? (f === '.terraform' ? [] : allFiles(dir + f + '/')) : [dir + f]));
rmSync(out, { recursive: true, force: true });
try {
  const projects = await run('projects');
  assert.match(projects, /prj-shop01\s+Shop\s+\(Acme\)/);
  assert.match(projects, /^ungrouped\s+ungrouped/m);

  await run('export', 'prj-shop01', '--out', out + 'shop');
  const dir = out + 'shop/';
  for (const f of allFiles(dir)) {
    const c = readFileSync(f, 'utf8');
    for (const s of FAKE_SECRETS) assert.ok(!c.includes(s), `${s} leaked into ${f.slice(out.length)}`);
  }
  const md = readFileSync(dir + 'inventory.md', 'utf8');
  const inv = JSON.parse(readFileSync(dir + 'inventory.json', 'utf8'));
  const compose = readFileSync(dir + 'docker-compose.yml', 'utf8');
  assert.equal(inv.format, 'moveinfra.inventory/v1');
  assert.equal(inv.environments.length, 1);
  assert.deepEqual(inv.environments[0].services.map((s) => s.name), ['web', 'search', 'worker', 'nightly-report', 'docs', 'shop-db', 'cache']);
  assert.match(md, /`NODE_ENV` \| `production`/);
  assert.match(md, /`PORT` \| `10000`/);
  assert.match(md, /`STRIPE_SECRET_KEY` \| hidden/);
  assert.match(md, /`ADMIN` \| hidden/);
  assert.match(md, /`DATABASE_URL` \| `\$\{\{shop-db\.DATABASE_URL\}\}`/);
  assert.match(md, /`REDIS_URL` \| `\$\{\{cache\.REDIS_URL\}\}`/);
  assert.match(md, /`SEARCH_URL` \| `\$\{\{search\.PRIVATE_HOST\}\}:10000`/);
  assert.match(md, /`LOG_LEVEL` \| `\$\{\{shared\.LOG_LEVEL\}\}`/);
  assert.match(md, /PostgreSQL database \(managed by Render\), basic_1gb/);
  assert.match(md, /Redis \(managed by Render\)/);
  assert.match(md, /shop\.example\.com/);
  assert.match(md, /docs\.example\.com/);
  assert.match(md, /Schedule: `0 3 \* \* \*`/);
  assert.match(md, /Secret files \(contents not exported\): \.npmrc/);
  assert.match(md, /Autoscaling 1-3 instances/);
  assert.match(md, /DATABASE_URL uses the external address of shop-db/);
  assert.match(md, /\/var\/lib\/search: .* of 10240 MB/);
  assert.ok(!md.includes('legacy-api'), 'service outside the project must not appear');
  assert.match(compose, /image: postgres:16/);
  assert.match(compose, /image: valkey\/valkey:8\.1/);
  assert.match(compose, /image: ghcr\.io\/acme\/worker:1\.4\.2/);
  assert.match(compose, /DATABASE_URL: postgresql:\/\/\$\{POSTGRES_USER\}:\$\{POSTGRES_PASSWORD\}@shop-db:5432\/\$\{POSTGRES_DB\}/);
  assert.match(compose, /REDIS_URL: redis:\/\/cache:6379/);
  assert.match(compose, /SEARCH_URL: search:10000/);
  assert.match(compose, /LOG_LEVEL: info/);
  assert.match(compose, /search-data:\/var\/lib\/search/);
  assert.match(compose, /restart: "no"/);
  const dotenv = readFileSync(dir + '.env.example', 'utf8');
  for (const k of ['STRIPE_SECRET_KEY', 'POSTGRES_PASSWORD', 'MAILER_API_KEY', 'ADMIN']) assert.match(dotenv, new RegExp('^' + k + '=$', 'm'));

  // Terraform: resources, references, import blocks
  const tfDir = dir + 'terraform/';
  const main = readFileSync(tfDir + 'main.tf', 'utf8');
  const imports = readFileSync(tfDir + 'imports.tf', 'utf8');
  const tfvarsExample = readFileSync(tfDir + 'terraform.tfvars.example', 'utf8');
  for (const r of ['render_project" "shop', 'render_web_service" "web', 'render_private_service" "search', 'render_background_worker" "worker', 'render_cron_job" "nightly_report',
    'render_static_site" "docs', 'render_postgres" "shop_db', 'render_keyvalue" "cache', 'render_env_group" "common', 'render_env_group_link" "common']) assert.ok(main.includes(`resource "${r}"`), `missing resource ${r}`);
  for (const [to, id] of [['render_project.shop', 'prj-shop01'], ['render_web_service.web', 'srv-web01'], ['render_cron_job.nightly_report', 'crn-report01'], ['render_postgres.shop_db', 'dpg-shop01'],
    ['render_keyvalue.cache', 'red-cache01'], ['render_env_group.common', 'evg-common01'], ['render_env_group_link.common', 'evg-common01']]) assert.match(imports, new RegExp(`to = ${to.replace('.', '\\.')}\\n  id = "${id}"`));
  assert.match(main, /value = render_postgres\.shop_db\.connection_info\.internal_connection_string/);
  assert.match(main, /value = render_postgres\.shop_db\.connection_info\.external_connection_string/);
  assert.match(main, /value = render_keyvalue\.cache\.connection_info\.internal_connection_string/);
  assert.match(main, /value = "\$\{render_private_service\.search\.slug\}:10000"/);
  assert.match(main, /environment_id\s+= render_project\.shop\.environments\["production"\]\.id/);
  assert.match(main, /schedule = "0 3 \* \* \*"/);
  assert.match(main, /image_url = "ghcr\.io\/acme\/worker"/);
  assert.match(main, /max_memory_policy = "allkeys_lru"/);
  assert.match(main, /service_ids\s+= \[render_web_service\.web\.id, render_background_worker\.worker\.id\]/);
  assert.match(main, /name = "shop\.example\.com"/);
  assert.ok(!main.includes('www.shop.example.com'), 'redirect domain Render adds itself should not be in Terraform');
  assert.match(main, /value = var\.web_stripe_secret_key/);
  assert.match(tfvarsExample, /^group_common_mailer_api_key = ""$/m);
  assert.match(tfvarsExample, /^web_file__npmrc = ""$/m);
  const webBlock = main.slice(main.indexOf('resource "render_web_service" "web"'), main.indexOf('\nresource ', main.indexOf('resource "render_web_service" "web"') + 1));
  assert.ok(!webBlock.includes('LOG_LEVEL'), 'env group variables belong to render_env_group, not the service');

  // Name instead of id, and --show-values
  await run('export', 'Shop', '--out', out + 'withvalues', '--show-values');
  const withValues = readFileSync(out + 'withvalues/inventory.json', 'utf8');
  for (const s of ['FAKE0secret0value0for0tests', 'hunter2', 'FAKE0pgpassword0for0tests', 'FAKE0mailer0key0for0tests']) assert.ok(withValues.includes(s), `--show-values should include ${s}`);
  assert.match(readFileSync(out + 'withvalues/terraform/terraform.tfvars', 'utf8'), /web_stripe_secret_key = "FAKE0secret0value0for0tests"/);

  // Services outside any project
  await run('export', 'ungrouped', '--out', out + 'ungrouped');
  const ug = readFileSync(out + 'ungrouped/inventory.md', 'utf8');
  assert.match(ug, /legacy-api/);
  assert.match(ug, /spins down/);
  const ugTf = readFileSync(out + 'ungrouped/terraform/main.tf', 'utf8');
  assert.match(ugTf, /resource "render_web_service" "legacy_api"/);
  assert.ok(!ugTf.includes('render_project'));
  for (const f of allFiles(out + 'ungrouped/')) assert.ok(!readFileSync(f, 'utf8').includes('FAKE0rails0secret0for0tests'), `secret leaked into ${f}`);

  let tfBin = true;
  try { await exec('terraform', ['version']); } catch { tfBin = false; }
  if (tfBin && !process.env.SKIP_TF_VALIDATE) {
    for (const d of [tfDir, out + 'ungrouped/terraform/']) {
      await exec('terraform', ['init', '-backend=false', '-input=false'], { cwd: d });
      const v = await exec('terraform', ['validate', '-json'], { cwd: d });
      assert.equal(JSON.parse(v.stdout).valid, true, v.stdout);
    }
    console.log('terraform validate: ok');
  } else console.log('terraform not installed: validate skipped');
  console.log('all checks passed');
} finally {
  srv.close();
}
