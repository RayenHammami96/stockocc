const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  db, hashPin, checkPin, makeToken, readToken, scope, audit, today, addMonths
} = require('./db');

const APP_VERSION = '0.6.0';
const BOOT_AT = new Date().toISOString();

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
// Le HTML n'est jamais gardé en cache : un nouveau déploiement est visible tout de suite.
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders: (res, p) => { if (p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); },
}));

const PRICE_PER_PDV = 49;          // DT / mois / point de vente
const TRIAL_DAYS = 14;
const DISCOUNT_LIMIT = 200;        // au-delà : validation d'un gérant
const SIGNUP_LIMIT = Number(process.env.SIGNUP_LIMIT || 10);   // par IP et par heure

/* =================== utilitaires =================== */
const slugify = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'boutique';
const clean = (v, max = 120) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const normPhone = p => {
  let s = String(p ?? '').replace(/\D/g, '');
  if (s.length === 11 && s.startsWith('216')) s = s.slice(3);
  return s;
};
const validPhone = s => /^\d{8}$/.test(s);
const safeJson = s => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const parseTs = s => {
  if (!s) return null;
  const t = String(s);
  return new Date(t.length === 10 ? t + 'T00:00:00Z' : (t.includes('T') ? t : t.replace(' ', 'T') + 'Z'));
};
const bad = (res, msg, code = 400, extra = {}) => res.status(code).json({ error: msg, ...extra });

/* ---------- limitation des tentatives (anti force brute sur le code à 4 chiffres) ---------- */
const attempts = new Map();   // clé -> { n, until }
function isBlocked(key) { const a = attempts.get(key); return !!(a && a.until > Date.now()); }
function addFail(key, max, lockMs) {
  const a = attempts.get(key) || { n: 0, until: 0 };
  if (a.until && a.until <= Date.now()) { a.n = 0; a.until = 0; }
  a.n += 1;
  if (a.n >= max) { a.until = Date.now() + lockMs; a.n = 0; }
  attempts.set(key, a);
}
setInterval(() => {
  const now = Date.now();
  for (const [k, a] of attempts) if (!a.until || a.until < now) attempts.delete(k);
}, 10 * 60e3).unref();
const signups = new Map();    // ip -> [timestamps]

/* =================== authentification =================== */
function auth(req, res, next) {
  const t = readToken((req.headers.authorization || '').replace('Bearer ', ''));
  if (!t) return res.status(401).json({ error: 'non authentifié' });
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(t.uid);
  if (!u || u.status !== 'actif') return res.status(401).json({ error: 'compte inactif' });
  req.user = u;
  if (u.tenant_id) {
    req.tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(u.tenant_id);
    if (!req.tenant) return res.status(401).json({ error: 'boutique introuvable' });
    // Essai terminé : la boutique passe en attente de paiement (consultation et ventes restent possibles).
    if (req.tenant.status === 'essai' && req.tenant.trial_ends_at && req.tenant.trial_ends_at < today()) {
      db.prepare("UPDATE tenants SET status='attente_paiement' WHERE id=?").run(req.tenant.id);
      req.tenant.status = 'attente_paiement';
    }
    if (['suspendu', 'ferme'].includes(req.tenant.status)) {
      return res.status(402).json({ error: 'boutique suspendue', status: req.tenant.status });
    }
    req.s = scope(u.tenant_id);
  }
  db.prepare("UPDATE users SET last_seen_at=datetime('now') WHERE id=?").run(u.id);
  next();
}
const RANK = { vendeur: 1, stock: 2, gerant: 3, proprio: 4, editeur: 9 };
const need = min => (req, res, next) =>
  RANK[req.user.role] >= RANK[min] ? next() : res.status(403).json({ error: 'droit insuffisant' });
const editeur = (req, res, next) =>
  req.user.role === 'editeur' ? next() : res.status(403).json({ error: 'réservé à l’éditeur' });
const tenantOnly = (req, res, next) =>
  req.tenant ? next() : res.status(403).json({ error: 'réservé aux comptes boutique' });
const shop = [auth, tenantOnly];

// Le vendeur ne voit jamais le coût d'achat ni la marge.
function serialize(device, role) {
  const d = { ...device };
  const acq = parseTs(d.acquired_at);
  d.age_days = acq ? Math.max(0, Math.floor((Date.now() - acq.getTime()) / 864e5)) : 0;
  if (RANK[role] < RANK.stock) { delete d.purchase_price; delete d.repair_cost; }
  if (RANK[role] >= RANK.gerant && device.sale_price != null) {
    d.margin = +(device.sale_price - device.purchase_price - device.repair_cost).toFixed(3);
  }
  if (d.warranty_end) {
    d.warranty_days_left = Math.max(0,
      Math.ceil((new Date(d.warranty_end) - new Date(today())) / 864e5));
  }
  return d;
}

const getPdv = (req, id) => id ? req.s.get('SELECT * FROM pdv WHERE tenant_id=? AND id=? AND active=1', Number(id)) : null;
const getDevice = req => req.s.get('SELECT * FROM devices WHERE tenant_id=? AND id=?', Number(req.params.id));
const addEvent = (req, deviceId, type, payload, pdvId) => req.s.run(
  `INSERT INTO device_events (tenant_id,device_id,type,payload,user_id,pdv_id) VALUES (?,?,?,?,?,?)`,
  deviceId, type, payload ? JSON.stringify(payload) : null, req.user.id, pdvId ?? null);
const freshDevice = (req, id, role) =>
  serialize(req.s.get('SELECT * FROM devices WHERE tenant_id=? AND id=?', id), role);

/* =================== santé / version =================== */
app.get('/api/health', (req, res) => res.json({ ok: true, version: APP_VERSION, boot_at: BOOT_AT }));

