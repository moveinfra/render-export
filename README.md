# render-export

[![npm](https://img.shields.io/npm/v/render-export)](https://www.npmjs.com/package/render-export) [![test](https://github.com/moveinfra/render-export/actions/workflows/test.yml/badge.svg)](https://github.com/moveinfra/render-export/actions/workflows/test.yml)

Status: built from the API documentation and tested against a fake API; not yet run against a real Render account.

Read a [Render](https://render.com) project and write down what is in it, in a form a person can read and another host can use:

- `inventory.md`: every service (web service, private service, background worker, cron job, static site), Postgres database and Key Value instance; where the code comes from (repo and branch, Dockerfile, or image), build and start commands, region, plan, instances and autoscaling, health check path, disks, custom domains that need a DNS change, env groups, secret file names, and variable names
- `inventory.json`: the same data, for scripts
- `docker-compose.yml` and `.env.example`: a draft that runs the same environment somewhere else, with database links (`${{shop-db.DATABASE_URL}}`) turned into service hostnames and env vars
- `terraform/`: the project as Terraform for the [Render provider](https://registry.terraform.io/providers/render-oss/render/latest), with `import` blocks, so `terraform plan` shows whether the export matches what runs. Secrets become sensitive variables

It also runs as an MCP server, so Claude or another agent can read a Render project and plan the move with you.

**Read-only.** It only sends GET requests to the Render API. Nothing on Render is created, changed, redeployed or deleted.

**Secrets stay hidden by default.** Variable names and links between services are kept. Plain settings are shown when the value has a shape no credential has (a port number, `true`, `production`, a file path) and the name doesn't sound secret. Everything else becomes `••••` and ends up as an empty entry in `.env.example`. Secret files are listed by name; their contents are never written. Use `--show-values` in the CLI if you want variable values in the files. The MCP server has no such option, so hidden values never reach the agent.

Built by [MoveInfra](https://moveinfra.eu), where we move companies off US clouds to EU ones. Not affiliated with Render.

One of a family of exporters with the same output format ([moveinfra.inventory/v1](https://github.com/moveinfra/paas-export-core/blob/main/FORMAT.md)): Railway, Heroku, Render, Fly.io, DigitalOcean App Platform, Supabase, Vercel, Netlify. See [paas-export-core](https://github.com/moveinfra/paas-export-core).

## Use

Node 20 or newer.

```sh
export RENDER_API_KEY=...                 # Render dashboard > Account Settings > API Keys
npx render-export projects                # ids and names
npx render-export export <projectId>      # writes ./render-export-<name>/
npx render-export show <projectId>        # inventory to stdout (--json for JSON)
```

`<projectId>` is a project id (`prj-...`) or its name. Services, databases and Key Value instances that are not in any project are listed as the pseudo-project `ungrouped` (`ungrouped:<workspaceId>` when the key sees several workspaces), so they can be exported too.

Options: `--env production` for one environment (default: all), `--out <dir>`, `--show-values`, `--no-terraform`.

The key is the same `RENDER_API_KEY` the Render CLI and the Terraform provider read. A Render API key can see every workspace its user belongs to.

## MCP server

```sh
claude mcp add -s user render-export -e RENDER_API_KEY=... -- npx -y render-export mcp
```

Claude Desktop, Cursor and other clients:

```json
{
  "mcpServers": {
    "render-export": {
      "command": "npx",
      "args": ["-y", "render-export", "mcp"],
      "env": { "RENDER_API_KEY": "..." }
    }
  }
}
```

| Tool | What it does |
|---|---|
| `render_projects` | Projects the key can see, plus `ungrouped` |
| `render_inventory` | One project as Markdown or JSON |
| `render_compose` | docker-compose draft and `.env.example` for one environment |
| `render_terraform` | The project as Terraform with import blocks |

## How links between services are found

The Render API returns plain values for environment variables, not the `fromDatabase` / `fromService` entries of a Blueprint. render-export compares each value with what it knows:

- a Postgres connection string (internal or external) becomes `${{<db>.DATABASE_URL}}`, its password `${{<db>.POSTGRES_PASSWORD}}`
- a Key Value connection string becomes `${{<kv>.REDIS_URL}}`
- another service's internal hostname, alone or with a port, becomes `${{<service>.PRIVATE_HOST}}`
- variables from an env group appear on each linked service as `${{shared.KEY}}`

To do that it reads each database's connection info. Those values are only compared in memory and are never written without `--show-values`.

## What the Terraform covers

Resources: `render_project` (with its environments), `render_web_service`, `render_private_service`, `render_background_worker`, `render_cron_job`, `render_static_site`, `render_postgres`, `render_keyvalue`, `render_env_group`, `render_env_group_link`. Each has an `import` block with the ID Render uses (`prj-...`, `srv-...`, `crn-...`, `dpg-...`, `red-...`, `evg-...`).

Links become Terraform references: `DATABASE_URL` points at `render_postgres.<db>.connection_info.internal_connection_string`, a private hostname at `render_private_service.<svc>.slug`, services sit in `render_project.<p>.environments["production"].id`.

Not covered, listed in `terraform/NOTES.md`: secret file contents (variables you fill in), registry credentials, notification and log stream overrides, maintenance mode, dedicated IPs, webhooks, deploy hooks. Custom domains that Render adds itself (the `www` redirect) are left out, because Render creates them again.

## What the compose draft does and doesn't do

It does:
- use the plain upstream image for Render Postgres (`postgres:16`) and Key Value (`valkey/valkey:8.1`, or `redis` for older versions)
- keep disks at the same mount paths, instance counts, start commands and images
- turn database and service links into compose service names

It doesn't:
- build your apps. Services built from Git get `build: ./<service>`; put the repo there, with its Dockerfile, or add one for native runtimes
- copy data. `inventory.md` says how for each database. The Render API reports disk sizes, not usage
- schedule cron jobs. They get `restart: "no"` and the schedule is in `inventory.md`
- serve static sites. Build them and put the output on any static host

Treat it as a first draft for review, not a deploy file.

## Tests

```sh
npm test
```

Runs the CLI and MCP server against a fake Render API with a sample project (web service with custom domains, private service with a disk, background worker from an image with autoscaling, cron job, static site, Postgres, Key Value, an env group, and a service outside any project). It fails if a secret from the sample shows up in any output, and runs `terraform validate` on the generated Terraform when Terraform is installed.

## Releasing

Bump the version in `package.json` and `server.json` (twice), then push a tag `vX.Y.Z`. The release workflow checks the versions match, runs the tests and publishes to npm (trusted publishing, no token) and the MCP registry.

## License

Apache-2.0
