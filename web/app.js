/* Provisional - cliente offline-first. Sin librerías externas, compatible con Chrome/WebView antiguos. */
(function () {
  'use strict';
  var $ = function (s) { return document.querySelector(s); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var ls = { get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} }, del: function (k) { try { localStorage.removeItem(k); } catch (e) {} } };
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  var digits = function (s) { return String(s || '').replace(/\D/g, ''); };
  var normTxt = function (s) { return String(s || '').normalize ? String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() : String(s || '').toLowerCase().trim(); };

  // ---------- Almacenamiento local (IndexedDB): cada cambio se guarda al instante ----------
  var DB = (function () {
    var p;
    function open() {
      if (!p) p = new Promise(function (res, rej) {
        var r = indexedDB.open('provisional', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('households', { keyPath: 'id' }); r.result.createObjectStore('meta'); };
        r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); };
      });
      return p;
    }
    function run(store, mode, fn) {
      return open().then(function (d) {
        return new Promise(function (res, rej) {
          var t = d.transaction(store, mode), out = fn(t.objectStore(store));
          t.oncomplete = function () { res(out && out.result); }; t.onerror = function () { rej(t.error); }; t.onabort = function () { rej(t.error); };
        });
      });
    }
    return {
      all: function () { return run('households', 'readonly', function (s) { return s.getAll(); }); },
      get: function (id) { return run('households', 'readonly', function (s) { return s.get(id); }); },
      put: function (rec) { return run('households', 'readwrite', function (s) { return s.put(rec); }); },
      clear: function () { return run('households', 'readwrite', function (s) { return s.clear(); }); },
      mget: function (k) { return run('meta', 'readonly', function (s) { return s.get(k); }); },
      mset: function (k, v) { return run('meta', 'readwrite', function (s) { return s.put(v, k); }); }
    };
  })();

  // ---------- Estado ----------
  function applyPrefs() {
    var t = ls.get('theme') || 'dark', eff = t === 'auto' ? ((window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark') : t;
    document.documentElement.setAttribute('data-theme', eff);
    var m = document.querySelector('meta[name=theme-color]'); if (m) m.setAttribute('content', eff === 'light' ? '#EDF5F1' : '#050908');
    document.body.classList.toggle('compact', ls.get('compact') === '1');
  }
  applyPrefs();
  var cfg = window.PROVISIONAL_CONFIG || {}, APP_VERSION = cfg.appVersion || '0.6.1', LIMIT72 = 72 * 3600e3, ROWS_MAX = 200;
  var S = {
    base: ls.get('api_base') != null ? ls.get('api_base') : (cfg.apiBase || ''),
    token: ls.get('token'), user: null, tab: 'censo', cur: null, confl: null, q: '', filter: '', online: navigator.onLine !== false,
    syncing: false, pending: 0, nconf: 0, lastSync: ls.get('lastSync') || '', expired: false, depth: 0, skip: false, backoff: 0, update: null,
    dev: ls.get('device') || (function () { var d = uuid(); ls.set('device', d); return d; })()
  };
  try { S.user = JSON.parse(ls.get('user') || 'null'); } catch (e) {}
  if (!S.user) S.token = null;
  var pendingRec = null, saveT = null, syncT = null, retryT = null, mq = window.matchMedia ? window.matchMedia('(min-width: 900px)') : { matches: false };
  var isWide = function () { return !!mq.matches; };
  var ERR = {
    ya_esta_en_baja: 'Esta familia ya está en baja', motivo_invalido: 'Elige un motivo', detalle_requerido: 'Escribe el detalle del motivo', sin_solicitud: 'No hay una solicitud de baja', no_esta_en_baja: 'La familia no está en baja', familia_en_baja: 'La familia está dada de baja',
    credenciales_invalidas: 'Usuario o contraseña incorrectos', bloqueado_temporalmente: 'Demasiados intentos. Espera 15 minutos.', cedula_invalida: 'La cédula debe tener entre 6 y 9 dígitos',
    nombre_requerido: 'Falta el nombre del jefe de casa', sin_permiso: 'No tienes permiso para esto', solo_lectura: 'Tu rol es de solo lectura', observacion_requerida: 'Escribe una observación para devolver',
    motivo_requerido: 'Escribe el motivo de la excepción (mínimo 5 letras)', debe_resolverlo_el_lider: 'Este choque lo debe resolver un líder', ya_resuelto: 'Este choque ya fue resuelto',
    registro_aprobado: 'El registro ya fue aprobado; solo puedes conservar la versión del servidor', clave_corta: 'La clave debe tener al menos 8 caracteres', usuario_existe: 'Ese usuario ya existe',
    usuario_invalido: 'Usuario inválido (3-30 letras, números, punto o guion)', calle_requerida: 'Indica la calle del censista', solo_se_aprueba_lo_enviado: 'Solo se puede aprobar lo que fue enviado',
    cedula_repetida_en_hogar: 'Una cédula aparece dos veces en la misma familia', cedula_integrante_invalida: 'Una cédula de integrante no es válida', no_puedes_desactivarte: 'No puedes desactivarte a ti mismo'
  };
  function cap(t) { return String(t || '').replace(/(^|[\s\-'])([a-z\u00E0-\u00FF])/g, function (m, a, b) { return a + b.toUpperCase(); }); }
  function pl(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  function errMsg(e, fb) {
    if (ERR[e.message]) return ERR[e.message];
    if (e.status === 404) return 'El servidor no reconoce esta acción: está desactualizado. Copia los archivos nuevos en la carpeta del servidor y reinícialo (mira "Versión del servidor" en Ajustes).';
    if (e.status) return (fb || 'No se pudo completar') + ' (' + e.message + ')';
    return 'Necesitas conexión para esto.';
  }
  function ask(msg, okText, danger) {
    return new Promise(function (res) {
      var m = document.createElement('div'); m.className = 'modal';
      m.innerHTML = '<div class="mbox" role="dialog" aria-modal="true"><p>' + esc(msg) + '</p><div class="bar"><button type="button" data-m="0">Cancelar</button><button type="button" class="' + (danger ? 'bad' : 'pri') + '" data-m="1">' + esc(okText || 'Aceptar') + '</button></div></div>';
      function done(v) { document.removeEventListener('keydown', key); m.remove(); res(v); }
      function key(e) { if (e.key === 'Escape') done(false); }
      m.addEventListener('click', function (e) { var b = e.target.closest && e.target.closest('[data-m]'); if (b) done(b.dataset.m === '1'); else if (e.target === m) done(false); });
      document.addEventListener('keydown', key); document.body.appendChild(m);
      var f = m.querySelector('[data-m="1"]'); if (f) f.focus();
    });
  }
  var KIND = { cedula: 'Cédula', telefono: 'Teléfono', direccion: 'Dirección' };

  function expire() { S.expired = true; S.token = null; ls.del('token'); S.cur = null; S.confl = null; render(); }
  function api(path, opt) {
    opt = opt || {};
    var h = { 'Content-Type': 'application/json' }; if (S.token) h.Authorization = 'Bearer ' + S.token;
    var ctrl = window.AbortController ? new AbortController() : null, to = setTimeout(function () { if (ctrl) ctrl.abort(); }, 20000);
    return fetch(S.base + path, { method: opt.method || 'GET', headers: h, body: opt.body ? JSON.stringify(opt.body) : undefined, signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          S.online = true;
          if (!r.ok) { var e = new Error(j.error || 'http_' + r.status); e.status = r.status; if (r.status === 401 && S.token && path !== '/api/login') expire(); throw e; }
          if (S.token && h.Authorization) ls.set('verified', String(Date.now()));
          return j;
        });
      })
      .catch(function (e) { if (!e.status) S.online = false; throw e; })
      .then(function (v) { clearTimeout(to); return v; }, function (e) { clearTimeout(to); throw e; });
  }
  var locked = function () { var v = Number(ls.get('verified') || 0); return !!(S.token && v && Date.now() - v > LIMIT72); };

  // ---------- Utilidades de datos ----------
  function getPath(o, p) { return p.split('.').reduce(function (a, k) { return a == null ? '' : a[k]; }, o); }
  function setPath(o, p, v) { var ks = p.split('.'), last = ks.pop(), t = ks.reduce(function (a, k) { return a[k]; }, o); t[last] = v; }
  function newRec() {
    return { id: uuid(), data: { zona: S.user.r === 'censista' ? S.user.z : '', direccion: '', tipo: 'casa', servicios: { agua: 'si', luz: 'si', gas: 'no', aseo: 'si', internet: 'no' },
      jefe: { cedula: '', nombres: '', apellidos: '', sexo: '', fnac: '', telefono: '', correo: '' }, programas: '', integrantes: [] },
      estado: 'borrador', ready: false, version: 0, observacion: '', dirty: true, rev: 1, op: uuid(), dups: [], conflict: null, updated_at: new Date().toISOString(), created_by: S.user.u };
  }
  var readyOf = function (e) { return e === 'enviado' || e === 'aprobado' || e === 'bloqueado'; };
  // Rellena lo que falte (registros viejos o hechos por otra vía) para que la pantalla nunca falle
  function fillData(d) {
    d = d || {}; d.zona = d.zona || ''; d.direccion = d.direccion || ''; d.tipo = d.tipo || 'casa'; d.programas = d.programas || '';
    d.servicios = d.servicios || {}; ['agua', 'luz', 'gas', 'aseo', 'internet'].forEach(function (k) { if (!d.servicios[k]) d.servicios[k] = ''; });
    d.jefe = d.jefe || {}; ['cedula', 'nombres', 'apellidos', 'sexo', 'fnac', 'telefono', 'correo'].forEach(function (k) { if (d.jefe[k] == null) d.jefe[k] = ''; });
    if (!Array.isArray(d.integrantes)) d.integrantes = [];
    return d;
  }
  function fromServer(it, old) {
    var r = old || {};
    r.id = it.id; r.data = fillData(it.data); r.estado = it.estado; r.observacion = it.observacion; r.version = it.version; r.ready = readyOf(it.estado); r.dups = it.dups || [];
    r.dirty = false; r.rev = r.rev || 0; r.conflict = null; r.blocked = false; r.syncError = ''; r.hasConflict = !!it.has_conflict; r.baja = it.baja || null; r.updated_at = it.updated_at; r.created_by = it.created_by;
    return r;
  }
  function touch(rec) {
    rec.rev = (rec.rev || 0) + 1; rec.op = uuid(); rec.dirty = true; rec.blocked = false; rec.syncError = ''; rec.updated_at = new Date().toISOString();
    if (rec.estado === 'devuelto') rec.ready = false;
    pendingRec = rec; clearTimeout(saveT); saveT = setTimeout(flush, 250);
    var s = $('#saved'); if (s) s.textContent = 'Guardando…';
  }
  function flush() {
    clearTimeout(saveT);
    if (!pendingRec) return Promise.resolve();
    var r = pendingRec; pendingRec = null;
    return DB.put(r).then(function () { var s = $('#saved'); if (s) s.textContent = 'Guardado en este dispositivo ✓'; refreshPending(); scheduleSync(); if (isWide() && S.tab === 'censo' && !S.confl) refreshRows(); });
  }
  function getRec(id) { return S.cur && S.cur.id === id ? Promise.resolve(S.cur) : DB.get(id); }
  function refreshPending() {
    return DB.all().then(function (a) {
      S.pending = a.filter(function (r) { return r.dirty && !r.blocked && !r.conflict; }).length;
      S.nconf = a.filter(function (r) { return r.conflict; }).length; drawChip();
    });
  }
  // Datos repetidos contra lo que ya hay en este dispositivo (el servidor tiene la última palabra)
  function localKeys(d) {
    var jc = digits(d.jefe.cedula), keys = [], seen = {};
    if (jc) { keys.push(['cedula', jc, jc]); seen[jc] = 1; }
    (d.integrantes || []).forEach(function (p) { var c = digits(p.cedula); if (c && !seen[c]) { seen[c] = 1; keys.push(['cedula', c, c]); } });
    var t = digits(d.jefe.telefono); if (t) keys.push(['telefono', t, t]);
    var a = normTxt(d.direccion); if (a) keys.push(['direccion', normTxt(d.zona) + '|' + a, d.direccion]);
    return keys;
  }
  function localDups(rec, all) {
    var mine = localKeys(rec.data), out = [];
    all.forEach(function (o) {
      if (o.id === rec.id || !readyOf(o.estado) && !o.ready) return;
      var ok = localKeys(o.data);
      mine.forEach(function (m) { if (ok.some(function (k) { return k[0] === m[0] && k[1] === m[1]; })) out.push({ kind: m[0], value: m[2], where: ((o.data.jefe.nombres || '') + ' ' + (o.data.jefe.apellidos || '')).trim() }); });
    });
    return out;
  }

  // ---------- Sincronización: lotes pequeños, idempotente, reintentos con espera creciente ----------
  function scheduleSync() { clearTimeout(syncT); if (S.token && navigator.onLine !== false) syncT = setTimeout(function () { sync(); }, S.cur ? 15000 : 2500); }
  function retryLater() { S.backoff = Math.min(300000, (S.backoff || 5000) * 2); clearTimeout(retryT); retryT = setTimeout(function () { sync(); }, S.backoff); }
  function sync(manual) {
    if (S.syncing || !S.token) return Promise.resolve();
    if (manual) { S.backoff = 0; clearTimeout(retryT); }
    S.syncing = true; drawChip();
    var failed = false;
    return flush().then(function () { return DB.all(); }).then(function (all) {
      var dirty = all.filter(function (r) { return r.dirty && !r.conflict && !r.blocked; }), chain = Promise.resolve();
      for (var i = 0; i < dirty.length; i += 20) (function (batch) {
        chain = chain.then(function () {
          var sent = {}; batch.forEach(function (r) { sent[r.id] = r.rev; });
          return api('/api/sync', { method: 'POST', body: { items: batch.map(function (r) { return { id: r.id, base_version: r.version, ready: r.ready, data: r.data, op: r.op, device: S.dev }; }) } }).then(function (res) {
            return res.results.reduce(function (c, out) { return c.then(function () { return applyResult(out, sent); }); }, Promise.resolve());
          });
        });
      })(dirty.slice(i, i + 20));
      return chain;
    }).then(pull).then(clearResolvedConflicts).then(function () {
      S.lastSync = new Date().toISOString(); ls.set('lastSync', S.lastSync); S.backoff = 0;
      if (Date.now() - Number(ls.get('tokenAt') || 0) > 3600e3) return api('/api/refresh', { method: 'POST' }).then(function (j) { S.token = j.token; ls.set('token', j.token); ls.set('tokenAt', String(Date.now())); }).catch(function () {});
    }).then(checkUpdates)
      .catch(function (e) { if (e.status !== 401) failed = true; })
      .then(function () { S.syncing = false; if (failed) retryLater(); return refreshPending(); })
      .then(function () { if (S.token && locked() === false && $('#lockbox')) render(); else if (S.tab === 'censo' && !S.confl) { if (S.cur) { if (isWide()) refreshRows(); } else render(); } });
  }
  function applyResult(out, sent) {
    return getRec(out.id).then(function (r) {
      if (!r) return;
      if (out.status === 'ok' || out.status === 'duplicate' || out.status === 'held') {
        r.version = out.version; r.estado = out.estado || r.estado; r.dups = out.dups || []; r.syncError = '';
        if (sent[r.id] === r.rev) r.dirty = false;
      } else if (out.status === 'conflict') { r.conflict = { id: out.conflict_id }; }
      else { r.blocked = true; r.syncError = out.status === 'baja' ? 'Esta familia está dada de baja. Pide al líder que la reactive para poder cambiarla.' : out.status === 'locked' ? 'Este registro ya fue aprobado y no se puede cambiar.' : out.status === 'forbidden' ? 'No tienes permiso sobre este registro.' : 'Datos inválidos: ' + (ERR[out.error] || out.error || ''); }
      return DB.put(r);
    });
  }
  // Descarga por páginas con cursor: nunca se salta un cambio, aunque haya miles
  function pull() {
    var key = 'since_' + S.user.u, skipKey = 'skip_' + S.user.u, skipped = [];
    try { skipped = JSON.parse(ls.get(skipKey) || '[]'); } catch (e) { skipped = []; }
    function retrySkipped() {
      var ids = skipped.slice(0, 50), left = [];
      return ids.reduce(function (c, id) {
        return c.then(function () { return getRec(id); }).then(function (l) {
          if (!l) return;
          if (l.dirty || l.conflict) { left.push(id); return; }
          return api('/api/household?id=' + encodeURIComponent(id)).then(function (j) { if (j.item.version >= l.version) return DB.put(fromServer(j.item, l)); }).catch(function () { left.push(id); });
        });
      }, Promise.resolve()).then(function () { skipped = left.concat(skipped.slice(50)); ls.set(skipKey, JSON.stringify(skipped)); });
    }
    function page() {
      return api('/api/households?limit=200&after=' + encodeURIComponent(ls.get(key) || '')).then(function (j) {
        return j.items.reduce(function (c, it) {
          return c.then(function () { return getRec(it.id); }).then(function (l) {
            if (!l) return DB.put(fromServer(it));
            if (l.dirty || l.conflict) { if (skipped.indexOf(it.id) < 0) skipped.push(it.id); return; } // lo local pendiente no se pisa; el servidor decide si hay choque al enviarlo
            if (it.version >= l.version) return DB.put(fromServer(it, l));
          });
        }, Promise.resolve()).then(function () { if (j.cursor) ls.set(key, j.cursor); ls.set(skipKey, JSON.stringify(skipped)); if (j.has_more) return page(); });
      });
    }
    return retrySkipped().then(page);
  }
  // Si un choque ya lo resolvió otra persona, se adopta la versión del servidor
  function clearResolvedConflicts() {
    return DB.all().then(function (all) {
      var cs = all.filter(function (r) { return r.conflict; }); if (!cs.length) return;
      return api('/api/conflicts').then(function (j) {
        var open = {}; j.items.forEach(function (c) { open[c.id] = 1; });
        return cs.reduce(function (c, r) {
          if (open[r.conflict.id]) return c;
          return c.then(function () { return api('/api/household?id=' + r.id); }).then(function (x) { return getRec(r.id).then(function (l) { return DB.put(fromServer(x.item, l || r)); }); });
        }, Promise.resolve());
      });
    });
  }
  function cmpVer(a, b) { var x = String(a).split('.'), y = String(b).split('.'); for (var i = 0; i < 3; i++) { var d = (Number(x[i]) || 0) - (Number(y[i]) || 0); if (d) return d < 0 ? -1 : 1; } return 0; }
  function checkUpdates() {
    if (Date.now() - Number(ls.get('verChecked') || 0) < 6 * 3600e3) return;
    ls.set('verChecked', String(Date.now()));
    if ('serviceWorker' in navigator && navigator.serviceWorker.getRegistration) navigator.serviceWorker.getRegistration().then(function (r) { if (r) r.update(); }).catch(function () {});
    return api('/api/version').then(function (v) {
      if (cmpVer(APP_VERSION, v.min) < 0) { S.update = { url: v.url, must: true }; banner('Esta versión ya no es compatible. Toca aquí para actualizar.'); }
      else if (cmpVer(APP_VERSION, v.latest) < 0) { S.update = { url: v.url }; banner('Hay una versión nueva (' + v.latest + '). Toca aquí para actualizar.'); }
    }).catch(function () {});
  }

  // ---------- Interfaz ----------
  function drawChip() {
    var c = $('#chip'); if (!c) return;
    var off = !S.online || navigator.onLine === false, txt, cls;
    if (S.expired && !S.token) { txt = 'Inicia sesión'; cls = 'off'; }
    else if (S.syncing) { txt = 'Sincronizando…'; cls = 'pend'; }
    else if (off) { txt = 'Sin conexión' + (S.pending ? ' · ' + S.pending + ' pendientes' : ''); cls = 'off'; }
    else if (S.pending) { txt = S.pending + ' por enviar'; cls = 'pend'; }
    else { txt = 'En línea ✓'; cls = 'on'; }
    if (S.nconf) { txt += ' · ' + S.nconf + (S.nconf === 1 ? ' choque' : ' choques'); if (cls === 'on') cls = 'pend'; }
    c.className = 'chip ' + cls; c.innerHTML = '<span class="dot"></span>' + esc(txt);
  }
  function banner(t) { var b = $('#banner'); b.textContent = t; b.hidden = false; b.onclick = function () { if (S.update && S.update.url) window.open(S.update.url, '_blank'); else location.reload(); }; }
  var ICON = {
    censo: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    stats: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    audit: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
    cuenta: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>', users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 3-5.5 6.5-5.5s6.5 1.9 6.5 5.5"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.8c2 .7 3.5 2.2 3.5 5.2"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    check: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16 9.5"/>', user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>', arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>', home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>'
  };
  function ico(k) { return '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">' + (ICON[k] || '') + '</svg>'; }
  function tabs() {
    var t = [['censo', 'Inicio'], ['stats', 'Cifras']]; if (S.user.r !== 'censista') t.push(['audit', 'Auditoría']); t.push(['cuenta', 'Ajustes']);
    var canNew = S.user.r !== 'auditor';
    $('#tabs').innerHTML = t.map(function (x, i) {
      return (canNew && i === 2 ? '<button class="fab" type="button" data-act="new" aria-label="Nueva familia" title="Nueva familia">' + ico('plus') + '</button>' : '') +
        '<button class="tab ' + (S.tab === x[0] ? 'act' : '') + '" data-tab="' + x[0] + '" title="' + x[1] + '">' + ico(x[0]) + '<span>' + x[1] + '</span></button>';
    }).join('');
  }
  function render() {
    var logged = !!(S.token && S.user);
    $('#top').hidden = !logged; $('#tabs').hidden = !logged; document.body.classList.toggle('auth', !logged);
    $('#app').className = (S.tab === 'censo' && logged) ? '' : (S.tab === 'audit' ? 'narrow' : 'mid');
    if (!logged) return loginView();
    if (locked()) return lockView();
    tabs(); drawChip();
    if (S.tab === 'censo') return censoView();
    if (S.tab === 'stats') return statsView();
    if (S.tab === 'audit') return auditView();
    return accountView();
  }
  function lockView() {
    $('#top').hidden = false; $('#tabs').hidden = true; drawChip();
    $('#app').className = 'narrow';
    $('#app').innerHTML = '<div class="loginwrap"><div id="lockbox" class="login"><h1>Sesión en pausa</h1><div class="note">Pasaron más de 72 horas sin verificar tu sesión con el servidor. Conéctate a internet para continuar. <b>Tus datos siguen guardados</b> en este dispositivo.</div><button class="pri" data-act="sync-now" style="width:100%">Reintentar conexión</button><div class="err" id="le"></div></div></div>';
  }
  function loginView() {
    var needServer = !/^https?:$/.test(location.protocol) || (location.hostname === 'localhost' && !S.base && location.port === '');
    $('#app').innerHTML = '<div class="loginwrap"><div class="login"><div class="logotile"><img src="icons/icon-192.png" width="72" height="72" alt=""></div>' +
      '<h1>Provisional</h1><div class="sub">Censo comunitario</div>' + (S.expired ? '<div class="note">Tu sesión venció o fue cerrada. Tus datos locales siguen guardados; inicia sesión para sincronizar.</div>' : '') +
      '<form id="lf" class="card"><div class="fld">' + ico('user') + '<input id="lu" aria-label="Usuario" placeholder="Usuario" autocomplete="username" autocapitalize="none" required></div>' +
      '<div class="fld">' + ico('lock') + '<input id="lp" aria-label="Contraseña" placeholder="Contraseña" type="password" autocomplete="current-password" required><button type="button" class="eye" data-act="eye" aria-label="Mostrar contraseña">' + ico('eye') + '</button></div>' +
      '<details' + (needServer ? ' open' : '') + '><summary>Servidor</summary><label>Dirección<input id="ls" value="' + esc(S.base) + '" placeholder="https://… (vacío = este sitio)" inputmode="url"></label></details>' +
      '<div class="err" id="le"></div><button class="pri go"><span>Entrar</span><span class="arr">' + ico('arrow') + '</span></button></form>' +
      '<p class="mini">Demo con datos ficticios · usuarios: censista1, lider1, auditor1 · clave demo1234</p><div class="tag">Offline · Seguro · Comunitario</div></div></div>';
    $('#lf').onsubmit = function (e) {
      e.preventDefault(); var err = $('#le'); err.textContent = '';
      S.base = $('#ls').value.trim().replace(/\/$/, ''); ls.set('api_base', S.base);
      api('/api/login', { method: 'POST', body: { username: $('#lu').value.trim(), password: $('#lp').value } }).then(function (j) {
        return DB.mget('owner').then(function (owner) {
          if (owner && owner !== j.user.u) {
            return DB.all().then(function (a) {
              if (a.some(function (r) { return r.dirty; })) { err.textContent = 'Hay datos sin enviar de "' + owner + '". Entra con ese usuario y sincroniza primero.'; return false; }
              return DB.clear().then(function () { return true; });
            });
          }
          return true;
        }).then(function (ok) {
          if (!ok) return;
          return DB.mset('owner', j.user.u).then(function () {
            S.token = j.token; S.user = j.user; S.expired = false; ls.set('token', j.token); ls.set('user', JSON.stringify(j.user)); ls.set('verified', String(Date.now())); ls.set('tokenAt', String(Date.now()));
            S.tab = 'censo'; S.cur = null; S.confl = null; render(); sync(true);
          });
        });
      }).catch(function (e) { err.textContent = ERR[e.message] || (e.status ? 'Error del servidor' : 'Sin conexión con el servidor. Para entrar la primera vez se necesita internet.'); });
    };
  }

  // ----- Censo: lista y detalle -----
  function chipsFor() {
    var r = S.user.r;
    var c = r === 'lider' ? [['', 'Todas'], ['revisar', 'Por revisar'], ['bloq', 'Bloqueadas'], ['choques', 'Choques'], ['bajas', 'Bajas']]
      : r === 'censista' ? [['', 'Todas'], ['pend', 'Pendientes'], ['dev', 'Devueltas'], ['choques', 'Choques'], ['bajas', 'Bajas']] : [['', 'Todas'], ['aprob', 'Aprobadas'], ['bajas', 'Bajas']];
    return '<div class="chips">' + c.map(function (x) { return '<button data-act="filter" data-f="' + x[0] + '" class="' + (S.filter === x[0] ? 'act' : '') + '">' + x[1] + '</button>'; }).join('') + '</div>';
  }
  function inBaja(r) { return !!(r.baja && r.baja.estado === 'baja'); }
  function greet() { var h = new Date().getHours(); return h < 12 ? 'Buenos días' : h < 19 ? 'Buenas tardes' : 'Buenas noches'; }
  function kpisHTML() {
    return DB.all().then(function (all) {
      var c = { t: all.length, p: 0, r: 0, a: 0 };
      all.forEach(function (r) { if (inBaja(r)) { c.t--; return; } if (r.dirty || r.estado === 'borrador') c.p++; if (r.estado === 'enviado' || (S.user.r === 'lider' && r.baja && r.baja.estado === 'solicitada')) c.r++; if (r.estado === 'aprobado') c.a++; });
      var k = function (n, l, cl, ic) { return '<div class="kpi ' + cl + '"><div class="ki">' + ico(ic) + '</div><div><b>' + n + '</b><span class="l">' + l + '</span></div></div>'; };
      return '<div class="kpis">' + k(c.t, 'Familias', 'k1', 'users') + k(c.p, 'Pendientes', 'k2', 'clock') + k(c.r, 'Por revisar', 'k3', 'eye') + k(c.a, 'Aprobadas', 'k4', 'check') + '</div>';
    });
  }
  function emptyDetail() {
    var canNew = S.user.r !== 'auditor';
    return '<div class="empty"><div class="big">' + ico('users') + '</div><b>Ninguna familia abierta</b><span>Elige una familia de la lista' + (canNew ? ' o crea una nueva.' : '.') + '</span>' + (canNew ? '<button class="pri sm" data-act="new">+ Nueva familia</button>' : '') + '</div>';
  }
  function topHTML(kp) {
    var canNew = S.user.r !== 'auditor';
    return '<div class="pagehead"><div><small>' + greet() + '</small><h1>' + esc(S.user.n || '') + '</h1></div><div class="acts"><span class="role">' + esc(S.user.r) + '</span>' +
      (canNew ? '<button class="pri sm wideonly" data-act="new" style="align-items:center">+ Nueva familia</button>' : '') + '</div></div><div id="kpis">' + kp + '</div>';
  }
  function listBodyHTML() {
    var head = '<div class="bar"><input id="q" type="search" placeholder="Buscar por nombre, cédula o calle" value="' + esc(S.q) + '"></div>' + chipsFor();
    return rowsHTML().then(function (rows) { return head + '<div id="rows">' + rows + '</div>'; });
  }
  function listHTML() {
    return Promise.all([kpisHTML(), listBodyHTML()]).then(function (a) { return { top: topHTML(a[0]), body: a[1] }; });
  }
  function rowsHTML() {
    if (S.filter === 'choques') return conflictsListHTML();
    return DB.all().then(function (all) {
      var q = S.q.toLowerCase(), f = S.filter;
      all.sort(function (a, b) { return a.updated_at < b.updated_at ? 1 : -1; });
      var rows = all.filter(function (r) {
        var j = r.data.jefe, t = (j.nombres + ' ' + j.apellidos + ' ' + j.cedula + ' ' + r.data.zona + ' ' + r.data.direccion).toLowerCase();
        if (q && t.indexOf(q) < 0) return false;
        if (f === 'bajas') return !!r.baja;
        if (inBaja(r)) return false;
        return f === '' || (f === 'revisar' && (r.estado === 'enviado' || (r.baja && r.baja.estado === 'solicitada'))) || (f === 'bloq' && r.estado === 'bloqueado') || (f === 'pend' && (r.dirty || r.estado === 'borrador')) || (f === 'dev' && r.estado === 'devuelto') || (f === 'aprob' && r.estado === 'aprobado');
      });
      var total = rows.length; rows = rows.slice(0, ROWS_MAX);
      if (!rows.length) return '<p class="mini">' + (f === 'bajas' ? 'No hay familias dadas de baja.' : all.length ? 'Sin resultados.' : 'Aún no hay familias. Toca "+ Nueva familia" para empezar; funciona sin internet.') + '</p>';
      return rows.map(function (r) {
        var j = r.data.jefe, name = cap((j.nombres + ' ' + j.apellidos).trim()) || '(sin nombre)';
        return '<button class="item' + (S.cur && S.cur.id === r.id ? ' sel' : '') + '" data-act="open" data-id="' + r.id + '"><span class="av">' + (/[A-Za-z0-9\u00C0-\u017F]/.test(name.charAt(0)) ? esc(name.charAt(0).toUpperCase()) : ico('home')) + '</span><span class="t">' + esc(name) + '</span>' + (inBaja(r) ? '<span class="badge baja">baja</span>' : '<span class="badge ' + r.estado + '">' + r.estado + '</span>') + (r.baja && r.baja.estado === 'solicitada' ? '<span class="badge pend">baja solicitada</span>' : '') +
          (r.conflict || r.hasConflict ? '<span class="badge devuelto">⚠ choque</span>' : '') + (r.dirty ? '<span class="badge pend">pendiente</span>' : '') +
          '<div class="s">C.I. ' + esc(j.cedula || '—') + ' · ' + esc(r.data.zona || 'sin calle') + ' · ' + pl(r.data.integrantes.length, 'integrante') + '</div></button>';
      }).join('') + (total > ROWS_MAX ? '<p class="mini">Mostrando ' + ROWS_MAX + ' de ' + total + '. Usa el buscador para afinar.</p>' : '');
    });
  }
  function conflictsListHTML() {
    return api('/api/conflicts').then(function (j) {
      if (!j.items.length) return '<p class="mini">No hay choques pendientes.</p>';
      return j.items.map(function (c) {
        var d = c.server_data.jefe;
        return '<button class="item" data-act="conflict" data-id="' + c.id + '"><span class="t">' + esc((d.nombres + ' ' + d.apellidos).trim()) + '</span><span class="badge devuelto">⚠ choque</span><div class="s">Versión de ' + esc(c.mine_user) + ' contra la de ' + esc(c.server_user) + (c.can_resolve ? '' : ' · lo decide un líder') + '</div></button>';
      }).join('');
    }).catch(function () { return '<p class="mini">Necesitas conexión para ver los choques.</p>'; });
  }
  function bindList() { var qi = $('#q'); if (qi) qi.oninput = function () { S.q = qi.value; refreshRows(); }; }
  function refreshRows() { var kp = $('#kpis'); if (kp) kpisHTML().then(function (h) { var k2 = $('#kpis'); if (k2) k2.innerHTML = h; }); var el = $('#rows'); if (el) rowsHTML().then(function (h) { var e2 = $('#rows'); if (e2) e2.innerHTML = h; }); }
  function censoView() {
    if (S.confl) { $('#app').className = 'narrow'; return conflictView(); }
    $('#app').className = '';
    if (isWide()) {
      listHTML().then(function (h) {
        $('#app').innerHTML = h.top + '<div class="split"><section class="panel pane-list" id="listpane">' + h.body + '</section><section class="pane-detail" id="detail">' + (S.cur ? formHTML() : emptyDetail()) + '</section></div>';
        bindList(); afterForm();
      });
    } else if (S.cur) { $('#app').innerHTML = formHTML(); afterForm(); }
    else listHTML().then(function (h) { $('#app').innerHTML = h.top + '<section id="listpane">' + h.body + '</section>'; bindList(); });
  }
  function afterForm() { if (S.cur && S.step === 3) fillDups(); }
  function showDetail() {
    if (isWide() && $('#detail')) { $('#detail').innerHTML = S.cur ? formHTML() : emptyDetail(); refreshRows(); afterForm(); }
    else censoView();
  }
  var OPT = {
    tipo: [['casa', 'Casa'], ['apartamento', 'Apartamento'], ['rancho', 'Rancho'], ['otro', 'Otro']],
    srv: [['si', 'Sí'], ['no', 'No'], ['intermitente', 'Intermitente']],
    sexo: [['', '—'], ['M', 'Masculino'], ['F', 'Femenino']],
    par: [['', '—'], ['jefe', 'Jefe de casa'], ['conyuge', 'Cónyuge'], ['hijo', 'Hijo/a'], ['padre', 'Padre/Madre'], ['hermano', 'Hermano/a'], ['otro', 'Otro']],
    est: [['', '—'], ['ninguno', 'Ninguno'], ['primaria', 'Primaria'], ['secundaria', 'Secundaria'], ['tecnico', 'Técnico'], ['universitario', 'Universitario']]
  };
  function F(label, path, o) {
    o = o || {}; var v = getPath(S.cur.data, path), a = 'data-p="' + path + '"' + (o.dis ? ' disabled' : '');
    if (o.sel) return '<label>' + label + '<select ' + a + '>' + o.sel.map(function (x) { return '<option value="' + x[0] + '"' + (String(v) === x[0] ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select></label>';
    return '<label>' + label + '<input ' + a + ' type="' + (o.type || 'text') + '" value="' + esc(v) + '"' + (o.im ? ' inputmode="' + o.im + '"' : '') + ' autocomplete="off"></label>';
  }
  function dupsHTML(r) {
    if (!r.dups || !r.dups.length) return '';
    var held = r.estado === 'bloqueado';
    return '<div class="note ' + (held ? 'bad' : '') + '"><b>' + (held ? 'No se puede registrar: ya existe.' : 'Atención: este dato ya existe en otro registro.') + '</b><br>' +
      r.dups.map(function (d) { return esc(KIND[d.kind] || d.kind) + ' ' + esc(d.value) + (d.where ? ' → ' + esc(d.where) : ''); }).join('<br>') +
      (held ? '<br>Corrige el dato, o pide a un líder que autorice una excepción.' : '') + '</div>';
  }
  // ----- Formulario por pasos: Vivienda, Jefe, Integrantes y Resumen -----
  var STEPS = ['Vivienda', 'Jefe', 'Integrantes', 'Resumen'];
  function age(f) { if (!f) return ''; var b = new Date(f), n = new Date(); if (isNaN(b)) return ''; var a = n.getFullYear() - b.getFullYear(); if (n < new Date(n.getFullYear(), b.getMonth(), b.getDate())) a--; return a >= 0 && a < 130 ? a : ''; }
  function problems(r) {
    var d = r.data, out = [], ced = digits(d.jefe.cedula);
    var add = function (step, lvl, msg) { out.push({ step: step, lvl: lvl, msg: msg }); };
    if (!d.direccion.trim()) add(0, 'err', 'Falta la dirección o referencia');
    if (!d.zona.trim()) add(0, 'warn', 'Falta la calle o sector');
    if (ced.length < 6 || ced.length > 9) add(1, 'err', 'La cédula del jefe debe tener entre 6 y 9 dígitos');
    if (!d.jefe.nombres.trim()) add(1, 'err', 'Falta el nombre del jefe');
    if (!d.jefe.apellidos.trim()) add(1, 'warn', 'Falta el apellido del jefe');
    if (!d.jefe.sexo) add(1, 'warn', 'Falta el sexo del jefe');
    if (!d.jefe.fnac) add(1, 'warn', 'Falta la fecha de nacimiento del jefe');
    if (!digits(d.jefe.telefono)) add(1, 'warn', 'Falta el teléfono del jefe');
    var seen = {}; if (ced) seen[ced] = 1;
    d.integrantes.forEach(function (x, i) {
      var n = 'Integrante ' + (i + 1) + (x.nombres.trim() ? ' (' + x.nombres.trim() + ')' : ''), c = digits(x.cedula);
      if (!x.nombres.trim()) add(2, 'warn', n + ': falta el nombre');
      if (!x.fnac) add(2, 'warn', n + ': falta la fecha de nacimiento');
      if (!x.sexo) add(2, 'warn', n + ': falta el sexo');
      if (!x.parentesco) add(2, 'warn', n + ': falta el parentesco');
      if (c && (c.length < 6 || c.length > 9)) add(2, 'err', n + ': la cédula debe tener entre 6 y 9 dígitos');
      else if (c && c !== ced) { if (seen[c]) add(2, 'err', n + ': la cédula está repetida en esta familia'); seen[c] = 1; }
    });
    return out;
  }
  function stepperHTML(r) {
    var pr = problems(r);
    return '<div class="steps" role="tablist">' + STEPS.map(function (nm, i) {
      var mine = pr.filter(function (x) { return x.step === i; }), bad = mine.some(function (x) { return x.lvl === 'err'; });
      var cls = (S.step === i ? ' act' : '') + (i < 3 && !mine.length ? ' ok' : '') + (i < 3 && bad && S.step !== i && (r.ready || S.step === 3) ? ' bad' : '');
      return '<button type="button" class="st' + cls + '" data-act="step" data-s="' + i + '" role="tab" aria-selected="' + (S.step === i) + '"><span class="dotn">' + ((i < 3 && !mine.length && S.step !== i) ? ico('check') : (i + 1)) + '</span><span>' + nm + '</span></button>';
    }).join('') + '</div>';
  }
  function integHTML(d, editable) {
    var h = '<h2>Integrantes (' + d.integrantes.length + ')</h2>';
    if (!d.integrantes.length) h += '<div class="empty" style="min-height:120px"><span>Aún no hay más personas en esta familia.</span></div>';
    d.integrantes.forEach(function (p, i) {
      var b = 'integrantes.' + i + '.', nm = cap(((p.nombres || '') + ' ' + (p.apellidos || '')).trim()) || 'Nuevo integrante', a = age(p.fnac);
      h += '<details class="integ"' + (!p.nombres || i === d.integrantes.length - 1 ? ' open' : '') + '><summary><span class="av">' + esc(nm.charAt(0).toUpperCase()) + '</span><span class="tt">' + esc(nm) + '<small>' + esc(OPT_LABEL('par', p.parentesco) || 'sin parentesco') + (a !== '' ? ' · ' + a + ' años' : '') + '</small></span></summary><div class="ib">' +
        '<div class="row">' + F('Nombres', b + 'nombres') + F('Apellidos', b + 'apellidos') + '</div><div class="row">' + F('Fecha de nacimiento', b + 'fnac', { type: 'date' }) + F('Sexo', b + 'sexo', { sel: OPT.sexo }) + '</div>' +
        '<div class="row">' + F('Parentesco', b + 'parentesco', { sel: OPT.par }) + F('Cédula (si tiene)', b + 'cedula', { im: 'numeric' }) + '</div><div class="row">' + F('Nivel de estudio', b + 'estudio', { sel: OPT.est }) + F('Ocupación', b + 'ocupacion') + '</div>' +
        F('Condición de salud (opcional)', b + 'salud') + (editable ? '<button class="bad" type="button" data-act="del" data-i="' + i + '" style="margin-top:10px">Quitar integrante</button>' : '') + '</div></details>';
    });
    return h + (editable ? '<button type="button" data-act="add" style="width:100%;margin-top:4px">+ Agregar integrante</button>' : '');
  }
  function OPT_LABEL(k, v) { if (!v) return ''; var o = (OPT[k] || []).filter(function (x) { return (Array.isArray(x) ? x[0] : x) === v; })[0]; return o ? (Array.isArray(o) ? o[1] : o) : (v || ''); }
  function resumenHTML(r, pr) {
    var d = r.data, j = d.jefe, a = age(j.fnac), kv = function (k, v) { return '<div class="kv"><span>' + k + '</span><b>' + (esc(v) || '<i class="mute">—</i>') + '</b></div>'; };
    var srv = ['agua', 'luz', 'gas', 'aseo', 'internet'].map(function (k) { return '<span class="badge ' + (d.servicios[k] === 'si' ? 'aprobado' : '') + '">' + k + '</span>'; }).join('');
    var h = '<div class="sumgrid"><div class="card"><div class="sumh"><b>Vivienda</b><button type="button" class="ghost sm" data-act="step" data-s="0">Editar</button></div>' + kv('Calle / sector', d.zona) + kv('Dirección', d.direccion) + kv('Tipo', OPT_LABEL('tipo', d.tipo)) + '<div style="margin-top:8px">' + srv + '</div></div>' +
      '<div class="card"><div class="sumh"><b>Jefe de casa</b><button type="button" class="ghost sm" data-act="step" data-s="1">Editar</button></div>' + kv('Nombre', cap(((j.nombres || '') + ' ' + (j.apellidos || '')).trim())) + kv('Cédula', j.cedula) + kv('Sexo', OPT_LABEL('sexo', j.sexo)) + kv('Edad', a === '' ? '' : a + ' años') + kv('Teléfono', j.telefono) + '</div></div>' +
      '<div class="card"><div class="sumh"><b>Integrantes (' + d.integrantes.length + ')</b><button type="button" class="ghost sm" data-act="step" data-s="2">Editar</button></div>' +
      (d.integrantes.length ? d.integrantes.map(function (p) { var n = cap(((p.nombres || '') + ' ' + (p.apellidos || '')).trim()) || 'Sin nombre', x = age(p.fnac); return '<div class="kv"><span>' + esc(n) + '</span><b>' + esc(OPT_LABEL('par', p.parentesco) || '—') + (x !== '' ? ' · ' + x : '') + '</b></div>'; }).join('') : '<p class="mini" style="margin:0">Sin integrantes adicionales.</p>') + '</div>';
    var errs = pr.filter(function (x) { return x.lvl === 'err'; }), warns = pr.filter(function (x) { return x.lvl === 'warn'; });
    var li = function (x) { return '<li><button type="button" class="lk" data-act="step" data-s="' + x.step + '">' + esc(x.msg) + '</button></li>'; };
    if (errs.length) h += '<div class="note bad"><b>Hay que corregir antes de enviar</b><ul class="plist">' + errs.map(li).join('') + '</ul></div>';
    if (warns.length) h += '<div class="note"><b>Datos que conviene completar</b> (no impiden enviar)<ul class="plist">' + warns.slice(0, 8).map(li).join('') + (warns.length > 8 ? '<li class="mute">y ' + (warns.length - 8) + ' más…</li>' : '') + '</ul></div>';
    if (!errs.length && !warns.length) h += '<div class="note ok"><b>Todo en orden.</b>' + (r.estado === 'borrador' || r.estado === 'devuelto' ? ' La familia está lista para enviarse.' : '') + '</div>';
    return h + '<div id="dupchk"></div>';
  }
  function fillDups() {
    var el = $('#dupchk'); if (!el || !S.cur) return;
    DB.all().then(function (all) {
      var dups = S.user.r === 'censista' ? localDups(S.cur, all) : [], el2 = $('#dupchk'); if (!el2) return;
      el2.innerHTML = dups.length ? '<div class="note bad"><b>Datos repetidos:</b> ' + dups.map(function (x) { return esc((KIND[x.kind] || x.kind).toLowerCase() + ' ' + x.value + (x.where ? ' (' + x.where + ')' : '')); }).join(', ') + '. Corrígelo o pide al líder una excepción.</div>' : '';
    });
  }
  function formHTML() {
    var r = S.cur, d = r.data, role = S.user.r, editable = role !== 'auditor' && !inBaja(r) && !(role === 'censista' && r.estado === 'aprobado');
    if (S.step == null) S.step = 0;
    var pr = problems(r), last = S.step === 3;
    var h = '<button class="ghost hide-wide" data-act="back">← Volver</button><h1>' + (r.version ? 'Familia' : 'Nueva familia') + ' ' + (inBaja(r) ? '<span class="badge baja">baja</span>' : '<span class="badge ' + r.estado + '">' + r.estado + '</span>') + '</h1>';
    if (r.estado === 'devuelto' && r.observacion) h += '<div class="note">Devuelto por el líder: ' + esc(r.observacion) + '</div>';
    if (r.syncError) h += '<div class="note bad">' + esc(r.syncError) + '</div>';
    h += bajaNoteHTML(r);
    h += dupsHTML(r);
    if (r.conflict || r.hasConflict) h += '<div class="card"><b>⚠ Choque de versiones</b><p class="mini" style="text-align:left">Esta familia se modificó en dos lugares. Ninguna versión se pierde: tú eliges cuál queda.</p>' + (r.conflict ? '<button class="pri" data-act="conflict" data-id="' + r.conflict.id + '" style="width:100%">Ver las dos versiones y elegir</button>' : '') + '</div>';
    h += stepperHTML(r) + '<div class="stepbody">';
    if (S.step === 0) h += '<fieldset ' + (editable ? '' : 'disabled') + '><h2>Vivienda</h2><div class="card">' +
      F('Calle / sector', 'zona', { dis: role !== 'lider' }) + F('Dirección o referencia', 'direccion') + F('Tipo de vivienda', 'tipo', { sel: OPT.tipo }) +
      '<div class="row3">' + ['agua', 'luz', 'gas', 'aseo', 'internet'].map(function (k) { return F(k[0].toUpperCase() + k.slice(1), 'servicios.' + k, { sel: OPT.srv }); }).join('') + '</div></div></fieldset>';
    else if (S.step === 1) h += '<fieldset ' + (editable ? '' : 'disabled') + '><h2>Jefe de casa</h2><div class="card">' + F('Cédula', 'jefe.cedula', { im: 'numeric' }) + '<div class="row">' + F('Nombres', 'jefe.nombres') + F('Apellidos', 'jefe.apellidos') + '</div><div class="row">' + F('Sexo', 'jefe.sexo', { sel: OPT.sexo }) + F('Fecha de nacimiento', 'jefe.fnac', { type: 'date' }) + '</div><div class="row">' + F('Teléfono', 'jefe.telefono', { type: 'tel' }) + F('Correo (opcional)', 'jefe.correo', { type: 'email' }) + '</div>' + F('Programas sociales (opcional)', 'programas') + '</div></fieldset>';
    else if (S.step === 2) h += '<fieldset ' + (editable ? '' : 'disabled') + '>' + integHTML(d, editable) + '</fieldset>';
    else h += '<h2>Resumen</h2>' + resumenHTML(r, pr);
    h += '</div><p id="saved" class="saved" style="margin-top:14px">' + (r.dirty ? 'Guardado en este dispositivo ✓' : 'Sincronizado ✓') + '</p><div class="err" id="fe"></div>';
    h += '<div class="stepnav">' + (S.step > 0 ? '<button type="button" data-act="step" data-s="prev">← Atrás</button>' : '<span></span>') +
      (!last ? '<button type="button" class="pri" data-act="step" data-s="next">Siguiente →</button>' : (editable && r.estado !== 'aprobado' ? '<button class="pri" data-act="ready">' + (r.ready && r.estado !== 'devuelto' && r.estado !== 'bloqueado' ? 'Marcado como completo ✓' : 'Completar y enviar') + '</button>' : '<span></span>')) + '</div>';
    if (last && role === 'lider' && !r.dirty && r.version) {
      if (r.estado === 'enviado') h += '<h2>Revisión</h2><div class="card"><label>Observación (obligatoria para devolver)<textarea id="obs" rows="2"></textarea></label><div class="bar"><button class="bad" data-act="return">Devolver</button><button class="pri" data-act="approve">Aprobar</button></div></div>';
      if (r.estado === 'bloqueado') h += '<h2>Excepción</h2><div class="card"><label>Motivo para autorizar el dato repetido (queda en la bitácora)<textarea id="obs" rows="2" placeholder="Ej.: dos familias viven en la misma casa"></textarea></label><div class="bar"><button class="bad" data-act="return">Devolver</button><button class="pri" data-act="exception">Autorizar excepción</button></div></div>';
    }
    return h + (last ? bajaHTML(r, role) : '');
  }

  // ----- Bajas de familias -----
  var MOTIVOS = [['emigro', 'Emigró del país'], ['mudanza', 'Se mudó de la comunidad'], ['fallecimiento', 'Falleció toda la familia'], ['duplicado', 'Registro duplicado'], ['error', 'Error de registro'], ['otro', 'Otro motivo']];
  function bajaNoteHTML(r) {
    var b = r.baja; if (!b) return '';
    if (b.estado === 'baja') return '<div class="note bad"><b>Familia dada de baja.</b> ' + esc(b.motivo) + (b.ts ? ' · ' + esc(new Date(b.ts).toLocaleDateString()) : '') + '. Los datos se conservan; el líder puede reactivarla.</div>';
    return '<div class="note"><b>Baja solicitada</b> por ' + esc(b.por) + ': ' + esc(b.motivo) + '</div>';
  }
  function bajaHTML(r, role) {
    if (!r.version || role === 'auditor') return '';
    var b = r.baja;
    if (b && b.estado === 'baja') return role === 'lider' ? '<h2>Baja</h2><button class="pri" data-act="baja-do" data-a="reactivar" style="width:100%">Reactivar familia</button><div class="err" id="be"></div>' : '';
    if (b && b.estado === 'solicitada') return '<h2>Baja solicitada</h2><div class="card"><p style="margin-top:0">' + esc(b.por) + ' pide sacar a esta familia. Motivo: ' + esc(b.motivo) + '</p>' +
      (role === 'lider' ? '<div class="bar"><button data-act="baja-do" data-a="rechazar">Rechazar</button><button class="bad" data-act="baja-do" data-a="confirmar">Confirmar baja</button></div>' : '<p class="mini" style="text-align:left">Esperando que el líder la confirme.</p>') + '<div class="err" id="be"></div></div>';
    return '<h2>Baja de la familia</h2><div class="card"><p class="mini" style="text-align:left;margin-top:0">Si la familia se fue o el registro ya no corresponde, sale de las listas y de las cifras. Los datos se conservan y se pueden reactivar.</p>' +
      '<label>Motivo<select id="bm">' + MOTIVOS.map(function (m) { return '<option value="' + m[0] + '">' + m[1] + '</option>'; }).join('') + '</select></label>' +
      '<label>Detalle (obligatorio si es "Otro motivo")<input id="bd" maxlength="300"></label>' +
      '<button class="bad" data-act="baja-do" data-a="' + (role === 'lider' ? 'confirmar' : 'solicitar') + '" style="margin-top:12px;width:100%">' + (role === 'lider' ? 'Dar de baja' : 'Solicitar baja al líder') + '</button><div class="err" id="be"></div></div>';
  }

  // ----- Choques: las dos versiones lado a lado -----
  function summ(d) {
    var j = d.jefe || {}, sv = d.servicios || {};
    return [['Calle', d.zona], ['Dirección', d.direccion], ['Tipo', d.tipo], ['Servicios (agua/luz/gas/aseo/internet)', ['agua', 'luz', 'gas', 'aseo', 'internet'].map(function (k) { return sv[k] || '—'; }).join(' / ')],
      ['Jefe', cap(((j.nombres || '') + ' ' + (j.apellidos || '')).trim())], ['Cédula del jefe', j.cedula], ['Teléfono', j.telefono], ['Correo', j.correo], ['Programas sociales', d.programas],
      ['Integrantes', (d.integrantes || []).map(function (p) { return ((p.nombres || '') + ' ' + (p.apellidos || '')).trim() + (p.fnac ? ' (' + p.fnac + ')' : ''); }).join('; ')]];
  }
  function openConflict(id) {
    api('/api/conflicts').then(function (j) {
      var c = j.items.filter(function (x) { return String(x.id) === String(id); })[0];
      if (!c) { var e = $('#fe') || $('#rows'); if (e) { if (e.id === 'fe') e.textContent = 'Este choque ya fue resuelto.'; } return sync(true); }
      S.confl = c; pushView(true); render();
    }).catch(function () { var e = $('#fe'); if (e) e.textContent = 'Necesitas conexión para resolver choques.'; });
  }
  function conflictView() {
    var c = S.confl, a = summ(c.server_data), b = summ(c.mine_data), mine = S.user.u === c.mine_user;
    function col(title, rows, other) { return '<div class="col"><h3>' + title + '</h3>' + rows.map(function (x, i) { return '<div class="f' + (String(x[1] || '') !== String(other[i][1] || '') ? ' diff' : '') + '"><b>' + esc(x[0]) + '</b>' + esc(x[1] || '—') + '</div>'; }).join('') + '</div>'; }
    $('#app').innerHTML = '<button class="ghost" data-act="back">← Volver</button><h1>Choque de versiones</h1>' +
      '<div class="note">Esta familia se modificó en dos lugares a la vez. <b>Ninguna versión se borra</b>: elige cuál queda. Lo marcado en ámbar es lo que cambia.</div>' +
      '<div class="cmp">' + col('Guardada en el servidor<br><span class="mini" style="text-align:left;margin:0">por ' + esc(c.server_user) + ' (' + esc(c.server_role) + ')</span>', a, b) + col((mine ? 'La mía' : 'La otra versión') + '<br><span class="mini" style="text-align:left;margin:0">por ' + esc(c.mine_user) + '</span>', b, a) + '</div>' +
      (c.can_resolve ? '<div class="bar"><button data-act="resolve" data-c="server">Dejar la del servidor</button><button class="pri" data-act="resolve" data-c="mine">Usar la otra versión</button></div>' : '<div class="note">Este choque lo decide un líder, porque el otro cambio lo hizo un líder.</div>') +
      '<div class="err" id="ce"></div>';
  }
  function doResolve(choose) {
    var c = S.confl, err = $('#ce'); if (err) err.textContent = '';
    api('/api/resolve', { method: 'POST', body: { conflict_id: c.id, choose: choose } }).then(function (j) {
      return getRec(j.item.id).then(function (l) { return DB.put(fromServer(j.item, l || null)); }).then(function () { if (S.cur && S.cur.id === j.item.id) S.cur = null; closeAll(); sync(true); });
    }).catch(function (e) { if (err) err.textContent = ERR[e.message] || (e.status ? 'No se pudo resolver' : 'Necesitas conexión para resolver.'); });
  }

  // ----- Estadísticas, auditoría, cuenta -----
  function statsView() {
    DB.all().then(function (all) {
      var por = {}, personas = 0, sexo = { M: 0, F: 0 }, y = new Date().getFullYear(), edad = { '0-17': 0, '18-59': 0, '60+': 0 };
      all.forEach(function (r) {
        if (inBaja(r)) { por.baja = (por.baja || 0) + 1; return; }
        por[r.estado] = (por[r.estado] || 0) + 1;
        var jc = String(r.data.jefe.cedula || '').replace(/\D/g, '');
        [r.data.jefe].concat(r.data.integrantes.filter(function (x) { return x.parentesco !== 'jefe' && !(jc && String(x.cedula || '').replace(/\D/g, '') === jc); })).forEach(function (p) {
          personas++; if (p.sexo === 'M' || p.sexo === 'F') sexo[p.sexo]++;
          var a = p.fnac ? y - Number(String(p.fnac).slice(0, 4)) : NaN;
          if (a >= 0 && a < 18) edad['0-17']++; else if (a >= 18 && a < 60) edad['18-59']++; else if (a >= 60) edad['60+']++;
        });
      });
      var kv = function (k, v) { return '<div class="kv"><span>' + k + '</span><b>' + v + '</b></div>'; };
      var mine = '<h2>En este dispositivo (sin conexión)</h2><div class="card">' + kv('Familias activas', all.length - (por.baja || 0)) + ['borrador', 'enviado', 'bloqueado', 'devuelto', 'aprobado', 'baja'].map(function (e) { return kv('  ' + e, por[e] || 0); }).join('') +
        kv('Personas', personas) + kv('Hombres / Mujeres', sexo.M + ' / ' + sexo.F) + kv('Edad 0-17 · 18-59 · 60+', edad['0-17'] + ' · ' + edad['18-59'] + ' · ' + edad['60+']) + '</div>';
      $('#app').innerHTML = '<h1>Cifras</h1><div class="grid2"><section>' + mine + '</section><section id="pub"></section></div>';
      var draw = function (s, cached) {
        var ex = !!s.exact, est = s.estados || {};
        $('#pub').innerHTML = '<h2>' + (ex ? 'En el servidor (todos los registros)' : 'Públicas (solo datos aprobados)') + '</h2>' + (cached ? '<div class="note">Sin conexión: última versión guardada.</div>' : '') +
          '<div class="card">' + (ex ? ['enviado', 'bloqueado', 'devuelto', 'aprobado', 'baja'].map(function (e) { return kv(e, est[e] || 0); }).join('') + '<div style="height:6px"></div><div class="mini" style="text-align:left;margin:0 0 2px">Solo datos aprobados:</div>' : '') +
          kv('Hogares aprobados', s.hogares) + kv('Personas', s.personas) + kv('Hombres', s.sexo.M) + kv('Mujeres', s.sexo.F) +
          Object.keys(s.edad).map(function (k) { return kv('Edad ' + k, s.edad[k]); }).join('') + '</div><p class="mini">' + (ex ? 'Con sesión iniciada ves las cifras exactas. Quien consulte sin iniciar sesión verá los grupos menores a 5 ocultos para proteger la privacidad.' : 'Los grupos menores a 5 se ocultan para proteger la privacidad. Este cálculo lo hace el servidor para no exponer datos personales.') + '</p>';
      };
      api('/api/stats').then(function (s) { ls.set('stats', JSON.stringify(s)); draw(s, false); }).catch(function () { var c = ls.get('stats'); if (c) draw(JSON.parse(c), true); else $('#pub').innerHTML = '<p class="mini">Las estadísticas públicas necesitan conexión la primera vez.</p>'; });
    });
  }
  var ACCION = { login: 'Inicio de sesión', editar: 'Edición', aprobar: 'Aprobación', devolver: 'Devuelta al censista', excepcion: 'Excepción autorizada', resolver: 'Choque resuelto', baja_solicitada: 'Baja solicitada', baja_confirmada: 'Baja confirmada', baja_rechazada: 'Baja rechazada', reactivar: 'Familia reactivada', escritura_denegada: 'Acción denegada', cambio_clave: 'Cambio de clave', acceso_denegado: 'Acceso denegado', choque: 'Choque de versiones', crear: 'Familia creada', crear_usuario: 'Usuario creado', resolver_denegado: 'Resolución denegada' };
  function auditView() {
    $('#app').innerHTML = '<h1>Auditoría</h1><p class="mini">Cargando…</p>';
    api('/api/audit').then(function (j) {
      return DB.all().then(function (all) {
        var nm = {}; all.forEach(function (r) { nm[r.id] = cap(((r.data.jefe.nombres || '') + ' ' + (r.data.jefe.apellidos || '')).trim()); });
        $('#app').innerHTML = '<h1>Auditoría</h1><div class="note ' + (j.integrity.ok ? 'ok' : 'bad') + '">' + (j.integrity.ok ? 'Integridad de la bitácora verificada ✓ (' + j.integrity.entries + ' registros)' : '⚠ La bitácora fue alterada (registro ' + j.integrity.broken_at + ')') + '</div>' +
          j.items.map(function (x) {
            var who = nm[x.entity] || (x.entity && x.entity !== '-' ? 'Familia ' + x.entity.slice(0, 8) : '');
            return '<div class="card"><b>' + esc(ACCION[x.action] || x.action) + '</b> · ' + esc(x.user) + '<div class="s mini" style="text-align:left">' + esc(new Date(x.ts).toLocaleString()) + (who ? ' · ' + esc(who) : '') + (x.detail ? ' · ' + esc(x.detail) : '') + '</div></div>';
          }).join('');
      });
    }).catch(function () { $('#app').innerHTML = '<h1>Auditoría</h1><p class="mini">Requiere conexión con el servidor.</p>'; });
  }
  function accountView() {
    var isL = S.user.r === 'lider', th = ls.get('theme') || 'dark', cp = ls.get('compact') === '1';
    var seg = [['dark', 'Oscuro'], ['light', 'Claro'], ['auto', 'Automático']].map(function (x) { return '<button type="button" class="' + (th === x[0] ? 'act' : '') + '" data-act="theme" data-t="' + x[0] + '">' + x[1] + '</button>'; }).join('');
    $('#app').innerHTML = '<h1>Ajustes</h1><div class="grid2"><section><h2>Apariencia</h2><div class="card"><label style="margin-top:0">Tema</label><div class="seg">' + seg + '</div>' +
      '<div class="sw wideonly"><span>Menú lateral compacto<br><span class="mini" style="text-align:left;margin:0">Solo iconos, sin nombres (PC)</span></span><input type="checkbox" data-act="compact" aria-label="Menú compacto"' + (cp ? ' checked' : '') + '></div></div>' +
      '<h2>Cuenta</h2><div class="card"><div class="kv"><span>Usuario</span><b>' + esc(S.user.n) + '</b></div><div class="kv"><span>Rol</span><b>' + esc(S.user.r) + '</b></div><div class="kv"><span>Calle</span><b>' + esc(S.user.z) + '</b></div>' +
      '<div class="kv"><span>Última sincronización</span><b>' + (S.lastSync ? esc(new Date(S.lastSync).toLocaleString()) : 'nunca') + '</b></div><div class="kv"><span>Pendientes de enviar</span><b>' + S.pending + '</b></div><div class="kv"><span>Versión de la app</span><b>' + esc(APP_VERSION) + '</b></div><div class="kv"><span>Versión del servidor</span><b id="sv">…</b></div>' +
      '<div class="bar"><button class="pri" data-act="sync">Sincronizar ahora</button><button class="bad" data-act="logout">Cerrar sesión</button></div><div class="err" id="ae"></div></div></section>' +
      '<section><h2>Cambiar mi clave</h2><form id="pf" class="card"><label style="margin-top:0">Clave actual<input id="p1" type="password" autocomplete="current-password"></label><label>Clave nueva (mínimo 8)<input id="p2" type="password" autocomplete="new-password"></label><button style="margin-top:12px;width:100%">Cambiar clave</button><div class="err" id="pe"></div></form>' +
      (isL ? '<h2>Usuarios</h2><div id="ulist" class="card"><p class="mini">Cargando…</p></div><form id="uf" class="card"><b>Nuevo usuario</b><div class="row"><label>Usuario<input id="u1" autocapitalize="none"></label><label>Nombre<input id="u2"></label></div><div class="row"><label>Rol<select id="u3"><option value="censista">Censista</option><option value="lider">Líder</option><option value="auditor">Auditor</option></select></label><label>Calle (censista)<input id="u4"></label></div><label>Clave inicial (mínimo 8)<input id="u5" type="password" autocomplete="new-password"></label><button class="pri" style="margin-top:12px;width:100%">Crear usuario</button><div class="err" id="ue"></div></form>' : '') +
      '</section></div><p class="mini">Provisional v' + esc(APP_VERSION) + ' · prototipo con datos ficticios</p>';
    api('/api/health').then(function (h) { var e = $('#sv'); if (e) e.textContent = h.server ? h.server : 'antigua: actualízala'; }).catch(function () { var e = $('#sv'); if (e) e.textContent = 'sin conexión'; });
    $('#pf').onsubmit = function (e) {
      e.preventDefault(); var pe = $('#pe'); pe.textContent = '';
      api('/api/password', { method: 'POST', body: { current: $('#p1').value, next: $('#p2').value } }).then(function () { pe.style.color = 'var(--ok)'; pe.textContent = 'Clave cambiada ✓'; $('#p1').value = ''; $('#p2').value = ''; })
        .catch(function (x) { pe.style.color = ''; pe.textContent = ERR[x.message] || 'No se pudo cambiar (¿hay conexión?)'; });
    };
    if (isL) {
      var loadUsers = function () {
        api('/api/users').then(function (j) {
          $('#ulist').innerHTML = j.items.map(function (u) {
            return '<div class="kv"><span>' + esc(u.username) + ' · ' + esc(u.role) + (u.role === 'censista' ? ' · ' + esc(u.zona) : '') + (u.active ? '' : ' · <b style="color:var(--bad)">desactivado</b>') + '</span>' +
              (u.username === S.user.u ? '' : '<button class="ghost" style="min-height:36px;padding:2px 12px" data-act="uactive" data-u="' + esc(u.username) + '" data-a="' + (u.active ? 0 : 1) + '">' + (u.active ? 'Desactivar' : 'Activar') + '</button>') + '</div>';
          }).join('');
        }).catch(function () { $('#ulist').innerHTML = '<p class="mini">Requiere conexión.</p>'; });
      };
      loadUsers(); S.reloadUsers = loadUsers;
      $('#uf').onsubmit = function (e) {
        e.preventDefault(); var ue = $('#ue'); ue.textContent = '';
        api('/api/users', { method: 'POST', body: { username: $('#u1').value, name: $('#u2').value, role: $('#u3').value, zona: $('#u4').value, password: $('#u5').value } })
          .then(function () { $('#uf').reset(); loadUsers(); }).catch(function (x) { ue.textContent = ERR[x.message] || 'No se pudo crear (¿hay conexión?)'; });
      };
    }
  }

  // ---------- Navegación: botón atrás de Android, Escape en PC ----------
  function pushView(force) { if (force || !isWide()) { try { history.pushState({ v: 1 }, ''); S.depth++; } catch (e) {} } }
  function closeAll() {
    S.cur = null; S.confl = null;
    if (S.depth > 0) { var d = S.depth; S.depth = 0; S.skip = true; try { history.go(-d); } catch (e) { S.skip = false; } }
    render();
  }
  function goBack() { if (S.depth > 0) history.back(); else { S.confl = null; S.cur = null; flush().then(render); } }
  window.addEventListener('popstate', function () {
    if (S.skip) { S.skip = false; return; }
    S.depth = Math.max(0, S.depth - 1);
    if (S.confl) S.confl = null; else S.cur = null;
    flush().then(render);
  });
  if (mq.addEventListener) mq.addEventListener('change', function () { if (S.token) render(); }); else if (mq.addListener) mq.addListener(function () { if (S.token) render(); });

  // ---------- Eventos ----------
  document.addEventListener('input', function (e) {
    var p = e.target.getAttribute && e.target.getAttribute('data-p');
    if (p && S.cur) { setPath(S.cur.data, p, e.target.value); touch(S.cur); }
  });
  document.addEventListener('keydown', function (e) {
    var tag = (e.target.tagName || '').toLowerCase(), typing = tag === 'input' || tag === 'textarea' || tag === 'select';
    if (e.key === '/' && !typing && S.token && S.tab === 'censo' && !S.cur) { var q = $('#q'); if (q) { e.preventDefault(); q.focus(); } }
    else if (e.key === 'Escape' && (S.cur || S.confl) && !(isWide() && !S.confl)) goBack();
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && S.cur) { e.preventDefault(); flush(); }
  });
  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('[data-act],[data-tab],#chip') : null; if (!t) return;
    if (t.id === 'chip') { if (!S.token) { render(); return; } sync(true); return; }
    if (t.dataset.tab) { flush().then(function () { S.tab = t.dataset.tab; S.cur = null; S.confl = null; render(); }); return; }
    var a = t.dataset.act, err = function (m) { var x = $('#fe') || $('#ae') || $('#ce') || $('#le'); if (x) x.textContent = m; };
    if (a === 'new') { S.tab = 'censo'; S.confl = null; S.step = 0; tabs(); S.cur = newRec(); DB.put(S.cur).then(function () { pushView(); showDetail(); }); }
    else if (a === 'step') {
      var to = t.dataset.s; to = to === 'next' ? Math.min(3, S.step + 1) : to === 'prev' ? Math.max(0, S.step - 1) : Number(to);
      flush().then(function () { S.step = to; showDetail(); var m = document.querySelector('.stepbody'); if (m && m.scrollIntoView && !isWide()) window.scrollTo(0, 0); });
    }
    else if (a === 'open') { flush().then(function () { return DB.get(t.dataset.id); }).then(function (r) { var had = !!S.cur; S.cur = r; S.step = (r.version && r.estado !== 'borrador') ? 3 : 0; if (!had) pushView(); showDetail(); }); }
    else if (a === 'back') { goBack(); }
    else if (a === 'filter') { S.filter = t.dataset.f; censoView(); }
    else if (a === 'conflict') { openConflict(t.dataset.id); }
    else if (a === 'resolve') { doResolve(t.dataset.c); }
    else if (a === 'add') { S.cur.data.integrantes.push({ nombres: '', apellidos: '', fnac: '', sexo: '', parentesco: '', cedula: '', estudio: '', ocupacion: '', salud: '' }); touch(S.cur); flush().then(showDetail); }
    else if (a === 'del') { S.cur.data.integrantes.splice(Number(t.dataset.i), 1); touch(S.cur); flush().then(showDetail); }
    else if (a === 'ready') {
      var bad = problems(S.cur).filter(function (x) { return x.lvl === 'err'; });
      if (bad.length) { S.step = 3; showDetail(); return; }
      DB.all().then(function (all) {
        var dups = S.user.r === 'censista' ? localDups(S.cur, all) : [];
        if (dups.length) return err('No se puede enviar: ya existe ' + dups.map(function (x) { return (KIND[x.kind] || x.kind).toLowerCase() + ' ' + x.value + (x.where ? ' (' + x.where + ')' : ''); }).join(', ') + '. Corrígelo o pide a un líder una excepción.');
        S.cur.ready = true; S.cur.estado = S.cur.estado === 'bloqueado' ? 'bloqueado' : 'enviado'; touch(S.cur);
        flush().then(function () { if (isWide()) { S.cur = null; showDetail(); } else closeAll(); sync(true); });
      });
    }
    else if (a === 'approve' || a === 'return' || a === 'exception') {
      var obs = ($('#obs') || {}).value || '', accion = a === 'approve' ? 'aprobar' : a === 'return' ? 'devolver' : 'excepcion';
      flush().then(function () { return S.cur.dirty ? sync(true) : null; }).then(function () {
        if (S.cur.dirty) return err('Primero hay que sincronizar los cambios (revisa la conexión).');
        return api('/api/review', { method: 'POST', body: { id: S.cur.id, accion: accion, observacion: obs } }).then(function () { return pull(); }).then(function () { if (isWide()) { S.cur = null; showDetail(); } else closeAll(); });
      }).catch(function (e) { err(ERR[e.message] || (e.status ? 'No se pudo completar' : 'Necesitas conexión para revisar.')); });
    }
    else if (a === 'baja-do') {
      var accB = t.dataset.a, beEl = $('#be'), setB = function (m) { if (beEl) beEl.textContent = m; };
      var bodyB = { id: S.cur.id, accion: accB, motivo: ($('#bm') || {}).value, detalle: ($('#bd') || {}).value };
      (accB === 'confirmar' ? ask('¿Dar de baja a esta familia? Saldrá de las listas y de las cifras. Se puede reactivar después.', 'Dar de baja', true) : Promise.resolve(true)).then(function (okB) {
        if (!okB) return null;
        return flush().then(function () { return S.cur.dirty ? sync(true) : null; }).then(function () {
        if (S.cur.dirty) return setB('Primero hay que sincronizar los cambios (revisa la conexión).');
        return api('/api/baja', { method: 'POST', body: bodyB }).then(function () { return pull(); }).then(function () {
          if (accB === 'confirmar') { if (isWide()) { S.cur = null; showDetail(); } else closeAll(); } else showDetail();
        });
        });
      }).catch(function (e) { setB(errMsg(e)); });
    }
    else if (a === 'theme') { ls.set('theme', t.dataset.t); applyPrefs(); accountView(); }
    else if (a === 'compact') { ls.set('compact', t.checked ? '1' : '0'); applyPrefs(); }
    else if (a === 'eye') { var pw = $('#lp'); if (pw) pw.type = pw.type === 'password' ? 'text' : 'password'; }
    else if (a === 'sync' || a === 'sync-now') { sync(true).then(function () { if (S.tab === 'cuenta') accountView(); }); }
    else if (a === 'uactive') { api('/api/users/active', { method: 'POST', body: { username: t.dataset.u, active: t.dataset.a === '1' } }).then(function () { if (S.reloadUsers) S.reloadUsers(); }).catch(function (x) { err(ERR[x.message] || 'No se pudo cambiar'); }); }
    else if (a === 'logout') {
      refreshPending().then(function () {
        return (S.pending ? ask('Hay ' + pl(S.pending, 'registro') + ' sin enviar. Siguen guardados en este dispositivo, pero conviene sincronizar antes. ¿Salir?', 'Salir', true) : Promise.resolve(true)).then(function (okL) {
          if (!okL) return;
          S.token = null; S.expired = false; ls.del('token'); S.cur = null; S.confl = null; render();
        });
      });
    }
  });
  window.addEventListener('online', function () { S.online = true; drawChip(); if (S.token) sync(true); });
  window.addEventListener('offline', function () { S.online = false; drawChip(); });
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', function () { if (document.hidden) flush(); else scheduleSync(); });
  setInterval(function () { if (S.token && !S.cur && !S.confl) sync(); }, 60000);

  // ---------- Inicio ----------
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    var hadCtl = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', function () { if (hadCtl) { S.update = null; banner('Hay una actualización lista. Toca aquí para recargar.'); } });
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
  window.__prov = { S: S, DB: DB, sync: sync };
  render(); refreshPending(); if (S.token) scheduleSync();
})();