/* =================== inscription d'une boutique =================== */
// Libre : la boutique démarre en essai. L'éditeur n'intervient qu'au paiement.
app.post('/api/signup', (req, res) => {
  const now = Date.now();
  const hits = (signups.get(req.ip) || []).filter(t => now - t < 3600e3);
  if (hits.length >= SIGNUP_LIMIT) return bad(res, 'trop d’inscriptions depuis ce réseau — réessaie plus tard', 429);

  const b = req.body || {};
  const shopName = clean(b.shop, 60);
  const city = clean(b.city, 60);
  const phone = normPhone(b.phone);
  const ownerPhone = normPhone(b.owner_phone);
  const pin = String(b.pin ?? '');
  if (!shopName || !ownerPhone || !pin) return bad(res, 'champs manquants');
  if (!/^\d{4}$/.test(pin)) return bad(res, 'le code doit faire 4 chiffres');
  if (!validPhone(ownerPhone)) return bad(res, 'ton numéro doit faire 8 chiffres');
  if (db.prepare('SELECT 1 FROM users WHERE phone=?').get(ownerPhone))
    return bad(res, 'ce numéro est déjà utilisé par un compte', 409);

  const color = /^#[0-9a-fA-F]{6}$/.test(b.color || '') ? b.color : '#0F5E5C';
  const seen = new Set();
  let list = (Array.isArray(b.pdvs) ? b.pdvs : []).map(x => clean(String(x), 50)).filter(x => {
    const k = x.toLowerCase();
    if (!x || seen.has(k)) return false;
    seen.add(k); return true;
  }).slice(0, 10);
  if (!list.length) list = ['Boutique principale'];

  let slug = slugify(shopName), n = 1;
  while (db.prepare('SELECT 1 FROM tenants WHERE slug=?').get(slug)) slug = `${slugify(shopName)}-${++n}`;
  const trialEnds = new Date(now + TRIAL_DAYS * 864e5).toISOString().slice(0, 10);

  const out = db.transaction(() => {
    const tid = db.prepare(
      `INSERT INTO tenants (name,slug,city,phone,color,status,plan,trial_ends_at)
       VALUES (?,?,?,?,?,'essai','essai',?)`
    ).run(shopName, slug, city || null, phone || null, color, trialEnds).lastInsertRowid;
    const ids = list.map(name =>
      db.prepare('INSERT INTO pdv (tenant_id,name) VALUES (?,?)').run(tid, name).lastInsertRowid);
    const uid = db.prepare(
      `INSERT INTO users (tenant_id,name,phone,pin_hash,role,pdv_id,status)
       VALUES (?,?,?,?,'proprio',?,'actif')`
    ).run(tid, clean(b.owner_name, 60) || 'Propriétaire', ownerPhone, hashPin(pin), ids[0]).lastInsertRowid;
    audit(tid, uid, 'signup', 'tenant', tid, { shop: shopName });
    return { tid, uid };
  })();

  hits.push(now); signups.set(req.ip, hits);
  res.status(201).json({
    token: makeToken({ uid: out.uid }),
    tenant: db.prepare('SELECT * FROM tenants WHERE id=?').get(out.tid),
  });
});

/* =================== connexion =================== */
app.post('/api/login', (req, res) => {
  const phone = normPhone(req.body?.phone);
  const pin = String(req.body?.pin ?? '');
  const kIp = `ip|${req.ip}|${phone}`, kPhone = `ph|${phone}`;
  if (isBlocked(kIp) || isBlocked(kPhone))
    return bad(res, 'trop de tentatives — réessaie dans quelques minutes', 429);
  const users = db.prepare("SELECT * FROM users WHERE phone=? AND status='actif'").all(phone);
  const u = users.find(x => checkPin(pin, x.pin_hash));
  if (!u) {
    addFail(kIp, 5, 5 * 60e3);
    addFail(kPhone, 12, 15 * 60e3);
    return bad(res, 'numéro ou code incorrect', 401);
  }
  attempts.delete(kIp);
  audit(u.tenant_id, u.id, 'login');
  res.json({ token: makeToken({ uid: u.id }), role: u.role });
});

app.get('/api/me', auth, (req, res) => {
  let usage = null;
  if (req.tenant) {
    const t = req.tenant;
    usage = {
      devices: req.s.get('SELECT COUNT(*) AS n FROM devices WHERE tenant_id=?').n,
      device_limit: t.device_limit,
      trial_days_left: t.trial_ends_at
        ? Math.max(0, Math.ceil((new Date(t.trial_ends_at) - new Date(today())) / 864e5)) : null,
    };
  }
  res.json({
    user: { id: req.user.id, name: req.user.name, phone: req.user.phone, role: req.user.role, pdv_id: req.user.pdv_id },
    tenant: req.tenant || null,
    pdvs: req.tenant ? req.s.all('SELECT * FROM pdv WHERE tenant_id=? AND active=1 ORDER BY id') : [],
    usage,
    version: APP_VERSION,
  });
});

app.post('/api/me/pin', auth, (req, res) => {
  const { old_pin, new_pin } = req.body || {};
  if (!checkPin(String(old_pin ?? ''), req.user.pin_hash)) return bad(res, 'ancien code incorrect', 403);
  if (!/^\d{4}$/.test(String(new_pin ?? ''))) return bad(res, 'le nouveau code doit faire 4 chiffres');
  db.prepare('UPDATE users SET pin_hash=? WHERE id=?').run(hashPin(String(new_pin)), req.user.id);
  audit(req.user.tenant_id, req.user.id, 'user.pin_change', 'user', req.user.id);
  res.json({ ok: true });
});

