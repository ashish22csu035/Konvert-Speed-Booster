/* eslint-env node */
/**
 * @file A minimal Chrome DevTools Protocol client for the browser lab
 * (tools/browser-lab). Starts a headless Chromium browser (Chrome or Edge),
 * opens pages and runs JavaScript in them, using only Node's built-in
 * WebSocket: no Puppeteer or Playwright dependency.
 *
 * Used by the T-19 interception spike and the Phase 3 runtime measurements.
 * Never used by the app itself.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Installed Chromium browsers on this machine, by name. */
export function findBrowsers() {
  const candidates = {
    chrome: [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/usr/bin/google-chrome",
    ],
    edge: [
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
      "/usr/bin/microsoft-edge",
    ],
  };
  const found = {};
  for (const [name, paths] of Object.entries(candidates)) {
    const match = paths.find((candidate) => fs.existsSync(candidate));
    if (match) found[name] = match;
  }
  return found;
}

/**
 * Starts a headless browser with a throwaway profile.
 *
 * @param {string} executable Path to chrome.exe / msedge.exe.
 * @param {{ profileRoot?: string }} [options] Where the throwaway profile goes.
 * @returns {Promise<{ newPage: Function, version: string, close: Function }>}
 */
export async function launchBrowser(executable, { profileRoot = os.tmpdir() } = {}) {
  const profile = fs.mkdtempSync(path.join(profileRoot, "konvert-lab-"));
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  const portFile = path.join(profile, "DevToolsActivePort");
  let endpoint;
  for (let attempt = 0; attempt < 150 && !endpoint; attempt += 1) {
    await sleep(100);
    if (fs.existsSync(portFile)) {
      const [port, wsPath] = fs.readFileSync(portFile, "utf8").split("\n");
      if (port && wsPath) endpoint = `ws://127.0.0.1:${port.trim()}${wsPath.trim()}`;
    }
  }
  if (!endpoint) {
    child.kill();
    throw new Error("The browser did not start its DevTools endpoint.");
  }

  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    for (const listener of listeners) listener(message);
  });

  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });

  const { product } = await send("Browser.getVersion");

  async function newPage() {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    const waiters = [];
    const handlers = new Map();
    // Sessions of frames auto-attached under this page (out-of-process
    // iframes): their events go to the same handlers.
    const children = new Set();
    const onMessage = (message) => {
      if (message.sessionId !== sessionId && !children.has(message.sessionId)) return;
      if (message.method === "Target.attachedToTarget") children.add(message.params.sessionId);
      for (const waiter of [...waiters]) {
        if (waiter.method === message.method) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message.params);
        }
      }
      const handler = handlers.get(message.method);
      if (handler) handler(message.params);
    };
    listeners.add(onMessage);
    await call("Page.enable");
    await call("Runtime.enable");

    const waitFor = (method, timeout = 30_000) =>
      new Promise((resolve, reject) => {
        const waiter = { method, resolve };
        waiters.push(waiter);
        setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) {
            waiters.splice(index, 1);
            reject(new Error(`Timed out waiting for ${method}`));
          }
        }, timeout);
      });

    return {
      call,
      /** Sends a command to a child frame session of this page. */
      callIn: (childSessionId, method, params) => send(method, params, childSessionId),
      waitFor,
      /** Registers a handler for one CDP event of this page. */
      on: (method, handler) => handlers.set(method, handler),
      async goto(url, { timeout = 30_000 } = {}) {
        const loaded = waitFor("Page.loadEventFired", timeout);
        await call("Page.navigate", { url });
        await loaded;
      },
      async evaluate(expression) {
        const result = await call("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (result.exceptionDetails) {
          throw new Error(
            result.exceptionDetails.exception?.description ??
              result.exceptionDetails.text,
          );
        }
        return result.result.value;
      },
      async close() {
        listeners.delete(onMessage);
        await send("Target.closeTarget", { targetId }).catch(() => {});
      },
    };
  }

  async function close() {
    await send("Browser.close").catch(() => {});
    socket.close();
    await sleep(300);
    child.kill();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        fs.rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await sleep(300);
      }
    }
  }

  return { newPage, version: product, close };
}

/** Waits `ms` milliseconds. */
export { sleep };
