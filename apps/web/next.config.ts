import type { NextConfig } from "next"

const nextConfig: NextConfig = {
  experimental: {
    // Leave room for form encoding around the API's default 1 MiB source text limit.
    serverActions: { bodySizeLimit: "2mb" },
  },
}

export default nextConfig
