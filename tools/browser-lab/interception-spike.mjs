/* eslint-env node */
/**
 * @file T-19 script interception feasibility spike.
 *
 * Serves small test pages from a local server and opens each in every
 * installed headless Chromium browser (Chrome, Edge). Each page installs the
 * standard "interception" technique, a MutationObserver that rewrites
 * matching <script> elements to type="text/plain" so they do not run and
 * re-inserts them later, then records what actually happened: which scripts
 * ran, in which order, which errors were thrown and which files were still
 * downloaded.
 *
 * Run: node tools/browser-lab/interception-spike.mjs [--json]
 * Results feed docs/phase3/T-19-script-interception-feasibility.md.
 */
import http from "node:http";
import { findBrowsers, launchBrowser, sleep } from "./cdp.mjs";

// --- Test scripts served by the lab server --------------------------------
// Each third-party test script logs that it ran. Some also define globals,
// use globals, call document.write or register page events.
const SCRIPTS = {
  "third-a": "window.A = { init: function () { __log.push('A.init'); }, go: function () { __log.push('A.go'); } }; __log.push('third-a');",
  "third-d": "try { A.init(); __log.push('third-d'); } catch (e) { __log.push('third-d-failed:' + e.name); }",
  "third-c": "__log.push('third-c');",
  "third-w": "document.write('<p id=\"written\">written</p>'); __log.push('third-w');",
  "third-e": "document.addEventListener('DOMContentLoaded', function () { __log.push('third-e:DOMContentLoaded'); }); window.addEventListener('load', function () { __log.push('third-e:load'); }); __log.push('third-e');",
  "third-m": "__log.push('third-m(module)');",
  "third-n": "export const n = 1; __log.push('third-n(dynamic import)');",
  "first-b": "__log.push('first-b');",
};

// The technique under test. `PATTERN` decides which scripts are "blocked".
const interceptor = (pattern) => `
window.__log = []; window.__errors = []; window.__blocked = [];
window.addEventListener('error', function (e) { __errors.push(String(e.message)); });
new MutationObserver(function (mutations) {
  mutations.forEach(function (m) {
    m.addedNodes.forEach(function (node) {
      // External scripts are matched by URL; inline ones only by an explicit
      // marker, so the test's own inline helpers are never blocked.
      var match = node.src ? ${pattern}.test(node.src) : /third-inline/.test(node.textContent || '');
      if (node.tagName === 'SCRIPT' && match) {
        node.type = 'text/plain';
        __blocked.push(node);
      }
    });
  });
}).observe(document.documentElement, { childList: true, subtree: true });
window.__release = function (preserveOrder) {
  __blocked.splice(0).forEach(function (old) {
    var s = document.createElement('script');
    if (old.src) { s.src = old.src; if (preserveOrder) s.async = false; }
    else s.textContent = old.textContent;
    if (old.getAttribute('data-module') !== null) s.type = 'module';
    old.parentNode.insertBefore(s, old);
  });
};`;

const head = (extra = "", pattern = "/\\/third-/") =>
  `<!doctype html><html><head><meta charset="utf-8"><script>${interceptor(pattern)}</script>${extra}</head>`;

