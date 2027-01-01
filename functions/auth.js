// ===== IMS LOGIN =====
// Passwords live in the _auth collection, which the Firestore rules keep everyone out of. Only this function can read it, so
// the app sends a password here and gets back yes or no. Nobody has to change their password: old ones are checked the same
// way as before, then saved again in a much slower-to-crack format the first time each person logs in.
//   _auth/team_<teamId>  { k: saved password, reset: an admin cleared it }     _auth/admin { k }     _auth/meta { done }
//   _auth/try_<hash>     wrong guesses in the last 15 minutes
const crypto = require('crypto');
const MOVED = 'moved';            // left in the team itself: older open tabs then say "wrong password" instead of "set a new one"
const WINDOW = 15 * 60e3, MIN = 8, MAX = 200;
const sha = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => e ? no(e) : ok(k.toString('hex'))));
async function make(pw) { const salt = crypto.randomBytes(16).toString('hex'); return `s2$${salt}$${await scrypt(pw, salt)}`; }
async function check(pw, k) {
  if (typeof k !== 'string' || !k) return false;
  const p = k.split('$');
  if (p[0] === 's2' && p.length === 3) return same(await scrypt(pw, p[1]), p[2]);
  if (p[0] === 's1' && p.length === 3) return same(sha(p[1] + pw), p[2]);
  if (p[0] === 'plain') return same(sha(pw), sha(k.slice(6)));   // the old admin password, until it's first used
  return /^[0-9a-f]{64}$/.test(k) && same(sha(pw), k);
}
class Stop extends Error { constructor(code, extra) { super(code); this.code = code; this.extra = extra || {}; } }

// Takes every passwordHash out of a saved document, however deep it is. Returns [copy, how many].
function strip(v) { let n = 0; const go = x => { if (Array.isArray(x)) return x.map(go); if (!x || typeof x !== 'object' || Object.getPrototypeOf(x) !== Object.prototype) return x;
  const o = {}; for (const k of Object.keys(x)) { if (k === 'passwordHash') { if (x[k] && x[k] !== MOVED) n++; continue; } o[k] = go(x[k]); } return o; }; const out = go(v); return [out, n]; }

