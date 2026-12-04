import { parseConfirmMs, parsePageSize } from '../src/config';

describe('parsePageSize', () => {
  it.each([
    ['50', 50],
    ['100', 100],
    [undefined, undefined],
    ['', undefined],
  ])('reads %p as %p without a warning', (raw, expected) => {
    const warn = jest.fn();
    expect(parsePageSize(raw as string | undefined, warn)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['0', '-5', 'abc', '2.5', 'NaN'])('falls back to the default with a warning for %p', (raw) => {
    const warn = jest.fn();
    expect(parsePageSize(raw, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('parseProvider', () => {
  const { parseProvider } = require('../src/config');
  it.each([[undefined, 'blockfrost'], ['', 'blockfrost'], ['blockfrost', 'blockfrost'], ['koios', 'koios'], [' Koios ', 'koios']])(
    'reads %p as %p',
    (raw, expected) => {
      expect(parseProvider(raw)).toBe(expected);
    }
  );
  it('stops startup for an unknown name', () => {
    expect(() => parseProvider('demeter')).toThrow(/PROVIDER/);
  });
});

describe('loadConfig', () => {
  const { loadConfig } = require('../src/config');
  it('defaults to blockfrost and does not need Koios settings', () => {
    expect(loadConfig({}).provider).toBe('blockfrost');
  });
  it('builds the Koios settings from KOIOS_ values, falling back to the Blockfrost network', () => {
    const c = loadConfig({ PROVIDER: 'koios', BLOCKFROST_NETWORK: 'preprod', BLOCKFROST_START_HEIGHT: '5', KOIOS_RATE_LIMIT: '3' });
    expect(c.koios).toMatchObject({ network: 'preprod', startHeight: 5, rateLimitPerSecond: 3 });
    expect(loadConfig({ PROVIDER: 'koios', KOIOS_NETWORK: 'mainnet', BLOCKFROST_NETWORK: 'preprod' }).koios.network).toBe('mainnet');
  });
  it('stops startup for koios without a network, with a bad network, or an unknown provider', () => {
    expect(() => loadConfig({ PROVIDER: 'koios' })).toThrow(/network|NETWORK/);
    expect(() => loadConfig({ PROVIDER: 'koios', KOIOS_NETWORK: 'testnet' })).toThrow(/KOIOS_NETWORK/);
    expect(() => loadConfig({ PROVIDER: 'nope' })).toThrow(/PROVIDER/);
  });
  it.each(['0', 'abc', '-1', 'NaN'])('rejects a rate limit of %p for both providers', (raw) => {
    expect(() => loadConfig({ BLOCKFROST_RATE_LIMIT: raw })).toThrow(/BLOCKFROST_RATE_LIMIT/);
    expect(() => loadConfig({ PROVIDER: 'koios', KOIOS_NETWORK: 'preprod', KOIOS_RATE_LIMIT: raw })).toThrow(/KOIOS_RATE_LIMIT/);
  });
  it('ignores Koios settings unless PROVIDER=koios', () => {
    expect(() => loadConfig({ KOIOS_RATE_LIMIT: '0', KOIOS_NETWORK: 'bad' })).not.toThrow();
  });
  it('names the Koios variable when its page size is unusable', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    loadConfig({ PROVIDER: 'koios', KOIOS_NETWORK: 'preprod', KOIOS_PAGE_SIZE: 'x' });
    expect(warn.mock.calls[0][0]).toMatch(/KOIOS_PAGE_SIZE/);
    warn.mockRestore();
  });
});

describe('parseConfirmMs', () => {
  it.each([
    ['60000', 60000],
    ['900000', 900000],
    ['21600000', 21600000],
    [undefined, 900000],
    ['', 900000],
  ])('reads %p as %p without a warning', (raw, expected) => {
    const warn = jest.fn();
    expect(parseConfirmMs(raw as string | undefined, warn)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['59999', '21600001', '1e6', '0x10000', '-900000', ' 900000', '900000.5', 'abc'])('uses the default with a warning for %p', (raw) => {
    const warn = jest.fn();
    expect(parseConfirmMs(raw, warn)).toBe(900000);
    expect(warn).toHaveBeenCalled();
  });
});
