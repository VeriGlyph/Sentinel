import { readFileSync } from 'fs';
import path from 'path';
import { loadConfig } from '../src/config';

// The settings the application reads reach it only if both compose files pass them on.

const root = path.join(__dirname, '..');
const example = readFileSync(path.join(root, '.env.example'), 'utf8');
const names = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
const infra = new Set(['PORT', 'DATABASE_URL', 'DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'DOMAIN', 'LE_EMAIL']);

describe.each(['deploy/compose.yml', 'docker-compose.yml'])('%s', (file) => {
  const text = readFileSync(path.join(root, file), 'utf8');

  it('passes every provider setting of .env.example to the api', () => {
    const missing = names.filter((n) => !infra.has(n) && !new RegExp(`^\\s+${n}: \\$\\{${n}[:?}-]`, 'm').test(text));
    expect(missing).toEqual([]);
  });

  it('has no default for PROVIDER, so a .env with neither PROVIDER nor PROVIDERS runs Blockfrost alone', () => {
    expect(text).toMatch(/^\s+PROVIDER: \$\{PROVIDER:-\}$/m);
    expect(text).toMatch(/^\s+PROVIDERS: \$\{PROVIDERS:-\}$/m);
  });
});

describe('what compose hands over when a setting is empty', () => {
  const base = { BLOCKFROST_PROJECT_ID: 'p', BLOCKFROST_NETWORK: 'preprod', KOIOS_NETWORK: '', DEMETER_API_KEY: '', DEMETER_NETWORK: '', PROVIDER_COOLDOWN_MS: '' };
  it('treats an empty PROVIDER and PROVIDERS as unset', () => {
    const c = loadConfig({ ...base, PROVIDER: '', PROVIDERS: '' });
    expect(c.provider).toBe('blockfrost');
    expect(c.providers).toBeUndefined();
  });
  it('lets PROVIDERS alone select the list when PROVIDER is empty', () => {
    const c = loadConfig({ ...base, PROVIDER: '', PROVIDERS: 'koios,blockfrost', KOIOS_NETWORK: 'preprod' });
    expect(c.providers).toEqual(['koios', 'blockfrost']);
  });
});

describe('PROVIDER_MAX_LAG_SECONDS', () => {
  const env = { PROVIDERS: 'koios,demeter', KOIOS_NETWORK: 'preprod', DEMETER_NETWORK: 'preprod', DEMETER_API_KEY: 'k' };
  it.each(['0', '30', '59'])('is rejected at %s', (v) => {
    expect(() => loadConfig({ ...env, PROVIDER_MAX_LAG_SECONDS: v })).toThrow(/PROVIDER_MAX_LAG_SECONDS/);
  });
  it('accepts 60 and the default', () => {
    expect(loadConfig({ ...env, PROVIDER_MAX_LAG_SECONDS: '60' }).failover?.maxLagSeconds).toBe(60);
    expect(loadConfig(env).failover?.maxLagSeconds).toBe(600);
  });
});
