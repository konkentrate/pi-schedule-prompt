/**
 * Who may act on the keeper's dashboard.
 *
 * The page is served on a loopback port by default. A deployment that publishes
 * that port to the host (so the user can bookmark it in a normal browser) gets
 * requests from the container's gateway address instead, which is still the
 * user's own machine but is not loopback: those get a read-only page, so a web
 * page open in the same browser cannot quietly disable a job over a form POST.
 */

const LOOPBACK = new Set([
  "127.0.0.1", "::1", "::ffff:127.0.0.1",
  "0:0:0:0:0:0:0:1", "::ffff:0:0",
]);

export const isLoopbackAddress = (address: string | undefined): boolean => {
  if (!address) return false;
  const clean = address.replace(/^::ffff:/, "::ffff:").trim();
  if (LOOPBACK.has(clean)) return true;
  return clean.startsWith("127.");
};
