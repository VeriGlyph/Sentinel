# Deploying Sentinel

This directory holds everything that runs Sentinel in production at sentinel.veriglyph.io: the production Compose file, the deploy command, the host setup script and the firewall helper. The root `docker-compose.yml` is for local development and is unrelated.

## How the pieces fit

A push to `main` runs the CI workflow. The `test` job runs the type check, the tests and the build. On `main`, the `images-push` job builds the API and frontend images and pushes them to `ghcr.io/veriglyph/sentinel-api` and `ghcr.io/veriglyph/sentinel-frontend`, tagged with the full commit SHA. It is the only job with `packages: write`. Pull requests run a separate `images-check` job that builds the same images without logging in or pushing and has read-only permissions. The frontend is built with `VITE_NETWORK=mainnet` because that value is compiled into the bundle. All third-party actions are pinned by commit SHA.

When `test` and `images-push` pass, the `deploy` job runs in the `production` environment. It connects to the server as the `deploy` user over SSH with a dedicated key and sends the commit SHA as the command. The `Deploy` workflow does the same for a SHA typed in by hand, which is how to redeploy or roll back to an older commit.

On the server, sshd runs `/usr/local/bin/sentinel-deploy` for that key and nothing else. The key is installed with `restrict,command="/usr/local/bin/sentinel-deploy"` in a root-owned `authorized_keys`, so it cannot open a shell, forward ports or run another command. `sentinel-deploy` accepts only a 40-character lowercase hex SHA and refuses any commit that is not an ancestor of `origin/main`. It then:

1. takes a lock so deploys never overlap;
2. finds the running db container by its Compose labels and writes a `pg_dump -Fc` backup to `/opt/sentinel/backups`. A Docker error here stops the deploy before anything changes. Only a confirmed absence of a running db container skips the backup, and the log says so loudly;
3. checks the SHA out detached in `/opt/sentinel/repo`;
4. pulls the images and runs `docker compose up -d` with `SENTINEL_TAG` set to the SHA;
5. waits for the api container to report healthy, then checks on the host that `/health` answers through Traefik over http (port 80, which Cloudflare uses until Full (strict) is on) and over https, and that the certificate Traefik serves for `$DOMAIN` has the same SHA-256 fingerprint as `/opt/sentinel/tls/origin.pem`, so a fallback to Traefik's self-signed default certificate fails the deploy;
6. records the SHA in `/opt/sentinel/deployed-sha`, prunes all but the newest seven backups, which always include the dump taken for this deploy, and removes images other than the new and previous SHA. Cleanup errors do not fail a deploy that has succeeded.

If a step after the checkout fails, it checks the previous SHA out again, restarts the stack with that SHA's images and exits non-zero. If the failed version ran migrations (the `knex_migrations` row count grew), the older api would refuse to start against the newer schema, so the rollback first stops the api, starts the database from the previous checkout and restores the pre-deploy dump into a freshly created `public` schema in one transaction (`pg_restore --clean` is not used: objects the migration added that depend on existing tables block its drops, and objects it created would survive). A row count that cannot be read is treated as a change. If the restore fails, the api stays stopped while the frontend and Traefik are brought up, the log names the dump, and the script exits non-zero. A successful restore discards what the database gained since the dump, which is acceptable because the database is an index derived from chain data and re-ingests it. If no migration ran, the database is left alone. The script ignores SIGHUP and keeps logging when the SSH connection drops, so a rollback still runs; its waits are bounded (lock 2 minutes, image pull 7 minutes, api health 3 minutes, `/health` through Traefik 45 seconds), so the waits of a deploy and its rollback together stay well under the 35-minute job timeout. The log is `/opt/sentinel/deploy.log`, rotated weekly. A manual rollback started from the Deploy workflow can be superseded by a later push to `main`, which deploys its own commit.

Traefik terminates TLS on port 443 with a Cloudflare Origin CA certificate, read from `/opt/sentinel/tls/origin.pem` and `origin.key` through the file provider configured in `traefik-dynamic/tls.yml`. Port 80 serves the same routes without a redirect, because while Cloudflare is still in Flexible mode it fetches over port 80 and an origin redirect would loop; browsers are sent to https by Cloudflare's "Always Use HTTPS". Once Cloudflare uses Full (strict) it connects over port 443 only. The origin accepts connections on 80 and 443 only from Cloudflare's published address ranges, enforced by `sentinel-firewall` in the `DOCKER-USER` chain for IPv4 and by ufw for IPv6. The firewall service fails open: the rules are applied after `docker.service` starts, so there is a short window at boot before they exist.

Files on the server:

