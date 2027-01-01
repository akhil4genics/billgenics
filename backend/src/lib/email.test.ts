import { describe, expect, it } from 'vitest';
import { parseFromAddress } from './email';

describe('parseFromAddress', () => {
  it('splits a display name from the address', () => {
    expect(parseFromAddress('BillGenics <noreply@billgenics.com>')).toEqual({
      address: 'noreply@billgenics.com',
      name: 'BillGenics',
    });
    expect(parseFromAddress('"BillGenics" <noreply@billgenics.com>')).toEqual({
      address: 'noreply@billgenics.com',
      name: 'BillGenics',
    });
  });

  it('accepts a bare address', () => {
    expect(parseFromAddress(' noreply@billgenics.com ')).toEqual({ address: 'noreply@billgenics.com' });
    expect(parseFromAddress('<noreply@billgenics.com>')).toEqual({ address: 'noreply@billgenics.com' });
  });
});
