/**
 * Pure SQL helpers shared by the DB layer (no I/O, fully unit-testable).
 */

/**
 * Replaces positional `?` placeholders with named `@app_param_N` parameters and
 * registers each value on `request`.
 *
 * Unlike a naive `.replace(/\?/g, …)`, a `?` that sits inside a string literal
 * ('a?b', N'%?%'), a quoted identifier ("x?" / [x?]) or a comment is left
 * untouched, so it can no longer shift the parameter indexes or break queries.
 */
export function bindParams(request, statement, params = []) {
  let out = "";
  let index = 0;
  let i = 0;
  const n = statement.length;

  while (i < n) {
    const ch = statement[i];
    const next = statement[i + 1];

    if (ch === "'" || ch === '"' || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      while (j < n) {
        if (statement[j] === close) {
          if (statement[j + 1] === close && close !== "]") { j += 2; continue; } // '' or "" escape
          break;
        }
        j += 1;
      }
      out += statement.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "-" && next === "-") {
      const end = statement.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      out += statement.slice(i, stop);
      i = stop;
    } else if (ch === "/" && next === "*") {
      const end = statement.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      out += statement.slice(i, stop);
      i = stop;
    } else if (ch === "?") {
      const name = `app_param_${index}`;
      request.input(name, params[index]);
      out += `@${name}`;
      index += 1;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

const LOST_MESSAGES = ["Connection lost", "socket hang up"];

/** True when the error means the pooled connection is gone and the pool must be rebuilt. */
export function isConnectionLost(err) {
  if (!err) return false;
  if (err.code === "ECONNRESET") return true;
  const message = typeof err.message === "string" ? err.message : "";
  return LOST_MESSAGES.some((needle) => message.includes(needle));
}
