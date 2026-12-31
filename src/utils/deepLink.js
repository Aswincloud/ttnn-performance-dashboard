// Links that open the dashboard on a given view:
//   /?combos=bf16_32x32,p100a_bf16_32x32&op=relu
// `combos` picks what to compare, `op` opens that operation's trend chart and
// `q` pre-fills the search box. Used by the "Copy link" button and by the alert
// emails (worker/email.js builds the same query string). Pure, so it is
// unit-tested under `node --test`.

const MAX_NAME = 64;

// Operation names are lowercase identifiers (`add`, `gelu_bw`, `logical_and_`).
// Anything else in a link is ignored rather than passed on.
export function isOperationName(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NAME) return false;
  for (const ch of value) {
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_';
    if (!ok) return false;
  }
  return true;
}

// Read a location.search string. Unknown combos are dropped; the result keeps
// the order of `allowedCombos`. Every field is null when absent or invalid.
export function parseDeepLink(search, allowedCombos) {
  let params;
  try {
    params = new URLSearchParams(search || '');
  } catch {
    return { combos: null, op: null, q: null };
  }
  const requested = (params.get('combos') || '').split(',');
  const combos = allowedCombos.filter((c) => requested.includes(c));
  const op = (params.get('op') || '').toLowerCase();
  const q = (params.get('q') || '').trim().slice(0, MAX_NAME);
  return {
    combos: combos.length ? combos : null,
    op: isOperationName(op) ? op : null,
    q: q || null,
  };
}

// Query string (with the leading "?") for a view, or '' when there is nothing
// to say.
export function deepLinkQuery({ combos = [], op = null } = {}) {
  const params = new URLSearchParams();
  const list = (combos || []).filter(Boolean);
  if (list.length) params.set('combos', list.join(','));
  if (op) params.set('op', op);
  const s = params.toString();
  return s ? `?${s}` : '';
}
