import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp } from '../server/server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-'));
const server = createApp({ dbFile: path.join(dir, 't.db'), secret: 'test' });
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

async function call(p, { token, method = 'GET', body } = {}) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json(), headers: r.headers };
}
const login = async (u, p = 'demo1234') => (await call('/api/login', { method: 'POST', body: { username: u, password: p } })).json.token;
const sync = (token, items) => call('/api/sync', { token, method: 'POST', body: { items } });
let n = 10000000;
const ced = () => String(++n);
const mk = (over = {}) => ({ id: crypto.randomUUID(), base_version: 0, ready: true, device: 'A', op: crypto.randomUUID(),
  data: { zona: 'x', direccion: 'Casa ' + (n + 1), tipo: 'casa', jefe: { cedula: ced(), nombres: 'Ficticio', apellidos: 'Prueba' }, integrantes: [], ...(over.data || {}) }, ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'data')) });
const edit = (it, patch, extra = {}) => ({ ...it, op: crypto.randomUUID(), data: { ...it.data, ...patch }, ...extra });

// ---------- Sincronización ----------
test('sincronizar dos veces el mismo lote no duplica (idempotente)', async () => {
  const t = await login('censista1'), it = mk();
  assert.equal((await sync(t, [it])).json.results[0].status, 'ok');
  assert.equal((await sync(t, [it])).json.results[0].status, 'duplicate');
  assert.equal((await call('/api/households', { token: t })).json.items.filter((x) => x.id === it.id).length, 1);
});

test('respuesta perdida + edición posterior desde el mismo aparato no genera choque falso', async () => {
  const t = await login('censista1'), it = mk();
  await sync(t, [it]);
  const r = await sync(t, [edit(it, { direccion: 'Cambiada ' + it.id }, { base_version: 0 })]);
  assert.equal(r.json.results[0].status, 'ok');
  assert.equal(r.json.results[0].version, 2);
});

test('descarga paginada: no se salta ningún cambio', async () => {
  const t = await login('censista2'), ids = [];
  for (let i = 0; i < 5; i++) { const it = mk(); ids.push(it.id); await sync(t, [it]); }
  const seen = []; let cursor = '', pages = 0, more = true;
  while (more) {
    const r = (await call(`/api/households?limit=2&after=${encodeURIComponent(cursor)}`, { token: t })).json;
    seen.push(...r.items.map((x) => x.id)); cursor = r.cursor; more = r.has_more; pages++;
    assert.ok(pages < 20);
  }
  for (const id of ids) assert.ok(seen.includes(id));
  assert.equal(new Set(seen).size, seen.length);
  assert.ok(pages >= 3);
});

// ---------- Choques ----------
test('choque con el líder: se guardan ambas versiones y solo el líder elige', async () => {
  const c = await login('censista1'), l = await login('lider1'), it = mk();
  await sync(c, [it]);
  await sync(l, [edit(it, { direccion: 'Editada por líder ' + it.id }, { base_version: 1, device: 'L' })]);
  const r = await sync(c, [edit(it, { direccion: 'Mi cambio ' + it.id }, { base_version: 1 })]);
  const res = r.json.results[0];
  assert.equal(res.status, 'conflict');
  assert.match(res.server.data.direccion, /líder/);
  // reintento idéntico no crea otro choque
  assert.equal((await sync(c, [edit(it, { direccion: 'Mi cambio ' + it.id }, { base_version: 1 })])).json.results[0].conflict_id, res.conflict_id);
  // el censista no puede resolverlo
  assert.equal((await call('/api/resolve', { token: c, method: 'POST', body: { conflict_id: res.conflict_id, choose: 'mine' } })).status, 403);
  // el líder lo ve con las dos versiones y elige la del censista
  const list = (await call('/api/conflicts', { token: l })).json.items.find((x) => x.id === res.conflict_id);
  assert.match(list.mine_data.direccion, /Mi cambio/); assert.match(list.server_data.direccion, /líder/);
  const ok = await call('/api/resolve', { token: l, method: 'POST', body: { conflict_id: res.conflict_id, choose: 'mine' } });
  assert.equal(ok.status, 200); assert.match(ok.json.item.data.direccion, /Mi cambio/);
  // nada se perdió: el historial conserva ambas
  const v = server.db.prepare('SELECT data FROM versions WHERE household_id=?').all(it.id).map((x) => JSON.parse(x.data).direccion).join('|');
  assert.match(v, /líder/); assert.match(v, /Mi cambio/);
  assert.equal((await call('/api/resolve', { token: l, method: 'POST', body: { conflict_id: res.conflict_id, choose: 'mine' } })).status, 409);
});

