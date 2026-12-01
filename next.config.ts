import type { NextConfig } from "next";

const config: NextConfig = {
  devIndicators: false,
  // 服务端打包时排除本机的对话记录、工作目录和环境密钥文件。
  outputFileTracingExcludes: {
    "/*": ["./.agent-data/**/*", "./.env.local"],
  },
};

export default config;
