export function integrationDatabaseIsRequired(env: NodeJS.ProcessEnv): boolean {
  return env.CI === 'true' || env.STUDYX_REQUIRE_INTEGRATION_DB === 'true';
}
