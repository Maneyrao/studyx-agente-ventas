/** @type {import('next').NextConfig} */
const nextConfig = {
  // Production resolves the real portable engine; runtime stubs remain test-only.
  typescript: { tsconfigPath: 'tsconfig.whatsapp-direct.json' },
  serverExternalPackages: ['postgres'],
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