test('misma persona en dos aparatos: choque que resuelve el propio censista (conserva la del servidor)', async () => {
  const c = await login('censista1'), it = mk();
  await sync(c, [it]);
  await sync(c, [edit(it, { direccion: 'Desde el celular ' + it.id }, { base_version: 1 })]);
  const r = (await sync(c, [edit(it, { direccion: 'Desde la PC ' + it.id }, { base_version: 1, device: 'PC' })])).json.results[0];
  assert.equal(r.status, 'conflict');
  const ok = await call('/api/resolve', { token: c, method: 'POST', body: { conflict_id: r.conflict_id, choose: 'server' } });
  assert.equal(ok.status, 200); assert.match(ok.json.item.data.direccion, /celular/);
  assert.equal(server.db.prepare("SELECT chosen FROM conflicts WHERE id=?").get(r.conflict_id).chosen, 'server');
  assert.match(server.db.prepare('SELECT mine_data FROM conflicts WHERE id=?').get(r.conflict_id).mine_data, /PC/); // la descartada sigue guardada
});

// ---------- Datos únicos ----------
test('cédula repetida: el segundo registro queda retenido y no reserva nada', async () => {
  const t = await login('censista1'), a = mk(), b = mk({ data: { jefe: { cedula: '', nombres: 'Otro' } } });
  b.data.jefe.cedula = a.data.jefe.cedula;
  assert.equal((await sync(t, [a])).json.results[0].status, 'ok');
  const r = (await sync(t, [b])).json.results[0];
  assert.equal(r.status, 'held'); assert.equal(r.estado, 'bloqueado'); assert.equal(r.dups[0].kind, 'cedula');
  assert.equal(r.dups[0].owner, undefined); // el censista no recibe ids ajenos
});

test('un borrador repetido avisa pero no se bloquea', async () => {
  const t = await login('censista1'), a = mk(), b = mk({ ready: false }); b.data.jefe.cedula = a.data.jefe.cedula;
  await sync(t, [a]);
  const r = (await sync(t, [b])).json.results[0];
  assert.equal(r.status, 'ok'); assert.equal(r.estado, 'borrador'); assert.equal(r.dups.length, 1);
});

test('únicos: cédula de integrante, teléfono y dirección (sin importar mayúsculas ni acentos)', async () => {
  const t = await login('censista2');
  const a = mk({ data: { direccion: 'Calle Única, Casa 7', jefe: { cedula: ced(), nombres: 'A', telefono: '0414-5550000' }, integrantes: [{ nombres: 'Hijo', cedula: '30000001' }] } });
  await sync(t, [a]);
  const byInt = mk({ data: { integrantes: [{ nombres: 'X', cedula: '30000001' }] } });
  const byTel = mk({ data: { jefe: { cedula: ced(), nombres: 'B', telefono: '04145550000' } } });
  const byDir = mk({ data: { direccion: 'calle unica casa 7' } });
  const rs = (await sync(t, [byInt, byTel, byDir])).json.results;
  assert.deepEqual(rs.map((r) => r.dups[0].kind), ['cedula', 'telefono', 'direccion']);
});

test('el jefe puede figurar en su propia lista de integrantes; repetido dentro del hogar se rechaza', async () => {
  const t = await login('censista2'), c = ced();
  const ok = mk({ data: { jefe: { cedula: c, nombres: 'J' }, integrantes: [{ nombres: 'J', cedula: c, parentesco: 'jefe' }] } });
  assert.equal((await sync(t, [ok])).json.results[0].status, 'ok');
  const bad = mk({ data: { integrantes: [{ nombres: 'A', cedula: '40000001' }, { nombres: 'B', cedula: '40000001' }] } });
  const r = (await sync(t, [bad])).json.results[0];
  assert.equal(r.status, 'invalid'); assert.equal(r.error, 'cedula_repetida_en_hogar');
});

test('excepción: solo el líder, con motivo, y queda en la bitácora', async () => {
  const c = await login('censista1'), l = await login('lider1'), a = mk(), b = mk(); b.data.jefe.cedula = a.data.jefe.cedula;
  await sync(c, [a]); await sync(c, [b]);
  assert.equal((await call('/api/review', { token: c, method: 'POST', body: { id: b.id, accion: 'excepcion', observacion: 'hermanos en la misma casa' } })).status, 403);
  assert.equal((await call('/api/review', { token: l, method: 'POST', body: { id: b.id, accion: 'excepcion', observacion: '' } })).status, 400);
  assert.equal((await call('/api/review', { token: l, method: 'POST', body: { id: b.id, accion: 'excepcion', observacion: 'hermanos en la misma casa' } })).json.estado, 'enviado');
  assert.equal(server.db.prepare("SELECT COUNT(*) n FROM audit WHERE action='excepcion' AND entity=?").get(b.id).n, 1);
  // otra familia distinta con esa cédula sigue bloqueada
  const c3 = mk(); c3.data.jefe.cedula = a.data.jefe.cedula;
  assert.equal((await sync(c, [c3])).json.results[0].status, 'held');
});

