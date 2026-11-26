// Server-only settings read from the environment. The value is read on each call
// so that tests and restarts always see the current environment.
export function getPageSpeedApiKey() {
  return process.env.PAGESPEED_API_KEY?.trim() || "";
}
