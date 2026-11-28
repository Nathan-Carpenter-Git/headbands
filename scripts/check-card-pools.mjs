// Quality gate for server/data/categories/*.json. Prints only counts, never card text, so the
// pools can be checked without spoiling them. The server deals each pool into parts of at most
// CARDS_PER_PART cards (see server/src/categorySplit.ts), and pools smaller than one part are listed.
//
// Usage: node scripts/check-card-pools.mjs [--fix]
// --fix removes cards that fail a check and rewrites the files.
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../server/data/categories");
const FIX = process.argv.includes("--fix");
// Mirrors CATEGORY_LIMITS.maxCardsPerPart in shared/src/categoryLimits.ts.
const CARDS_PER_PART = 40;

const BLOCKED = new RegExp(
  "\\b(sex|sexual|sexy|porn|porno|erotic|xxx|nude|naked|rape|rapist|incest|nazi|nazis|hitler|genocide|holocaust|" +
    "massacre|terrorist|terrorism|suicide|slave|slavery|pedophile|fuck|fucking|shit|bitch|cunt|dick|cock|pussy|whore|" +
    "slut|nigger|nigga|faggot|retard|kill|killer|murder|torture|abortion|cocaine|heroin|meth|orgy|fetish|bdsm|hentai|gore)\\b",
  "i",
);

// Whole names that contain a blocked word but are fine as cards.
const BLOCKED_EXCEPTIONS = /killer whale|dick dastardly/i;

const commonChecks = {
  "too long (over 40 chars)": (c) => c.length > 40,
  "too short": (c) => c.length < 2,
  "blocked word": (c) => BLOCKED.test(c.replace(BLOCKED_EXCEPTIONS, "")),
  "odd characters": (c) => /[()\[\]{}<>@#%^*=_|\\/"`~;]/.test(c),
  "leading or trailing punctuation": (c) => /^[\-–.,:'’!?&]|[\-–,:&]$/.test(c),
  "too many words": (c) => c.split(/\s+/).length > 6,
};

const files = (await readdir(DIR)).filter((f) => f.endsWith(".json")).sort();
const totals = Object.fromEntries(Object.keys(commonChecks).map((k) => [k, 0]));
const perCategory = [];
const seenAcross = new Map();
let allCards = 0;

for (const file of files) {
  const data = JSON.parse(await readFile(path.join(DIR, file), "utf8"));
  const kept = [];
  for (const card of data.cards) {
    const failed = Object.entries(commonChecks).filter(([, test]) => test(card)).map(([name]) => name);
    if (failed.length > 0) {
      for (const name of failed) totals[name]++;
      continue;
    }
    kept.push(card);
    seenAcross.set(card.toLowerCase(), (seenAcross.get(card.toLowerCase()) ?? 0) + 1);
  }
  const removed = data.cards.length - kept.length;
  allCards += kept.length;
  perCategory.push({ id: data.id, count: kept.length, removed });
  if (FIX && removed > 0) {
    data.cards = kept;
    await writeFile(path.join(DIR, file), JSON.stringify(data) + "\n");
  }
}

const counts = perCategory.map((c) => c.count).sort((a, b) => a - b);
console.log(`categories: ${files.length}`);
console.log(`cards (kept): ${allCards}`);
console.log(`smallest: ${counts[0]}, median: ${counts[Math.floor(counts.length / 2)]}, largest: ${counts.at(-1)}`);
console.log(`cards that appear in more than one category: ${[...seenAcross.values()].filter((n) => n > 1).length} (fine, categories are independent)`);
console.log(`flagged cards ${FIX ? "removed" : "found"}: ${perCategory.reduce((a, c) => a + c.removed, 0)}`);
for (const [name, n] of Object.entries(totals)) if (n > 0) console.log(`  ${name}: ${n}`);
console.log(`categories smaller than one ${CARDS_PER_PART} card part: ${perCategory.filter((c) => c.count < CARDS_PER_PART).map((c) => `${c.id}(${c.count})`).join(", ") || "none"}`);
