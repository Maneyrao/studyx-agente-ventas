/**
 * Two deployments can share one database and workspace, each serving its own WhatsApp line.
 * Background workers only touch rows of their own line: a row belongs here when its Meta route uses
 * `phoneNumberId`; rows without a Meta route belong to the deployment that owns legacy routes.
 * `phoneNumberId` null (variable unset) applies no line filter, which is today's single-line behavior.
 */
export type DeploymentLine = { phoneNumberId: string | null; ownsLegacyRoutes: boolean };

export function loadDeploymentLine(env: Readonly<Record<string, string | undefined>> = process.env): DeploymentLine {
  return {
    phoneNumberId: env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim() || null,
    ownsLegacyRoutes: env.STUDYX_LEGACY_ROUTES_OWNER?.trim().toLowerCase() !== 'false',
  };
}