module.exports = function build(db) {
  const A = id => db.collection('_auth').doc(id), T = id => db.collection('teams').doc(id);
  const data = async ref => { const s = await ref.get(); return s.exists ? s.data() || {} : null; };
  const isDone = async () => !!((await data(A('meta'))) || {}).done;

  // Three limits at once: this person on this account, everybody on this account, and this person on any account.
  const keys = (who, ip) => [[`try_${sha(who + '|' + ip).slice(0, 32)}`, 5], [`try_${sha(who + '|all').slice(0, 32)}`, 40], [`try_${sha('ip|' + ip).slice(0, 32)}`, 100]];
  // Counts the guess BEFORE checking it, so a burst of guesses at the same moment can't slip past the limit.
  async function spend(who, ip) { const K = keys(who, ip), now = Date.now();
    return db.runTransaction(async tx => { const S = await Promise.all(K.map(([id]) => tx.get(A(id)))); const L = S.map(s => ((s.exists && s.data().t) || []).filter(t => t > now - WINDOW));
      for (let i = 0; i < K.length; i++) if (L[i].length >= K[i][1]) throw new Stop('blocked', { retry: Math.max(1000, L[i][0] + WINDOW - now) });
      K.forEach(([id], i) => tx.set(A(id), { t: L[i].concat(now), at: now }));
      return K[0][1] - L[0].length - 1; }); }
  async function refund(who, ip) { const K = keys(who, ip); await A(K[0][0]).delete();
    for (const [id] of K.slice(1)) await db.runTransaction(async tx => { const s = await tx.get(A(id)); if (s.exists) { const t = (s.data().t || []).slice(0, -1); tx.set(A(id), { t, at: Date.now() }); } }); }

  async function team(id) {
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) throw new Stop('bad');
    const [t, a, done] = await Promise.all([data(T(id)), data(A('team_' + id)), isDone()]);
    if (!t) throw new Stop('gone');
    // Until everybody has been moved, a password still sitting in the team is the newest one.
    const old = !done && typeof t.passwordHash === 'string' && t.passwordHash !== MOVED ? t.passwordHash : null;
    return { id, t, k: old || (a && a.k) || null, reset: !!(a && a.reset), old };
  }
  async function save(id, pw) { await A('team_' + id).set({ k: await make(pw), reset: false, at: Date.now() }); await T(id).update({ passwordHash: MOVED }); }
  const okNew = pw => { if (typeof pw !== 'string' || pw.length < MIN) throw new Stop('short'); if (pw.length > MAX) throw new Stop('long'); };
  const pwIn = pw => { if (typeof pw !== 'string' || !pw || pw.length > MAX) throw new Stop('wrong', { left: null }); return pw; };
  const state = x => x.k ? 'password' : x.t.discordId && !x.reset ? 'discord' : 'setpassword';

  async function guess(who, ip, pw, k) { pwIn(pw); const left = await spend(who, ip); if (!(await check(pw, k))) throw new Stop('wrong', { left }); await refund(who, ip); }
  async function admin(pw, ip) { const a = await data(A('admin')); let k = a && a.k;
    if (!k) { const s = await data(db.collection('settings').doc('adminPassword')); k = s && typeof s.value === 'string' && s.value ? 'plain$' + s.value : null; }
    if (!k) throw new Stop('noadmin');
    await guess('admin', ip, pw, k);
    if (!k.startsWith('s2$')) await setAdmin(pw); }
  async function setAdmin(pw) { await A('admin').set({ k: await make(pw), at: Date.now() }); await db.collection('settings').doc('adminPassword').set({ value: null }); }

  // Moves everyone at once. Safe to run again: it never replaces a newer password with an older one.
  async function move() {
    if (await isDone()) return { already: true };
    let moved = 0, none = 0, backups = 0;
    for (const d of (await db.collection('teams').get()).docs) {
      // one account at a time, so somebody changing their password at this second can't be overwritten
      const r = await db.runTransaction(async tx => { const s = await tx.get(d.ref); if (!s.exists) return 0; const h = s.data().passwordHash; if (h === MOVED) return 1; if (typeof h !== 'string' || !h) return 0;
        tx.set(A('team_' + d.id), { k: h, reset: false, at: Date.now() }); tx.update(d.ref, { passwordHash: MOVED }); return 1; });
      r ? moved++ : none++;
    }
    // Old copies of accounts kept elsewhere (account merges, backups) had passwords in them too.
    for (const c of await db.listCollections()) { if (c.id === 'teams' || c.id.startsWith('_')) continue;
      for (const d of (await c.get()).docs) { const was = d.data(), [now, n] = strip(was); if (!n) continue; const up = {}; for (const k of Object.keys(was)) if (strip(was[k])[1] && k in now) up[k] = now[k];
        if ('passwordHash' in was) up.passwordHash = MOVED; await d.ref.update(up); backups += n; } }
    const left = (await db.collection('teams').get()).docs.filter(d => { const h = d.data().passwordHash; return typeof h === 'string' && h && h !== MOVED; }).length;
    if (!left) await A('meta').set({ done: Date.now() });
    return { moved, none, backups, left };
  }

  const DO = {
    state: async b => { const x = await team(b.id); return { state: state(x) }; },
    login: async (b, ip) => { const x = await team(b.id); if (!x.k) throw new Stop('nopw', { state: state(x) }); await guess(b.id, ip, b.pw, x.k); if (x.old || !x.k.startsWith('s2$')) await save(b.id, b.pw); return {}; },
    first: async (b, ip) => { okNew(b.pw); const x = await team(b.id), s = state(x); if (s !== 'setpassword') throw new Stop(s === 'discord' ? 'discord' : 'haspw'); await save(b.id, b.pw); return {}; },
    change: async (b, ip) => { okNew(b.pw); const x = await team(b.id); if (!x.k) { if (state(x) === 'discord') throw new Stop('discord'); await save(b.id, b.pw); return {}; } await guess(b.id, ip, b.cur, x.k); await save(b.id, b.pw); return {}; },
    admin: async (b, ip) => { await admin(b.pw, ip); return { moved: await isDone() }; },
    adminpw: async (b, ip) => { okNew(b.pw); await admin(b.cur, ip); await setAdmin(b.pw); return {}; },
    reset: async (b, ip) => { await admin(b.admin, ip); await team(b.id); await A('team_' + b.id).set({ k: null, reset: true, at: Date.now() }); await T(b.id).update({ passwordHash: null }); return {}; },
    move: async (b, ip) => { await admin(b.admin, ip); return move(); }
  };
  async function handle(body, ip) {
    try { const b = body && typeof body === 'object' ? body : {}; if (!Object.prototype.hasOwnProperty.call(DO, b.a)) throw new Stop('bad'); return [200, { ok: true, ...(await DO[b.a](b, ip || '?')) }]; }
    catch (e) { if (e instanceof Stop) return [200, { ok: false, why: e.code, ...e.extra }]; console.error('imsAuth', e); return [500, { ok: false, why: 'error' }]; }
  }
  return { handle };
};
module.exports.strip = strip;
