/**
 * Quote-aware tokenizer for MADBLOX_STUDIO_MCP_CMD.
 *
 * A naive whitespace split truncates quoted paths containing spaces
 * (e.g. `"/Users/me/My Helpers/StudioMCP"`), so this honours single
 * quotes (literal until the closing quote), double quotes (backslash
 * escapes only `"` and `\`), and backslash escapes outside quotes.
 * An unbalanced quote is an error the caller must surface loudly
 * instead of spawning a truncated path.
 */
export interface ParsedCommandLine {
  parts: string[];
  /** Set when quoting is unbalanced; `parts` is then empty. */
  error: string | null;
}

export function parseCommandLine(cmdLine: string): ParsedCommandLine {
  const parts: string[] = [];
  let current = "";
  let hasCurrent = false;
  let quote: string | null = null;

  const flush = (): void => {
    if (hasCurrent) {
      parts.push(current);
      current = "";
      hasCurrent = false;
    }
  };

  for (let i = 0; i < cmdLine.length; i += 1) {
    const ch = cmdLine.charAt(i);
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\" && i + 1 < cmdLine.length) {
        const next = cmdLine.charAt(i + 1);
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCurrent = true;
      continue;
    }
    if (ch === "\\" && i + 1 < cmdLine.length) {
      current += cmdLine.charAt(i + 1);
      hasCurrent = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    hasCurrent = true;
  }
  if (quote !== null) {
    return {
      parts: [],
      error: `unbalanced ${quote === "'" ? "single" : "double"} quote in MADBLOX_STUDIO_MCP_CMD: ${cmdLine}`,
    };
  }
  flush();
  return { parts, error: null };
}
