import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { dataRoot } from "./settings";

const memorySchema = z.object({
  sessionId: z.uuid(),
  turnId: z.number().int().positive(),
  items: z.array(z.object({
    kind: z.enum(["preference", "approved-task", "verified-change"]),
    text: z.string().min(1).max(700),
  })).max(3),
});
type Memory = z.infer<typeof memorySchema>;

const namePattern = /^[\da-z]{10}-[a-f\d-]{36}-\d+\.json$/;
const stopWords = new Set(["the", "this", "that", "for", "with", "please", "make", "what", "how", "use", "and", "帮我", "请你", "一下", "这个", "怎么", "现在", "什么"]);

function keywords(text: string) {
  const latin = text.toLowerCase().match(/[a-z\d_./-]{2,}/g) ?? [];
  const han = Array.from(text.matchAll(/(?=(\p{Script=Han}{2}))/gu), (match) => match[1]);
  return new Set([...latin, ...han].filter((word) => !stopWords.has(word)));
}

function directory(sessionId: string, projectId?: string) {
  const id = z.uuid().parse(projectId ?? sessionId);
  return path.join(dataRoot, "memory", (projectId ? "project-" : "session-") + id);
}

// 只接受明确的记忆请求；普通工具结果和模型生成的事实不进入长期记忆。
export function explicitPreference(prompt: string) {
  const match = /^(?:请(?:帮我)?记住[:：，\s]*|记住[:：，\s]+|remember(?: that)?[:\s]+)([\s\S]+)$/i.exec(prompt.trim());
  return match?.[1];
}

export async function recallMemory(sessionId: string, projectId: string | undefined, prompt: string) {
  const terms = keywords(prompt);
  if (!terms.size) return [];
  const root = directory(sessionId, projectId);
  const files = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const memories = await Promise.all(files.filter((file) => namePattern.test(file)).sort().slice(-96).reverse().map(async (file) => {
    try {
      return memorySchema.parse(JSON.parse(await readFile(path.join(root, file), "utf8")));
    } catch {
      return null;
    }
  }));
  const seen = new Set<string>();
  return memories.filter((entry) => entry !== null).flatMap((entry) => entry.items.flatMap((item) => {
    const matches = [...keywords(item.text)].filter((term) => terms.has(term)).length;
    if (!matches || seen.has(item.text)) return [];
    seen.add(item.text);
    return [{ ...item, sourceSessionId: entry.sessionId, sourceTurnId: entry.turnId, matches }];
  })).sort((a, b) => b.matches - a.matches).slice(0, 4).map(({ matches: _matches, ...item }) => item);
}

export async function saveMemory(projectId: string | undefined, record: Memory) {
  const items = record.items.flatMap(({ kind, text }) => {
    // 不从密码、授权头、令牌或密钥相关文本提取长期记忆。
    if (/\b(?:secret|password|api[_ -]?key|access[_ -]?token|bearer)\b|密码|密钥|令牌|-----BEGIN/i.test(text)) return [];
    const cleaned = text.replace(/\s+/g, " ").trim().slice(0, 700);
    return cleaned ? [{ kind, text: cleaned }] : [];
  });
  if (!items.length) return 0;
  const validated = memorySchema.parse({ ...record, items });
  const root = directory(record.sessionId, projectId);
  await mkdir(root, { recursive: true });
  const stamp = Date.now().toString(36).padStart(10, "0");
  const target = path.join(root, stamp + "-" + record.sessionId + "-" + record.turnId + ".json");
  const temporary = target + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(validated), { encoding: "utf8", flag: "wx" });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return items.length;
}
