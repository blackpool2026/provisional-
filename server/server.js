// Provisional - servidor del prototipo (Node 22+, sin dependencias externas).
// El servidor es un ALMACÉN con guardia: guarda y entrega información, y solo decide dos cosas:
//   1) quién puede guardar o consultar (roles y calles)  2) que los datos únicos no se repitan.
// Todo lo demás lo hace la app. Base de datos: SQLite integrada; para producción se migra a PostgreSQL.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_VERSION = '0.6.1';
const WEB = path.join(HERE, '..', 'web');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
const TOKEN_TTL = 72 * 3600e3; // sesión de 72 h, se renueva sola al sincronizar
const ROLES = ['censista', 'lider', 'auditor'];
// Cadena de aprobación. Hoy un solo nivel (líder). Para sumar niveles se agregan roles a esta lista.
const APPROVAL_CHAIN = ['lider'];
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();
const digits = (s) => String(s || '').replace(/\D/g, '');
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function hashPwd(pw, salt) { return crypto.scryptSync(pw, salt, 32).toString('hex'); }
function checkPwd(pw, salt, hash) {
  const a = Buffer.from(hashPwd(pw, salt), 'hex'), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createApp({ dbFile = path.join(HERE, 'data.db'), secret = 'cambia-este-secreto-en-produccion' } = {}) {
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE, name TEXT, role TEXT, zona TEXT, salt TEXT, hash TEXT);
    CREATE TABLE IF NOT EXISTS households(id TEXT PRIMARY KEY, zona TEXT, cedula_jefe TEXT, data TEXT, hash TEXT, version INTEGER,
      estado TEXT, observacion TEXT, created_by TEXT, updated_by TEXT, created_at TEXT, updated_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_h_zona ON households(zona);
    CREATE INDEX IF NOT EXISTS idx_h_ced ON households(cedula_jefe);
    CREATE INDEX IF NOT EXISTS idx_h_upd ON households(updated_at, id);
    CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, ts TEXT, user TEXT, action TEXT, entity TEXT, detail TEXT, prev TEXT, hash TEXT);
    -- Historial: cada versión aplicada queda guardada
    CREATE TABLE IF NOT EXISTS versions(id INTEGER PRIMARY KEY, household_id TEXT, version INTEGER, data TEXT, estado TEXT, by_user TEXT, by_role TEXT, device TEXT, ts TEXT, kind TEXT);
    CREATE INDEX IF NOT EXISTS idx_v_h ON versions(household_id);
    -- Choques: la versión que no se pudo aplicar se guarda completa hasta que alguien elija
    CREATE TABLE IF NOT EXISTS conflicts(id INTEGER PRIMARY KEY, household_id TEXT, base_version INTEGER, mine_data TEXT, mine_ready INTEGER, mine_user TEXT, mine_device TEXT,
      server_version INTEGER, server_user TEXT, server_role TEXT, ts TEXT, status TEXT, resolved_by TEXT, resolved_at TEXT, chosen TEXT);
    CREATE INDEX IF NOT EXISTS idx_c_h ON conflicts(household_id, status);
    -- Datos únicos: quién tiene reservada cada cédula, teléfono o dirección
    CREATE TABLE IF NOT EXISTS uniq(kind TEXT, k TEXT, household_id TEXT, PRIMARY KEY(kind, k, household_id));
    CREATE INDEX IF NOT EXISTS idx_u_k ON uniq(kind, k);
    CREATE TABLE IF NOT EXISTS exceptions(id INTEGER PRIMARY KEY, household_id TEXT, kind TEXT, k TEXT, reason TEXT, by_user TEXT, ts TEXT);
  `);
  // Migración aditiva: agrega columnas nuevas sin tocar los datos existentes
  const addCol = (t, c, def) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`); };
  addCol('households', 'ready', 'INTEGER DEFAULT 0'); addCol('households', 'last_op', "TEXT DEFAULT ''"); addCol('households', 'last_device', "TEXT DEFAULT ''");
  addCol('households', 'dups', "TEXT DEFAULT ''"); addCol('households', 'has_conflict', 'INTEGER DEFAULT 0'); addCol('households', 'updated_role', "TEXT DEFAULT ''");
  addCol('users', 'active', 'INTEGER DEFAULT 1');
  addCol('households', 'baja', "TEXT DEFAULT ''"); addCol('households', 'baja_motivo', "TEXT DEFAULT ''"); addCol('households', 'baja_por', "TEXT DEFAULT ''");
  addCol('households', 'baja_ts', "TEXT DEFAULT ''"); addCol('households', 'baja_prev', "TEXT DEFAULT ''");

  // Usuarios de demostración (DATOS FICTICIOS). Cambiar o borrar antes de usar datos reales.
  if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
    const ins = db.prepare('INSERT INTO users(username,name,role,zona,salt,hash,active) VALUES(?,?,?,?,?,?,1)');
    for (const [u, n, r, z] of [['censista1', 'Censista Uno', 'censista', 'Calle 1'], ['censista2', 'Censista Dos', 'censista', 'Calle 2'],
      ['lider1', 'Líder de Calle', 'lider', '*'], ['auditor1', 'Auditor', 'auditor', '*']]) {
      const salt = crypto.randomBytes(16).toString('hex');
      ins.run(u, n, r, z, salt, hashPwd('demo1234', salt));
    }
  }

  // ---- Bitácora de auditoría encadenada con hash (si alguien la altera, se detecta)
  function audit(user, action, entity, detail = '') {
    const last = db.prepare('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get();
    const prev = last ? last.hash : 'GENESIS';
    const ts = now();
    const hash = sha([prev, ts, user, action, entity, detail].join('|'));
    db.prepare('INSERT INTO audit(ts,user,action,entity,detail,prev,hash) VALUES(?,?,?,?,?,?,?)').run(ts, user, action, entity, detail, prev, hash);
  }
  function verifyAudit() {
    let prev = 'GENESIS', n = 0;
    for (const r of db.prepare('SELECT * FROM audit ORDER BY id').all()) {
      const h = sha([prev, r.ts, r.user, r.action, r.entity, r.detail].join('|'));
      if (r.prev !== prev || r.hash !== h) return { ok: false, broken_at: r.id };
      prev = r.hash; n++;
    }
    return { ok: true, entries: n };
  }

  // ---- Acceso: contraseñas con scrypt, token firmado, bloqueo por intentos, usuario activo en cada petición
  const fails = new Map();
  const sign = (p) => { const b = Buffer.from(JSON.stringify(p)).toString('base64url'); return b + '.' + crypto.createHmac('sha256', secret).update(b).digest('base64url'); };
  function verify(tok) {
    if (!tok) return null;
    const [b, s] = tok.split('.');
    if (!b || !s) return null;
    const exp = crypto.createHmac('sha256', secret).update(b).digest('base64url');
    if (s.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(exp))) return null;
    try { const p = JSON.parse(Buffer.from(b, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
  }
  const makeToken = (u) => sign({ u: u.username, exp: Date.now() + TOKEN_TTL });
  const publicUser = (u) => ({ u: u.username, n: u.name, r: u.role, z: u.zona });
  // El rol y la calle se leen SIEMPRE de la base de datos: si desactivas o cambias a alguien, vale desde su próxima petición.
  function authUser(req) {
    const p = verify((req.headers.authorization || '').replace(/^Bearer /, ''));
    if (!p) return null;
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(p.u);
    return u && u.active ? publicUser(u) : null;
  }

  const baseHeaders = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' };
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
  const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...baseHeaders, ...cors }); res.end(JSON.stringify(obj)); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let d = ''; req.on('data', (c) => { d += c; if (d.length > 2e6) { reject(new Error('too_big')); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error('bad_json')); } });
  });

  function validate(d) {
    if (!d || typeof d !== 'object') return 'datos_invalidos';
    const j = d.jefe || {};
    const ced = digits(j.cedula);
    if (ced.length < 6 || ced.length > 9) return 'cedula_invalida';
    if (!String(j.nombres || '').trim()) return 'nombre_requerido';
    if (!Array.isArray(d.integrantes) || d.integrantes.length > 40) return 'integrantes_invalidos';
    for (const p of d.integrantes) { const c = digits(p && p.cedula); if (c && (c.length < 6 || c.length > 9)) return 'cedula_integrante_invalida'; }
    return null;
  }

  // ---- Datos únicos: cédula (jefe e integrantes), teléfono del jefe y dirección de la vivienda
  function keysOf(data) {
    const keys = [], jc = digits(data.jefe.cedula), seen = new Set([jc]);
    keys.push({ kind: 'cedula', k: jc, raw: jc });
    for (const p of data.integrantes || []) {
      const c = digits(p.cedula);
      if (!c || c === jc) continue; // el jefe puede aparecer también en su propia lista de integrantes
      if (seen.has(c)) return { error: 'cedula_repetida_en_hogar' };
      seen.add(c); keys.push({ kind: 'cedula', k: c, raw: c });
    }
    const tel = digits(data.jefe.telefono);
    if (tel) keys.push({ kind: 'telefono', k: tel, raw: tel });
    const dir = norm(data.direccion);
    if (dir) keys.push({ kind: 'direccion', k: norm(data.zona) + '|' + dir, raw: data.direccion });
    return { keys };
  }
  function whereInfo(user, hid) {
    const r = db.prepare('SELECT zona,data,created_by FROM households WHERE id=?').get(hid);
    if (!r) return '';
    if (user.r === 'censista' && r.created_by !== user.u) return 'otra familia registrada en ' + (r.zona || 'otra calle');
    const j = JSON.parse(r.data).jefe;
    return (j.nombres + ' ' + (j.apellidos || '')).trim() + ' (' + (r.zona || 'sin calle') + ')';
  }
  function findDups(user, hid, keys) {
    const out = [];
    for (const k of keys) {
      if (db.prepare('SELECT 1 FROM exceptions WHERE household_id=? AND kind=? AND k=?').get(hid, k.kind, k.k)) continue; // excepción ya autorizada
      const o = db.prepare('SELECT household_id id FROM uniq WHERE kind=? AND k=? AND household_id<>? LIMIT 1').get(k.kind, k.k, hid);
      if (o) { const d = { kind: k.kind, value: k.raw, where: whereInfo(user, o.id) }; if (user.r !== 'censista') d.owner = o.id; out.push(d); }
    }
    return out;
  }
  // Un borrador no reserva datos; solo lo hace un registro enviado y sin repetidos.
  function evaluate(user, hid, data, ready) {
    const kr = keysOf(data);
    if (kr.error) return { error: kr.error };
    const dups = findDups(user, hid, kr.keys);
    const held = ready && dups.length > 0;
    return { keys: kr.keys, dups, reserve: ready && !held, estado: held ? 'bloqueado' : ready ? 'enviado' : 'borrador' };
  }
  function reserve(hid, ev) {
    db.prepare('DELETE FROM uniq WHERE household_id=?').run(hid);
    if (ev.reserve) for (const k of ev.keys) db.prepare('INSERT OR IGNORE INTO uniq(kind,k,household_id) VALUES(?,?,?)').run(k.kind, k.k, hid);
  }
  const pushVersion = (hid, version, data, estado, user, device, kind) =>
    db.prepare('INSERT INTO versions(household_id,version,data,estado,by_user,by_role,device,ts,kind) VALUES(?,?,?,?,?,?,?,?,?)').run(hid, version, data, estado, user.u, user.r, device || '', now(), kind);
  const refreshConflictFlag = (hid) =>
    db.prepare('UPDATE households SET has_conflict=? WHERE id=?').run(db.prepare("SELECT 1 FROM conflicts WHERE household_id=? AND status='open' LIMIT 1").get(hid) ? 1 : 0, hid);
  const item = (r) => ({ id: r.id, data: JSON.parse(r.data), version: r.version, estado: r.estado, observacion: r.observacion, ready: !!r.ready, dups: r.dups ? JSON.parse(r.dups) : [],
    has_conflict: !!r.has_conflict, baja: r.baja ? { estado: r.baja, motivo: r.baja_motivo, por: r.baja_por, ts: r.baja_ts } : null, created_by: r.created_by, updated_by: r.updated_by, updated_at: r.updated_at });

  // ---- Sincronización: guarda lo que llega, sin duplicar y sin pisar en silencio
  function syncItems(user, items) {
    const results = [];
    for (const it of items.slice(0, 50)) {
      if (!it || !UUID.test(it.id || '')) { results.push({ id: it && it.id, status: 'invalid', error: 'id_invalido' }); continue; }
      const err = validate(it.data);
      if (err) { results.push({ id: it.id, status: 'invalid', error: err }); continue; }
      const zona = user.r === 'censista' ? user.z : String(it.data.zona || '').slice(0, 80);
      const data = { ...it.data, zona }, body = JSON.stringify(data), ready = it.ready ? 1 : 0;
      const device = String(it.device || '').slice(0, 64), op = String(it.op || '').slice(0, 64);
      const hash = sha(body + '|' + ready);
      const row = db.prepare('SELECT * FROM households WHERE id=?').get(it.id);
      const ev = evaluate(user, it.id, data, !!ready);
      if (ev.error) { results.push({ id: it.id, status: 'invalid', error: ev.error }); continue; }
      const t = now();
      if (!row) {
        db.prepare(`INSERT INTO households(id,zona,cedula_jefe,data,hash,version,estado,observacion,created_by,updated_by,created_at,updated_at,ready,last_op,last_device,dups,has_conflict,updated_role)
          VALUES(?,?,?,?,?,1,?,'',?,?,?,?,?,?,?,?,0,?)`).run(it.id, zona, digits(data.jefe.cedula), body, hash, ev.estado, user.u, user.u, t, t, ready, op, device, ev.dups.length ? JSON.stringify(ev.dups) : '', user.r);
        reserve(it.id, ev); pushVersion(it.id, 1, body, ev.estado, user, device, 'crear'); audit(user.u, 'crear', it.id, ev.estado);
        results.push({ id: it.id, status: ev.estado === 'bloqueado' ? 'held' : 'ok', version: 1, estado: ev.estado, dups: ev.dups });
        continue;
      }
      if ((op && row.last_op === op) || row.hash === hash) { results.push({ id: it.id, status: 'duplicate', version: row.version, estado: row.estado, dups: row.dups ? JSON.parse(row.dups) : [] }); continue; }
      if (user.r === 'censista' && row.created_by !== user.u) { results.push({ id: it.id, status: 'forbidden' }); continue; }
      if (row.baja === 'baja') { results.push({ id: it.id, status: 'baja', estado: row.estado }); continue; }
      if (user.r === 'censista' && row.estado === 'aprobado') { results.push({ id: it.id, status: 'locked', estado: row.estado }); continue; }
      // ¿La edición parte de la última versión? Si no, es un choque. Excepción: reenvío del mismo usuario desde el mismo aparato.
      const continuity = Number(it.base_version) === row.version || (device && row.last_device === device && row.updated_by === user.u);
      if (!continuity) {
        const mine = db.prepare("SELECT id FROM conflicts WHERE household_id=? AND mine_user=? AND mine_device=? AND status='open' AND mine_data=?").get(it.id, user.u, device, body);
        let cid = mine && mine.id;
        if (!cid) {
          cid = Number(db.prepare(`INSERT INTO conflicts(household_id,base_version,mine_data,mine_ready,mine_user,mine_device,server_version,server_user,server_role,ts,status)
            VALUES(?,?,?,?,?,?,?,?,?,?,'open')`).run(it.id, Number(it.base_version) || 0, body, ready, user.u, device, row.version, row.updated_by, row.updated_role, t).lastInsertRowid);
          refreshConflictFlag(it.id); audit(user.u, 'choque', it.id, 'conflicto #' + cid);
        }
        results.push({ id: it.id, status: 'conflict', conflict_id: cid, server: { data: JSON.parse(row.data), version: row.version, estado: row.estado, observacion: row.observacion } });
        continue;
      }
      const v = row.version + 1;
      db.prepare(`UPDATE households SET zona=?,cedula_jefe=?,data=?,hash=?,version=?,estado=?,updated_by=?,updated_at=?,ready=?,last_op=?,last_device=?,dups=?,updated_role=?,
        observacion=CASE WHEN ?='enviado' THEN '' ELSE observacion END WHERE id=?`)
        .run(zona, digits(data.jefe.cedula), body, hash, v, ev.estado, user.u, t, ready, op, device, ev.dups.length ? JSON.stringify(ev.dups) : '', user.r, ev.estado, it.id);
      reserve(it.id, ev); pushVersion(it.id, v, body, ev.estado, user, device, 'editar'); audit(user.u, 'editar', it.id, 'v' + v);
      results.push({ id: it.id, status: ev.estado === 'bloqueado' ? 'held' : 'ok', version: v, estado: ev.estado, dups: ev.dups });
    }
    return results;
  }

  // ---- Revisión del líder: aprobar, devolver o autorizar una excepción de dato repetido
  function review(user, { id, accion, observacion }) {
    const row = db.prepare('SELECT * FROM households WHERE id=?').get(id);
    if (!row) return { code: 404, body: { error: 'no_existe' } };
    if (row.baja === 'baja') return { code: 409, body: { error: 'familia_en_baja' } };
    const obs = String(observacion || '').trim().slice(0, 500);
    const t = now(), v = row.version + 1;
    if (accion === 'aprobar') {
      if (row.estado !== 'enviado') return { code: 409, body: { error: 'solo_se_aprueba_lo_enviado' } };
      db.prepare("UPDATE households SET estado='aprobado',observacion=?,version=?,updated_by=?,updated_at=?,updated_role=?,last_op='',last_device='' WHERE id=?").run(obs, v, user.u, t, user.r, id);
      pushVersion(id, v, row.data, 'aprobado', user, '', 'aprobar'); audit(user.u, 'aprobar', id, obs.slice(0, 100));
      return { code: 200, body: { ok: true, estado: 'aprobado' } };
    }
    if (accion === 'devolver') {
      if (!obs) return { code: 400, body: { error: 'observacion_requerida' } };
      db.prepare("UPDATE households SET estado='devuelto',observacion=?,version=?,updated_by=?,updated_at=?,updated_role=?,last_op='',last_device='' WHERE id=?").run(obs, v, user.u, t, user.r, id);
      pushVersion(id, v, row.data, 'devuelto', user, '', 'devolver'); audit(user.u, 'devolver', id, obs.slice(0, 100));
      return { code: 200, body: { ok: true, estado: 'devuelto' } };
    }
    if (accion === 'excepcion') {
      if (row.estado !== 'bloqueado') return { code: 409, body: { error: 'solo_se_autoriza_lo_bloqueado' } };
      if (obs.length < 5) return { code: 400, body: { error: 'motivo_requerido' } };
      const data = JSON.parse(row.data), kr = keysOf(data);
      const dups = findDups(user, id, kr.keys);
      for (const d of dups) db.prepare('INSERT INTO exceptions(household_id,kind,k,reason,by_user,ts) VALUES(?,?,?,?,?,?)').run(id, d.kind, kr.keys.find((k) => k.kind === d.kind && k.raw === d.value).k, obs, user.u, t);
      const ev = evaluate(user, id, data, true), estado = ev.estado === 'bloqueado' ? 'bloqueado' : 'enviado';
      db.prepare('UPDATE households SET estado=?,version=?,updated_by=?,updated_at=?,updated_role=?,dups=?,last_op=?,last_device=? WHERE id=?').run(estado, v, user.u, t, user.r, '', '', '', id);
      reserve(id, ev); pushVersion(id, v, row.data, estado, user, '', 'excepcion'); audit(user.u, 'excepcion', id, obs.slice(0, 100));
      return { code: 200, body: { ok: true, estado } };
    }
    return { code: 400, body: { error: 'accion_invalida' } };
  }

  // ---- Resolver un choque: elegir la versión completa que queda. Ninguna se borra.
  function resolve(user, { conflict_id, choose }) {
    const c = db.prepare('SELECT * FROM conflicts WHERE id=?').get(conflict_id);
    if (!c) return { code: 404, body: { error: 'no_existe' } };
    if (c.status !== 'open') return { code: 409, body: { error: 'ya_resuelto' } };
    if (choose !== 'mine' && choose !== 'server') return { code: 400, body: { error: 'opcion_invalida' } };
    // Quién decide: el líder siempre; el autor de la versión en choque solo si el otro cambio NO lo hizo un líder.
    const allowed = user.r === 'lider' || (user.u === c.mine_user && c.server_role !== 'lider');
    if (!allowed) { audit(user.u, 'resolver_denegado', c.household_id, '#' + c.id); return { code: 403, body: { error: 'debe_resolverlo_el_lider' } }; }
    const row = db.prepare('SELECT * FROM households WHERE id=?').get(c.household_id);
    const t = now();
    if (choose === 'mine') {
      if (row.estado === 'aprobado' && user.r === 'censista') return { code: 409, body: { error: 'registro_aprobado' } };
      const data = JSON.parse(c.mine_data), ready = !!c.mine_ready, ev = evaluate(user, row.id, data, ready), v = row.version + 1;
      if (ev.error) return { code: 400, body: { error: ev.error } };
      db.prepare('UPDATE households SET zona=?,cedula_jefe=?,data=?,hash=?,version=?,estado=?,updated_by=?,updated_at=?,ready=?,last_op=?,last_device=?,dups=?,updated_role=? WHERE id=?')
        .run(data.zona, digits(data.jefe.cedula), c.mine_data, sha(c.mine_data + '|' + (ready ? 1 : 0)), v, ev.estado, user.u, t, ready ? 1 : 0, '', c.mine_device, ev.dups.length ? JSON.stringify(ev.dups) : '', user.r, row.id);
      reserve(row.id, ev); pushVersion(row.id, v, c.mine_data, ev.estado, user, c.mine_device, 'choque_elegida_la_otra');
    } else {
      // Se conserva la del servidor; la otra queda guardada en el historial de choques.
      db.prepare('UPDATE households SET updated_at=? WHERE id=?').run(t, row.id);
    }
    db.prepare("UPDATE conflicts SET status='resolved',resolved_by=?,resolved_at=?,chosen=? WHERE id=?").run(user.u, t, choose, c.id);
    refreshConflictFlag(row.id); audit(user.u, 'resolver', row.id, '#' + c.id + ' ' + choose);
    return { code: 200, body: { ok: true, item: item(db.prepare('SELECT * FROM households WHERE id=?').get(row.id)) } };
  }

  // ---- Bajas: el censista solicita, el líder confirma. Los datos se conservan y se pueden reactivar.
  const MOTIVOS = ['emigro', 'mudanza', 'fallecimiento', 'duplicado', 'error', 'otro'];
  function baja(user, { id, accion, motivo, detalle }) {
    const row = db.prepare('SELECT * FROM households WHERE id=?').get(id);
    if (!row || (user.r === 'censista' && row.created_by !== user.u)) return { code: 404, body: { error: 'no_existe' } };
    const t = now(), det = String(detalle || '').trim().slice(0, 300);
    const lider = user.r === 'lider';
    if (accion === 'solicitar' || (accion === 'confirmar' && lider && row.baja !== 'solicitada')) {
      if (row.baja === 'baja') return { code: 409, body: { error: 'ya_esta_en_baja' } };
      if (!MOTIVOS.includes(motivo)) return { code: 400, body: { error: 'motivo_invalido' } };
      if (motivo === 'otro' && !det) return { code: 400, body: { error: 'detalle_requerido' } };
      const texto = motivo + (det ? ': ' + det : '');
      if (accion === 'solicitar' && !lider) {
        db.prepare("UPDATE households SET baja='solicitada',baja_motivo=?,baja_por=?,baja_ts=?,updated_at=? WHERE id=?").run(texto, user.u, t, t, id);
        audit(user.u, 'baja_solicitada', id, texto.slice(0, 100));
        return { code: 200, body: { ok: true, baja: 'solicitada' } };
      }
      return confirmarBaja(user, row, texto, t);
    }
    if (!lider) { audit(user.u, 'escritura_denegada', 'baja'); return { code: 403, body: { error: 'sin_permiso' } }; }
    if (accion === 'confirmar') return confirmarBaja(user, row, row.baja_motivo, t, true);
    if (accion === 'rechazar') {
      if (row.baja !== 'solicitada') return { code: 409, body: { error: 'sin_solicitud' } };
      db.prepare("UPDATE households SET baja='',baja_motivo='',baja_por='',baja_ts='',updated_at=? WHERE id=?").run(t, id);
      audit(user.u, 'baja_rechazada', id, ''); return { code: 200, body: { ok: true, baja: '' } };
    }
    if (accion === 'reactivar') {
      if (row.baja !== 'baja') return { code: 409, body: { error: 'no_esta_en_baja' } };
      const data = JSON.parse(row.data), v = row.version + 1;
      let estado = row.baja_prev || row.estado, dups = '';
      if (row.ready) {
        const ev = evaluate(user, id, data, true);
        if (ev.error) return { code: 409, body: { error: ev.error } };
        estado = ev.estado === 'bloqueado' ? 'bloqueado' : (estado === 'bloqueado' ? 'enviado' : estado);
        dups = ev.dups.length ? JSON.stringify(ev.dups) : '';
        reserve(id, ev);
      }
      db.prepare("UPDATE households SET baja='',baja_motivo='',baja_por='',baja_ts='',baja_prev='',estado=?,dups=?,version=?,updated_by=?,updated_at=?,updated_role=?,last_op='',last_device='' WHERE id=?").run(estado, dups, v, user.u, t, user.r, id);
      pushVersion(id, v, row.data, estado, user, '', 'reactivar'); audit(user.u, 'reactivar', id, estado);
      return { code: 200, body: { ok: true, baja: '', estado } };
    }
    return { code: 400, body: { error: 'accion_invalida' } };
  }
  function confirmarBaja(user, row, texto, t, fromRequest) {
    const v = row.version + 1;
    db.prepare('DELETE FROM uniq WHERE household_id=?').run(row.id); // libera cédulas, teléfono y dirección
    db.prepare("UPDATE households SET baja='baja',baja_motivo=?,baja_por=?,baja_ts=?,baja_prev=?,version=?,updated_by=?,updated_at=?,updated_role=?,last_op='',last_device='' WHERE id=?")
      .run(texto, fromRequest ? row.baja_por : user.u, t, row.estado, v, user.u, t, user.r, row.id);
    pushVersion(row.id, v, row.data, row.estado, user, '', 'baja'); audit(user.u, 'baja_confirmada', row.id, String(texto).slice(0, 100));
    return { code: 200, body: { ok: true, baja: 'baja' } };
  }

  function stats(exact) {
    const rows = db.prepare("SELECT data FROM households WHERE estado='aprobado' AND (baja IS NULL OR baja<>'baja')").all();
    const estados = {};
    for (const r of db.prepare("SELECT estado, baja, COUNT(*) n FROM households GROUP BY estado, baja").all()) { const k = r.baja === 'baja' ? 'baja' : r.estado; estados[k] = (estados[k] || 0) + r.n; }
    let personas = 0; const sexo = { M: 0, F: 0 }, edad = { '0-17': 0, '18-59': 0, '60+': 0 };
    const y = new Date().getFullYear();
    for (const r of rows) {
      const d = JSON.parse(r.data), jc = digits((d.jefe || {}).cedula);
      // el jefe cuenta una sola vez, aunque también aparezca en su lista de integrantes
      for (const p of [d.jefe || {}, ...(d.integrantes || []).filter((x) => x.parentesco !== 'jefe' && !(jc && digits(x.cedula) === jc))]) {
        personas++;
        if (p.sexo === 'M' || p.sexo === 'F') sexo[p.sexo]++;
        const a = p.fnac ? y - Number(String(p.fnac).slice(0, 4)) : NaN;
        if (a >= 0 && a < 18) edad['0-17']++; else if (a >= 18 && a < 60) edad['18-59']++; else if (a >= 60) edad['60+']++;
      }
    }
    // Sin sesión se ocultan los grupos pequeños (privacidad). Con sesión ya se ven los registros, así que las cifras van exactas.
    const hide = (n) => (!exact && n < 5 ? '<5' : n);
    return { exact: !!exact, ...(exact ? { estados } : {}), hogares: hide(rows.length), personas: hide(personas), sexo: { M: hide(sexo.M), F: hide(sexo.F) }, edad: Object.fromEntries(Object.entries(edad).map(([k, v]) => [k, hide(v)])) };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, ...baseHeaders }); return res.end(); }
      if (p.startsWith('/api/')) {
        if (p === '/api/health') return send(res, 200, { ok: true, server: SERVER_VERSION });
        if (p === '/api/version') return send(res, 200, { server: SERVER_VERSION, latest: process.env.LATEST_CLIENT || SERVER_VERSION, min: process.env.MIN_CLIENT || '0.0.0', url: process.env.UPDATE_URL || '' });
        if (p === '/api/stats' && req.method === 'GET') return send(res, 200, stats(!!authUser(req)));
        if (p === '/api/login' && req.method === 'POST') {
          const { username, password } = await readBody(req);
          const key = String(username || '').toLowerCase();
          const f = fails.get(key);
          if (f && f.until > Date.now()) return send(res, 429, { error: 'bloqueado_temporalmente' });
          const u = db.prepare('SELECT * FROM users WHERE username=?').get(key);
          if (!u || !u.active || !checkPwd(String(password || ''), u.salt, u.hash)) {
            const c = (f ? f.count : 0) + 1;
            fails.set(key, { count: c, until: c >= 5 ? Date.now() + 15 * 60e3 : 0 });
            audit(key || '?', 'login_fallido', '-');
            return send(res, 401, { error: 'credenciales_invalidas' });
          }
          fails.delete(key);
          audit(u.username, 'login', '-');
          return send(res, 200, { token: makeToken(u), user: publicUser(u) });
        }
        const user = authUser(req);
        if (!user) return send(res, 401, { error: 'no_autenticado' });

        if (p === '/api/refresh' && req.method === 'POST') return send(res, 200, { token: makeToken({ username: user.u }), user });
        if (p === '/api/password' && req.method === 'POST') {
          const { current, next } = await readBody(req);
          const u = db.prepare('SELECT * FROM users WHERE username=?').get(user.u);
          if (!checkPwd(String(current || ''), u.salt, u.hash)) return send(res, 401, { error: 'credenciales_invalidas' });
          if (String(next || '').length < 8) return send(res, 400, { error: 'clave_corta' });
          const salt = crypto.randomBytes(16).toString('hex');
          db.prepare('UPDATE users SET salt=?,hash=? WHERE username=?').run(salt, hashPwd(String(next), salt), user.u);
          audit(user.u, 'cambio_clave', '-'); return send(res, 200, { ok: true });
        }
        if (p === '/api/users') {
          if (user.r !== 'lider') { audit(user.u, 'acceso_denegado', 'users'); return send(res, 403, { error: 'sin_permiso' }); }
          if (req.method === 'GET') return send(res, 200, { items: db.prepare('SELECT id,username,name,role,zona,active FROM users ORDER BY username').all() });
          if (req.method === 'POST') {
            const b = await readBody(req), username = String(b.username || '').toLowerCase();
            if (!/^[a-z0-9._-]{3,30}$/.test(username)) return send(res, 400, { error: 'usuario_invalido' });
            if (!ROLES.includes(b.role)) return send(res, 400, { error: 'rol_invalido' });
            if (String(b.password || '').length < 8) return send(res, 400, { error: 'clave_corta' });
            if (b.role === 'censista' && !String(b.zona || '').trim()) return send(res, 400, { error: 'calle_requerida' });
            if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) return send(res, 409, { error: 'usuario_existe' });
            const salt = crypto.randomBytes(16).toString('hex');
            db.prepare('INSERT INTO users(username,name,role,zona,salt,hash,active) VALUES(?,?,?,?,?,?,1)').run(username, String(b.name || username).slice(0, 80), b.role, b.role === 'censista' ? String(b.zona).slice(0, 80) : '*', salt, hashPwd(String(b.password), salt));
            audit(user.u, 'crear_usuario', username, b.role); return send(res, 201, { ok: true });
          }
        }
        if (p === '/api/users/active' && req.method === 'POST') {
          if (user.r !== 'lider') { audit(user.u, 'acceso_denegado', 'users'); return send(res, 403, { error: 'sin_permiso' }); }
          const { username, active } = await readBody(req);
          if (username === user.u) return send(res, 400, { error: 'no_puedes_desactivarte' });
          const r = db.prepare('UPDATE users SET active=? WHERE username=?').run(active ? 1 : 0, String(username || ''));
          if (!r.changes) return send(res, 404, { error: 'no_existe' });
          audit(user.u, active ? 'activar_usuario' : 'desactivar_usuario', username); return send(res, 200, { ok: true });
        }
        if (p === '/api/sync' && req.method === 'POST') {
          if (user.r === 'auditor') { audit(user.u, 'escritura_denegada', 'sync'); return send(res, 403, { error: 'solo_lectura' }); }
          const { items } = await readBody(req);
          if (!Array.isArray(items)) return send(res, 400, { error: 'items_requeridos' });
          return send(res, 200, { results: syncItems(user, items), server_time: now() });
        }
        if (p === '/api/households' && req.method === 'GET') {
          // Descarga por páginas con cursor "fecha|id": no se salta ningún cambio aunque haya miles.
          const raw = url.searchParams.get('after') || url.searchParams.get('since') || '';
          const [ts, id = ''] = raw.split('|');
          const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 200, 1), 500);
          const scope = user.r === 'censista' ? ' AND created_by=?' : '';
          const args = [ts, ts, id, ...(scope ? [user.u] : []), limit + 1];
          const rows = db.prepare(`SELECT * FROM households WHERE (updated_at>? OR (updated_at=? AND id>?))${scope} ORDER BY updated_at, id LIMIT ?`).all(...args);
          const more = rows.length > limit, page = rows.slice(0, limit), last = page[page.length - 1];
          return send(res, 200, { items: page.map(item), has_more: more, cursor: last ? last.updated_at + '|' + last.id : raw, server_time: now() });
        }
        if (p === '/api/household' && req.method === 'GET') {
          const r = db.prepare('SELECT * FROM households WHERE id=?').get(url.searchParams.get('id') || '');
          if (!r || (user.r === 'censista' && r.created_by !== user.u)) return send(res, 404, { error: 'no_existe' });
          return send(res, 200, { item: item(r) });
        }
        if (p === '/api/baja' && req.method === 'POST') {
          if (user.r === 'auditor') { audit(user.u, 'escritura_denegada', 'baja'); return send(res, 403, { error: 'solo_lectura' }); }
          const r = baja(user, await readBody(req)); return send(res, r.code, r.body);
        }
        if (p === '/api/review' && req.method === 'POST') {
          if (!APPROVAL_CHAIN.includes(user.r)) { audit(user.u, 'escritura_denegada', 'review'); return send(res, 403, { error: 'sin_permiso' }); }
          const r = review(user, await readBody(req)); return send(res, r.code, r.body);
        }
        if (p === '/api/conflicts' && req.method === 'GET') {
          if (user.r === 'auditor') return send(res, 200, { items: [] });
          const rows = user.r === 'lider' ? db.prepare("SELECT * FROM conflicts WHERE status='open' ORDER BY id LIMIT 200").all()
            : db.prepare("SELECT * FROM conflicts WHERE status='open' AND mine_user=? ORDER BY id").all(user.u);
          return send(res, 200, { items: rows.map((c) => {
            const h = db.prepare('SELECT * FROM households WHERE id=?').get(c.household_id);
            const canResolve = user.r === 'lider' || (user.u === c.mine_user && c.server_role !== 'lider');
            return { id: c.id, household_id: c.household_id, ts: c.ts, mine_user: c.mine_user, mine_data: JSON.parse(c.mine_data), mine_ready: !!c.mine_ready,
              server_user: h.updated_by, server_role: h.updated_role, server_version: h.version, server_data: JSON.parse(h.data), server_estado: h.estado,
              who_resolves: c.server_role === 'lider' ? 'lider' : 'autor', can_resolve: canResolve };
          }) });
        }
        if (p === '/api/resolve' && req.method === 'POST') {
          if (user.r === 'auditor') return send(res, 403, { error: 'solo_lectura' });
          const r = resolve(user, await readBody(req)); return send(res, r.code, r.body);
        }
        if (p === '/api/audit' && req.method === 'GET') {
          if (user.r === 'censista') return send(res, 403, { error: 'sin_permiso' });
          return send(res, 200, { items: db.prepare('SELECT id,ts,user,action,entity,detail FROM audit ORDER BY id DESC LIMIT 200').all(), integrity: verifyAudit() });
        }
        return send(res, 404, { error: 'no_encontrado' });
      }
      // Archivos estáticos de la app (PWA)
      let f = path.normalize(path.join(WEB, p === '/' ? 'index.html' : p));
      if (!f.startsWith(WEB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(WEB, 'index.html');
      const h = { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': f.endsWith('sw.js') ? 'no-cache' : 'public, max-age=300', ...baseHeaders };
      if (f.endsWith('.html')) h['Content-Security-Policy'] = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'";
      if (req.headers['x-forwarded-proto'] === 'https') h['Strict-Transport-Security'] = 'max-age=31536000';
      res.writeHead(200, h);
      fs.createReadStream(f).pipe(res);
    } catch (e) {
      send(res, e.message === 'bad_json' ? 400 : 500, { error: e.message === 'bad_json' ? 'json_invalido' : 'error_interno' });
    }
  });
  server.db = db;
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const secret = process.env.SECRET || 'cambia-este-secreto-en-produccion';
  if (secret === 'cambia-este-secreto-en-produccion') console.warn('AVISO: define la variable SECRET antes de usar datos reales.');
  createApp({ dbFile: process.env.DB_FILE || path.join(HERE, 'data.db'), secret }).listen(port, () => console.log(`Provisional servidor v${SERVER_VERSION} escuchando en http://localhost:${port}\nCarpeta del servidor: ${HERE}`));
}
