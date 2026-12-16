// RSAT Yard: the yard's data in the company's own PostgreSQL database, through the yard server (window.YARD_DB).
// The page was written for Firebase. This file gives it the small part of the Firebase web API it uses
// (sign-in, records, live updates, offline saving), backed by the yard server's /api, so Firebase is never contacted.
//   Sign-in:  the server's own sign-in token (from the Microsoft sign-in), kept on this device for up to 30 days.
//   Reading:  GET /api/doc/<collection>/<id> and GET /api/docs/<collection>; live changes from GET /api/stream.
//   Saving:   POST /api/write. Changes show at once and wait on the device while it is offline, like Firebase did.
(function () {
  "use strict";
  const BASE = String(window.SSO_URL || "").replace(/\/+$/, "") || location.origin;
  // Records kept on the device so the app opens and shows the yard while offline (not photos or the audit log).
  const CACHED = new Set(["tanks", "slots", "slotRequests", "chat", "config", "users"]);
  const NO_STORE = new Set(["chatPhotos", "auditLog"]);   // read when someone opens them, never kept
  const TOKEN_KEY = "yardDbToken";

  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* storage off */ } },
    keys() { try { return Object.keys(localStorage); } catch (e) { return []; } },
  };
  const clone = v => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const fsError = (code, message) => Object.assign(new Error(message || code), { code, name: "FirebaseError" });
  const key = (c, id) => c + "/" + id;
  const later = fn => setTimeout(fn, 0);
  const newId = () => Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);

  // ---------------------------------------------------------------- Sign-in
  function tokenUser(t) {
    try {
      const d = JSON.parse(atob(String(t).split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (typeof d.e === "string" && d.x > Date.now()) return { email: d.e, uid: d.e, displayName: null };
    } catch (e) { /* not a yard token */ }
    return null;
  }
  let token = ls.get(TOKEN_KEY);
  let user = token ? tokenUser(token) : null;
  if (!user) { token = null; ls.del(TOKEN_KEY); }
  const authListeners = new Set();

  function setToken(t) {
    const next = t ? tokenUser(t) : null;
    if (t && !next) throw fsError("auth/invalid-custom-token", "The sign-in token isn't valid.");
    const changed = (user && user.email) !== (next && next.email);
    if (changed && user && !next) store.forget(user.email);   // signing out: nothing of this person stays on the device
    token = t || null;
    user = next;
    if (token) ls.set(TOKEN_KEY, token); else ls.del(TOKEN_KEY);
    auth.currentUser = user;
    if (changed) {
      store.restart();
      authListeners.forEach(cb => later(() => cb(user)));
    }
  }
  const notAllowed = () => Promise.reject(fsError("auth/operation-not-allowed", "Passwords are off. Use Sign in with Microsoft."));
  const auth = {
    currentUser: user,
    onAuthStateChanged(cb) {
      authListeners.add(cb);
      later(() => { if (authListeners.has(cb)) cb(user); });
      return () => authListeners.delete(cb);
    },
    signInWithCustomToken(t) {
      try { setToken(t); } catch (e) { return Promise.reject(e); }
      return Promise.resolve({ user });
    },
    signOut() { setToken(null); return Promise.resolve(); },
    setPersistence() { return Promise.resolve(); },
    signInWithEmailAndPassword: notAllowed,
    createUserWithEmailAndPassword: notAllowed,
    sendPasswordResetEmail: notAllowed,
  };

  // ---------------------------------------------------------------- Talking to the server
  async function api(path, opts) {
    if (!token) throw fsError("unauthenticated", "Signed out.");
    let r;
    try {
      r = await fetch(BASE + path, Object.assign({ cache: "no-store" }, opts, {
        headers: Object.assign({ Authorization: "Bearer " + token }, opts && opts.headers),
      }));
    } catch (e) {
      throw fsError("unavailable", "No connection to the yard server.");
    }
    if (r.status === 401) { later(() => { if (token) setToken(null); }); throw fsError("unauthenticated", "Signed out."); }
    let body = null;
    try { body = await r.json(); } catch (e) { /* no body */ }
    if (!r.ok) throw fsError((body && body.code) || (r.status >= 500 ? "unavailable" : "unknown"), "Request failed (" + r.status + ")");
    return body;
  }

  // ---------------------------------------------------------------- Records on this device
  // server: what the server last told us (with version numbers; deleted records stay as null so a late copy
  // can't bring them back). outbox: changes saved here and not yet confirmed, in order; shown on top of server.
  const store = (() => {
    let server = new Map();              // "c/id" -> { d, v }
    let outbox = [];                     // [{ wid, ops: [{ op, c, id, data }] }]
    let loaded = new Set();              // collections, queries or docs fetched since the live connection came up
    let listeners = new Set();
    let live = false, streamAbort = null, retryMs = 1000, retryTimer = null, flushing = false, flushTimer = null;
    const waiting = new Map();           // wid -> { resolve, reject } for saves made while this page is open
    const saveTimers = new Map();
    let gen = 0;                         // bumps on sign-in change, so old requests can't touch the new person's data

    const prefix = email => "yardDb:" + email + ":";
    const cacheKey = c => prefix(user.email) + "c:" + c;
    const outboxKey = () => prefix(user.email) + "outbox";

    function loadLocal() {
      server = new Map(); outbox = []; loaded = new Set();
      if (!user) return;
      CACHED.forEach(c => {
        try {
          const rows = JSON.parse(ls.get(cacheKey(c)) || "[]");
          rows.forEach(([id, d, v]) => server.set(key(c, id), { d, v }));
        } catch (e) { /* bad copy: fetched again */ }
      });
      try { outbox = JSON.parse(ls.get(outboxKey()) || "[]"); } catch (e) { outbox = []; }
    }
    function saveLocal(c) {
      if (!user || !CACHED.has(c) || saveTimers.has(c)) return;
      saveTimers.set(c, setTimeout(() => {
        saveTimers.delete(c);
        if (!user) return;
        const rows = [];
        server.forEach((x, k) => { if (x.d && k.slice(0, k.indexOf("/")) === c) rows.push([k.slice(k.indexOf("/") + 1), x.d, x.v]); });
        if (!ls.set(cacheKey(c), JSON.stringify(rows))) ls.del(cacheKey(c));   // too big for the device: kept online only
      }, 400));
    }
    function saveOutbox() { if (user) ls.set(outboxKey(), JSON.stringify(outbox)); }
    function forget(email) { const p = prefix(email); ls.keys().forEach(k => { if (k.indexOf(p) === 0) ls.del(k); }); }

    // A record as this device sees it: the server's copy with any unconfirmed changes on top.
    function view(c, id) {
      const k = key(c, id), s = server.get(k);
      let d = s ? s.d : null, pending = false;
      for (const w of outbox) for (const o of w.ops) {
        if (o.c !== c || o.id !== id) continue;
        pending = true;
        if (o.op === "delete") d = null;
        else if (o.op === "set") d = o.data;
        else if (d) d = Object.assign({}, d, o.data);
      }
      return { d, pending };
    }
    function idsIn(c) {
      const ids = new Set();
      server.forEach((x, k) => { if (k.slice(0, k.indexOf("/")) === c) ids.add(k.slice(k.indexOf("/") + 1)); });
      outbox.forEach(w => w.ops.forEach(o => { if (o.c === c) ids.add(o.id); }));
      return [...ids];
    }
    // The server's newer copy wins; an older one (arriving late) is ignored.
    function applyServer(c, id, d, v) {
      const k = key(c, id), cur = server.get(k);
      if (cur && cur.v > v) return false;
      server.set(k, { d: d == null ? null : d, v });
      return true;
    }

    // ---- Listeners: { c, id?, q?: { field, dir, limit }, cb, err, sig }
    function snapshotFor(L) {
      const fromCache = !(live && loaded.has(L.lkey));
      if (L.id != null) {
        const { d, pending } = view(L.c, L.id);
        return docSnap(L.c, L.id, d, { fromCache, hasPendingWrites: pending });
      }
      let rows = [], pendingAny = false;
      for (const id of idsIn(L.c)) {
        const { d, pending } = view(L.c, id);
        if (pending) pendingAny = true;
        if (d) rows.push({ id, d, pending });
      }
      if (L.q) rows = order(rows, L.q);
      else rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return querySnap(L.c, rows, { fromCache, hasPendingWrites: pendingAny });
    }
    function notify(c) {
      listeners.forEach(L => {
        if (c && L.c !== c) return;
        if (!L.ready) return;
        const snap = snapshotFor(L);
        const sig = snap._sig;
        if (sig === L.sig) return;
        L.sig = sig;
        try { L.cb(snap); } catch (e) { console.error(e); }
      });
      if (c) saveLocal(c); else CACHED.forEach(saveLocal);
    }

    async function load(L) {
      const g = gen;
      try {
        if (L.id != null) {
          const r = await api(`/api/doc/${encodeURIComponent(L.c)}/${encodeURIComponent(L.id)}`);
          if (g !== gen) return;
          applyServer(L.c, L.id, r.exists ? r.d : null, r.exists ? r.v : r.seq);
        } else {
          const qs = L.q ? `?orderBy=${encodeURIComponent(L.q.field)}&dir=${L.q.dir}&limit=${L.q.limit || ""}` : "";
          const r = await api(`/api/docs/${encodeURIComponent(L.c)}${qs}`);
          if (g !== gen) return;
          const got = new Set(r.docs.map(x => x.id));
          r.docs.forEach(x => applyServer(L.c, x.id, x.d, x.v));
          // A full read also tells us what was deleted while we weren't connected.
          if (!L.q) server.forEach((x, k) => {
            const c = k.slice(0, k.indexOf("/")), id = k.slice(k.indexOf("/") + 1);
            if (c === L.c && x.d && !got.has(id) && x.v <= r.seq) server.set(k, { d: null, v: r.seq });
          });
        }
        if (live) loaded.add(L.lkey);
        L.ready = true;
        notify(L.c);
      } catch (e) {
        if (g !== gen) return;
        if (e.code === "unavailable") {
          // Offline: show what this device has, then try again when the live connection comes back.
          if (!L.ready) { L.ready = true; notify(L.c); }
          return;
        }
        if (L.err && listeners.has(L)) later(() => L.err(e));
        listeners.delete(L);
      }
    }

    function listen(L) {
      L.lkey = L.id != null ? key(L.c, L.id) : L.q ? `${L.c}?${L.q.field},${L.q.dir},${L.q.limit}` : L.c;
      listeners.add(L);
      if (!user) { later(() => L.err && L.err(fsError("permission-denied", "Signed out."))); listeners.delete(L); return () => {}; }
      // Something to show already (saved on this device): show it now, marked as not yet confirmed by the server.
      const known = L.id != null ? server.has(key(L.c, L.id)) || view(L.c, L.id).pending : idsIn(L.c).length > 0;
      if (known) { L.ready = true; later(() => { if (listeners.has(L)) notify(L.c); }); }
      startStream();
      if (live) load(L);
      return () => listeners.delete(L);
    }

    // ---- Live updates (server-sent events over fetch, so the sign-in token can go in a header)
    async function startStream() {
      if (streamAbort || !user || !window.fetch) return;
      const g = gen, ctrl = new AbortController();
      streamAbort = ctrl;
      clearTimeout(retryTimer);
      // The server sends a ping every 20 s. Nothing for 50 s means the connection is dead even if it looks open.
      let stale = false, quiet = null;
      const watch = () => { clearTimeout(quiet); quiet = setTimeout(() => { stale = true; ctrl.abort(); }, 50000); };
      try {
        watch();
        const r = await fetch(BASE + "/api/stream", { headers: { Authorization: "Bearer " + token }, cache: "no-store", signal: ctrl.signal });
        if (r.status === 401) { clearTimeout(quiet); streamAbort = null; if (token) setToken(null); return; }
        if (!r.ok || !r.body) throw new Error("stream " + r.status);
        const reader = r.body.getReader(), dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          watch();
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const line = chunk.split("\n").find(l => l.indexOf("data: ") === 0);
            if (!line || g !== gen) continue;
            let m; try { m = JSON.parse(line.slice(6)); } catch (e) { continue; }
            if (m.t === "hello") onLive();
            else if (m.t === "doc") onDoc(m);
          }
        }
        throw new Error("stream ended");
      } catch (e) {
        clearTimeout(quiet);
        if (g !== gen || (ctrl.signal.aborted && !stale)) return;
        streamAbort = null;
        live = false; loaded = new Set();
        // Offline: everything open shows what this device has, marked as not confirmed (like Firebase offline).
        listeners.forEach(L => { L.ready = true; });
        notify();
        retryTimer = setTimeout(startStream, retryMs);
        retryMs = Math.min(retryMs * 2, 15000);
      }
    }
    function onLive() {
      live = true; retryMs = 1000; loaded = new Set();
      // Read everything that's open again, so changes made while we were away show up.
      listeners.forEach(load);
      flush();
    }
    const queryCols = () => new Set([...listeners].filter(L => L.q).map(L => L.c));
    function onDoc(m) {
      if (!applyServer(m.c, m.id, m.d, m.v)) return;
      notify(m.c);
      // A deleted message frees a place in "the newest N": read that list again to fill it.
      if (m.d == null && queryCols().has(m.c)) listeners.forEach(L => { if (L.q && L.c === m.c) load(L); });
    }

    // ---- Saving
    function write(ops) {
      if (!user) return Promise.reject(fsError("permission-denied", "Signed out."));
      const w = { wid: newId(), ops: clone(ops) };
      outbox.push(w); saveOutbox();
      const p = new Promise((resolve, reject) => waiting.set(w.wid, { resolve, reject }));
      [...new Set(ops.map(o => o.c))].forEach(c => notify(c));
      flush();
      return p;
    }
    async function flush() {
      if (flushing || !user || !outbox.length) return;
      flushing = true;
      clearTimeout(flushTimer);
      const g = gen;
      try {
        while (outbox.length && g === gen) {
          const w = outbox[0];
          let r;
          try {
            r = await api("/api/write", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ops: w.ops, wid: w.wid }) });
          } catch (e) {
            if (g !== gen) return;
            if (e.code === "unavailable" || e.code === "unauthenticated" || e.code === "internal") {
              flushTimer = setTimeout(flush, 5000);   // offline or the server is busy: keep it and try again
              return;
            }
            // Refused (not allowed, or invalid): drop it, like Firebase undoes a refused change.
            outbox.shift(); saveOutbox();
            const h = waiting.get(w.wid); waiting.delete(w.wid);
            [...new Set(w.ops.map(o => o.c))].forEach(c => notify(c));
            if (h) h.reject(e);
            continue;
          }
          if (g !== gen) return;
          outbox.shift(); saveOutbox();
          (r.docs || []).forEach(x => applyServer(x.c, x.id, x.d, x.v));
          const h = waiting.get(w.wid); waiting.delete(w.wid);
          [...new Set(w.ops.map(o => o.c))].forEach(c => notify(c));
          if (h) h.resolve();
        }
      } finally { if (g === gen) flushing = false; }
    }

    // ---- One-off reads (get)
    async function getDoc(c, id) {
      try {
        const r = await api(`/api/doc/${encodeURIComponent(c)}/${encodeURIComponent(id)}`);
        if (!NO_STORE.has(c)) { applyServer(c, id, r.exists ? r.d : null, r.exists ? r.v : r.seq); notify(c); }
        const pend = view(c, id).pending;
        return docSnap(c, id, NO_STORE.has(c) ? (r.exists ? r.d : null) : view(c, id).d, { fromCache: false, hasPendingWrites: pend });
      } catch (e) {
        if (e.code !== "unavailable" || NO_STORE.has(c)) throw e;
        const { d, pending } = view(c, id);
        if (!d && !server.has(key(c, id))) throw e;
        return docSnap(c, id, d, { fromCache: true, hasPendingWrites: pending });
      }
    }
    async function getQuery(c, q) {
      const qs = q ? `?orderBy=${encodeURIComponent(q.field)}&dir=${q.dir}&limit=${q.limit || ""}` : "";
      const r = await api(`/api/docs/${encodeURIComponent(c)}${qs}`);
      return querySnap(c, r.docs.map(x => ({ id: x.id, d: x.d, pending: false })), { fromCache: false, hasPendingWrites: false });
    }

    function restart() {
      gen++;
      if (streamAbort) streamAbort.abort();
      streamAbort = null; live = false; flushing = false;
      clearTimeout(retryTimer); clearTimeout(flushTimer);
      saveTimers.forEach(t => clearTimeout(t)); saveTimers.clear();
      listeners = new Set();
      waiting.forEach(h => h.reject(fsError("cancelled", "Signed out."))); waiting.clear();
      loadLocal();
      if (user && outbox.length) startStream();
    }
    window.addEventListener("online", () => { if (user && !live) { clearTimeout(retryTimer); retryMs = 1000; if (!streamAbort) startStream(); } flush(); });

    loadLocal();
    if (user && outbox.length) startStream();
    return { listen, write, getDoc, getQuery, restart, forget };
  })();

  // Same order as the server and Firebase: records without the field are left out, plain text comparison.
  function order(rows, q) {
    const f = q.field;
    rows = rows.filter(r => r.d && r.d[f] !== undefined && r.d[f] !== null);
    rows.sort((a, b) => {
      const x = String(a.d[f]), y = String(b.d[f]);
      const c = x < y ? -1 : x > y ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      return q.dir === "desc" ? -c : c;
    });
    return q.limit ? rows.slice(0, q.limit) : rows;
  }

  // ---------------------------------------------------------------- Firebase-shaped objects
  function docSnap(c, id, d, metadata) {
    return {
      id, exists: !!d, ref: docRef(c, id), metadata,
      data: () => (d ? clone(d) : undefined),
      _sig: JSON.stringify([d, metadata.fromCache, metadata.hasPendingWrites]),
    };
  }
  function querySnap(c, rows, metadata) {
    const docs = rows.map(r => ({
      id: r.id, exists: true, ref: docRef(c, r.id),
      metadata: { fromCache: metadata.fromCache, hasPendingWrites: !!r.pending },
      data: () => clone(r.d),
    }));
    return {
      docs, size: docs.length, empty: !docs.length, metadata,
      forEach: fn => docs.forEach(fn),
      docChanges: () => [],
      _sig: JSON.stringify([rows.map(r => [r.id, r.d, !!r.pending]), metadata.fromCache, metadata.hasPendingWrites]),
    };
  }
  // onSnapshot([options], next, [error]) like Firebase; options (includeMetadataChanges) are always on here.
  function snapArgs(a) {
    const args = [...a];
    if (args[0] && typeof args[0] === "object" && typeof args[0].next !== "function") args.shift();
    if (args[0] && typeof args[0] === "object") return { cb: args[0].next, err: args[0].error };
    return { cb: args[0], err: args[1] };
  }
  const checkData = d => { if (!d || typeof d !== "object" || Array.isArray(d)) throw fsError("invalid-argument", "A record must be an object."); return d; };
  function docRef(c, id) {
    return {
      id, path: key(c, id), _c: c, _id: id,
      set: d => store.write([{ op: "set", c, id, data: checkData(d) }]),
      update: d => store.write([{ op: "update", c, id, data: checkData(d) }]),
      delete: () => store.write([{ op: "delete", c, id }]),
      get: () => store.getDoc(c, id),
      onSnapshot(...a) { const { cb, err } = snapArgs(a); return store.listen({ c, id, cb, err }); },
    };
  }
  function query(c, q) {
    return {
      orderBy: (field, dir) => query(c, Object.assign({}, q, { field, dir: dir === "desc" ? "desc" : "asc" })),
      limit: n => query(c, Object.assign({}, q, { limit: Math.max(0, n | 0) })),
      get: () => store.getQuery(c, q && q.field ? q : null),
      onSnapshot(...a) { const { cb, err } = snapArgs(a); return store.listen({ c, q: q && q.field ? q : null, cb, err }); },
    };
  }
  function collection(c) {
    return Object.assign(query(c, null), {
      id: c,
      doc: id => docRef(c, id == null ? newId() : String(id)),
    });
  }
  const db = {
    collection,
    batch() {
      const ops = [];
      const b = {
        set(ref, d) { ops.push({ op: "set", c: ref._c, id: ref._id, data: checkData(d) }); return b; },
        update(ref, d) { ops.push({ op: "update", c: ref._c, id: ref._id, data: checkData(d) }); return b; },
        delete(ref) { ops.push({ op: "delete", c: ref._c, id: ref._id }); return b; },
        commit: () => (ops.length ? store.write(ops) : Promise.resolve()),
      };
      return b;
    },
    enablePersistence: () => Promise.resolve(),
  };

  const app = { name: "[DEFAULT]", auth: () => auth, firestore: () => db };
  const authFn = () => auth;
  authFn.Auth = { Persistence: { LOCAL: "local", SESSION: "session", NONE: "none" } };
  window.firebase = {
    initializeApp: (cfg, name) => (name ? { name, auth: () => auth, firestore: () => db } : app),
    auth: authFn,
    firestore: () => db,
    apps: [app],
  };
})();
