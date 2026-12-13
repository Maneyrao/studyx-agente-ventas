import { describe, expect, it } from 'vitest';
import { integrationDatabaseIsRequired } from '../../setup/require-integration-db';

describe('integrationDatabaseIsRequired', () => {
  it('is required in CI or when explicitly requested', () => {
    expect(integrationDatabaseIsRequired({ CI: 'true' })).toBe(true);
    expect(integrationDatabaseIsRequired({ STUDYX_REQUIRE_INTEGRATION_DB: 'true' })).toBe(true);
  });

  it('keeps the local silent skip otherwise', () => {
    expect(integrationDatabaseIsRequired({})).toBe(false);
    expect(integrationDatabaseIsRequired({ CI: 'false', STUDYX_REQUIRE_INTEGRATION_DB: '1' })).toBe(false);
  });
});