/* =================== ma boutique =================== */
app.patch('/api/tenant', ...shop, need('proprio'), (req, res) => {
  const b = req.body || {};
  const name = b.name !== undefined ? clean(b.name, 60) : req.tenant.name;
  if (!name) return bad(res, 'le nom ne peut pas être vide');
  const color = b.color !== undefined
    ? (/^#[0-9a-fA-F]{6}$/.test(b.color) ? b.color : null) : req.tenant.color;
  if (!color) return bad(res, 'couleur invalide');
  const city = b.city !== undefined ? clean(b.city, 60) || null : req.tenant.city;
  const phone = b.phone !== undefined ? normPhone(b.phone) || null : req.tenant.phone;
  db.prepare('UPDATE tenants SET name=?, color=?, city=?, phone=? WHERE id=?')
    .run(name, color, city, phone, req.tenant.id);
  audit(req.tenant.id, req.user.id, 'tenant.update', 'tenant', req.tenant.id, { name, color });
  res.json(db.prepare('SELECT * FROM tenants WHERE id=?').get(req.tenant.id));
});

app.post('/api/pdv', ...shop, need('proprio'), (req, res) => {
  const name = clean(req.body?.name, 50);
  if (!name) return bad(res, 'nom du point de vente requis');
  if (req.s.get('SELECT 1 AS x FROM pdv WHERE tenant_id=? AND lower(name)=lower(?)', name))
    return bad(res, 'ce point de vente existe déjà', 409);
  const id = req.s.run('INSERT INTO pdv (tenant_id,name) VALUES (?,?)', name).lastInsertRowid;
  audit(req.tenant.id, req.user.id, 'pdv.create', 'pdv', id, { name });
  res.status(201).json({ id, name });
});

/* =================== stock =================== */
app.get('/api/devices', ...shop, (req, res) => {
  const { status, q, pdv_id } = req.query;
  let sql = `SELECT d.*, p.name AS pdv_name FROM devices d LEFT JOIN pdv p ON p.id=d.pdv_id WHERE d.tenant_id=?`;
  const args = [];
  if (status) { sql += ' AND d.status=?'; args.push(String(status)); }
  if (pdv_id) { sql += ' AND d.pdv_id=?'; args.push(Number(pdv_id)); }
  const term = String(q || '').replace(/[%_]/g, '').trim();
  if (term) {
    const like = `%${term}%`;
    sql += ` AND (d.imei LIKE ? OR d.model LIKE ? OR d.brand LIKE ? OR d.id IN (
               SELECT s.device_id FROM sales s JOIN customers c ON c.id=s.customer_id
               WHERE s.tenant_id=? AND (c.name LIKE ? OR c.phone LIKE ?)))`;
    args.push(like, like, like, req.tenant.id, like, like);
  }
  sql += ' ORDER BY d.acquired_at DESC, d.id DESC LIMIT 500';
  res.json(req.s.all(sql, ...args).map(d => serialize(d, req.user.role)));
});

app.get('/api/devices/:id', ...shop, (req, res) => {
  const d = req.s.get(
    `SELECT d.*, p.name AS pdv_name FROM devices d LEFT JOIN pdv p ON p.id=d.pdv_id
     WHERE d.tenant_id=? AND d.id=?`, Number(req.params.id));
  if (!d) return bad(res, 'appareil introuvable', 404);
  const rank = RANK[req.user.role];
  const events = req.s.all(
    `SELECT e.*, u.name AS user_name, p.name AS pdv_name FROM device_events e
     LEFT JOIN users u ON u.id=e.user_id LEFT JOIN pdv p ON p.id=e.pdv_id
     WHERE e.tenant_id=? AND e.device_id=? ORDER BY e.created_at, e.id`, d.id
  ).map(e => {
    const data = safeJson(e.payload);
    if (data && rank < RANK.stock) { delete data.price; delete data.repair_cost; }
    return { ...e, data };
  });
  const provenance = { type: d.source_type };
  if (d.seller_id) {
    const c = req.s.get('SELECT * FROM customers WHERE tenant_id=? AND id=?', d.seller_id);
    if (c) provenance.seller = {
      name: c.name, phone: c.phone, id_doc_type: c.id_doc_type,
      ...(rank >= RANK.stock ? { id_doc_num: c.id_doc_num } : {}),
    };
  }
  if (d.supplier_id) {
    const s = req.s.get('SELECT * FROM suppliers WHERE tenant_id=? AND id=?', d.supplier_id);
    if (s) provenance.supplier = { name: s.name };
  }
  let sale = null;
  if (d.sold_at) {
    sale = req.s.get(
      `SELECT s.id, s.price, s.discount, s.payment_method, s.warranty_months, s.sold_at,
              c.name AS client_name, c.phone AS client_phone, u.name AS user_name
       FROM sales s LEFT JOIN customers c ON c.id=s.customer_id LEFT JOIN users u ON u.id=s.user_id
       WHERE s.tenant_id=? AND s.device_id=? ORDER BY s.id DESC LIMIT 1`, d.id) || null;
  }
  res.json({ device: serialize(d, req.user.role), events, provenance, sale });
});

// Entrée de stock. Reprise = on enregistre le NUMÉRO de pièce, jamais d'image.
app.post('/api/devices', ...shop, (req, res) => {
  const b = req.body || {};
  const imei = String(b.imei ?? '').replace(/\D/g, '');
  if (!/^\d{15}$/.test(imei)) return bad(res, 'IMEI invalide (15 chiffres)');
  const brand = clean(b.brand, 40), model = clean(b.model, 60);
  if (!brand || !model) return bad(res, 'marque et modèle requis');
  const source = b.source_type || 'fournisseur';
  if (!['fournisseur', 'reprise'].includes(source)) return bad(res, 'type de provenance invalide');

  const purchase = b.purchase_price == null || b.purchase_price === '' ? 0 : Number(b.purchase_price);
  const sale = b.sale_price == null || b.sale_price === '' ? null : Number(b.sale_price);
  const repair = b.repair_cost == null || b.repair_cost === '' ? 0 : Number(b.repair_cost);
  if (!(purchase >= 0) || !(repair >= 0) || (sale !== null && !(sale >= 0))) return bad(res, 'prix invalide');
  let battery = null;
  if (b.battery != null && b.battery !== '') {
    battery = Math.round(Number(b.battery));
    if (!(battery >= 0 && battery <= 100)) return bad(res, 'batterie : un pourcentage entre 0 et 100');
  }
  const grade = ['A', 'B', 'C'].includes(b.grade) ? b.grade : null;
  const months = [3, 6, 12].includes(Number(b.warranty_months)) ? Number(b.warranty_months) : (b.is_new ? 12 : 3);

  // Provenance : on valide avant d'écrire quoi que ce soit.
  let seller = null;
  if (source === 'reprise') {
    const s = b.seller || {};
    const type = s.id_doc_type === 'passeport' ? 'passeport' : 'cin';
    const num = String(s.id_doc_num ?? '').replace(/\s/g, '');
    if (!num) return bad(res, 'numéro de CIN ou passeport obligatoire pour une reprise');
    if (type === 'cin' && !/^\d{8}$/.test(num)) return bad(res, 'un numéro de CIN compte 8 chiffres');
    if (type === 'passeport' && !/^[A-Za-z0-9]{6,12}$/.test(num)) return bad(res, 'numéro de passeport invalide');
    if (!clean(s.name, 80)) return bad(res, 'nom du vendeur requis');
    seller = { name: clean(s.name, 80), phone: normPhone(s.phone) || null, type, num: num.toUpperCase() };
  }

  if (req.s.get('SELECT 1 AS x FROM devices WHERE tenant_id=? AND imei=?', imei))
    return bad(res, 'IMEI déjà présent dans cette boutique', 409);

  if (req.tenant.status === 'attente_paiement')
    return bad(res, 'essai terminé : en attente de paiement de l’abonnement', 402);
  if (req.tenant.status === 'essai') {
    const n = req.s.get('SELECT COUNT(*) AS n FROM devices WHERE tenant_id=?').n;
    if (n >= req.tenant.device_limit)
      return bad(res, `limite d’essai atteinte (${req.tenant.device_limit} appareils)`, 402);
  }

  const pdv = getPdv(req, b.pdv_id) || getPdv(req, req.user.pdv_id)
    || req.s.get('SELECT * FROM pdv WHERE tenant_id=? AND active=1 ORDER BY id LIMIT 1');
  if (!pdv) return bad(res, 'aucun point de vente actif');

  const isNew = b.is_new ? 1 : 0;
  // Sorti directement en vente : neuf, ou test fait par un responsable qui valide lui-même (prix connu).
  const validatedNow = b.validated === true && RANK[req.user.role] >= RANK.stock && sale > 0;
  const status = b.icloud_locked ? 'bloque' : ((isNew || validatedNow) ? 'stock' : 'test');

  const id = db.transaction(() => {
    let sellerId = null, supplierId = null;
    if (seller) {
      const ex = seller.phone ? req.s.get('SELECT * FROM customers WHERE tenant_id=? AND phone=?', seller.phone) : null;
      sellerId = ex ? ex.id : req.s.run(
        `INSERT INTO customers (tenant_id,name,phone,id_doc_type,id_doc_num) VALUES (?,?,?,?,?)`,
        seller.name, seller.phone, seller.type, seller.num).lastInsertRowid;
      if (ex && !ex.id_doc_num)
        req.s.run('UPDATE customers SET id_doc_type=@t, id_doc_num=@n WHERE tenant_id=@tenant AND id=@id', { t: seller.type, n: seller.num, id: ex.id });
    } else {
      const name = clean(b.supplier?.name, 80) || 'Fournisseur';
      const ex = req.s.get('SELECT * FROM suppliers WHERE tenant_id=? AND name=?', name);
      supplierId = ex ? ex.id : req.s.run('INSERT INTO suppliers (tenant_id,name) VALUES (?,?)', name).lastInsertRowid;
    }
    const did = req.s.run(
      `INSERT INTO devices (tenant_id,imei,imei2,serial,brand,model,capacity,color,is_new,grade,
         battery,status,pdv_id,source_type,supplier_id,seller_id,purchase_price,repair_cost,
         sale_price,warranty_months,notes)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      imei, b.imei2 || null, b.serial || null, brand, model, clean(b.capacity, 20) || null,
      clean(b.color, 30) || null, isNew, isNew ? null : grade, battery, status, pdv.id,
      source, supplierId, sellerId, purchase, repair, sale, months, clean(b.notes, 300) || null).lastInsertRowid;
    addEvent(req, did, 'acquisition', {
      source, price: purchase, invoice_ref: clean(b.invoice_ref, 40) || undefined,
      checks: b.checks && typeof b.checks === 'object' ? b.checks : undefined,
      signed: seller ? b.signed === true : undefined,
      icloud: b.icloud_locked ? 'bloque' : 'libre',
    }, pdv.id);
    if (status === 'stock' && !isNew) addEvent(req, did, 'mise_en_vente', { price: sale }, pdv.id);
    audit(req.tenant.id, req.user.id, 'device.create', 'device', did, { imei });
    return did;
  })();

  res.status(201).json(freshDevice(req, id, req.user.role));
});

// Correction de fiche (prix, grade, batterie, frais de réparation, note)
app.patch('/api/devices/:id', ...shop, need('stock'), (req, res) => {
  const d = getDevice(req);
  if (!d) return bad(res, 'appareil introuvable', 404);
  if (d.status === 'vendu') return bad(res, 'appareil déjà vendu', 409);
  const b = req.body || {};
  const sale = b.sale_price !== undefined ? (b.sale_price === null || b.sale_price === '' ? null : Number(b.sale_price)) : d.sale_price;
  const repair = b.repair_cost !== undefined ? Number(b.repair_cost) : d.repair_cost;
  if ((sale !== null && !(sale >= 0)) || !(repair >= 0)) return bad(res, 'prix invalide');
  let grade = d.grade;
  if (b.grade !== undefined) { if (!['A', 'B', 'C', null].includes(b.grade)) return bad(res, 'grade invalide'); grade = b.grade; }
  let battery = d.battery;
  if (b.battery !== undefined) {
    battery = b.battery === null || b.battery === '' ? null : Math.round(Number(b.battery));
    if (battery !== null && !(battery >= 0 && battery <= 100)) return bad(res, 'batterie : un pourcentage entre 0 et 100');
  }
  const notes = b.notes !== undefined ? clean(b.notes, 300) || null : d.notes;
  req.s.run(
    `UPDATE devices SET sale_price=@sale, repair_cost=@repair, grade=@grade, battery=@battery, notes=@notes
     WHERE tenant_id=@tenant AND id=@id`, { sale, repair, grade, battery, notes, id: d.id });
  if (repair !== d.repair_cost)
    addEvent(req, d.id, 'reparation', { repair_cost: repair - d.repair_cost, note: clean(b.note, 120) || undefined }, d.pdv_id);
  audit(req.tenant.id, req.user.id, 'device.update', 'device', d.id);
  res.json(freshDevice(req, d.id, req.user.role));
});

// Fin de test -> mise en vente
app.post('/api/devices/:id/release', ...shop, need('stock'), (req, res) => {
  const d = getDevice(req);
  if (!d) return bad(res, 'appareil introuvable', 404);
  if (d.status === 'bloque') return bad(res, 'appareil bloqué iCloud, non vendable', 409);
  if (d.status !== 'test') return bad(res, `appareil déjà ${d.status}, pas à tester`, 409);
  const price = req.body?.sale_price != null && req.body.sale_price !== '' ? Number(req.body.sale_price) : d.sale_price;
  if (!(price > 0)) return bad(res, 'prix de vente requis pour mettre en vente');
  req.s.run(`UPDATE devices SET status='stock', sale_price=@price WHERE tenant_id=@tenant AND id=@id`, { price, id: d.id });
  addEvent(req, d.id, 'mise_en_vente', { price }, d.pdv_id);
  res.json(freshDevice(req, d.id, req.user.role));
});

// iCloud débloqué : l'appareil retourne au test
app.post('/api/devices/:id/unlock', ...shop, need('stock'), (req, res) => {
  const d = getDevice(req);
  if (!d) return bad(res, 'appareil introuvable', 404);
  if (d.status !== 'bloque') return bad(res, 'appareil non bloqué', 409);
  req.s.run(`UPDATE devices SET status='test' WHERE tenant_id=@tenant AND id=@id`, { id: d.id });
  addEvent(req, d.id, 'test', { icloud: 'libre' }, d.pdv_id);
  res.json(freshDevice(req, d.id, req.user.role));
});

// Réservation (acompte facultatif)
app.post('/api/devices/:id/reserve', ...shop, (req, res) => {
  const d = getDevice(req);
  if (!d) return bad(res, 'appareil introuvable', 404);
  if (d.status !== 'stock') return bad(res, `appareil non réservable (${d.status})`, 409);
  const name = clean(req.body?.customer_name, 80);
  if (!name) return bad(res, 'nom du client requis pour réserver');
  const deposit = Number(req.body?.deposit || 0);
  if (!(deposit >= 0)) return bad(res, 'acompte invalide');
  req.s.run(`UPDATE devices SET status='reserve' WHERE tenant_id=@tenant AND id=@id`, { id: d.id });
  addEvent(req, d.id, 'reservation', {
    customer_name: name, customer_phone: normPhone(req.body?.customer_phone) || undefined,
    deposit, note: clean(req.body?.note, 120) || undefined,
  }, d.pdv_id);
  res.json(freshDevice(req, d.id, req.user.role));
});

app.post('/api/devices/:id/unreserve', ...shop, (req, res) => {
  const d = getDevice(req);
  if (!d) return bad(res, 'appareil introuvable', 404);
  if (d.status !== 'reserve') return bad(res, 'appareil non réservé', 409);
  req.s.run(`UPDATE devices SET status='stock' WHERE tenant_id=@tenant AND id=@id`, { id: d.id });
  addEvent(req, d.id, 'reservation', { cancelled: true, note: clean(req.body?.note, 120) || undefined }, d.pdv_id);
  res.json(freshDevice(req, d.id, req.user.role));
});

// Transfert entre points de vente
app.post('/api/devices/:id/transfer', ...shop, need('stock'), (req, res) => {
  const d = getDevice(req);
  if (!d) return bad(res, 'appareil introuvable', 404);
  if (!['stock', 'test', 'reserve', 'bloque'].includes(d.status)) return bad(res, `appareil non transférable (${d.status})`, 409);
  const to = getPdv(req, req.body?.pdv_id);
  if (!to) return bad(res, 'point de vente de destination introuvable', 404);
  if (to.id === d.pdv_id) return bad(res, 'l’appareil est déjà dans ce point de vente', 409);
  const from = d.pdv_id ? req.s.get('SELECT * FROM pdv WHERE tenant_id=? AND id=?', d.pdv_id) : null;
  req.s.run(`UPDATE devices SET pdv_id=@pdv WHERE tenant_id=@tenant AND id=@id`, { pdv: to.id, id: d.id });
  addEvent(req, d.id, 'transfert', { from: from?.name || null, to: to.name }, to.id);
  audit(req.tenant.id, req.user.id, 'device.transfer', 'device', d.id, { to: to.name });
  res.json(freshDevice(req, d.id, req.user.role));
});

/* =================== SAV =================== */
app.post('/api/devices/:id/sav', ...shop, (req, res) => {
  const d = getDevice(req);
  if (!d) return bad(res, 'appareil introuvable', 404);
  if (d.status !== 'vendu') return bad(res, 'seul un appareil vendu peut revenir en SAV', 409);
  const reason = clean(req.body?.reason, 200);
  if (!reason) return bad(res, 'décris la panne ou le motif du retour');
  const covered = !!d.warranty_end && d.warranty_end >= today();
  req.s.run(`UPDATE devices SET status='sav' WHERE tenant_id=@tenant AND id=@id`, { id: d.id });
  addEvent(req, d.id, 'sav', { reason, covered }, d.pdv_id);
  res.status(201).json({ ...freshDevice(req, d.id, req.user.role), covered });
});

app.post('/api/devices/:id/sav/close', ...shop, need('stock'), (req, res) => {
  const d = getDevice(req);
  if (!d) return bad(res, 'appareil introuvable', 404);
  if (d.status !== 'sav') return bad(res, 'appareil pas en SAV', 409);
  const cost = req.body?.repair_cost == null || req.body.repair_cost === '' ? 0 : Number(req.body.repair_cost);
  if (!(cost >= 0)) return bad(res, 'coût de réparation invalide');
  req.s.run(`UPDATE devices SET status='vendu', repair_cost=repair_cost+@cost WHERE tenant_id=@tenant AND id=@id`, { cost, id: d.id });
  addEvent(req, d.id, 'retour', { note: clean(req.body?.note, 200) || undefined, repair_cost: cost }, d.pdv_id);
  res.json(freshDevice(req, d.id, req.user.role));
});

/* =================== vente =================== */
app.post('/api/sales', ...shop, (req, res) => {
  const b = req.body || {};
  const d = req.s.get('SELECT * FROM devices WHERE tenant_id=? AND id=?', Number(b.device_id));
  if (!d) return bad(res, 'appareil introuvable', 404);
  if (!['stock', 'reserve'].includes(d.status)) return bad(res, `appareil non vendable (${d.status})`, 409);
  const months = [3, 6, 12].includes(Number(b.warranty_months)) ? Number(b.warranty_months) : d.warranty_months;
  const price = Number(b.price ?? d.sale_price ?? 0);
  const discount = Number(b.discount || 0);
  if (!(price > 0)) return bad(res, 'prix de vente requis');
  if (!(discount >= 0) || discount > price) return bad(res, 'remise invalide');
  const method = b.payment_method || 'especes';
  if (!['especes', 'd17', 'carte', 'virement', 'facilite'].includes(method)) return bad(res, 'mode de paiement invalide');

  // Remise au-delà du plafond : un gérant ou le propriétaire valide avec son code, au comptoir.
  let approvedBy = null;
  if (discount > DISCOUNT_LIMIT && RANK[req.user.role] < RANK.gerant) {
    const ap = b.approval || {};
    const aPhone = normPhone(ap.phone);
    const key = `ap|${req.ip}|${aPhone}`;
    if (aPhone && ap.pin && !isBlocked(key)) {
      const approver = req.s.all(
        `SELECT * FROM users WHERE tenant_id=? AND phone=? AND status='actif' AND role IN ('gerant','proprio')`, aPhone
      ).find(x => checkPin(String(ap.pin), x.pin_hash));
      if (approver) approvedBy = approver; else addFail(key, 5, 5 * 60e3);
    }
    if (!approvedBy)
      return bad(res, `remise au-delà de ${DISCOUNT_LIMIT} DT : validation du gérant requise`, 403, { needs_approval: true });
  }

  const pdv = getPdv(req, b.pdv_id) || (d.pdv_id ? req.s.get('SELECT * FROM pdv WHERE tenant_id=? AND id=?', d.pdv_id) : null);
  const out = db.transaction(() => {
    let customerId = null;
    const cPhone = normPhone(b.customer?.phone);
    const cName = clean(b.customer?.name, 80);
    if (cPhone || cName) {
      const ex = cPhone ? req.s.get('SELECT * FROM customers WHERE tenant_id=? AND phone=?', cPhone) : null;
      customerId = ex ? ex.id : req.s.run('INSERT INTO customers (tenant_id,name,phone) VALUES (?,?,?)',
        cName || 'Client', cPhone || null).lastInsertRowid;
    }
    const end = addMonths(today(), months);
    req.s.run(`UPDATE devices SET status='vendu', sold_at=@sold, warranty_end=@end,
               warranty_months=@months, sale_price=@net
               WHERE tenant_id=@tenant AND id=@id`,
      { sold: today(), end, months, net: price - discount, id: d.id });
    const sid = req.s.run(
      `INSERT INTO sales (tenant_id,device_id,customer_id,user_id,pdv_id,price,discount,
         payment_method,deposit,trade_in_id,warranty_months)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      d.id, customerId, req.user.id, pdv?.id ?? d.pdv_id, price, discount,
      method, b.deposit || 0, b.trade_in_id || null, months).lastInsertRowid;
    addEvent(req, d.id, 'vente', {
      price, discount, warranty_months: months, payment_method: method,
      approved_by: approvedBy ? approvedBy.name : undefined,
    }, pdv?.id ?? d.pdv_id);
    audit(req.tenant.id, req.user.id, 'sale.create', 'sale', sid,
      { imei: d.imei, discount, approved_by: approvedBy ? approvedBy.id : null });
    return { sid, end };
  })();

  res.status(201).json({
    sale_id: out.sid, device_id: d.id, warranty_end: out.end, warranty_months: months,
    price, discount, net: price - discount,
  });
});

/* =================== garantie au comptoir =================== */
app.get('/api/warranty/:imei', ...shop, (req, res) => {
  const imei = String(req.params.imei).replace(/\D/g, '');
  const d = req.s.get('SELECT * FROM devices WHERE tenant_id=? AND imei=?', imei);
  if (!d) return bad(res, 'IMEI inconnu dans cette boutique', 404);
  const model = `${d.brand} ${d.model}`;
  if (!d.sold_at) return res.json({ sold: false, status: d.status, model, device_id: d.id });
  const left = Math.ceil((new Date(d.warranty_end) - new Date(today())) / 864e5);
  const sale = req.s.get(
    `SELECT s.id, c.name AS client_name, c.phone AS client_phone FROM sales s
     LEFT JOIN customers c ON c.id=s.customer_id WHERE s.tenant_id=? AND s.device_id=? ORDER BY s.id DESC LIMIT 1`, d.id);
  res.json({
    sold: true, device_id: d.id, status: d.status, model, imei: d.imei,
    sold_at: d.sold_at, warranty_end: d.warranty_end, warranty_months: d.warranty_months,
    covered: left > 0, days_left: Math.max(0, left),
    sale_id: sale?.id || null, client_name: sale?.client_name || null, client_phone: sale?.client_phone || null,
  });
});

/* =================== rapports =================== */
app.get('/api/reports', ...shop, need('gerant'), (req, res) => {
  const period = ['today', 'week', 'month', 'all'].includes(req.query.period) ? req.query.period : 'month';
  let from = null;
  if (period === 'today') from = today();
  else if (period === 'week') { const d = new Date(); d.setDate(d.getDate() - 6); from = d.toISOString().slice(0, 10); }
  else if (period === 'month') from = today().slice(0, 8) + '01';
  const pdvId = req.query.pdv_id ? Number(req.query.pdv_id) : null;

  let sql = `SELECT s.id, s.price, s.discount, s.sold_at, s.pdv_id, s.user_id,
                    d.brand, d.model, d.purchase_price, d.repair_cost,
                    u.name AS user_name, p.name AS pdv_name
             FROM sales s JOIN devices d ON d.id=s.device_id
             LEFT JOIN users u ON u.id=s.user_id LEFT JOIN pdv p ON p.id=s.pdv_id
             WHERE s.tenant_id=?`;
  const args = [];
  if (from) { sql += ' AND s.sold_at >= ?'; args.push(from); }
  if (pdvId) { sql += ' AND s.pdv_id = ?'; args.push(pdvId); }
  const rows = req.s.all(sql, ...args);

  const agg = list => ({
    count: list.length,
    revenue: +list.reduce((s, r) => s + r.price - r.discount, 0).toFixed(3),
    margin: +list.reduce((s, r) => s + (r.price - r.discount - r.purchase_price - r.repair_cost), 0).toFixed(3),
    discounts: +list.reduce((s, r) => s + r.discount, 0).toFixed(3),
  });
  const group = (key, label) => {
    const m = new Map();
    rows.forEach(r => { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); });
    return [...m].map(([k, list]) => ({ key: k, label: label(list[0]), ...agg(list) }))
      .sort((a, b) => b.revenue - a.revenue);
  };
  const totals = agg(rows);
  totals.margin_rate = totals.revenue ? +(totals.margin / totals.revenue * 100).toFixed(1) : 0;
  totals.avg_margin = totals.count ? +(totals.margin / totals.count).toFixed(3) : 0;

  const all = req.s.all('SELECT * FROM devices WHERE tenant_id=?').map(d => serialize(d, req.user.role));
  const live = all.filter(d => d.status !== 'vendu' && d.status !== 'sav' && d.status !== 'sorti'
    && (!pdvId || d.pdv_id === pdvId));
  const dormant = live.filter(d => d.status === 'stock' && d.age_days > 60);
  res.json({
    period, from, totals,
    by_pdv: group(r => r.pdv_id, r => r.pdv_name || '—'),
    by_user: group(r => r.user_id, r => r.user_name || '—'),
    by_model: group(r => `${r.brand} ${r.model}`, r => `${r.brand} ${r.model}`).slice(0, 5),
    stock: {
      count: live.length,
      value: +live.reduce((s, d) => s + d.purchase_price + d.repair_cost, 0).toFixed(3),
      in_sale: live.filter(d => d.status === 'stock').length,
      to_test: live.filter(d => d.status === 'test').length,
      blocked: live.filter(d => d.status === 'bloque').length,
      reserved: live.filter(d => d.status === 'reserve').length,
      dormant: dormant.length,
      dormant_value: +dormant.reduce((s, d) => s + d.purchase_price + d.repair_cost, 0).toFixed(3),
      in_sav: all.filter(d => d.status === 'sav').length,
    },
  });
});

