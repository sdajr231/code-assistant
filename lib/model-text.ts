const toolMarker = /<\s*\/?\s*[|｜]\s*[|｜]\s*DSML\s*[|｜]\s*[|｜]/i;
const markerPrefix = "<||DSML||";

function normalizePrefix(text: string) {
  return text.replace(/[\s｜]/g, (character) => character === "｜" ? "|" : "")
    .replace(/^<\//, "<").toUpperCase();
}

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

export function stripToolMarkup(text: string) {
  const filter = createModelTextFilter();
  return filter.push(text) + filter.finish();
}
