/**
 * Makes a value safe to put in a log line.
 *
 * Song titles, artist names and upstream API responses come from users or
 * third parties. A line break in one of them would let it forge extra log
 * entries, so line breaks are replaced with spaces.
 *
 * Written by DJ Leamen 2024-2026
 */

/**
 * @param {*} value - Any value; non-strings are converted with String().
 * @returns {string}
 */
function logSafe(value) {
    return String(value).replaceAll(/[\n\r]/g, ' ');
}

module.exports = { logSafe };
