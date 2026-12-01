import { createHash } from "node:crypto";
import { OpenAIEmbeddings } from "@langchain/openai";
import { Client } from "pg";
import type { RuntimeSettings } from "./settings";
import type { RepositoryIndex } from "./types";
import { repositoryIndexFiles, repositoryRevision } from "./workspace";
import { withoutAutomaticTracing } from "./tracing";

// 索引保存文件路径、起始行、原文和向量；命中后可以带着出处把这段代码交给模型。
type SourceChunk = { file: string; line: number; content: string };
type IndexedChunk = SourceChunk & { embedding: number[] };
const chunkLimit = 700;
const indexTable = "coding_agent_repository_indexes";
const chunkTable = "coding_agent_repository_chunks";

export class RepositoryIndexError extends Error {}

export function canIndex(settings: RuntimeSettings) {
  return Boolean(settings.databaseUrl && settings.repositoryPath && settings.embeddingsBaseUrl && settings.embeddingsModel);
}

function embeddings(settings: RuntimeSettings) {
  return new OpenAIEmbeddings({
    model: settings.embeddingsModel,
    apiKey: settings.embeddingsApiKey || "local",
    maxRetries: 0,
    timeout: 30_000,
    configuration: {
      baseURL: settings.embeddingsBaseUrl,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        if (!settings.embeddingsApiKey) headers.delete("authorization");
        return fetch(input, { ...init, headers, redirect: "error" });
      },
    },
  });
}

