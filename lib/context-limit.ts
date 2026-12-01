const officialDeepSeekModels = new Set(["deepseek-flash", "deepseek-v4-pro"]);

// 优先使用用户填写的上限，再按官方服务地址和模型 ID 查询已知值。无法确定时，界面显示未知。
export function resolveContextLimit(baseUrl: string, model: string, configured: number | null) {
  if (!model.trim()) return null;
  if (configured !== null) return configured;
  // The official API lists a 1M context window for these model IDs.
  if (URL.parse(baseUrl.trim())?.origin === "https://api.deepseek.com" && officialDeepSeekModels.has(model.trim())) {
    return 1_048_576;
  }
  return null;
}
