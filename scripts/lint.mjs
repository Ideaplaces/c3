// npm run lint            ESLint with every ban on (lint/bans.mjs), the past held by lint/baseline.json
// npm run lint:baseline   record the baseline after a sweep removed occurrences
// Spec: https://docs.ideaplaces.com/way-of-working/checks-over-prose (Baselines)
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { ESLint } from "eslint";
import { banIds, banOf, compareToBaseline, countBans, invalidCounts, raises, sortedBaseline } from "./lint-baseline.mjs";

const BASELINE = "lint/baseline.json";
const BANS = "lint/bans.mjs";
const root = process.cwd();
const update = process.argv.includes("--update-baseline");

const eslint = new ESLint();
const results = await eslint.lintFiles(["."]);
const counts = countBans(results, root);
const RAISED = "The baseline only shrinks: new code follows the ban, so fix these instead of recording them.";

function at(ref, path) {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}:${path}`], { stdio: "ignore" });
  } catch {
    return null;
  }
  return execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8" });
}

if (update) {
  const fatal = results.filter((result) => result.fatalErrorCount > 0).map((result) => result.filePath.slice(root.length + 1));
  if (fatal.length > 0) {
    console.error(`Not recorded: ${fatal.join(", ")} did not parse, and a file that does not parse would look swept.`);
    process.exit(1);
  }
  let previous = {};
  try {
    previous = JSON.parse(readFileSync(BASELINE, "utf8"));
  } catch {
    console.log(`${BASELINE} does not exist yet: recording the past of every ban.`);
  }
  const raised = raises(counts, previous, banIds(at("HEAD", BANS)));
  for (const { file, ban, now, allowed } of raised) console.error(`${file}: ${now} ${ban}, up from ${allowed}.`);
  if (raised.length > 0) {
    console.error(`Not recorded. ${RAISED}`);
    process.exit(1);
  }
  writeFileSync(BASELINE, `${JSON.stringify(sortedBaseline(counts), null, 2)}\n`);
  const total = Object.values(counts).reduce((sum, bans) => sum + Object.values(bans).reduce((a, b) => a + b, 0), 0);
  console.log(`${BASELINE}: ${total} existing occurrence(s) across ${Object.keys(counts).length} file(s)`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
const invalid = invalidCounts(baseline);
if (invalid.length > 0) {
  console.error(`${BASELINE} holds counts that are not whole numbers: ${invalid.join(", ")}. Record it with npm run lint:baseline.`);
  process.exit(1);
}
const base = process.env.LINT_BASE;
if (base) {
  const text = at(base, BASELINE);
  if (text === null) console.log(`${BASELINE} is new since ${base}; nothing to compare.`);
  const raised = text === null ? [] : raises(baseline, JSON.parse(text), banIds(at(base, BANS)));
  for (const { file, ban, now, allowed } of raised) console.error(`${BASELINE}: ${file} ${ban} raised from ${allowed} to ${now} since ${base}.`);
  if (raised.length > 0) {
    console.error(RAISED);
    process.exit(1);
  }
}
const { over, under } = compareToBaseline(counts, baseline);
const overKeys = new Set(over.map(({ file, ban }) => `${file}\0${ban}`));

const shown = results
  .map((result) => {
    const file = result.filePath.slice(root.length + 1);
    const messages = result.messages.filter((message) => {
      const ban = banOf(message);
      return ban === null || message.severity !== 2 || overKeys.has(`${file}\0${ban}`);
    });
    const errorCount = messages.filter((message) => message.severity === 2).length;
    const warningCount = messages.length - errorCount;
    return { ...result, messages, errorCount, warningCount, fatalErrorCount: 0, fixableErrorCount: 0, fixableWarningCount: 0 };
  })
  .filter((result) => result.messages.length > 0);

const formatter = await eslint.loadFormatter("stylish");
const output = await formatter.format(shown);
if (output) console.log(output);

for (const { file, ban, now, allowed } of over) {
  console.error(`${file}: ${now} ${ban} where ${allowed} existed before. New code follows the ban; the message above says what to do instead.`);
}
for (const { file, ban, now, allowed } of under) {
  console.error(`${file}: ${now} ${ban}, down from ${allowed}. Good: run npm run lint:baseline and commit ${BASELINE}, so it cannot come back.`);
}

const errors = shown.reduce((sum, result) => sum + result.errorCount, 0);
process.exit(errors > 0 || over.length > 0 || under.length > 0 ? 1 : 0);
