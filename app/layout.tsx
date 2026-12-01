import type { Metadata } from "next";
import { cookies } from "next/headers";
import { languageCookie, parseLanguage, translate } from "@/lib/i18n";
import { LanguageProvider } from "./language";
import "./globals.css";

// 服务器生成页面时先从 Cookie 取语言；标题和页面内容因此能使用同一种语言。
async function savedLanguage() {
  return parseLanguage((await cookies()).get(languageCookie)?.value);
}

export async function generateMetadata(): Promise<Metadata> {
  const language = await savedLanguage();
  return {
    title: translate(language, "代码助手"),
    description: translate(language, "在浏览器里与本地代码助手对话、修改代码和审查改动。"),
  };
}

// 把服务器读到的语言交给 React。页面加载后，子组件通过 useLanguage 读取或切换语言。
export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const language = await savedLanguage();
  return <html lang={language}><body><LanguageProvider initialLanguage={language}>{children}</LanguageProvider></body></html>;
}
