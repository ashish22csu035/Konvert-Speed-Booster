/**
 * @file Guided theme code recommendation (Fix Center type B) for one issue:
 * the main (LCP) image is lazy-loaded (rules.js "lcp-lazy-loaded").
 *
 * READ-ONLY. proposeLcpEagerFix reads the section and snippet files of an
 * UNPUBLISHED theme (read_themes) and looks for the one line that lazy-loads
 * the image PageSpeed reported, matched by the class names in its HTML. Only
 * a single unambiguous match becomes a recommendation: the real file name,
 * line number, the current and suggested line, and a few surrounding lines
 * so the merchant can find it in Shopify's code editor. Anything else is
 * reported as "not located"; nothing is guessed.
 *
 * Konvert never writes theme files. There is no theme file mutation in this
 * app, and it does not request write_themes: the merchant applies the change
 * (Shopify keeps each file's version history for undoing it).
 */
const FILE_PATTERNS = ["sections/*.liquid", "snippets/*.liquid"];
const MAX_FILES = 500;
const CONTEXT_LINES = 2;
const LAZY_ATTRIBUTE = /loading\s*=\s*(["'])lazy\1/;
const LAZY_PARAMETER = /loading:\s*(["'])lazy\1/;
// Class names too common to identify an element.
const GENERIC_CLASSES = new Set(["image", "img", "media", "lazy", "lazyload", "loaded", "w-full", "h-full", "block", "relative", "absolute", "motion-reduce"]);

export const THEME_FILES_QUERY = `#graphql
  query FixThemeFiles($id: ID!, $filenames: [String!]!, $after: String) {
    theme(id: $id) {
      id
      role
      files(filenames: $filenames, first: 50, after: $after) {
        nodes {
          filename
          body {
            ... on OnlineStoreThemeFileBodyText {
              content
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }`;

const themeGid = (id) => `gid://shopify/OnlineStoreTheme/${id}`;

async function graphql(admin, query, variables) {
  const response = await admin.graphql(query, { variables });
  const body = await response.json();
  if (body.errors?.length) throw new Error(`GraphQL errors: ${body.errors.length}`);
  return body.data;
}

/**
 * Reads text files of a theme.
 *
 * @param {{ graphql: Function }} admin
 * @param {string} themeId Numeric theme ID.
 * @param {string[]} filenames Names or patterns.
 * @returns {Promise<{ role: string | null, files: { filename: string, content: string }[] }>}
 */
export async function readThemeFiles(admin, themeId, filenames) {
  const files = [];
  let after = null;
  let role = null;
  do {
    const data = await graphql(admin, THEME_FILES_QUERY, { id: themeGid(themeId), filenames, after });
    if (!data?.theme) return { role: null, files: [] };
    role = data.theme.role;
    for (const node of data.theme.files?.nodes ?? []) {
      if (typeof node?.body?.content === "string") files.push({ filename: node.filename, content: node.body.content });
    }
    after = data.theme.files?.pageInfo?.hasNextPage ? data.theme.files.pageInfo.endCursor : null;
  } while (after && files.length < MAX_FILES);
  return { role, files };
}

/**
 * Distinctive class names of the reported element.
 *
 * @param {string} snippet The element's HTML from PageSpeed.
 * @returns {string[]}
 */
export function distinctiveClasses(snippet) {
  const match = /\bclass\s*=\s*"([^"]*)"/i.exec(String(snippet ?? ""));
  if (!match) return [];
  return [...new Set(match[1].split(/\s+/))].filter(
    (name) => name.length >= 4 && !GENERIC_CLASSES.has(name.toLowerCase()) && /^[\w-]+$/.test(name),
  );
}

/**
 * Finds the single line that lazy-loads the reported image.
 *
 * @param {{ filename: string, content: string }[]} files
 * @param {string} snippet
 * @returns {{ status: "LOCATED", filename: string, line: number, before: string, after: string }
 *   | { status: "NOT_LOCATED", reason: string }}
 */
export function locateLazyLine(files, snippet) {
  const classes = distinctiveClasses(snippet);
  if (classes.length === 0) {
    return { status: "NOT_LOCATED", reason: "The reported image has no distinctive class names to find it in the theme code." };
  }
  const matches = [];
  for (const file of files) {
    const lines = file.content.split("\n");
    lines.forEach((text, index) => {
      if (!LAZY_ATTRIBUTE.test(text) && !LAZY_PARAMETER.test(text)) return;
      // The tag may span a few lines around the loading attribute.
      const nearby = lines.slice(Math.max(0, index - 4), index + 5).join("\n");
      if (classes.some((name) => new RegExp(`(^|[^\\w-])${name}([^\\w-]|$)`).test(nearby))) {
        matches.push({ filename: file.filename, line: index + 1, before: text });
      }
    });
  }
  if (matches.length === 0) {
    return { status: "NOT_LOCATED", reason: "No line in the theme's sections or snippets lazy-loads an element with the reported class names." };
  }
  if (matches.length > 1) {
    return { status: "NOT_LOCATED", reason: `${matches.length} places match the reported image, so the right one cannot be chosen safely.` };
  }
  const [found] = matches;
  const after = found.before.replace(LAZY_ATTRIBUTE, 'loading=$1eager$1').replace(LAZY_PARAMETER, "loading: $1eager$1");
  return { status: "LOCATED", ...found, after };
}

/**
 * Builds a recommendation for an unpublished theme.
 *
 * @param {{ admin: object, themeId: string, snippet: string }} options
 * @returns {Promise<{ proposal: { kind: string, themeId: string, filename: string,
 *   line: number, before: string, after: string, evidence: string,
 *   context: { startLine: number, lines: string[] } } } | { error: string }>}
 */
export async function proposeLcpEagerFix({ admin, themeId, snippet }) {
  const { role, files } = await readThemeFiles(admin, themeId, FILE_PATTERNS);
  if (!role) return { error: "That theme was not found. Reload the page and choose again." };
  if (role !== "UNPUBLISHED") return { error: "Theme changes are only recommended for an unpublished theme, never the live one." };
  const located = locateLazyLine(files, snippet);
  if (located.status !== "LOCATED") return { error: located.reason };
  const lines = files.find((item) => item.filename === located.filename).content.split("\n");
  const startLine = Math.max(1, located.line - CONTEXT_LINES);
  return {
    proposal: {
      kind: "lcp-eager",
      themeId,
      filename: located.filename,
      line: located.line,
      before: located.before,
      after: located.after,
      evidence: String(snippet).slice(0, 500),
      context: { startLine, lines: lines.slice(startLine - 1, located.line + CONTEXT_LINES).map((text) => text.slice(0, 300)) },
    },
  };
}
