import type { Metadata } from "next";
import { cookies } from "next/headers";
import { languageCookie, parseLanguage, translate } from "@/lib/i18n";
import { LanguageProvider } from "./language";
import "./globals.css";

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

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const language = await savedLanguage();
  return <html lang={language}><body><LanguageProvider initialLanguage={language}>{children}</LanguageProvider></body></html>;
}
