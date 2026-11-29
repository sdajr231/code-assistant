import type { NextConfig } from "next";

const config: NextConfig = {
  devIndicators: false,
  outputFileTracingExcludes: {
    "/*": ["./.agent-data/**/*", "./.env.local"],
  },
};

export default config;
