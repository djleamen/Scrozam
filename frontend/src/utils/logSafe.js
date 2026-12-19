/**
 * Makes a value safe to put in a console message.
 *
 * Song titles and artist names come from a third-party detection service.
 * Line breaks in them would let them fake extra console lines, so they are
 * replaced with spaces.
 *
 * Written by DJ Leamen 2024-2026
 */
export function logSafe(value) {
  return String(value).replaceAll(/[\n\r]/g, ' ');
}
