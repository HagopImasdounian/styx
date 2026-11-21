import {describe, expect, it} from 'vitest';

import {requireCustomerAccount} from '~/lib/customer.server';

describe('requireCustomerAccount (S-6)', () => {
  const noAccounts = {} as never;

  it('404s on a locale segment that is not a market', () => {
    let thrown: unknown;
    try {
      requireCustomerAccount(noAccounts, {locale: '\\evil.example'});
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(404);
    expect((thrown as Response).headers.get('Location')).toBeNull();
  });

  it('still redirects home with no locale when accounts are off', () => {
    let thrown: unknown;
    try {
      requireCustomerAccount(noAccounts, {});
    } catch (e) {
      thrown = e;
    }
    expect((thrown as Response).headers.get('Location')).toBe('/');
  });
});