// ---------- Permisos ----------
test('el auditor no puede escribir (403) ni aprobar ni resolver', async () => {
  const a = await login('auditor1');
  assert.equal((await sync(a, [mk()])).status, 403);
  assert.equal((await call('/api/review', { token: a, method: 'POST', body: { id: 'x', accion: 'aprobar' } })).status, 403);
  assert.equal((await call('/api/resolve', { token: a, method: 'POST', body: { conflict_id: 1, choose: 'mine' } })).status, 403);
});

test('un censista no ve ni edita registros de otro', async () => {
  const c1 = await login('censista1'), c2 = await login('censista2'), it = mk();
  await sync(c1, [it]);
  assert.equal((await call('/api/households', { token: c2 })).json.items.some((x) => x.id === it.id), false);
  assert.equal((await sync(c2, [edit(it, { direccion: 'Intruso' })])).json.results[0].status, 'forbidden');
});

test('solo se aprueba lo enviado y lo aprobado queda bloqueado para el censista', async () => {
  const c = await login('censista1'), l = await login('lider1'), it = mk({ ready: false });
  await sync(c, [it]);
  assert.equal((await call('/api/review', { token: l, method: 'POST', body: { id: it.id, accion: 'aprobar' } })).status, 409); // es borrador
  const sent = { ...it, ready: true, op: crypto.randomUUID() };
  await sync(c, [sent]);
  assert.equal((await call('/api/review', { token: l, method: 'POST', body: { id: it.id, accion: 'aprobar' } })).status, 200);
  const r = await sync(c, [edit(sent, { direccion: 'Cambio tardío ' + it.id }, { base_version: 3 })]);
  assert.equal(r.json.results[0].status, 'locked');
});

test('datos inválidos se rechazan', async () => {
  const t = await login('censista2');
  const r = (await sync(t, [{ ...mk(), data: { jefe: { cedula: '1', nombres: 'a' }, integrantes: [] } }])).json.results[0];
  assert.equal(r.status, 'invalid');
});

// ---------- Usuarios y sesión ----------
test('el líder crea y desactiva usuarios; un usuario desactivado pierde el acceso al instante', async () => {
  const c = await login('censista1'), l = await login('lider1');
  assert.equal((await call('/api/users', { token: c, method: 'POST', body: { username: 'nuevo1', role: 'censista', zona: 'Calle 3', password: 'clave-larga-1' } })).status, 403);
  assert.equal((await call('/api/users', { token: l, method: 'POST', body: { username: 'nuevo1', name: 'Nuevo', role: 'censista', zona: 'Calle 3', password: 'corta' } })).status, 400);
  assert.equal((await call('/api/users', { token: l, method: 'POST', body: { username: 'nuevo1', name: 'Nuevo', role: 'censista', zona: 'Calle 3', password: 'clave-larga-1' } })).status, 201);
  const t = await login('nuevo1', 'clave-larga-1'); assert.ok(t);
  assert.equal((await call('/api/households', { token: t })).status, 200);
  assert.equal((await call('/api/users/active', { token: l, method: 'POST', body: { username: 'nuevo1', active: false } })).status, 200);
  assert.equal((await call('/api/households', { token: t })).status, 401);
  assert.equal((await call('/api/login', { method: 'POST', body: { username: 'nuevo1', password: 'clave-larga-1' } })).status, 401);
  assert.equal((await call('/api/users/active', { token: l, method: 'POST', body: { username: 'lider1', active: false } })).status, 400);
});

test('renovar sesión, versión y cabeceras de seguridad', async () => {
  const t = await login('censista1');
  assert.ok((await call('/api/refresh', { token: t, method: 'POST' })).json.token);
  assert.equal((await call('/api/version')).json.latest, '0.6.1');
  const h = (await call('/api/version')).headers;
  assert.equal(h.get('x-content-type-options'), 'nosniff'); assert.equal(h.get('x-frame-options'), 'DENY');
});