/* =================== équipe =================== */
app.get('/api/users', ...shop, need('gerant'), (req, res) => {
  res.json(req.s.all(
    `SELECT u.id,u.name,u.phone,u.role,u.pdv_id,u.status,u.last_seen_at,p.name AS pdv_name
     FROM users u LEFT JOIN pdv p ON p.id=u.pdv_id WHERE u.tenant_id=?
     ORDER BY CASE u.role WHEN 'proprio' THEN 0 WHEN 'gerant' THEN 1 WHEN 'stock' THEN 2 ELSE 3 END, u.name`));
});

const newPin = () => String(Math.floor(1000 + Math.random() * 9000));   // envoyé par SMS en prod

app.post('/api/users', ...shop, need('gerant'), (req, res) => {
  const b = req.body || {};
  const name = clean(b.name, 60), phone = normPhone(b.phone);
  if (!phone || !name) return bad(res, 'nom et numéro requis');
  if (!['vendeur', 'stock', 'gerant'].includes(b.role)) return bad(res, 'rôle invalide');
  if (b.role === 'gerant' && req.user.role !== 'proprio')
    return bad(res, 'seul le propriétaire nomme un gérant', 403);
  if (!validPhone(phone)) return bad(res, 'le numéro doit faire 8 chiffres');
  if (db.prepare('SELECT 1 FROM users WHERE phone=?').get(phone))
    return bad(res, 'ce numéro est déjà utilisé par un compte', 409);
  const pdv = b.pdv_id ? getPdv(req, b.pdv_id) : null;
  if (b.pdv_id && !pdv) return bad(res, 'point de vente introuvable', 404);
  const pin = newPin();
  const id = req.s.run(
    `INSERT INTO users (tenant_id,name,phone,pin_hash,role,pdv_id,status) VALUES (?,?,?,?,?,?,'actif')`,
    name, phone, hashPin(pin), b.role, pdv ? pdv.id : null).lastInsertRowid;
  audit(req.tenant.id, req.user.id, 'user.invite', 'user', id, { role: b.role });
  res.status(201).json({ id, pin_provisoire: pin });
});

