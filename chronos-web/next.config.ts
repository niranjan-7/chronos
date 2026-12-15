import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  outputFileTracingRoot: path.join(__dirname),
  devIndicators: false,
  // lets the Playwright run build into its own directory (NEXT_DIST_DIR=.next-e2e)
  distDir: process.env.NEXT_DIST_DIR || '.next',
  experimental: {
    cpus: 1,
  },
};

export default nextConfig;
