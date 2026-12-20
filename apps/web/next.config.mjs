/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  ...(process.env.DOCKER_BUILD === 'true' ? { output: 'standalone' } : {}),
  serverExternalPackages: ['pg', 'express', 'cors', 'helmet', 'jsonwebtoken', 'dotenv'],
  outputFileTracingIncludes: {
    '/api/[[...path]]': [
      '../../prompts/**/*',
      '../../data/knowledge_corpus.json',
      '../../apps/api/dist/**/*',
    ],
  },
  webpack: (config, { isServer }) => {
    if (isServer) {
      config.externals = [...(config.externals || []), 'node:sqlite'];
    }
    return config;
  },
};

export default nextConfig;