// Un gérant gère vendeurs et resp. stock ; le propriétaire gère aussi les gérants.
function manageable(req, u) {
  if (!u) return 'utilisateur introuvable';
  if (u.role === 'proprio') return 'le propriétaire ne peut pas être modifié';
  if (u.id === req.user.id) return 'tu ne peux pas agir sur ton propre compte';
  if (u.role === 'gerant' && req.user.role !== 'proprio') return 'seul le propriétaire gère un gérant';
  return null;
}

app.post('/api/users/:id/disable', ...shop, need('gerant'), (req, res) => {
  const u = req.s.get('SELECT * FROM users WHERE tenant_id=? AND id=?', Number(req.params.id));
  const err = manageable(req, u);
  if (err) return bad(res, err, u ? 403 : 404);
  req.s.run("UPDATE users SET status='desactive' WHERE tenant_id=? AND id=?", u.id);
  audit(req.tenant.id, req.user.id, 'user.disable', 'user', u.id);
  res.json({ ok: true });   // l'historique de ses ventes reste intact
});

app.post('/api/users/:id/enable', ...shop, need('gerant'), (req, res) => {
  const u = req.s.get('SELECT * FROM users WHERE tenant_id=? AND id=?', Number(req.params.id));
  const err = manageable(req, u);
  if (err) return bad(res, err, u ? 403 : 404);
  req.s.run("UPDATE users SET status='actif' WHERE tenant_id=? AND id=?", u.id);
  audit(req.tenant.id, req.user.id, 'user.enable', 'user', u.id);
  res.json({ ok: true });
});

