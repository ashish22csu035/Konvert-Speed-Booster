/**
 * @file Resource Timing collection, started by the runtime core as soon as it
 * runs so that entries past the browser's 250-entry buffer are not lost
 * before the observer bundle scans the page. Keeps only names, initiator
 * types, sizes and durations, at most 600 entries. Read-only.
 */

const MAX_TIMING_ENTRIES = 600;

/**
 * Starts collecting Resource Timing entries, including ones already loaded.
 *
 * @param {Window} win
 * @returns {{ entries: () => object[], stop: () => void }}
 */
export function createTimingCollector(win) {
  const collected = [];
  let observer = null;
  const keep = (entry) => {
    if (collected.length >= MAX_TIMING_ENTRIES) return;
    collected.push({
      name: entry.name,
      initiatorType: entry.initiatorType,
      encodedBodySize: entry.encodedBodySize,
      transferSize: entry.transferSize,
      duration: entry.duration,
    });
  };

  try {
    const Observer = win.PerformanceObserver;
    const types = Observer && Observer.supportedEntryTypes;
    if (Observer && types && types.indexOf("resource") !== -1) {
      observer = new Observer((list) => list.getEntries().forEach(keep));
      observer.observe({ type: "resource", buffered: true });
    }
  } catch (error) {
    observer = null;
  }

  return {
    entries() {
      if (observer) return collected.slice();
      try {
        return (win.performance.getEntriesByType("resource") || []).slice(0, MAX_TIMING_ENTRIES);
      } catch (error) {
        return [];
      }
    },
    stop() {
      if (observer) observer.disconnect();
      observer = null;
    },
  };
}

