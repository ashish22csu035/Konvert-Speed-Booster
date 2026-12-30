// Fix Center type B (guided, read-only): locating the line and building the
// recommendation through a fake Admin API. Konvert never writes theme files.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  distinctiveClasses,
  locateLazyLine,
  proposeLcpEagerFix,
} from "../app/fixes/theme-fix.server.js";

const SNIPPET = '<img fetchpriority="auto" alt="" class="block md:hidden w-full h-full object-cover hero-slide__image" height="1846" loading="lazy" src="//store.example/cdn/shop/files/hero.jpg" width="1024">';
const HERO = [
  "{%- for block in section.blocks -%}",
  "  <div class=\"hero-slide\">",
  "    {{ block.settings.image | image_url: width: 1500 | image_tag:",
  "      class: 'hero-slide__image object-cover',",
  "      loading: 'lazy' }}",
  "  </div>",
  "{%- endfor -%}",
].join("\n");
const OTHER = '<img src="{{ product.featured_image | image_url }}" class="card__media" loading="lazy">';

// A fake theme store: files by theme, with roles; records any write attempt.
function fakeAdmin({ role = "UNPUBLISHED", files = { "sections/hero.liquid": HERO, "snippets/card.liquid": OTHER } } = {}) {
  const writes = [];
  const store = { ...files };
  return {
    writes,
    store,
    async graphql(query, { variables }) {
      // Any mutation is recorded as a write (and must never happen).
      if (/\bmutation\b/.test(query)) {
        writes.push(variables);
        return new Response(JSON.stringify({ errors: [{ message: "unexpected write" }] }));
      }
      const wanted = variables.filenames;
      const nodes = Object.entries(store)
        .filter(([name]) => wanted.some((pattern) => (pattern.includes("*") ? name.startsWith(pattern.split("*")[0]) : name === pattern)))
        .map(([filename, content]) => ({ filename, body: { content } }));
      return new Response(JSON.stringify({ data: { theme: { id: variables.id, role, files: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } }));
    },
  };
}

test("only distinctive class names are used to find the element", () => {
  assert.deepEqual(distinctiveClasses(SNIPPET), ["object-cover", "hero-slide__image"]);
  assert.deepEqual(distinctiveClasses('<img class="w-full h-full">'), []);
});

test("the one matching line is located with its real file and line number", () => {
  const located = locateLazyLine([{ filename: "sections/hero.liquid", content: HERO }, { filename: "snippets/card.liquid", content: OTHER }], SNIPPET);
  assert.deepEqual(located, {
    status: "LOCATED",
    filename: "sections/hero.liquid",
    line: 5,
    before: "      loading: 'lazy' }}",
    after: "      loading: 'eager' }}",
  });
});

test("no match or several matches: nothing is guessed", () => {
  assert.equal(locateLazyLine([{ filename: "snippets/card.liquid", content: OTHER }], SNIPPET).status, "NOT_LOCATED");
  const twice = locateLazyLine([{ filename: "a.liquid", content: HERO }, { filename: "b.liquid", content: HERO }], SNIPPET);
  assert.equal(twice.status, "NOT_LOCATED");
  assert.match(twice.reason, /2 places/);
  assert.equal(locateLazyLine([{ filename: "a.liquid", content: HERO }], '<img class="w-full">').status, "NOT_LOCATED");
});

test("recommendations are made only for unpublished themes, with the surrounding code", async () => {
  const admin = fakeAdmin();
  const result = await proposeLcpEagerFix({ admin, themeId: "22", snippet: SNIPPET });
  assert.equal(result.proposal.filename, "sections/hero.liquid");
  assert.equal(result.proposal.line, 5);
  assert.equal(result.proposal.after, "      loading: 'eager' }}");
  assert.deepEqual(result.proposal.context, { startLine: 3, lines: HERO.split("\n").slice(2, 7) });
  assert.equal("backupContent" in result, false, "no copy of the theme file is kept");
  assert.match((await proposeLcpEagerFix({ admin: fakeAdmin({ role: "MAIN" }), themeId: "1", snippet: SNIPPET })).error, /never the live one/);
  assert.equal(admin.writes.length, 0, "nothing is written");
});

test("the app has no theme file write: no themeFilesUpsert anywhere and no write_themes scope", () => {
  const source = readFileSync(new URL("../app/fixes/theme-fix.server.js", import.meta.url), "utf8");
  assert.equal(/\bmutation\b|themeFilesUpsert|themeFilesCopy|themeFilesDelete/.test(source.replace(/^\s*\*.*$/gm, "")), false);
  const config = readFileSync(new URL("../shopify.app.konvert-speed-booster.toml", import.meta.url), "utf8");
  const scopes = /^scopes\s*=\s*"([^"]*)"/m.exec(config)[1].split(",");
  assert.equal(scopes.includes("write_themes"), false);
});
