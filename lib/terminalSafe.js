/**
 * Strips terminal control sequences from untrusted text (issue #149).
 *
 * Model output is attacker-influenced (prompt injection via documents, web
 * pages, uploads). Printed raw, it can carry ANSI/OSC escapes that rewrite
 * the terminal title, hide or spoof lines, emit OSC 8 hyperlinks with a
 * misleading label, or -- on some emulators -- write to the clipboard
 * (OSC 52). This removes:
 *   - CSI sequences (ESC [ ... final byte), including SGR colors;
 *   - OSC / DCS / SOS / PM / APC strings (ESC ] ... BEL|ST, etc.);
 *   - other two-byte ESC sequences;
 *   - 8-bit C1 controls (U+0080-U+009F), which some terminals honor;
 *   - remaining C0 controls and DEL, except tab and newline.
 * Carriage returns are dropped too: a bare CR lets text overwrite the line
 * it follows, which is a spoofing primitive.
 * Apply it BEFORE any trusted styling (e.g. marked-terminal), never after.
 */
const OSC_LIKE = /\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)/g;
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ESC_OTHER = /\x1b[ -/]*[0-~]?/g;
const C1 = /[\u0080-\u009f]/g;
const C0 = /[\x00-\x08\x0b-\x1f\x7f]/g;

function stripControlSequences(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(OSC_LIKE, '')
    .replace(CSI, '')
    .replace(ESC_OTHER, '')
    .replace(C1, '')
    .replace(C0, '');
}

module.exports = { stripControlSequences };