- `/opt/sentinel/.env`: runtime settings, mode 600, owned by `deploy`. It carries `DOMAIN`, `BLOCKFROST_*` and any overrides listed in `deploy/compose.yml`. Compose passes through `PROVIDER` (one provider, `blockfrost` or `koios`; leave it unset for Blockfrost), `PROVIDERS` (an ordered list such as `koios,demeter,blockfrost`; set it instead of `PROVIDER`), `PROVIDER_MAX_LAG_SECONDS`, `PROVIDER_HEALTH_INTERVAL_MS`, `PROVIDER_COOLDOWN_MS`, `KOIOS_*` and `DEMETER_*`. `PROVIDER` and `PROVIDERS` must not both be non-empty.
- `/opt/sentinel/repo`: the checkout that holds `deploy/compose.yml`.
- `/opt/sentinel/tls`: the origin key (mode 600), the CSR and the certificate.
- `/opt/sentinel/backups`, `/opt/sentinel/deployed-sha`, `/opt/sentinel/deploy.log`.
- `/etc/sentinel/cloudflare-ips-v4` and `cloudflare-ips-v6`: the ranges the firewall uses.
- `/var/log/sentinel-setup/`: one log per run of the setup script.

Do not run a plain `docker compose up` in `/opt/sentinel/repo`. The root `docker-compose.yml` is for development and would create a separate project with an empty database. Always deploy through `sentinel-deploy`, which uses `deploy/compose.yml`.

The Compose project is named `sentinel`, so the `sentinel_pgdata` volume survives every deploy. The database stays on Postgres 15; moving to another major version needs a dump and restore and is not something a deploy does.

## Rebuilding the host from scratch

Start from a fresh Ubuntu 24.04 install with a sudo-capable login. Clone the repository somewhere readable, check out the commit to deploy, and run the setup as root, passing the owner's SSH public key and the deploy public key:

```
sudo bash deploy/server-setup.sh --admin-user NAME --admin-key-file /path/admin.pub --deploy-key-file /path/deploy.pub
```

Packages are upgraded only if `--upgrade` is added, because an upgrade can replace Docker and restart every container.

The script installs Docker, creates the users, hardens sshd, configures ufw, fail2ban and automatic security updates, installs `sentinel-deploy` and the firewall service, creates `/opt/sentinel/{backups,tls}`, and generates the origin private key and CSR if they do not exist. It can be rerun at any time. The deploy public key is the public half of the key stored as the `DEPLOY_SSH_KEY` secret.

Then clone the repository into `/opt/sentinel/repo` as `deploy`, create `/opt/sentinel/.env` (mode 600, owner `deploy`), restore the database from a dump if there is one, install the origin certificate, and run the Deploy workflow for the SHA to serve. If an older `/opt/sentinel/repo/.env` exists, the setup script moves it to `/opt/sentinel/.env`.

The `deploy` account is in the `docker` group, which is equivalent to root on the host. The forced command and the root-owned `authorized_keys` limit what the CI key can do; they do not make the account itself unprivileged.

## Steps that only the repository owner can do

Do these in order, because Cloudflare stays in Flexible mode until the origin certificate is serving.

1. Cloudflare origin certificate. In the Cloudflare dashboard, open SSL/TLS, Origin Server, Create Certificate, choose "Use my private key and CSR", and paste `/opt/sentinel/tls/origin.csr` from the server. Save the returned certificate as `/opt/sentinel/tls/origin.pem` (mode 644, owner `deploy`). The private key stays on the server.
2. Always Use HTTPS. Confirm "Always Use HTTPS" is on for the zone (SSL/TLS, Edge Certificates). The origin does not redirect, so this is what sends browsers to https.
3. GHCR visibility. The first push of each package creates it as private. In the organization's package settings, make `sentinel-api` and `sentinel-frontend` public so the server can pull without credentials, and confirm the packages are linked to this repository.
4. Environment and secrets. In the repository, create the `production` environment and restrict its deployment branches to `main` only ("Selected branches"). Without that restriction any same-repo branch can read `DEPLOY_SSH_KEY` through a modified workflow or `gh workflow run --ref`. Add the secrets `DEPLOY_HOST` (the server's address), `DEPLOY_SSH_KEY` (the private deploy key) and `DEPLOY_KNOWN_HOSTS` (the output of `ssh-keyscan -t ed25519` for that address, checked against the fingerprint shown in the hosting console). A reinstalled server has a new host key, so update `DEPLOY_KNOWN_HOSTS` after any reinstall. Consider requiring a reviewer on the environment.
5. First deploy. Merge to `main` or run the Deploy workflow, then check that the origin serves the certificate. On the server, `openssl s_client -connect 127.0.0.1:443 -servername sentinel.veriglyph.io` shows the Cloudflare Origin CA issuer. Run it there, because the firewall blocks other sources.
6. Full (strict). Create a Configuration Rule in the zone that matches only the host `sentinel.veriglyph.io` and sets SSL to Full (strict). Do not change the zone-wide SSL mode, because other hostnames in the zone depend on it.

## Pinned versions

Postgres is `15.20-alpine` and Traefik is `v3.8.0`, both set in `compose.yml`. Raise them deliberately and test the Compose file locally first: run it with the images built from the checkout, a self-signed certificate in a temporary `TLS_DIR`, and `HTTP_PORT` and `HTTPS_PORT` set to unused ports.