app.post('/api/users/:id/reset-pin', ...shop, need('gerant'), (req, res) => {
  const u = req.s.get('SELECT * FROM users WHERE tenant_id=? AND id=?', Number(req.params.id));
  const err = manageable(req, u);
  if (err) return bad(res, err, u ? 403 : 404);
  const pin = newPin();
  req.s.run('UPDATE users SET pin_hash=@h WHERE tenant_id=@tenant AND id=@id', { h: hashPin(pin), id: u.id });
  audit(req.tenant.id, req.user.id, 'user.reset_pin', 'user', u.id);
  res.json({ ok: true, pin_provisoire: pin });
});

/* =================== console éditeur =================== */
app.get('/api/admin/tenants', auth, editeur, (req, res) => {
  res.json(db.prepare(`
    SELECT t.*,
      (SELECT COUNT(*) FROM pdv     WHERE tenant_id=t.id) AS pdv_count,
      (SELECT COUNT(*) FROM users   WHERE tenant_id=t.id AND status='actif') AS user_count,
      (SELECT COUNT(*) FROM devices WHERE tenant_id=t.id) AS device_count,
      (SELECT COUNT(*) FROM pdv WHERE tenant_id=t.id) * ${PRICE_PER_PDV} AS monthly_due,
      (SELECT name  FROM users WHERE tenant_id=t.id AND role='proprio' ORDER BY id LIMIT 1) AS owner_name,
      (SELECT phone FROM users WHERE tenant_id=t.id AND role='proprio' ORDER BY id LIMIT 1) AS owner_phone
    FROM tenants t ORDER BY
      CASE t.status WHEN 'attente_paiement' THEN 0 WHEN 'suspendu' THEN 1 WHEN 'essai' THEN 2 ELSE 3 END,
      t.created_at DESC, t.id DESC`).all());
});

