/* eslint-env node */
// A tiny fake page for unit tests of the storefront modules: just the DOM
// methods those modules use, with every change recorded in `doc.changes`.
// Real browser behaviour is checked separately by tools/browser-lab.

/**
 * A fake element.
 *
 * @param {string} tag
 * @param {Record<string, string>} [attributes]
 * @param {{ rect?: object, text?: string, inForm?: boolean, props?: object,
 *   children?: object[] }} [options]
 */
export function element(tag, attributes = {}, options = {}) {
  const node = {
    tagName: tag.toUpperCase(),
    attributes: { ...attributes },
    parentNode: null,
    textContent: options.text ?? "",
    children: options.children ?? [],
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name);
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
      this.ownerChanges?.push(["setAttribute", tag, name]);
    },
    removeAttribute(name) {
      delete this.attributes[name];
      this.ownerChanges?.push(["removeAttribute", tag, name]);
    },
    getBoundingClientRect() {
      return options.rect ?? { top: 0, bottom: 0, width: 0, height: 0 };
    },
    getElementsByTagName(name) {
      return this.children.filter((child) => child.tagName === name.toUpperCase());
    },
    cloneNode() {
      return element(tag, this.attributes, { ...options, children: [] });
    },
    closest(selector) {
      return selector === "form" && options.inForm ? {} : null;
    },
    listeners: {},
    addEventListener(type, listener) {
      (this.listeners[type] ??= []).push(listener);
    },
    /** Fires the element's listeners for `type` (e.g. a script's load). */
    dispatch(type) {
      (this.listeners[type] ?? []).forEach((listener) => listener({ type }));
    },
    ...options.props,
  };
  return node;
}

/**
 * A fake document and window around a list of elements.
 *
 * @param {object[]} elements Top-level elements of the page.
 * @param {{ url?: string, innerHeight?: number, readyState?: string,
 *   window?: object }} [options]
 */
export function fakePage(elements, options = {}) {
  const changes = [];
  const nodes = [...elements];
  const attach = (node) => {
    node.ownerChanges = changes;
    node.parentNode = parent;
    return node;
  };
  const parent = {
    replaceChild(next, old) {
      const index = nodes.indexOf(old);
      if (index !== -1) nodes[index] = attach(next);
      old.parentNode = null;
      changes.push(["replaceChild", old.tagName.toLowerCase()]);
    },
    appendChild(node) {
      nodes.push(attach(node));
      changes.push(["appendChild", node.tagName.toLowerCase()]);
      return node;
    },
    removeChild(node) {
      nodes.splice(nodes.indexOf(node), 1);
      changes.push(["removeChild", node.tagName.toLowerCase()]);
    },
  };
  nodes.forEach(attach);

  const doc = {
    changes,
    baseURI: options.url ?? "https://shop.example/products/a",
    readyState: options.readyState ?? "complete",
    head: parent,
    getElementById: (id) => nodes.find((node) => node.attributes.id === id) ?? null,
    getElementsByTagName: (tag) => nodes.filter((node) => node.tagName === tag.toUpperCase()),
    querySelectorAll(selector) {
      if (selector === 'script[type="speculationrules"]') {
        return nodes.filter((node) => node.tagName === "SCRIPT" && node.attributes.type === "speculationrules");
      }
      throw new Error(`fake document does not support ${selector}`);
    },
    createElement(tag) {
      const node = element(tag);
      // Property writes used by the runtime (type, src, async, textContent).
      return new Proxy(node, {
        set(target, key, value) {
          if (key === "type" || key === "src") target.attributes[key] = String(value);
          target[key] = value;
          return true;
        },
      });
    },
  };

  const url = new URL(options.url ?? "https://shop.example/products/a");
  const win = {
    document: doc,
    location: { href: url.href, hostname: url.hostname, pathname: url.pathname, search: url.search },
    innerHeight: options.innerHeight ?? 800,
    innerWidth: 1200,
    performance: { now: () => 5, getEntriesByType: () => [] },
    setTimeout: (fn) => fn(),
    addEventListener: () => {},
    ...options.window,
  };
  return { win, doc, nodes };
}

/** A fake IntersectionObserver whose `trigger(target, visible)` fires its callback. */
export function fakeIntersectionObserver() {
  const instances = [];
  class FakeObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.targets = new Set();
      instances.push(this);
    }
    observe(target) {
      this.targets.add(target);
    }
    unobserve(target) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
    trigger(target, isIntersecting) {
      this.callback([{ target, isIntersecting }]);
    }
  }
  return { FakeObserver, instances };
}