// ---------- Bajas de familias ----------
test('baja: el censista solicita, el líder confirma, se liberan los datos y se puede reactivar', async () => {
  const c = await login('censista1'), l = await login('lider1'), it = mk();
  await sync(c, [it]);
  const B = (token, body) => call('/api/baja', { token, method: 'POST', body });
  // el censista solo puede solicitar y con un motivo válido
  assert.equal((await B(c, { id: it.id, accion: 'solicitar', motivo: 'inventado' })).status, 400);
  assert.equal((await B(c, { id: it.id, accion: 'confirmar', motivo: 'emigro' })).status, 403);
  assert.equal((await B(c, { id: it.id, accion: 'solicitar', motivo: 'emigro' })).json.baja, 'solicitada');
  assert.equal((await B(c, { id: it.id, accion: 'reactivar' })).status, 403);
  const sol = (await call('/api/household?id=' + it.id, { token: l })).json.item;
  assert.equal(sol.baja.estado, 'solicitada'); assert.equal(sol.baja.por, 'censista1');
  assert.equal((await B(l, { id: it.id, accion: 'confirmar' })).json.baja, 'baja');
  // quedó fuera de las ediciones y de la aprobación
  const r = await sync(c, [edit(it, { direccion: 'otra ' + it.id }, { base_version: 1 })]);
  assert.equal(r.json.results[0].status, 'baja');
  assert.equal((await call('/api/review', { token: l, method: 'POST', body: { id: it.id, accion: 'aprobar' } })).status, 409);
  // la cédula quedó libre: otra familia puede usarla
  const nueva = mk({ data: { jefe: { cedula: it.data.jefe.cedula, nombres: 'Otro', apellidos: 'Jefe' } } });
  assert.equal((await sync(c, [nueva])).json.results[0].status, 'ok');
  // reactivar ahora choca con esa cédula: queda bloqueada, nada se pierde
  const re = await B(l, { id: it.id, accion: 'reactivar' });
  assert.equal(re.json.estado, 'bloqueado');
  assert.equal((await call('/api/household?id=' + it.id, { token: l })).json.item.baja, null);
});

test('baja: rechazar la solicitud y no contar familias dadas de baja en las cifras', async () => {
  const c = await login('censista2'), l = await login('lider1'), a = await login('auditor1'), it = mk();
  await sync(c, [it]);
  const B = (token, body) => call('/api/baja', { token, method: 'POST', body });
  await B(c, { id: it.id, accion: 'solicitar', motivo: 'otro', detalle: '' }).then((r) => assert.equal(r.status, 400));
  await B(c, { id: it.id, accion: 'solicitar', motivo: 'mudanza' });
  assert.equal((await B(l, { id: it.id, accion: 'rechazar' })).json.baja, '');
  assert.equal((await call('/api/household?id=' + it.id, { token: l })).json.item.baja, null);
  assert.equal((await B(a, { id: it.id, accion: 'confirmar', motivo: 'error' })).status, 403);
  // baja directa del líder, sin solicitud previa
  assert.equal((await B(l, { id: it.id, accion: 'confirmar', motivo: 'duplicado' })).json.baja, 'baja');
  const row = server.db.prepare('SELECT baja FROM households WHERE id=?').get(it.id);
  assert.equal(row.baja, 'baja');
});

test('sin token se rechaza y 5 intentos fallidos bloquean el acceso', async () => {
  assert.equal((await call('/api/households')).status, 401);
  for (let i = 0; i < 5; i++) await call('/api/login', { method: 'POST', body: { username: 'lider1', password: 'mal' } });
  assert.equal((await call('/api/login', { method: 'POST', body: { username: 'lider1', password: 'demo1234' } })).status, 429);
});

test('estadísticas públicas ocultan grupos menores a 5', async () => {
  const s = await call('/api/stats');
  assert.equal(s.status, 200); assert.equal(s.json.hogares, '<5');
});

test('cifras: sin sesión se ocultan los grupos chicos; con sesión salen exactas y con estados', async () => {
  const c = await login('censista2');
  for (let i = 0; i < 2; i++) { const it = mk({ data: { jefe: { cedula: ced(), nombres: 'Cifra', apellidos: 'Prueba' + i, sexo: 'F', fnac: '1990-01-01' }, integrantes: [{ nombres: 'Hijo', apellidos: 'X', cedula: ced(), sexo: 'M', fnac: '2015-05-05', parentesco: 'hijo' }] } }); await sync(c, [it]); }
  const pub = await call('/api/stats'); assert.equal(pub.json.exact, false); assert.equal(pub.json.estados, undefined);
  const priv = await call('/api/stats', { token: c }); assert.equal(priv.json.exact, true);
  assert.equal(typeof priv.json.hogares, 'number'); assert.equal(typeof priv.json.personas, 'number');
  assert.ok(priv.json.estados.enviado >= 2);
});

test('el servidor informa su versión', async () => {
  assert.equal((await call('/api/health')).json.server, '0.6.1');
  assert.equal((await call('/api/version')).json.server, '0.6.1');
});

test('la bitácora está íntegra y detecta alteraciones', async () => {
  const a = await login('auditor1');
  assert.equal((await call('/api/audit', { token: a })).json.integrity.ok, true);
  server.db.prepare("UPDATE audit SET detail='alterado' WHERE id=1").run();
  assert.equal((await call('/api/audit', { token: a })).json.integrity.ok, false);
});

test.after(() => server.close());
