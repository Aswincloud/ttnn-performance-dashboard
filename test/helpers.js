// Minimal in-memory stand-ins for the Worker bindings, just enough for the
// queries in worker/db.js. No dependencies: runs under plain `node --test`.

const norm = (sql) => sql.replace(/\s+/g, ' ').trim();

export class FakeD1 {
  constructor() {
    this.subscribers = [];
    this.meta = new Map();
    this.nextId = 1;
  }

  prepare(sql) {
    const db = this;
    const q = norm(sql);
    let args = [];
    const stmt = {
      bind(...a) {
        args = a;
        return stmt;
      },
      async first() {
        const rows = db.#exec(q, args).rows;
        return rows.length ? rows[0] : null;
      },
      async all() {
        return { results: db.#exec(q, args).rows };
      },
      async run() {
        return { meta: { changes: db.#exec(q, args).changes } };
      },
    };
    return stmt;
  }

  #pick(row, cols) {
    return Object.fromEntries(cols.split(',').map((c) => [c.trim(), row[c.trim()]]));
  }

  #exec(q, a) {
    const subs = this.subscribers;
    let m;

    if ((m = q.match(/^SELECT (.+) FROM subscribers WHERE (email|confirm_token|unsub_token) = \?$/))) {
      const rows = subs.filter((r) => r[m[2]] === a[0]).map((r) => this.#pick(r, m[1]));
      return { rows, changes: 0 };
    }
    if (q === 'SELECT COUNT(*) AS n FROM subscribers WHERE confirmed = 1') {
      return { rows: [{ n: subs.filter((r) => r.confirmed === 1).length }], changes: 0 };
    }
    if ((m = q.match(/^SELECT (.+) FROM subscribers WHERE confirmed = 1$/))) {
      return { rows: subs.filter((r) => r.confirmed === 1).map((r) => this.#pick(r, m[1])), changes: 0 };
    }
    if ((m = q.match(/^SELECT (.+) FROM subscribers ORDER BY/))) {
      return { rows: subs.map((r) => this.#pick(r, m[1])), changes: 0 };
    }
    if (q.startsWith('INSERT INTO subscribers')) {
      const [email, improve_pct, degrade_pct, confirm_token, unsub_token, created_at] = a;
      subs.push({
        id: this.nextId++, email, improve_pct, degrade_pct, confirmed: 0,
        confirm_token, unsub_token, created_at, confirmed_at: null,
      });
      return { rows: [], changes: 1 };
    }
    if ((m = q.match(/^UPDATE subscribers SET (.+) WHERE (id|email|confirm_token) = \?$/))) {
      const sets = m[1].split(',').map((s) => s.trim());
      const key = a[a.length - 1];
      const targets = subs.filter((r) => r[m[2]] === key);
      for (const r of targets) {
        let i = 0;
        for (const set of sets) {
          const [col, val] = set.split('=').map((s) => s.trim());
          if (val === '?') r[col] = a[i++];
          else if (val === 'NULL') r[col] = null;
          else r[col] = Number(val);
        }
      }
      return { rows: [], changes: targets.length };
    }
    if ((m = q.match(/^DELETE FROM subscribers WHERE (email|unsub_token) = \?$/))) {
      const before = subs.length;
      this.subscribers = subs.filter((r) => r[m[1]] !== a[0]);
      return { rows: [], changes: before - this.subscribers.length };
    }
    if (q === 'SELECT value FROM meta WHERE key = ?') {
      return { rows: this.meta.has(a[0]) ? [{ value: this.meta.get(a[0]) }] : [], changes: 0 };
    }
    if (q.startsWith('INSERT INTO meta')) {
      this.meta.set(a[0], a[1]);
      return { rows: [], changes: 1 };
    }
    if (q === 'DELETE FROM meta WHERE key >= ? AND key < ? AND value < ?') {
      let changes = 0;
      for (const [key, value] of [...this.meta]) {
        if (key >= a[0] && key < a[1] && value < a[2]) changes += this.meta.delete(key) ? 1 : 0;
      }
      return { rows: [], changes };
    }
    if (q === 'DELETE FROM meta WHERE key = ?') {
      return { rows: [], changes: this.meta.delete(a[0]) ? 1 : 0 };
    }
    throw new Error(`FakeD1: unsupported SQL: ${q}`);
  }
}

// ASSETS binding backed by a { path: object } map.
export function fakeAssets(files) {
  return {
    async fetch(request) {
      const path = new URL(request.url).pathname.replace(/^\//, '');
      if (!(path in files)) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify(files[path]), {
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };
}

// Replace global fetch (the Resend call) with a recorder. Returns the list of
// sent emails plus a restore() function.
export function stubEmail({ fail = () => false } = {}) {
  const original = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const email = JSON.parse(init.body);
    const failure = fail(email);
    if (failure) return new Response('boom', { status: typeof failure === 'number' ? failure : 500 });
    sent.push(email);
    return new Response('{"id":"x"}', { status: 200 });
  };
  return { sent, restore: () => (globalThis.fetch = original) };
}

export const SITE = 'https://dash.example';

export function makeEnv(overrides = {}) {
  return { DB: new FakeD1(), SITE_URL: SITE, RESEND_API_KEY: 'test', ...overrides };
}

export function makeCtx() {
  const pending = [];
  return { waitUntil: (p) => pending.push(p), settle: () => Promise.all(pending) };
}