// 每次操作单独建连接，用完即关；连接和查询都设超时，避免拖住会话。
async function withDatabase<T>(url: string, run: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000, query_timeout: 30_000 });
  try {
    await client.connect();
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

// 索引绑定仓库、提交和向量模型配置。切换提交或向量服务后，会查询另一个索引。
async function keyFor(root: string, settings: RuntimeSettings) {
  const { gitDirectory, commit } = await repositoryRevision(root);
  const key = createHash("sha256").update(JSON.stringify([
    gitDirectory, commit, settings.embeddingsBaseUrl, settings.embeddingsModel,
  ])).digest("hex");
  return { key, commit };
}

// 按字符切分源码，尽量在换行处分段。相邻片段保留重叠文本，并跟踪起始行以便定位。
function* splitSource(file: string, text: string) {
  let line = 1;
  let from = 0;
  while (from < text.length) {
    const limit = Math.min(text.length, from + 1400);
    const newline = text.lastIndexOf("\n", limit - 1);
    const end = limit < text.length && newline > from + 700 ? newline + 1 : limit;
    const content = text.slice(from, end);
    if (content.trim()) yield { file, line, content };
    if (end === text.length) break;
    const next = end - 160;
    line += text.slice(from, next).split("\n").length - 1;
    from = next;
  }
}

function missingTable(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "42P01";
}

// 设置页用它显示当前提交的索引状态；数据库还没有建表时返回空结果。
export async function indexStatus(settings: RuntimeSettings): Promise<RepositoryIndex | null> {
  if (!canIndex(settings)) return null;
  const { key } = await keyFor(settings.repositoryPath, settings);
  try {
    return await withDatabase(settings.databaseUrl, async (db) => {
      const result = await db.query<RepositoryIndex>(
        `SELECT commit_sha AS "commit", files, chunks, indexed_at AS "indexedAt" FROM ${indexTable} WHERE index_key = $1`, [key],
      );
      return result.rows[0] ?? null;
    });
  } catch (error) {
    if (missingTable(error)) return null;
    throw error;
  }
}

// 同一进程只允许一个索引任务，防止并发重建互相覆盖。
const indexing = globalThis as typeof globalThis & { codingAgentIndexInProgress?: boolean };

// 建索引分两步：先为已提交的源码片段批量生成向量，再把向量和元数据一起写进数据库。
export async function buildRepositoryIndex(settings: RuntimeSettings, signal: AbortSignal): Promise<RepositoryIndex> {
  if (!canIndex(settings)) throw new RepositoryIndexError("请先选择索引项目，并保存 PostgreSQL 连接串、向量 API 地址和向量模型。");
  if (indexing.codingAgentIndexInProgress) throw new RepositoryIndexError("已有索引任务正在运行。");
  indexing.codingAgentIndexInProgress = true;
  try {
    const { key, commit } = await keyFor(settings.repositoryPath, settings).catch(() => {
      throw new RepositoryIndexError("无法读取仓库提交。请检查路径并确认仓库已有提交。");
    });
    const chunks: SourceChunk[] = [];
    const fileNames = new Set<string>();
    for await (const { file, content } of repositoryIndexFiles(settings.repositoryPath, commit, signal)) {
      for (const chunk of splitSource(file, content)) {
        chunks.push(chunk);
        fileNames.add(file);
        if (chunks.length === chunkLimit) break;
      }
      if (chunks.length === chunkLimit) break;
    }
    if (!chunks.length) throw new RepositoryIndexError("当前提交没有可索引的代码或文档。");

    const model = embeddings(settings);
    const vectors: number[][] = [];
    // 每批返回的向量要能与输入片段一一对应；维度不一致时中止，避免写入无法互相比较的数据。
    for (let offset = 0; offset < chunks.length; offset += 24) {
      signal.throwIfAborted();
      const batch = chunks.slice(offset, offset + 24);
      const result = await withoutAutomaticTracing(() => model.embedDocuments(batch.map(({ file, content }) => file + "\n" + content))).catch(() => {
        throw new RepositoryIndexError("向量生成失败。请检查向量 API 地址、模型名称和密钥。");
      });
      if (result.length !== batch.length || result.some((vector) =>
        !vector.length || vector.length !== (vectors[0] ?? result[0]).length || vector.some((number) => !Number.isFinite(number)),
      )) throw new RepositoryIndexError("向量服务返回了不一致的数据。");
      vectors.push(...result);
    }
    signal.throwIfAborted();
    const metadata = { commit, files: fileNames.size, chunks: chunks.length, indexedAt: new Date().toISOString() };
    await withDatabase(settings.databaseUrl, async (db) => {
      await db.query("BEGIN");
      // 索引元数据和片段一起提交事务，防止重建失败后读到只更新了一半的索引。
      try {
        await db.query(`CREATE TABLE IF NOT EXISTS ${indexTable} (
          index_key text PRIMARY KEY, commit_sha text NOT NULL, files integer NOT NULL,
          chunks integer NOT NULL, indexed_at timestamptz NOT NULL
        )`);
        await db.query(`CREATE TABLE IF NOT EXISTS ${chunkTable} (
          index_key text REFERENCES ${indexTable}(index_key) ON DELETE CASCADE, position integer,
          file text NOT NULL, line integer NOT NULL, content text NOT NULL, embedding real[] NOT NULL,
          PRIMARY KEY (index_key, position)
        )`);
        await db.query(`INSERT INTO ${indexTable} (index_key, commit_sha, files, chunks, indexed_at)
          VALUES ($1, $2, $3, $4, $5) ON CONFLICT (index_key) DO UPDATE
          SET files = EXCLUDED.files, chunks = EXCLUDED.chunks, indexed_at = EXCLUDED.indexed_at`,
        [key, metadata.commit, metadata.files, metadata.chunks, metadata.indexedAt]);
        await db.query(`DELETE FROM ${chunkTable} WHERE index_key = $1`, [key]);
        for (let offset = 0; offset < chunks.length; offset += 24) {
          signal.throwIfAborted();
          const values: unknown[] = [];
          const rows = chunks.slice(offset, offset + 24).map((chunk, i) => {
            values.push(key, offset + i, chunk.file, chunk.line, chunk.content, vectors[offset + i]);
            return "(" + Array.from({ length: 6 }, (_, j) => "$" + (i * 6 + j + 1)).join(",") + ")";
          });
          await db.query(`INSERT INTO ${chunkTable} (index_key, position, file, line, content, embedding) VALUES ${rows.join(",")}`, values);
        }
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }).catch(() => {
      signal.throwIfAborted();
      throw new RepositoryIndexError("无法写入 PostgreSQL。请检查连接串，以及数据库账户的建表和写入权限。");
    });
    return metadata;
  } finally {
    indexing.codingAgentIndexInProgress = false;
  }
}

// 余弦相似度衡量两个向量的方向接近程度，供后面按相关性排序。
function similarity(left: number[], right: number[]) {
  if (left.length !== right.length) return -1;
  let product = 0, leftNorm = 0, rightNorm = 0;
  for (let i = 0; i < left.length; i++) {
    product += left[i] * right[i];
    leftNorm += left[i] ** 2;
    rightNorm += right[i] ** 2;
  }
  return product / Math.sqrt(leftNorm * rightNorm) || 0;
}

// 把用户问题转换成向量，在应用内与当前提交的片段逐个比较，最多返回五段原文及位置。
export async function retrieveRepositoryContext(settings: RuntimeSettings, root: string, prompt: string, signal: AbortSignal) {
  if (!canIndex(settings)) return [];
  const { key } = await keyFor(root, settings);
  const rows = await withDatabase(settings.databaseUrl, async (db) => {
    const result = await db.query<IndexedChunk>(
      `SELECT file, line, content, embedding FROM ${chunkTable} WHERE index_key = $1 LIMIT $2`, [key, chunkLimit],
    );
    return result.rows;
  }).catch((error: unknown) => {
    if (missingTable(error)) return [];
    throw error;
  });
  if (!rows.length) return [];
  signal.throwIfAborted();
  const query = await withoutAutomaticTracing(() => embeddings(settings).embedQuery(prompt.slice(0, 4000)));
  signal.throwIfAborted();
  return rows.map((row) => ({ row, score: similarity(row.embedding, query) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score).slice(0, 5).map(({ row: { file, line, content } }) => ({ file, line, content }));
}
