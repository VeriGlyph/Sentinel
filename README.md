![VeriGlyph: Verifiable, On-Chain Registration Certificates](https://github.com/VeriGlyph/media/blob/8ace91d004c913c5b13b4e5aaa45aab125653524/header.png)

# VeriGlyph: Sentinel

![NodeJS](https://img.shields.io/badge/node.js-6DA55F?style=for-the-badge&logo=node.js&logoColor=white)
![Beta](https://placehold.co/100x28/6404fb/ffffff?text=BETA&font=roboto)
![Version: 2.0.0](https://placehold.co/100x28/170a40/ffffff?text=2.0.0&font=roboto)

Sentinel is the watcher and validator component of the VeriGlyph system to
support CIP-88/CIP-151 On-Chain Registration Certificates on the Cardano
blockchain.

## Requirements

- Docker Engine + Docker Compose Plugin (or Docker Desktop)
- (Optional) Node.js 20+ and npm if you want to run the API/frontend directly instead of via Docker
- A Blockfrost project ID for the target network (e.g., preprod/mainnet)

## Quick start (local, Docker)

1. Clone the repo and enter it:
   ```bash
   git clone https://github.com/veriglyph/sentinel.git
   cd sentinel
   ```
2. Create a `.env` with your Blockfrost credentials (example for preprod):
   ```bash
   cat > .env <<'EOF'
   BLOCKFROST_PROJECT_ID=your_blockfrost_project_id
   BLOCKFROST_NETWORK=preprod
   BLOCKFROST_START_HEIGHT=761976
   TRAEFIK_ENABLE_TLS=false
   EOF
   ```
   - Leave `TRAEFIK_ENABLE_TLS=false` for local HTTP on port 80. For HTTPS, set `TRAEFIK_ENABLE_TLS=true`, add `DOMAIN` and a real `LE_EMAIL`, and ensure the domain resolves to your machine.
3. Build and run everything:
   ```bash
   docker compose up --build
   ```
4. Open the frontend at `http://localhost` (or `https://<DOMAIN>` if TLS is enabled). The API is served under `/api` and `/certificates`.

## Validation

A native script registration is judged against what it carries and nothing is fetched from a provider to complete it. Its scope must have exactly three elements, `[0, policy_id, [chunk, ...]]`, where the script is an array of at least one byte-string chunk of 1 to 64 bytes each (CIP-88, token-scope). A scope with another length, a script given as one byte string, an empty list, or a chunk that is not a byte string of that size makes the registration `invalid`. A stake pool scope must have exactly two elements.

Verdicts are stored. When a release changes the validation rules it raises `RULES_VERSION` (`src/services/rejudge.ts`). At startup, before the first poll, Sentinel compares it with the version recorded in the database (table `sentinel_state`) and, when the recorded one is lower, judges every scope again from its stored payloads, in chain order by stored block height and index. Where a scope has two or more registrations in one block and their indexes are not all stored, the indexes are learned through the provider's lookup, as the rollback check does. Each scope is judged in its own transaction. A scope that fails, or whose order inside a block cannot be learned (no provider, or the lookup fails), keeps its stored verdicts while the others are judged. The version is recorded only when every scope was judged; until then the re-judge is retried at each rollback check as well as at the next start. A recorded version above the code's (an older release running over a newer database) is set back to the code's version with a warning and nothing is judged. A later upgrade then judges again. Each row whose status changes is logged at warn level, and each row whose scope or errors change without a status change at info level. Rows whose payload was never stored and rows taken out of service by a rollback keep their state.

### Latest registration and Calidus status

`GET /certificates/latest?scope=policy|pool&id=<hex>[&slot=<n>]` returns the valid registration with the highest nonce for one scope, as `{ "data": <record> }`. A scope is its type and its id together, so a policy id and a pool id never answer for each other, and the nonce floor of a scope counts only the registrations of that type. `scope` is required, and a missing or other value is answered 400. `id` is 56 hex characters (28 bytes), with or without a `0x` prefix, in either case; `slot` is a non-negative integer of at most 15 digits. Anything else is answered 400. With `slot`, only registrations at or before that slot count. When the scope has no valid registration the answer is 404. Answers are cached for 60 seconds per scope type, id and slot, at most 1000 entries, and the cache is dropped as soon as the store is written to. A repeat answer from the cache carries `"cached": true`. `data` and `calidus` are computed from one read of the scope's rows.

`GET /certificates` takes `scopeId` and `scopeType` (`policy` or `pool`) among its filters. With `scopeId` alone it returns the rows of every scope type that has that id; give `scopeType` to get one. An unknown `scopeType` is answered 400.

Valid registrations of a scope are ordered by nonce (CIP-151, 7. Calidus Key: the highest nonce valid registration is the active one). Block height, then position in the block, then slot, only break a tie between equal nonces, which valid rows of one scope do not have.

For `scope=pool` the response also carries a `calidus` object. Only a valid version 2 registration changes it:

| Field | Meaning |
|-------|---------|
| `status` | `none` (no valid registration of the pool has set a key; an unknown pool is a 404, not `none`), `active`, or `revoked` |
| `key` | The Calidus public key in hex; only when `active` |
| `id` | The bech32 Calidus id: human-readable part `calidus`, data `0xa1` followed by the blake2b-224 hash of the key (CIP-151, Bech32 Encoding); only when `active` |
| `txHash`, `nonce` | The registration that set the status; absent when `none` |

A registration with a key sets it. A registration without key 7 leaves the status as it was. A key of 32 zero bytes revokes: the status is `revoked` and no key is served until a later valid registration sets one. An invalid, unparsed or rolled back registration never changes the status. Policy scopes carry no `calidus` object, by choice: a native-script scope's Calidus key has no id (CIP-151 defines the id for stake pools only).

Read the Calidus key only from `calidus`, never from `data`. The record in `data` still carries the registration's own key 7 in its parsed payload. On a revoking registration that is the all-zero key, and an Ed25519 verifier that does not reject that key accepts forged signatures for it, so treating it as a key would let anyone pass as the pool. On a registration without key 7, or an older one, `data` holds no key or a key that has since been replaced.

A pool's retirement does not change the status: a retired pool's key is still reported `active`.

A native-script registration is valid only when its policy id equals the blake2b-224 hash of `0x00` followed by the concatenated script chunks (CIP-88, 1. Scope); otherwise it is `invalid` with "policy id does not match the script hash".

## Notes

- Postgres data is stored in the `pgdata` named volume. Remove it with `docker volume rm sentinel_pgdata` if you need a clean DB.
- Services use `restart: unless-stopped` semantics if you add them to `docker-compose.yml`, or simply rerun `docker compose up -d` after a reboot.

