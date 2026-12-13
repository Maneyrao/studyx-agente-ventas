export function integrationDatabaseIsRequired(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.CI === 'true' || env.STUDYX_REQUIRE_INTEGRATION_DB === 'true';
}
