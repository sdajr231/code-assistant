"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { languageCookie, translate, type Language, type Translator } from "@/lib/i18n";

type LanguageSettings = { language: Language; setLanguage: (language: Language) => void; t: Translator };
const LanguageContext = createContext<LanguageSettings | null>(null);

// 组件调用 t(...) 时使用这里的语言状态。切换后 React 会重新渲染，Cookie 负责记住下次打开时的选择。
export function LanguageProvider({ initialLanguage, children }: { initialLanguage: Language; children: ReactNode }) {
  const [language, setCurrentLanguage] = useState(initialLanguage);

  function setLanguage(next: Language) {
    document.cookie = `${languageCookie}=${next}; Path=/; Max-Age=31536000; SameSite=Lax`;
    document.documentElement.lang = next;
    document.title = translate(next, "代码助手");
    setCurrentLanguage(next);
  }

  return <LanguageContext.Provider value={{ language, setLanguage, t: (message, values) => translate(language, message, values) }}>
    {children}
  </LanguageContext.Provider>;
}

export function useLanguage() {
  const settings = useContext(LanguageContext);
  if (!settings) throw new Error("LanguageProvider is required.");
  return settings;
}
