import { useEffect, useRef } from "react";

/**
 * Calls `onChange(value)` when a Polaris web component (s-select, ...)
 * changes. React 18 does not pass custom elements' change events to
 * onChange props, so this listens on the element itself.
 *
 * @param {(value: string) => void} onChange
 * @returns {import("react").RefObject<HTMLElement>} Pass as the element's ref.
 */
export function useElementChange(onChange) {
  const ref = useRef(null);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const listener = () => latest.current(element.value ?? "");
    element.addEventListener("change", listener);
    return () => element.removeEventListener("change", listener);
  }, []);
  return ref;
}
