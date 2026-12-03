import type { NextConfig } from "next";
import { resolve } from "node:path";
import baseConfig from "./next.base.config";

const config: NextConfig = {
  ...baseConfig,
  output: "standalone",
  outputFileTracingRoot: resolve(process.cwd(), "../.."),
};

export default config;
