// node scripts/ci/comment-gate.mjs [range]   (default: from the merge base with origin/main to HEAD)
// Spec: https://docs.ideaplaces.com/way-of-working/checks-over-prose (Comments)
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const SOURCE = /^(src\/(?!lib\/test\/).*|[^/]+)(?<!\.test)\.(ts|tsx|mjs|js)$/;
const DIRECTIVES_ONLY = /^(tests|scripts|src)\/.*\.(ts|tsx|mjs|js)$/;
const GENERATED = /\.generated\./;
const COMMENT = /^\s*(\/\/|\/\*|\*|\{\/\*)/;
const LINK = /https?:\/\/\S+|docs\.ideaplaces\.com\/\S+/;
const DISABLE = /(^|[^"'`\w])(\/\/|\/\*)\s*eslint-disable(-next-line|-line)?\b/;
const TS_DIRECTIVE = /(^|[^"'`\w])\/\/\s*@ts-(expect-error|ignore)\b/;
const TRAILING = /[;,)}\]]\s+\/\/\s|\{\/\*/;
const INLINE_CONFIG = /(^|[^"'`\w])(\/\/|\/\*)\s*eslint\s+[@\w/-]+\s*:|^\s*\*?\s*eslint\s+[@\w/-]+\s*:/;
const INNER_DISABLE = /^\s*\*?\s*eslint-(disable|enable)(-next-line|-line)?\b/;
const REASON = / -- (?!\*\/)[^*]*\w/;
const ALWAYS_ALLOWED = /^\s*(\/\/\/ <reference|\/\/ @vitest-environment|\/\*\s*webpack|\/\/ prettier-ignore)/;

export const MESSAGES = {
  inlineConfig:
    "an inline lint configuration. It switches a ban off for the whole file, out of sight. Fix the cause the rule names; a rule that is wrong for a whole folder is changed in eslint.config.mjs, where it is reviewed.",
  comment:
    "a new comment. Comments go stale, nothing enforces them, and a comment that explains a shortcut teaches the next agent to copy it. Put the why where it is enforced: a lint rule's message, a test's name, the spec. Keep a comment only for what none of those can carry (an external constraint, a counterintuitive algorithm), with a link to its source: the spec, the incident, the upstream bug.",
  disable:
    "a lint disable without a reason. Fix the cause the rule names; if the rule is wrong here, say why after ` -- `, so the exception can be challenged.",
  tsDirective:
    "a type directive without a reason. Fix the type; if the compiler is wrong here, say why after ` -- `.",
};

export function addedLines(diff) {
  const lines = [];
  const raws = diff.split("\n");
  let file = null;
  let line = 0;
  for (let i = 0; i < raws.length; i += 1) {
    const raw = raws[i];
    if (raw.startsWith("--- ") && raws[i + 1]?.startsWith("+++ ")) {
      const target = raws[i + 1];
      file = target.startsWith("+++ b/") ? target.slice(6) : null;
      i += 1;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (!file) continue;
    if (raw.startsWith("+")) {
      lines.push({ file, line, text: raw.slice(1) });
      line += 1;
    } else if (!raw.startsWith("-") && !raw.startsWith("diff ") && !raw.startsWith("index ")) {
      line += 1;
    }
  }
  return lines;
}

export function findings(diff) {
  const result = [];
  let block = [];
  const flush = () => {
    if (block.length > 0 && !block.some((l) => LINK.test(l.text))) {
      result.push({ file: block[0].file, line: block[0].line, kind: "comment" });
    }
    block = [];
  };
  let previous = null;
  let inBlock = false;
  for (const added of addedLines(diff).filter((l) => (SOURCE.test(l.file) || DIRECTIVES_ONLY.test(l.file)) && !GENERATED.test(l.file))) {
    const { text } = added;
    if (INLINE_CONFIG.test(text)) {
      result.push({ ...added, kind: "inlineConfig" });
      continue;
    }
    if (!SOURCE.test(added.file)) {
      if ((DISABLE.test(text) || INNER_DISABLE.test(text)) && !REASON.test(text)) result.push({ ...added, kind: "disable" });
      if (TS_DIRECTIVE.test(text) && !REASON.test(text)) result.push({ ...added, kind: "tsDirective" });
      continue;
    }
    const contiguous = previous && previous.file === added.file && previous.line + 1 === added.line;
    if (!contiguous) {
      flush();
      inBlock = false;
    }
    previous = added;
    if (inBlock) {
      block.push(added);
      if (text.includes("*/")) inBlock = false;
      continue;
    }
    if (DISABLE.test(text) || INNER_DISABLE.test(text)) {
      if (!REASON.test(text)) result.push({ ...added, kind: "disable" });
      flush();
      continue;
    }
    if (TS_DIRECTIVE.test(text)) {
      if (!REASON.test(text)) result.push({ ...added, kind: "tsDirective" });
      flush();
      continue;
    }
    if (ALWAYS_ALLOWED.test(text) || !(COMMENT.test(text) || TRAILING.test(text))) {
      flush();
      continue;
    }
    if (/^\s*(\/\*|\{\/\*|\/\/)/.test(text) && block.length > 0 && block[block.length - 1].text.includes("*/")) flush();
    block.push(added);
    if (/\/\*/.test(text) && !text.includes("*/")) inBlock = true;
  }
  flush();
  return result.map(({ file, line, kind }) => ({ file, line, kind }));
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function main() {
  const range = process.argv[2] ?? `${git("merge-base", "HEAD", "origin/main").trim()}..HEAD`;
  const diff = git("diff", "-U0", "--no-color", "--no-ext-diff", range, "--", "src", "tests", "scripts", "*.ts", "*.mjs", "*.cjs");
  const found = findings(diff);
  for (const { file, line, kind } of found) console.error(`${file}:${line}: ${MESSAGES[kind]}`);
  console.log(`comment-gate: ${found.length} finding(s) in ${range}`);
  process.exit(found.length > 0 ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
