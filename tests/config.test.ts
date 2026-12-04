import { parsePageSize } from '../src/config';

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
