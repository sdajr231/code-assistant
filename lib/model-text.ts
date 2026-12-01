const toolMarker = /<\s*\/?\s*[|｜]\s*[|｜]\s*DSML\s*[|｜]\s*[|｜]/i;
const markerPrefix = "<||DSML||";

// 模型可能输出全角竖线或多余空白，先还原成标准前缀再比较。
function normalizePrefix(text: string) {
  return text.replace(/[\s｜]/g, (character) => character === "｜" ? "|" : "")
    .replace(/^<\//, "<").toUpperCase();
}

// 模型有时会把工具协议标记混进正文。流式分片可能把标记切成两半，所以暂存可能的前缀再判断。
export function createModelTextFilter() {
  let tail = "";
  let containsToolMarkup = false;

  return {
    get containsToolMarkup() { return containsToolMarkup; },
    push(chunk: string) {
      if (containsToolMarkup) return "";
      const text = tail + chunk;
      tail = "";
      const marker = text.search(toolMarker);
      if (marker >= 0) {
        containsToolMarkup = true;
        return text.slice(0, marker);
      }

      const start = text.lastIndexOf("<");
      if (start >= 0 && markerPrefix.startsWith(normalizePrefix(text.slice(start)))) {
        tail = text.slice(start);
        return text.slice(0, start);
      }
      return text;
    },
    finish() {
      const remaining = tail;
      tail = "";
      if (normalizePrefix(remaining).startsWith("<||")) {
        containsToolMarkup = true;
        return "";
      }
      return remaining;
    },
  };
}

// 加载历史消息时也走同一过滤器，让重新打开会话时的正文与流式显示一致。
export function stripToolMarkup(text: string) {
  const filter = createModelTextFilter();
  return filter.push(text) + filter.finish();
}
