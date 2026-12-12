export interface ParsedPatch {
  /** Line numbers in the NEW file that were added or modified */
  addedLines: Set<number>;
  /** Removed lines with their OLD line numbers */
  removedLines: Array<{ line: number; text: string }>;
  addedText: Array<{ line: number; text: string }>;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parsePatch(patch: string | undefined): ParsedPatch {
  const result: ParsedPatch = { addedLines: new Set(), removedLines: [], addedText: [] };
  if (!patch) return result;
  let oldLine = 0;
  let newLine = 0;
  for (const raw of patch.split("\n")) {
    const m = HUNK.exec(raw);
    if (m) {
      oldLine = Number(m[1]);
      newLine = Number(m[3]);
      continue;
    }
    if (raw.startsWith("+++") || raw.startsWith("---")) continue;
    if (raw.startsWith("+")) {
      result.addedLines.add(newLine);
      result.addedText.push({ line: newLine, text: raw.slice(1) });
      newLine++;
    } else if (raw.startsWith("-")) {
      result.removedLines.push({ line: oldLine, text: raw.slice(1) });
      oldLine++;
    } else if (raw.startsWith("\\")) {
      // "\ No newline at end of file"
    } else {
      oldLine++;
      newLine++;
    }
  }
  return result;
}

/** True if any line in [start, end] (inclusive, new-file numbering) was touched by the patch */
export function rangeTouched(parsed: ParsedPatch, start: number, end = start): boolean {
  for (let l = start; l <= end; l++) if (parsed.addedLines.has(l)) return true;
  return false;
}
