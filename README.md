# Deploy Control: Bitbucket webhook and deploy dashboard

Deploys your apps when a pull request is merged in Bitbucket, and gives you a dashboard to watch, queue, rerun, roll back and configure deploys across several projects and servers.

## Contents

- [What it does](#what-it-does)
- [Install on a server](#install-on-a-server)
- [Update an existing install](#update-an-existing-install)
- [First steps in the dashboard](#first-steps-in-the-dashboard)
- [Rollback and health checks](#rollback-and-health-checks)
- [Users and roles](#users-and-roles)
- [Files and data](#files-and-data)
- [Settings in .env](#settings-in-env)
- [API](#api)
- [Security notes](#security-notes)
- [Troubleshooting](#troubleshooting)

## What it does

- **Webhook:** `POST /webhook/bitbucket?token=…` receives `pullrequest:fulfilled` events. Every environment whose repository and branch match the merge is queued.
- **Queue:** one deploy runs per server at a time. Different servers deploy in parallel, up to the limit in Settings. Queued deploys survive restarts.
- **Projects, environments and servers:** a project is one application. Each environment (staging, production, …) deploys it to a server, either this machine or a remote one over SSH, by running a script file or a list of commands.
- **Logs:** each run's log is saved to `data/logs/<run id>.log` and streamed live to the dashboard.
- **Release safety:** records the git commit before and after each deploy, runs an optional health check, and rolls back automatically or with one click.
- **Monitoring:** CPU, memory and disk for this machine and remote servers, with alerts.
- **Disk cleanup:** browse the biggest folders on any server, and run safe cleanup tasks (npm cache, pm2 logs, Docker, journal, apt).
- **Notifications:** Telegram, Discord or any HTTP endpoint, for deploy start, success, failure, cancel and server alerts.
- **Accounts:** sign-in page, users with viewer, deployer and admin roles, and an activity log of who did what.

## Install on a server

Requirements: Linux, Node.js 20 or newer, `git`. For remote servers: `ssh` and `ssh-keygen` (standard on Ubuntu).

1. Copy the project to the server, for example to `/var/www/html/deploy-mes/webhook`, owned by the deploy user (`builder`).
2. Create the settings file and lock it down:
   ```bash
   cd /var/www/html/deploy-mes/webhook
   cp .env.example .env
   nano .env            # set WEBHOOK_SECRET, DASHBOARD_USER, DASHBOARD_PASSWORD, EVENTS_TOKEN
   chmod 600 .env
   npm install --omit=dev
   ```
3. Run it as a service, so it restarts after a crash or reboot. Open [deploy/webhook.service](deploy/webhook.service), check the two lines marked `CHECK`, then:
   ```bash
   sudo cp deploy/webhook.service /etc/systemd/system/webhook.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now webhook
   systemctl status webhook
   ```
   The service runs as `builder`, not root. Anyone with the admin role can run commands as this user.
4. Optional but recommended: put it behind HTTPS with nginx. See [deploy/nginx.conf](deploy/nginx.conf).
5. In Bitbucket: Repository settings → Webhooks → Add webhook.
   - URL: `http://<host>:4000/webhook/bitbucket?token=<WEBHOOK_SECRET>`. Use the `https://` address instead if you set up nginx.
   - Trigger: **Pull request → Merged**.
6. Open `http://<host>:4000/dashboard/` and sign in with `DASHBOARD_USER` and `DASHBOARD_PASSWORD`.

## Update an existing install

From your machine, copy the code but never the server's own data:

```bash
rsync -avz --exclude='.env' --exclude='node_modules/' --exclude='data/' --exclude='.backup/' \
  --exclude='deploy-history.json' --exclude='webhook.log*' \
  /var/www/html/webhook/ builder@192.168.100.21:/var/www/html/deploy-mes/webhook/
```

Always use the absolute source path ending in `/`. Then restart the service on the server:

```bash
sudo systemctl restart webhook
```

Running deploys are marked "interrupted" on restart; queued deploys continue.

## First steps in the dashboard

1. **Settings:** set the *Dashboard URL* (for example `https://deploy.example.com`), so notification messages link to the right place.
2. **Servers:** "This server" exists already. To add a remote server:
   1. Generate the deploy SSH key on the Servers page.
   2. Copy the command shown there and run it on the remote server as the deploy user.
   3. Add the server and press **Check now**.
3. **Projects:** create a project with its Bitbucket repository (`workspace/repo-slug`). Then add environments:
   - **Branch:** the PR destination branch that triggers a deploy. `*` works as a wildcard, for example `release/*`.
   - **How to deploy:** either commands that run in a working folder, or a script file.
   - **Release tracking:** see below.
4. **Notifications:** add a Telegram bot, Discord webhook or custom URL, and press **Send test**.
5. **Users:** add a personal account for each person, so the activity log shows who did what.

Deploys receive these environment variables:

| Variable | Value |
|---|---|
| `DEPLOY_RUN_ID` | Run number |
| `DEPLOY_PROJECT`, `DEPLOY_TARGET`, `DEPLOY_TARGET_ID`, `DEPLOY_SERVER` | Where it deploys |
| `DEPLOY_SOURCE` | `webhook`, `manual` or `rerun` |
| `DEPLOY_PR_ID`, `DEPLOY_PR_TITLE`, `DEPLOY_SOURCE_BRANCH`, `DEPLOY_DEST_BRANCH`, `DEPLOY_REPO`, `DEPLOY_COMMIT` | From the merged pull request |
| `DEPLOY_REF` | Commit, tag or branch to check out. Set for rollbacks, "Redeploy this commit" and manual deploys with a ref; otherwise empty |
| `DEPLOY_ROLLBACK` | `1` for rollbacks, otherwise empty |

The server's own secrets (`WEBHOOK_SECRET`, `DASHBOARD_*`, `EVENTS_TOKEN`) are never passed to deploys.

## Rollback and health checks

Three settings on an environment, under *Release tracking & safety*:

- **Git folder:** the app's git checkout on the server. Defaults to the working folder in commands mode. Each run then records the commit before and after the deploy.
- **Health check URL:** checked from the target server after the deploy, for example `http://localhost:3000/health`. It must answer 2xx or 3xx within the wait time, or the deploy is marked failed.
- **Roll back automatically:** when a deploy fails and the commit changed, the previous commit is queued at the front with `DEPLOY_REF` set.

**Rollback only works if your deploy checks out `$DEPLOY_REF` when it is set.** For commands mode, start with:

```bash
git fetch --prune origin
git reset --hard "${DEPLOY_REF:-origin/${DEPLOY_DEST_BRANCH:-main}}"
npm ci
npm run build
pm2 restart my-app
```

In a script file, use the same `git reset` line in place of `git pull`.

From a run's detail panel you can also:

- **Redeploy this commit:** deploy the exact commit that run deployed.
- **Roll back to before this:** deploy the commit that was live before that run. It goes to the front of the queue.

## Users and roles

| Role | Can |
|---|---|
| viewer | See everything; change nothing |
| deployer | Viewer, plus: deploy, rerun, cancel, roll back, manage the queue, check servers |
| admin | Everything: projects, environments, servers, SSH key, notifications, settings, users, disk cleanup |

- The `.env` account (`DASHBOARD_USER` and `DASHBOARD_PASSWORD`) is always an admin and always works. Use it as the emergency login.
- Passwords need at least 10 characters and are stored as scrypt hashes.
- Sessions last 7 days and are extended while you use them.
- Disabling a user or resetting their password signs them out everywhere.
- After 10 failed sign-ins in 15 minutes, an IP address is blocked for the rest of that window.
- Scripts and the Chrome extension can still use Basic Auth, or `?token=EVENTS_TOKEN` for `/api/events`.

## Files and data

| Path | Contents |
|---|---|
| `.env` | Secrets and port. Keep it `chmod 600` |
| `deploy-history.json` | Run metadata (logs are kept separately) |
| `webhook.log` | Server log. Renamed to `webhook.log.1` at 10 MB |
| `data/logs/` | One log file per run |
| `data/queue.json` | Deploys waiting to run |
| `data/projects.json`, `data/targets.json`, `data/servers.json` | Projects, environments, servers |
| `data/users.json`, `data/sessions.json` | Accounts and sign-ins (mode 600) |
| `data/notifications.json` | Notification channels, including tokens (mode 600) |
| `data/ssh/` | Deploy SSH key and known hosts (mode 600) |
| `data/settings.json`, `data/audit.json` | Dashboard settings, activity log |

To back up, copy `.env`, `deploy-history.json` and `data/`.

## Settings in .env

| Variable | Meaning |
|---|---|
| `PORT` | Port to listen on (4000) |
| `WEBHOOK_SECRET` | Token Bitbucket sends as `?token=` or the `X-Webhook-Token` header |
| `DASHBOARD_USER`, `DASHBOARD_PASSWORD` | Built-in admin account. Leave either blank to turn the dashboard off |
| `EVENTS_TOKEN` | Token for `/api/events?token=` (Chrome extension) |
| `HISTORY_LIMIT` | Runs to keep. Can also be changed in Settings |
| `SCRIPT_ROOTS` | Folders that local script files must be inside (default `/var/www/html`) |
| `TARGET_BRANCH`, `REPO_SLUG`, `DEPLOY_SCRIPT_PATH` | Only used once, to create the "Default" environment on first start |

## API

All `/api` routes need a signed-in session or Basic Auth. Routes that change something also need the header `X-Requested-With: dashboard`.

| Route | Use |
|---|---|
| `GET /health` | Liveness check, no auth |
| `GET /api/status` | Queue, running deploys, history, projects, servers, settings |
| `GET /api/events` | Live event stream (SSE) |
| `GET /api/deploys/:id` · `GET /api/deploys/:id/log` | One run, and its full log as text |
| `POST /api/deploys/:id/rerun` · `/cancel` · `/deploy-commit` | Rerun, cancel, or redeploy (`{"which":"commit"}`) or roll back (`{"which":"previous"}`) |
| `POST /api/targets/:id/deploy` | Manual deploy, body `{"note": "...", "ref": "v1.2.3"}` |
| `GET /api/system` | This machine's CPU, memory and disk |
| `GET /api/servers/:id/disk?path=/` · `POST /api/servers/:id/cleanup` | Disk usage and cleanup (admin) |

## Security notes

- **Admins can run any command** on every server added, as that server's SSH user, and on this machine as the service user. Give the admin role only to people you would trust with shell access.
- Run the service as `builder`, never as root.
- Anyone who gets `data/ssh/deploy_ed25519` can log in to every server that trusts it.
- Use HTTPS (nginx) if the dashboard is reachable from outside your LAN. Without it, passwords and session cookies travel unencrypted.

## Troubleshooting

| Symptom | Check |
|---|---|
| Webhook returns 401 | The `?token=` in Bitbucket does not match `WEBHOOK_SECRET` |
| Merge does nothing | Bitbucket → Webhooks → View requests: the response says `"ignored": true` with `"reason": "branch mismatch"` or `"repo mismatch"`. Check the environment's branch, the project's repository, and that the environment is enabled with automatic deploy on |
| Remote deploy fails with exit code 255 | Servers page → **Check now**; the SSH key is not installed or the host is unreachable |
| "Another instance (pid …) is running … Refusing to start." | A second copy started from the same folder. Stop the old one (`systemctl status webhook`, `pm2 ls`) |
| Locked out | Sign in with the `.env` account; or wait 15 minutes if rate limited |
| Live log does not update behind nginx | The `/api/events` block in `nginx.conf` (buffering must be off) |
| Rollback redeploys the same code | The deploy does not use `$DEPLOY_REF`; see [Rollback and health checks](#rollback-and-health-checks) |