app.get('/api/admin/tenants/:id', auth, editeur, (req, res) => {
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(Number(req.params.id));
  if (!t) return bad(res, 'boutique introuvable', 404);
  const pdvs = db.prepare('SELECT * FROM pdv WHERE tenant_id=?').all(t.id);
  res.json({
    tenant: t,
    pdvs,
    users: db.prepare('SELECT id,name,phone,role,status FROM users WHERE tenant_id=?').all(t.id),
    payments: db.prepare('SELECT * FROM payments WHERE tenant_id=? ORDER BY created_at DESC, id DESC').all(t.id),
    device_count: db.prepare('SELECT COUNT(*) AS n FROM devices WHERE tenant_id=?').get(t.id).n,
    price_per_pdv: PRICE_PER_PDV,
    monthly_due: pdvs.length * PRICE_PER_PDV,
    // volontairement : aucun accès au contenu du stock depuis la console
  });
});

// Validation d'un compte après encaissement.
app.post('/api/admin/tenants/:id/payments', auth, editeur, (req, res) => {
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(Number(req.params.id));
  if (!t) return bad(res, 'boutique introuvable', 404);
  const months = [1, 3, 12].includes(Number(req.body.months)) ? Number(req.body.months) : 1;
  const pdvCount = db.prepare('SELECT COUNT(*) AS n FROM pdv WHERE tenant_id=?').get(t.id).n || 1;
  const expected = +(PRICE_PER_PDV * pdvCount * months * (months === 12 ? 0.85 : 1)).toFixed(3);
  const amount = req.body.amount != null ? Number(req.body.amount) : expected;
  if (!(amount >= 0)) return bad(res, 'montant invalide');
  const method = req.body.method || req.body.payment_method;
  if (!['virement', 'd17', 'especes', 'cheque'].includes(method))
    return bad(res, 'mode de règlement invalide');

  // On prolonge depuis l'échéance en cours si elle court encore.
  const from = (t.paid_until && t.paid_until > today()) ? t.paid_until : today();
  const until = addMonths(from, months);

  db.transaction(() => {
    db.prepare(`INSERT INTO payments (tenant_id,amount,method,reference,months,covers_until,validated_by)
                VALUES (?,?,?,?,?,?,?)`)
      .run(t.id, amount, method, clean(req.body.reference, 60) || null, months, until, req.user.id);
    db.prepare(`UPDATE tenants SET status='actif', plan=?, paid_until=? WHERE id=?`)
      .run(months === 12 ? 'annuel' : 'standard', until, t.id);
    audit(t.id, req.user.id, 'tenant.payment', 'tenant', t.id, { amount, months, until });
  })();

  res.status(201).json({ ok: true, status: 'actif', paid_until: until, amount, expected });
});