// Each experiment: the page HTML and the expression that collects results.
const EXPERIMENTS = {
  "parser-external": {
    question: "Can a parser-inserted external script be stopped before it runs?",
    html: `${head()}<body><script src="/s/third-a.js"></script><script src="/s/first-b.js"></script></body></html>`,
  },
  "parser-dependency": {
    question: "What happens to an inline script that depends on a blocked script?",
    html: `${head()}<body><script src="/s/third-a.js"></script><script>try { A.init(); __log.push('inline-dependent'); } catch (e) { __log.push('inline-dependent-failed:' + e.name); }</script></body></html>`,
  },
  "late-interceptor": {
    question: "Can an interceptor loaded with defer (like the app embed runtime) still stop page scripts?",
    html: `<!doctype html><html><head><meta charset="utf-8"><script>window.__log=[];window.__errors=[];</script><script defer src="/late-interceptor.js"></script></head><body><script src="/s/third-a.js"></script><script src="/s/first-b.js"></script></body></html>`,
  },
  "dynamic-insert": {
    question: "Can a script inserted by another script be stopped by the observer?",
    html: `${head()}<body><script>var s = document.createElement('script'); s.src = '/s/third-c.js'; document.body.appendChild(s);</script></body></html>`,
  },
  "dynamic-insert-after-load": {
    question: "Can a script inserted after the page has loaded (as apps do) be stopped?",
    html: `${head()}<body><script>addEventListener('load', function () { setTimeout(function () { var s = document.createElement('script'); s.src = '/s/third-c.js'; document.head.appendChild(s); }, 50); });</script></body></html>`,
    waitMs: 600,
  },
  "release-order-async": {
    question: "Released scripts (default async): is dependency order kept?",
    html: `${head()}<body><script src="/s/third-a.js?delay=300"></script><script src="/s/third-d.js"></script><script>addEventListener('load', function () { __release(false); });</script></body></html>`,
    waitMs: 1200,
  },
  "release-order-ordered": {
    question: "Released scripts with async=false: is dependency order kept?",
    html: `${head()}<body><script src="/s/third-a.js?delay=300"></script><script src="/s/third-d.js"></script><script>addEventListener('load', function () { __release(true); });</script></body></html>`,
    waitMs: 1200,
  },
  "document-write": {
    question: "Does a released script that uses document.write still work?",
    html: `${head()}<body><script src="/s/third-w.js"></script><script>addEventListener('load', function () { __release(true); });</script></body></html>`,
    waitMs: 800,
    collect: "({ written: !!document.getElementById('written'), bodyChildren: document.body.children.length })",
  },
  "inline-handler": {
    question: "Does an inline event handler that calls a blocked script fail?",
    html: `${head()}<body><button id="b" onclick="A.go()">Go</button><script src="/s/third-a.js"></script><script>document.addEventListener('DOMContentLoaded', function () { document.getElementById('b').click(); });</script></body></html>`,
  },
  "missed-events": {
    question: "Does a released script still receive DOMContentLoaded and load?",
    html: `${head()}<body><script src="/s/third-e.js"></script><script>addEventListener('load', function () { __release(true); });</script></body></html>`,
    waitMs: 800,
  },
  "module-and-import": {
    question: "Can module scripts and dynamic import() be stopped?",
    html: `${head()}<body><script type="module" src="/s/third-m.js"></script><script>import('/s/third-n.js');</script></body></html>`,
    waitMs: 500,
  },
  "async-defer": {
    question: "Can async and defer scripts be stopped?",
    html: `${head()}<body><script async src="/s/third-c.js"></script><script defer src="/s/third-a.js"></script></body></html>`,
  },
  "inline-script": {
    question: "Can an inline script be stopped by matching its text?",
    html: `${head()}<body><script>/* third-inline */ __log.push('third-inline');</script></body></html>`,
  },
};

const LATE_INTERCEPTOR = `(${function () {
  new MutationObserver(function (mutations) {
    mutations.forEach(function (m) {
      m.addedNodes.forEach(function (node) {
        if (node.tagName === "SCRIPT" && /third-/.test(node.src || "")) node.type = "text/plain";
      });
    });
  }).observe(document.documentElement, { childList: true, subtree: true });
  window.__log.push("late-interceptor-installed");
}})();`;

function startServer() {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    requests.push(url.pathname);
    const delay = Number(url.searchParams.get("delay") || 0);
    if (delay) await sleep(delay);

    if (url.pathname.startsWith("/exp/")) {
      const experiment = EXPERIMENTS[url.pathname.slice(5)];
      response.writeHead(experiment ? 200 : 404, { "content-type": "text/html" });
      return response.end(experiment?.html ?? "not found");
    }
    if (url.pathname === "/late-interceptor.js") {
      response.writeHead(200, { "content-type": "text/javascript" });
      return response.end(LATE_INTERCEPTOR);
    }
    const name = url.pathname.match(/^\/s\/([\w-]+)\.js$/)?.[1];
    if (name && SCRIPTS[name]) {
      response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
      return response.end(SCRIPTS[name]);
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, requests, origin: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

async function run() {
  const browsers = findBrowsers();
  const { server, requests, origin } = await startServer();
  const results = {};

  for (const [name, executable] of Object.entries(browsers)) {
    const browser = await launchBrowser(executable, { profileRoot: process.env.LAB_PROFILE_ROOT });
    results[name] = { version: browser.version, experiments: {} };
    for (const [id, experiment] of Object.entries(EXPERIMENTS)) {
      const page = await browser.newPage();
      requests.length = 0;
      await page.goto(`${origin}/exp/${id}`);
      await sleep(experiment.waitMs ?? 300);
      const collected = await page.evaluate(
        `({ log: window.__log, errors: window.__errors, extra: ${experiment.collect ?? "null"} })`,
      );
      results[name].experiments[id] = {
        question: experiment.question,
        ...collected,
        downloaded: requests.filter((path) => path.startsWith("/s/")),
      };
      await page.close();
    }
    await browser.close();
  }
  server.close();
  return results;
}

const results = await run();
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(results, null, 2));
} else {
  for (const [browser, { version, experiments }] of Object.entries(results)) {
    console.log(`\n## ${browser} (${version})`);
    for (const [id, result] of Object.entries(experiments)) {
      console.log(`- ${id}: log=${JSON.stringify(result.log)} errors=${JSON.stringify(result.errors)} downloaded=${JSON.stringify(result.downloaded)}${result.extra ? ` extra=${JSON.stringify(result.extra)}` : ""}`);
    }
  }
}
