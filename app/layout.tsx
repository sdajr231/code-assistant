import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "代码助手",
  description: "在浏览器里与本地代码助手对话、修改代码和审查改动。",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="zh-CN"><body>{children}</body></html>;
}