app.post('/api/admin/tenants/:id/suspend', auth, editeur, (req, res) => {
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(Number(req.params.id));
  if (!t) return bad(res, 'boutique introuvable', 404);
  db.prepare("UPDATE tenants SET status='suspendu' WHERE id=?").run(t.id);
  audit(t.id, req.user.id, 'tenant.suspend', 'tenant', t.id, { motif: req.body?.motif || null });
  res.json({ ok: true, status: 'suspendu' });
});

// Lever une suspension sans encaisser : retour à l'état que dicte la date d'échéance.
app.post('/api/admin/tenants/:id/reactivate', auth, editeur, (req, res) => {
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(Number(req.params.id));
  if (!t) return bad(res, 'boutique introuvable', 404);
  const status = (t.paid_until && t.paid_until >= today()) ? 'actif'
    : (t.trial_ends_at && t.trial_ends_at >= today()) ? 'essai' : 'attente_paiement';
  db.prepare('UPDATE tenants SET status=? WHERE id=?').run(status, t.id);
  audit(t.id, req.user.id, 'tenant.reactivate', 'tenant', t.id, { status });
  res.json({ ok: true, status });
});

// Tâche quotidienne : essais expirés -> en attente de paiement, abonnements échus -> suspendus.
app.post('/api/admin/run-billing', auth, editeur, (req, res) => {
  const a = db.prepare(`UPDATE tenants SET status='attente_paiement'
                        WHERE status='essai' AND trial_ends_at < ?`).run(today()).changes;
  const b = db.prepare(`UPDATE tenants SET status='suspendu'
                        WHERE status='actif' AND paid_until IS NOT NULL AND paid_until < ?`).run(today()).changes;
  res.json({ essais_expires: a, abonnements_echus: b });
});

// Sauvegarde complète de la base (fichier SQLite) — à garder si l'hébergeur ne conserve pas le disque.
app.get('/api/admin/backup', auth, editeur, async (req, res, next) => {
  const tmp = path.join(os.tmpdir(), `stockocc-backup-${Date.now()}.db`);
  try {
    await db.backup(tmp);
    res.download(tmp, `stockocc-${today()}.db`, () => fs.rm(tmp, { force: true }, () => {}));
  } catch (e) { fs.rm(tmp, { force: true }, () => {}); next(e); }
});

/* =================== erreurs =================== */
app.use('/api', (req, res) => bad(res, 'route inconnue', 404));
app.use((err, req, res, next) => {   // eslint-disable-line no-unused-vars
  if (err.type === 'entity.parse.failed') return bad(res, 'requête illisible (JSON invalide)');
  if (err.type === 'entity.too.large') return bad(res, 'requête trop volumineuse', 413);
  console.error(err);
  res.status(500).json({ error: 'erreur serveur — réessaie' });
});

/* =================== démarrage =================== */
const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, () => console.log(`Stock Occasion — http://localhost:${PORT}`));
}
module.exports = app;
