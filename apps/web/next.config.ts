import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Consume the @meble/shared workspace package directly from source
  // (no build step), so schemas stay in sync with both sides of the app.
  transpilePackages: ["@meble/shared"],
};

export default nextConfig;
