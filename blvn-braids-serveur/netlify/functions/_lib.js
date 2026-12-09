/* Blvn Braids — serveur (Netlify Functions). Tout l’argent est en centimes, toutes les durées en minutes.
   Rien de secret ne sort d’ici : le client ne reçoit que ce qu’il peut afficher. */
const { Pool } = require('pg');
const crypto = require('crypto');

const ENV = {
  db: process.env.DATABASE_URL,
  stripeKey: process.env.STRIPE_SECRET_KEY,
  stripeWebhook: process.env.STRIPE_WEBHOOK_SECRET,
  resendKey: process.env.RESEND_API_KEY,
  from: process.env.MAIL_FROM || 'Blvn Braids <rendezvous@blvnbraids.com>',
  adminEmail: process.env.ADMIN_EMAIL,
  adminToken: process.env.ADMIN_TOKEN,
  site: (process.env.SITE_URL || 'https://blvnbraids.com').replace(/\/$/, ''),
  dryRun: process.env.DRY_RUN === '1',
};
const TZ = 'Europe/Paris';

let pool;
const db = () => (pool ||= new Pool({ connectionString: ENV.db, max: 3, ssl: /supabase|pooler/.test(ENV.db || '') ? { rejectUnauthorized: false } : undefined }));
const q = (text, params) => db().query(text, params);

const json = (status, body, extra = {}) => ({ statusCode: status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra }, body: JSON.stringify(body) });
const bad = (msg, status = 400) => json(status, { error: msg });
const eur = c => (c / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const dur = m => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + String(m % 60).padStart(2, '0') : ''}` : `${m} min`);
const SIZES = { micro: 'Micro', extra_small: 'Extra Small', small: 'Small', medium: 'Medium', large: 'Large', extra_large: 'Extra Large' };
const LENGTHS = { bob: 'Bob / carré', shoulder: 'Épaules', upper_back: 'Haut du dos', mid_back: 'Milieu du dos', lower_back: 'Bas du dos', waist: 'Taille', hips: 'Hanches', below_hips: 'Sous les hanches', other: 'Autre' };

/* ---------- Paramètres ---------- */
async function settings() {
  const { rows } = await q('SELECT key, value FROM public_settings');
  const s = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const dep = s.deposit || { type: 'percent', rate: 45 };
  return {
    depositRate: dep.type === 'percent' ? (dep.rate ?? 45) / 100 : null,
    depositFixed: dep.type === 'fixed' ? dep.amount_cents : null,
    holdMinutes: +(s.hold_minutes ?? 30),
    margins: { slot_step_min: 30, buffer_min: 30, min_notice_hours: 24, max_days_ahead: 60, ...(s.schedule_margins || {}) },
    adminReminder: { lead_minutes: 60, morning: true, ...(s.admin_reminder || {}) },
    travelFees: s.travel_fees || {},
    contact: s.contact || {},
  };
}

/* ---------- Catalogue (forme attendue par le site) ---------- */
/* Grille d’un modèle : ce que chaque grosseur / longueur ajoute au prix (centimes) et au temps (minutes).
   Ordre de priorité : réglage propre au modèle, puis grille de sa famille, puis anciens suppléments de la prestation (prix seulement). */
const gridKey = (serviceId, grp) => serviceId + '|' + (grp || '');
function gridFor(rows, serviceId, v, sizeSupp, lengthSupp) {
  const out = { size: {}, length: {} }, gk = gridKey(serviceId, v.grp);
  for (const [k, p] of Object.entries(sizeSupp || {})) if (p != null) out.size[k] = { p, d: 0 };
  for (const [k, p] of Object.entries(lengthSupp || {})) if (p != null) out.length[k] = { p, d: 0 };
  for (const sc of ['group', 'variant']) for (const r of rows) if (r.scope === sc && r.scope_id === (sc === 'group' ? gk : v.id) && out[r.kind] && r.price_cents != null) out[r.kind][r.k] = { p: r.price_cents, d: r.extra_min || 0, own: sc === 'variant' || undefined };
  return out;
}
async function catalog() {
  await ensureSite();
  const vph = await q('SELECT variant_id, extract(epoch from updated_at)::bigint AS t FROM site_variant_photos');
  const vhair = await q('SELECT id, variant_id, label, texture, price_cents, unit_label, suggested FROM site_variant_hair ORDER BY sort_order, created_at');   // mèches fournies, prix propres à chaque modèle
  const grid = await q('SELECT scope, scope_id, kind, k, price_cents, extra_min FROM site_grid');
  const ometa = Object.fromEntries((await q('SELECT * FROM site_option_meta')).rows.map(r => [r.option_id, r]));   // suppléments : précision demandée à la cliente, et « elle peut apporter les siens »   // grille de prix et de temps : par famille, avec exceptions par modèle
  const [cats, svcs, vars, rules, hair, groups, opts, media, pol] = await Promise.all([
    q('SELECT * FROM service_categories ORDER BY sort_order'),
    q('SELECT * FROM services ORDER BY sort_order'),
    q('SELECT * FROM service_variants ORDER BY sort_order'),
    q('SELECT * FROM adjustment_rules'),
    q('SELECT * FROM hair_types ORDER BY sort_order'),
    q('SELECT * FROM option_groups ORDER BY sort_order'),
    q('SELECT * FROM service_options ORDER BY sort_order'),
    q("SELECT service_id, storage_path FROM media WHERE is_published = true AND kind='photo' ORDER BY sort_order"),
    q("SELECT kind, body FROM policy_versions WHERE published_at IS NOT NULL ORDER BY version DESC"),
  ]);
  const photoOf = (kind, id) => kind === 'service' ? ((media.rows.find(m => m.service_id === id) || {}).storage_path || null) : null;
  /* Mèches incluses ou non, par prestation : 'no' = non incluses (le plus courant), 'incl' = incluses dans le prix, 'na' = pas de mèches */
  const hmodes = await q("SELECT value FROM public_settings WHERE key='hair_modes'").then(r => ((r.rows || [])[0] || {}).value || {}).catch(() => ({}));
  const services = svcs.rows.map(s => {
    const cat = cats.rows.find(c => c.id === s.category_id) || {};
    const sizeSupp = {}, lengthSupp = {};
    rules.rows.filter(r => r.service_id === s.id).forEach(r => { if (r.kind === 'size') sizeSupp[r.size] = r.supplement_cents; if (r.kind === 'length') lengthSupp[r.length] = r.supplement_cents; });
    return {
      id: s.id, hairMode: ['no', 'incl', 'na'].includes(hmodes[s.id]) ? hmodes[s.id] : '', cat: cat.slug, catLabel: cat.label, name: s.name, tpl: s.menu_template || 'coiffure', visible: s.is_visible, photo: photoOf('service', s.id),
      refSize: s.reference_size, refLength: s.reference_length, sizeSupp, lengthSupp, home: s.home_allowed,
      hair: s.hair_enabled ? { perBundle: s.hair_pricing === 'per_bundle', types: hair.rows.filter(h => h.service_id === s.id).map(h => ({ id: h.id, l: h.label, p: h.price_cents, d: h.extra_duration_min || 0 })) } : null,
      variants: vars.rows.filter(v => v.service_id === s.id).map(v => ({ grid: gridFor(grid.rows, s.id, v, sizeSupp, lengthSupp), id: v.id, g: v.grp, l: v.label, p: v.base_price_cents, d: v.base_duration_min, askSize: v.asks_size, askLen: v.asks_length, refSize: v.reference_size, refLen: v.reference_length, quote: v.base_price_cents == null, from: v.is_from_price, hidden: !v.is_visible, photo: (r => r ? `/api/media?v=${v.id}&t=${r.t}` : null)(vph.rows.find(x => x.variant_id === v.id)),
        hair: (t => t.length ? { types: t } : null)(vhair.rows.filter(h => h.variant_id === v.id).map(h => ({ id: h.id, l: h.label, tx: h.texture || '', p: h.price_cents, unit: h.unit_label || '', sug: h.suggested || null, d: 0 }))) })),
      groups: groups.rows.filter(g => g.service_id === s.id).map(g => ({ id: g.id, l: g.label, kind: g.kind, required: g.required, hidden: !g.is_visible, scope: g.scope || { mode: 'all', ids: [] }, cond: g.cond, price: g.price_cents, unit: g.unit_label || '', min: g.min_value ?? '', max: g.max_value ?? '', ph: g.placeholder || '',
        items: opts.rows.filter(o => o.group_id === g.id).map(o => ({ id: o.id, l: o.label, p: o.price_cents, d: o.extra_duration_min || 0, unit: o.kind === 'per_unit' ? (o.unit_label || '') : '', only: (o.allowed_variant_groups || []).join('|'), hidden: !o.is_visible, photo: photoOf('option', o.id), ask: (ometa[o.id] || {}).ask || '', own: !!(ometa[o.id] || {}).own_ok, fq: o.kind === 'per_unit' ? Math.max(0, +(ometa[o.id] || {}).free_qty || 0) : 0 })) })),
    };
  });
  const categories = cats.rows.map(c => ({ id: c.slug, label: c.label, active: c.is_visible }));
  const policies = Object.fromEntries(pol.rows.map(p => [p.kind, p.body]).reverse());
  return { services, categories, policies };
}

/* ---------- Tarification (mêmes règles que le site, mais ici la source fait foi) ---------- */
const grpApplies = (g, v) => g.scope.mode === 'all' || (g.scope.ids || []).includes(v.id);
const okItem = (x, v) => !x.only || x.only.split('|').includes(v.g);
function visGroups(s, v, sel) {
  const vis = (g, d = 0) => {
    if (g.hidden || !grpApplies(g, v) || d > 8) return false;
    if (g.cond) { const p = s.groups.find(x => x.id === g.cond.gid); if (!p || !vis(p, d + 1)) return false;
      const a = sel[p.id]; if (p.kind === 'multi') { if (!(a && +a[g.cond.v] > 0)) return false; } else if (a !== g.cond.v) return false; }
    return true;
  };
  return s.groups.filter(g => vis(g));
}
/* Mèches proposées pour un modèle : celles réglées sur le modèle lui-même, sinon celles de la prestation */
const hairOf = (s, v) => (s.hairMode === 'incl' || s.hairMode === 'na') ? null : (v && v.hair && v.hair.types.length) ? { ...v.hair, byVariant: true } : (s.hair || null);
function price(s, v, ans, set) {
  const lines = [[`${s.name} · ${v.l}`, v.p]]; let extra = 0; const summary = [];
  const G = v.grid || { size: Object.fromEntries(Object.entries(s.sizeSupp || {}).map(([k, p]) => [k, { p, d: 0 }])), length: Object.fromEntries(Object.entries(s.lengthSupp || {}).map(([k, p]) => [k, { p, d: 0 }])) };
  if (v.askSize && ans.size) { const rf = v.refSize || s.refSize || null, e = G.size[ans.size]; if (ans.size !== rf) { lines.push(['Grosseur · ' + (SIZES[ans.size] || ans.size), rf && e && e.p != null ? e.p : null]); if (rf && e) extra += e.d || 0; } summary.push('Grosseur : ' + (SIZES[ans.size] || ans.size)); }
  if (v.askLen && ans.length) { const rf = v.refLen || s.refLength || null, other = ans.length === 'other', e = G.length[ans.length]; if (ans.length !== rf) { lines.push(['Longueur · ' + (other ? 'autre (' + (ans.lengthOther || 'à préciser') + ')' : LENGTHS[ans.length]), (other || !rf || !e || e.p == null) ? null : e.p]); if (!other && rf && e) extra += e.d || 0; } summary.push('Longueur : ' + (other ? ans.lengthOther : LENGTHS[ans.length])); }
  let hairTypeId = null, bundles = null; const H = hairOf(s, v);
  if (H) {
    if (ans.own) summary.push('Mèches : apportées par la cliente');
    else if (ans.hairType) { const t = H.types.find(x => x.id === ans.hairType); if (t) { const unit = t.unit || (H.perBundle ? 'bundle' : ''); if (!H.byVariant) hairTypeId = t.id;
      const nm = t.l.toLowerCase() + (t.tx ? ' · ' + t.tx : '');   // matière + texture (ex. : naturelles · deep wave)
      if (unit) { bundles = Math.min(40, Math.max(1, Math.round(+ans.bundles || 0))); lines.push([`Mèches ${nm} (${bundles} ${unit}${bundles > 1 ? 's' : ''})`, t.p == null ? null : t.p * bundles]); } else lines.push([`Mèches ${nm}`, t.p]);
      extra += t.d || 0; summary.push('Mèches fournies : ' + t.l + (t.tx ? ' · ' + t.tx : '') + (unit ? ` (${bundles} ${unit}${bundles > 1 ? 's' : ''})` : ''));
      const col = String(ans.hairColor || '').replace(/\s+/g, ' ').trim().slice(0, 120); if (col) summary.push('Couleur des mèches : ' + col); } }
  }
  const sel = ans.sel || {}; const missing = [];
  if (s.hairMode === 'incl') { const col = String(ans.hairColor || '').replace(/\s+/g, ' ').trim().slice(0, 120); summary.push('Mèches : incluses dans le prix' + (col ? ' · couleur : ' + col : '')); if (!col) missing.push('couleur des mèches'); }
  else if (!H && s.hairMode === 'no') summary.push('Mèches : non incluses, la cliente les apporte');
  /* Supplément choisi : offert (0 €), apporté par la cliente (0 €), et précision demandée (couleur, type…) */
  const det = ans.det || {}, ownA = ans.ownAcc || {}, notes = [];
  const acc = (x, label, amount) => { const mine = !!(x.own && ownA[x.id]), d = String(det[x.id] || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    lines.push([label + (mine ? ' (vous les apportez)' : amount === 0 ? ' (offert)' : ''), mine ? 0 : amount]);
    if (mine) notes.push(`${x.l} : apporté par la cliente${d ? ' · ' + d : ''}`);
    else if (d) notes.push(`${x.l} · précision : ${d}`);
    else if (x.ask) missing.push('précision pour « ' + x.l + ' »'); };
  for (const g of visGroups(s, v, sel)) {
    const a = sel[g.id]; const items = g.items.filter(x => !x.hidden && okItem(x, v));
    if (g.kind === 'single') { const x = items.find(i => i.id === a); if (x) { if (x.ask || x.own) acc(x, `${g.l} · ${x.l}`, x.p); else lines.push([`${g.l} · ${x.l}`, x.p]); extra += x.d || 0; summary.push(`${g.l} : ${x.l}`); } else if (g.required && items.length) missing.push(g.l); }
    else if (g.kind === 'multi') { const m = a || {}; const chosen = items.filter(x => +m[x.id] > 0); chosen.forEach(x => { const n = +m[x.id], fr = Math.min(n, x.fq || 0), paid = n - fr;   // les premiers peuvent être offerts (ex. : 2 paquets offerts, les suivants payants)
      acc(x, x.unit ? `${x.l} (${n} ${x.unit}${n > 1 && !/s$/.test(x.unit) ? 's' : ''}${fr && paid ? `, dont ${fr} offert${fr > 1 ? 's' : ''}` : ''})` : x.l, paid === 0 ? 0 : x.p == null ? null : x.p * paid); extra += (x.d || 0) * n; }); if (chosen.length) summary.push(`${g.l} : ${chosen.map(x => x.l).join(', ')}`); else if (g.required && items.length) missing.push(g.l); }
    else if (g.kind === 'yesno') { if (a === 'yes' || a === 'no') { if (a === 'yes' && g.price != null) lines.push([`${g.l} · Oui`, g.price]); summary.push(`${g.l} : ${a === 'yes' ? 'Oui' : 'Non'}`); } else if (g.required) missing.push(g.l); }
    else if (g.kind === 'number') { const n = Math.round(+a); const ok = a !== '' && a != null && Number.isFinite(n) && n >= (+g.min || 0) && (g.max === '' || g.max == null || n <= +g.max); if (ok) { if (g.price != null && n > 0) lines.push([`${g.l} (${n}${g.unit ? ' ' + g.unit : ''})`, g.price * n]); summary.push(`${g.l} : ${n}${g.unit ? ' ' + g.unit : ''}`); } else if (g.required || (a !== '' && a != null)) missing.push(g.l); }
    else if (g.kind === 'text') { if ((a || '').trim()) summary.push(`${g.l} : ${String(a).trim().slice(0, 400)}`); else if (g.required) missing.push(g.l); }
    else if (g.kind === 'photo') { if (a) summary.push(`${g.l} : photo jointe`); else if (g.required) missing.push(g.l); }
    summary.push(...notes.splice(0));
  }
  let travel = null;
  if (ans.home) { const d = String(ans.postcode || '').slice(0, 2); travel = set.travelFees[d] ?? null; lines.push(['Frais de déplacement', travel]); }
  const total = lines.filter(l => l[1] != null).reduce((t, l) => t + l[1], 0);
  const pending = lines.some(l => l[1] == null) || v.p == null;
  const duration = v.d == null ? null : v.d + extra;
  const deposit = set.depositFixed != null ? Math.min(total, set.depositFixed) : Math.round(total * set.depositRate);
  return { lines, total, deposit, pending, duration, summary, missing, hairTypeId, bundles, travel };
}

/* ---------- Dates (Europe/Paris) ---------- */
const parisParts = d => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(d).map(x => [x.type, x.value])); return p; };
const parisOffsetMin = d => { const p = parisParts(d); const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute); return Math.round((asUTC - d.getTime()) / 60000); };
/* "2026-11-20" + "14:00" → Date (instant) en heure de Paris */
function parisDate(ymd, hm) {
  const [y, m, d] = ymd.split('-').map(Number), [H, M] = hm.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, H, M); let t = wall - 3600000;
  for (let i = 0; i < 2; i++) t = wall - parisOffsetMin(new Date(t)) * 60000;
  return new Date(t);
}
const fmtWhen = d => new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(d);

/* Créneaux d’un jour pour une durée donnée */
async function availability(ymd, durationMin, set) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return { slots: [], closed: true };
  await q("UPDATE bookings SET status='expired' WHERE status='held' AND hold_expires_at < now()");
  const m = set.margins, dayStart = parisDate(ymd, '00:00'), dayEnd = new Date(dayStart.getTime() + 86400000);
  const wd = ((dayStart.getUTCDay() + 6) % 7) + 1;   // 1 = lundi … 7 = dimanche (en heure de Paris : le jour commence à minuit Paris)
  const weekday = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short' }).format(new Date(dayStart.getTime() + 43200000));
  const WD = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[weekday] || wd;
  const [hours, busy, off] = await Promise.all([
    q('SELECT starts_at, ends_at FROM working_hours WHERE weekday=$1 ORDER BY starts_at', [WD]),
    q("SELECT starts_at, ends_at FROM bookings WHERE status IN ('held','confirmed') AND ends_at > $1 AND starts_at < $2", [dayStart, dayEnd]),
    q('SELECT lower(during) AS a, upper(during) AS b FROM time_off WHERE during && tstzrange($1,$2)', [dayStart, dayEnd]),
  ]);
  if (!hours.rows.length) return { slots: [], closed: true };
  const now = Date.now(), minStart = now + m.min_notice_hours * 3600000, maxStart = now + m.max_days_ahead * 86400000;
  const need = (durationMin || 180) + m.buffer_min;
  const slots = [];
  for (const h of hours.rows) {
    const open = parisDate(ymd, h.starts_at.slice(0, 5)), close = parisDate(ymd, h.ends_at.slice(0, 5));
    for (let t = open.getTime(); t + (durationMin || 180) * 60000 <= close.getTime(); t += m.slot_step_min * 60000) {
      const end = t + need * 60000;
      const label = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(t));
      let ok = t >= minStart && t <= maxStart;
      if (ok) ok = !busy.rows.some(b => new Date(b.starts_at).getTime() < end && new Date(b.ends_at).getTime() > t);
      /* plage bloquée par la gérante (journée entière, matinée ou d’une heure à une autre) : la prestation ne doit pas la toucher */
      if (ok) ok = !off.rows.some(o => new Date(o.a).getTime() < t + (durationMin || 180) * 60000 && new Date(o.b).getTime() > t);
      if (t >= minStart) slots.push({ time: label, available: ok });
    }
  }
  return { slots, closed: false, approxDuration: durationMin == null };
}

/* Calendrier du mois pour la gérante : état de chaque jour (libre, complet, bloqué, fermé, passé) */
async function monthCalendar(ym, set, durationMin = null, detail = false) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) throw new Error('Mois invalide');
  const [Y, M] = ym.split('-').map(Number), n = new Date(Date.UTC(Y, M, 0)).getUTCDate(), pad = x => String(x).padStart(2, '0');
  const first = parisDate(`${ym}-01`, '00:00'), last = new Date(parisDate(`${ym}-${pad(n)}`, '23:59').getTime() + 60000);
  await q("UPDATE bookings SET status='expired' WHERE status='held' AND hold_expires_at < now()");
  if (!durationMin) {   // sans modèle précis, on se base sur la prestation la plus courte : un jour est « libre » s’il reste au moins une place
    const m0 = (await q('SELECT MIN(base_duration_min) AS d FROM service_variants WHERE is_visible AND base_duration_min IS NOT NULL').catch(() => ({ rows: [{}] }))).rows[0];
    durationMin = Math.max(30, Math.min(180, (m0 && m0.d) || 60));
  }
  const [hours, busy, off] = await Promise.all([
    q('SELECT weekday, starts_at, ends_at FROM working_hours ORDER BY starts_at'),
    q("SELECT id, starts_at, ends_at, status, client_name, hold_expires_at, snapshot->>'label' AS label, (snapshot->>'manual') = 'true' AS manual, (snapshot->>'collab') = 'true' AS collab FROM bookings WHERE status IN ('held','confirmed') AND ends_at > $1 AND starts_at < $2 ORDER BY starts_at", [first, last]),
    q('SELECT id, lower(during) AS a, upper(during) AS b, reason FROM time_off WHERE during && tstzrange($1,$2) ORDER BY lower(during)', [first, last]),
  ]);
  const m = set.margins, now = Date.now(), minStart = now + m.min_notice_hours * 3600000, need = durationMin + m.buffer_min;
  const WDS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }, T = x => new Date(x).getTime(), days = [];
  const hm = x => new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(x));
  for (let d = 1; d <= n; d++) {
    const ymd = `${ym}-${pad(d)}`, ds = parisDate(ymd, '00:00').getTime(), de = parisDate(ymd, '23:59').getTime() + 60000;
    const WD = WDS[new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short' }).format(new Date(ds + 43200000))];
    const hs = hours.rows.filter(h => h.weekday === WD);
    const todays = busy.rows.filter(b => T(b.starts_at) < de && T(b.ends_at) > ds);
    const booked = todays.filter(b => b.status === 'confirmed').length, held = todays.filter(b => b.status === 'held').length;
    let status, free = 0, freeLate = 0, outside = 0;
    const offs = off.rows.filter(o => T(o.a) < de && T(o.b) > ds);   // plages bloquées par la gérante ce jour-là
    if (de <= now) status = 'past';
    else if (!hs.length) status = 'closed';
    else {
      for (const h of hs) { const open = parisDate(ymd, h.starts_at.slice(0, 5)).getTime(), close = parisDate(ymd, h.ends_at.slice(0, 5)).getTime();
        for (let t = open; t + durationMin * 60000 <= close; t += m.slot_step_min * 60000) {
          if (offs.some(o => T(o.a) < t + durationMin * 60000 && T(o.b) > t)) continue;   // dans une plage bloquée
          outside++;
          if (busy.rows.some(b => T(b.starts_at) < t + need * 60000 && T(b.ends_at) > t) || t < now) continue; if (t >= minStart) free++; else freeLate++; } }
      status = offs.length && !outside ? 'blocked' : free ? 'free' : freeLate ? 'late' : 'full';   // late = il reste de la place, mais le délai minimum de réservation est dépassé
    }
    const day = { date: ymd, weekday: WD, status, free, booked, held, partial: status !== 'blocked' && offs.length > 0 };
    if (detail) day.off = offs.map(o => { const a = Math.max(T(o.a), ds), z = Math.min(T(o.b), de), all = T(o.a) <= ds + 60000 && T(o.b) >= de - 120000; return { id: o.id, all, from: hm(a), to: z >= de - 120000 ? '24:00' : hm(z), reason: o.reason || '' }; });
    if (detail) day.items = todays.map(b => ({ id: b.id, status: b.status, time: hm(b.starts_at), end: hm(b.ends_at), name: b.client_name || '', label: b.label || '', manual: !!b.manual, collab: !!b.collab, until: b.status === 'held' && b.hold_expires_at ? hm(b.hold_expires_at) : null }));
    days.push(day);
  }
  return { month: ym, days, notice: m.min_notice_hours, base: durationMin };
}

/* ---------- Codes promo à usage unique : fidélité et parrainage ---------- */
const PROMO_MIN = 3500;          // le prix du modèle (hors suppléments) doit dépasser 35 €
const PROMO_AMOUNT = 500;        // 5 €
const LOYALTY_EVERY = 4;         // 4 rendez-vous terminés = un code pour le 5e
const PROMO_RULE = 'Valable une seule fois, sur une prestation de plus de 35 € (prix du modèle, hors suppléments), non cumulable.';
const genCode = prefix => prefix + '-' + Array.from(crypto.randomBytes(7)).map(x => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[x % 32]).join('');
const normCode = c => String(c || '').trim().toUpperCase().replace(/\s+/g, '');
const digits = s => String(s || '').replace(/\D/g, '').slice(-9);
async function basePriceOf(variantId) { const r = await q('SELECT base_price_cents FROM service_variants WHERE id=$1', [variantId]); return r.rows[0] ? r.rows[0].base_price_cents : null; }
/* Vérifie un code pour une cliente et un modèle : { ok, amount, kind, ownerName } ou { ok:false, error } */
async function checkPromo({ code, email, phone, basePrice }) {
  await ensureSite();
  const c = normCode(code); if (!c) return { ok: false, error: 'Indiquez un code.' };
  const r = (await q('SELECT * FROM promo_codes WHERE code=$1', [c])).rows[0];
  if (!r) return { ok: false, error: 'Ce code n’existe pas.' };
  if (r.used_at) return { ok: false, error: 'Ce code a déjà été utilisé.' };
  if (new Date(r.expires_at).getTime() < Date.now()) return { ok: false, error: 'Ce code a expiré.' };
  if (!(basePrice > PROMO_MIN)) return { ok: false, error: 'Ce code est valable uniquement sur une prestation de plus de 35 € (prix du modèle, hors suppléments).' };
  const em = String(email || '').trim().toLowerCase();
  if (r.kind === 'referral_gift') {
    if (em && em === r.owner_email.toLowerCase()) return { ok: false, error: 'Ce code est à offrir à une amie : vous ne pouvez pas l’utiliser vous-même.' };
    const ph = digits(phone);
    const prev = await q("SELECT 1 FROM bookings WHERE status IN ('confirmed','completed') AND (lower(contact_email)=$1 OR ($2 <> '' AND right(regexp_replace(contact_phone,'\D','','g'),9)=$2)) LIMIT 1", [em, ph]);
    if (prev.rows[0]) return { ok: false, error: 'Ce code est réservé à une première visite.' };
  } else if (!em || em !== r.owner_email.toLowerCase()) return { ok: false, error: 'Ce code est personnel : utilisez l’adresse e-mail à laquelle vous l’avez reçu.' };
  return { ok: true, code: c, amount: r.amount_cents, kind: r.kind, ownerName: r.owner_name || '' };
}
const promoLabel = (pr) => pr.kind === 'referral_gift' ? `Code parrainage ${pr.code}` : pr.kind === 'loyalty' ? `Code fidélité ${pr.code}` : `Code merci ${pr.code}`;
/* Un rendez-vous payé « consomme » son code */
async function promoUsed(b) { const pr = (b.snapshot || {}).promo; if (!pr || !pr.code) return; await ensureSite(); await q('UPDATE promo_codes SET used_at=now(), used_booking_id=$2 WHERE code=$1 AND used_at IS NULL', [pr.code, b.id]).catch(() => {}); }
async function sendCode(to, name, code, title, intro, kind) {
  await sendMail({ to, subject: title,
    html: layout(title, `<p>Bonjour ${esc(name || '')},</p><p>${intro}</p><p style="margin:20px 0;text-align:center"><span style="display:inline-block;border:2px dashed #1A1A1A;border-radius:14px;padding:14px 26px;font-size:26px;letter-spacing:.12em;font-weight:bold">${esc(code)}</span></p><p>${kind === 'referral_gift' ? 'Votre amie le saisit dans « Code promo », à l’étape « Vos coordonnées », lors de sa première réservation sur <a href="' + ENV.site + '" style="color:#1A1A1A">blvnbraids.com</a>.' : 'Saisissez-le dans « Code promo », à l’étape « Vos coordonnées », lors de votre prochaine réservation sur <a href="' + ENV.site + '" style="color:#1A1A1A">blvnbraids.com</a>, avec cette adresse e-mail.'}</p><p style="font-size:13px;color:#555">${PROMO_RULE} Valable 6 mois.</p><p>Blvn Braids</p>`),
    text: `${intro} Code : ${code}. ${PROMO_RULE} Valable 6 mois.` });
}
/* Quand un rendez-vous est marqué terminé : e-mail de remerciement, envoyé à chaque fois (les codes promo partent à part, dans leur propre e-mail) */
async function mailThanks(b, codes = []) {
  if (!b.contact_email) return false;
  const sn = b.snapshot || {}, label = sn.label || 'votre prestation', mine = codes.filter(c => c.kind === 'loyalty' || c.kind === 'referral_gift');
  const bonus = mine.length ? `<p style="margin:18px 0;padding:14px 16px;border:1.5px dashed #1A1A1A;border-radius:14px"><b>Une petite attention vous attend.</b> Vous recevez à l’instant un autre e-mail avec ${mine.length > 1 ? 'vos codes de réduction' : mine[0].kind === 'loyalty' ? 'votre code fidélité' : 'un code à offrir à une amie'}.</p>` : '';
  return !!(await sendMail({ to: b.contact_email, subject: 'Merci pour votre confiance · Blvn Braids',
    html: layout('Merci pour votre confiance', `<p>Bonjour ${esc(b.client_name || '')},</p><p>Votre prestation est terminée. Merci d’avoir choisi Blvn Braids et de nous avoir fait confiance : ce fut un plaisir de vous coiffer.</p>${rowsHtml([['Prestation', label], ['Date', fmtWhen(new Date(b.starts_at))]])}${bonus}
<p style="margin-top:18px"><b>Votre coiffure vous plaît ?</b></p><p style="margin:6px 0 0">Laissez un avis sur le site, dans l’onglet « Galerie » : cela aide beaucoup, et les prochaines clientes le liront.</p><p style="margin:16px 0"><a href="${ENV.site}" style="display:inline-block;background:#1A1A1A;color:#FAFAFA;text-decoration:none;padding:13px 24px;border-radius:999px;font-weight:bold">Laisser un avis</a></p>
<p>Vous pouvez aussi partager votre coiffure sur Instagram en identifiant <b>@blvn_braids</b>.</p><p>À très bientôt,<br>Blvn Braids</p>`),
    text: `Bonjour ${b.client_name || ''}, votre prestation (${label}) est terminée. Merci d’avoir choisi Blvn Braids et de nous avoir fait confiance. Vous pouvez laisser un avis sur ${ENV.site} (onglet Galerie) ou nous identifier sur Instagram : @blvn_braids. À très bientôt !` }));
}
/* Quand un rendez-vous est marqué terminé : codes fidélité, parrainage et merci */
async function issueCodesOnComplete(b) {
  await ensureSite(); const out = [];
  const base = await basePriceOf(b.variant_id); const em = String(b.contact_email || '').trim().toLowerCase();
  if (!em) return out;
  if (base > PROMO_MIN) {
    // fidélité : tous les 4 rendez-vous terminés éligibles
    const n = (await q(`SELECT count(*)::int AS n FROM bookings bk JOIN service_variants v ON v.id = bk.variant_id WHERE bk.status='completed' AND lower(bk.contact_email)=$1 AND v.base_price_cents > $2`, [em, PROMO_MIN])).rows[0].n;
    const given = (await q("SELECT count(*)::int AS n FROM promo_codes WHERE kind='loyalty' AND lower(owner_email)=$1", [em])).rows[0].n;
    if (Math.floor(n / LOYALTY_EVERY) > given) {
      const code = genCode('FIDELE'); await q("INSERT INTO promo_codes (code, kind, owner_email, owner_name, amount_cents, source_booking_id) VALUES ($1,'loyalty',$2,$3,$4,$5)", [code, em, b.client_name, PROMO_AMOUNT, b.id]);
      await sendCode(b.contact_email, b.client_name, code, 'Merci pour votre fidélité : 5 € offerts', `Vous en êtes à ${n} rendez-vous chez Blvn Braids, merci ! Voici <b>5 € de réduction</b> sur votre prochain rendez-vous :`, 'loyalty').catch(e => console.error(e));
      out.push({ kind: 'loyalty', code });
    }
    // code à offrir : un seul actif à la fois
    const active = (await q("SELECT 1 FROM promo_codes WHERE kind='referral_gift' AND lower(owner_email)=$1 AND used_at IS NULL AND expires_at > now()", [em])).rows[0];
    if (!active) {
      const code = genCode('AMIE'); await q("INSERT INTO promo_codes (code, kind, owner_email, owner_name, amount_cents, source_booking_id) VALUES ($1,'referral_gift',$2,$3,$4,$5)", [code, em, b.client_name, PROMO_AMOUNT, b.id]);
      await sendCode(b.contact_email, b.client_name, code, 'Un code à offrir à une amie', `Merci pour votre visite ! Faites découvrir Blvn Braids : ce code offre <b>5 € de réduction</b> à une amie pour sa première visite. Quand elle sera venue, vous recevrez vous aussi <b>5 €</b> sur votre prochain rendez-vous.`, 'referral_gift').catch(e => console.error(e));
      out.push({ kind: 'referral_gift', code });
    }
  }
  // merci à la marraine
  const pr = (b.snapshot || {}).promo;
  if (pr && pr.kind === 'referral_gift') {
    const g = (await q('SELECT owner_email, owner_name FROM promo_codes WHERE code=$1', [pr.code])).rows[0];
    const done = (await q("SELECT 1 FROM promo_codes WHERE kind='referral_thanks' AND source_booking_id=$1", [b.id])).rows[0];
    if (g && !done) {
      const code = genCode('MERCI'); await q("INSERT INTO promo_codes (code, kind, owner_email, owner_name, amount_cents, source_booking_id) VALUES ($1,'referral_thanks',$2,$3,$4,$5)", [code, g.owner_email, g.owner_name, PROMO_AMOUNT, b.id]);
      await sendCode(g.owner_email, g.owner_name, code, 'Merci pour votre recommandation : 5 € offerts', `${esc(b.client_name || 'Votre amie')} est venue grâce à vous, merci ! Voici <b>5 € de réduction</b> sur votre prochain rendez-vous :`, 'referral_thanks').catch(e => console.error(e));
      out.push({ kind: 'referral_thanks', code });
    }
  }
  return out;
}


/* ---------- Notifications de l’appli Blvn Gestion (Web Push) ---------- */
let pushKeys;
async function vapid() {
  if (pushKeys) return pushKeys; await ensureSite();
  let r = (await q('SELECT public_key, private_key FROM push_keys WHERE id=1')).rows[0];
  if (!r) { const k = require('web-push').generateVAPIDKeys(); await q('INSERT INTO push_keys (id, public_key, private_key) VALUES (1,$1,$2) ON CONFLICT (id) DO NOTHING', [k.publicKey, k.privateKey]); r = (await q('SELECT public_key, private_key FROM push_keys WHERE id=1')).rows[0]; }
  return (pushKeys = { pub: r.public_key, priv: r.private_key });
}
/* Envoie une notification à tous les téléphones de la gérante ; ne fait jamais échouer l’action en cours */
async function notify(title, body, url = '/gestion') {
  try {
    const wp = require('web-push'), k = await vapid();
    wp.setVapidDetails('mailto:' + (ENV.adminEmail || 'rendezvous@blvnbraids.com'), k.pub, k.priv);
    const subs = (await q('SELECT endpoint, sub FROM push_subs')).rows;
    await Promise.all(subs.map(s => wp.sendNotification(s.sub, JSON.stringify({ title, body, url }), { TTL: 86400, urgency: 'high' })
      .catch(e => { if (e.statusCode === 404 || e.statusCode === 410) return q('DELETE FROM push_subs WHERE endpoint=$1', [s.endpoint]); console.error('push', e.statusCode, e.body); })));
  } catch (e) { console.error('notify', e); }
}


/* ---------- Paiements : un seul chemin de confirmation, et un filet de sécurité ---------- */
/* Confirme une réservation payée. Appelé par le webhook Stripe, par la page de retour et par la vérification automatique. */
async function confirmBooking(id, sess) {
  let r;
  try { r = await q("UPDATE bookings SET status='confirmed', confirmed_at=now(), hold_expires_at=NULL WHERE id=$1 AND status IN ('held','expired') RETURNING *", [id]); }
  catch (e) { if (/bookings_no_overlap/.test(e.message)) return paidButTaken(id, sess); throw e; }
  const b = r.rows[0] || (await q('SELECT * FROM bookings WHERE id=$1', [id])).rows[0];
  if (!b) return null;
  await q("INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, status, verified_at) VALUES ($1,'card',$2,$3,'succeeded',now()) ON CONFLICT (provider, provider_ref) DO NOTHING", [b.id, String((sess && (sess.payment_intent || sess.id)) || b.checkout_ref), (sess && sess.amount_total) || b.deposit_cents]).catch(e => console.error('payments', e));
  for (const lead of [1440, 120]) await q("INSERT INTO reminders (booking_id, channel, lead_minutes, send_at) VALUES ($1,'email',$2, $3::timestamptz - make_interval(mins => $2::int)) ON CONFLICT DO NOTHING", [b.id, lead, b.starts_at]).catch(e => console.error('reminders', e));
  if (r.rows[0]) {   // première confirmation : on prévient tout le monde, sans jamais bloquer la confirmation elle-même
    await mailBookingConfirmed(b).catch(e => console.error('mail confirm', e));
    await promoUsed(b).catch(() => {});
    await notify('Acompte payé · rendez-vous confirmé', `${b.client_name || 'Une cliente'} · ${(b.snapshot || {}).label || ''} · ${fmtWhen(new Date(b.starts_at))} · acompte ${eur(b.deposit_cents)}`, '/gestion?tab=plan');
    if (/^q:/.test(b.idempotency_key || '')) await q("UPDATE requests SET status='quote_accepted', updated_at=now() WHERE id=$1", [b.idempotency_key.slice(2)]).catch(() => {});
  }
  return b;
}
/* Cas rare : le paiement arrive alors que le créneau a été repris entre-temps → remboursement automatique et explications */
async function paidButTaken(id, sess) {
  const b = (await q('SELECT * FROM bookings WHERE id=$1', [id])).rows[0]; if (!b) return null;
  if ((b.snapshot || {}).cancel) return b;
  let refunded = false;
  try { const pi = (sess && sess.payment_intent) || (await stripe('/checkout/sessions/' + b.checkout_ref, null, 'GET')).payment_intent; if (pi) { await stripe('/refunds', { payment_intent: pi, reason: 'requested_by_customer', metadata: { booking_id: b.id } }); refunded = true; } } catch (e) { console.error('refund taken', e); }
  await q("UPDATE bookings SET status='cancelled', cancelled_at=now(), snapshot = COALESCE(snapshot,'{}'::jsonb) || jsonb_build_object('reconciled', true, 'cancel', jsonb_build_object('refunded', $2::boolean, 'amount', $3::int, 'at', now(), 'by', 'system', 'reason', 'slot_taken')) WHERE id=$1", [b.id, refunded, b.deposit_cents]);
  const when = fmtWhen(new Date(b.starts_at)), dep = eur(b.deposit_cents);
  await sendMail({ to: b.contact_email, subject: 'Votre réservation n’a pas pu être enregistrée',
    html: layout('Créneau déjà repris', `<p>Bonjour ${esc(b.client_name || '')},</p><p>Votre paiement est arrivé trop tard : le créneau du <b>${esc(when)}</b> venait d’être réservé par quelqu’un d’autre.</p><p>${refunded ? `<b>Votre acompte de ${dep} vous est remboursé intégralement</b> (visible sous 5 à 10 jours ouvrés).` : `Nous vous remboursons votre acompte de ${dep} très rapidement.`}</p><p>Vous pouvez choisir un autre créneau sur <a href="${ENV.site}" style="color:#1A1A1A">blvnbraids.com</a>, ou nous écrire sur Instagram @blvn_braids.</p><p>Toutes nos excuses pour ce contretemps.<br>Blvn Braids</p>`),
    text: `Le créneau du ${when} venait d’être pris. ${refunded ? 'Votre acompte de ' + dep + ' est remboursé.' : ''}` }).catch(e => console.error(e));
  await notify(refunded ? 'Paiement remboursé : créneau déjà pris' : 'À REMBOURSER : créneau déjà pris', `${b.client_name || ''} · ${when} · ${dep} · ${b.contact_phone || ''}`, '/gestion?tab=plan');
  if (ENV.adminEmail) await sendMail({ to: ENV.adminEmail, subject: refunded ? 'Paiement remboursé automatiquement (créneau déjà pris)' : 'À rembourser : paiement reçu sur un créneau déjà pris',
    html: layout('Paiement sur un créneau déjà pris', rowsHtml([['Cliente', b.client_name || ''], ['Créneau', when], ['Acompte', dep + (refunded ? ' · remboursé automatiquement' : ' · À REMBOURSER dans Stripe')], ['E-mail', b.contact_email], ['Téléphone', b.contact_phone || '']])), text: `${b.client_name} · ${when} · ${dep}` }).catch(e => console.error(e));
  return (await q('SELECT * FROM bookings WHERE id=$1', [id])).rows[0];
}
/* Paiement commencé mais jamais terminé : on libère le créneau et on prévient la cliente ET la gérante (une seule fois) */
async function abandonBooking(id) {
  const r = await q(`UPDATE bookings SET status = 'expired', snapshot = COALESCE(snapshot,'{}'::jsonb) || '{"reconciled":true,"abandoned":true}'::jsonb
    WHERE id=$1 AND status IN ('held','expired') AND COALESCE(snapshot->>'abandoned','') = '' RETURNING *`, [id]);
  const b = r.rows[0]; if (!b) return null;
  const when = fmtWhen(new Date(b.starts_at)), label = (b.snapshot || {}).label || 'votre prestation';
  await sendMail({ to: b.contact_email, subject: 'Votre réservation n’a pas été finalisée',
    html: layout('Paiement non abouti', `<p>Bonjour ${esc(b.client_name || '')},</p><p>Votre réservation pour <b>${esc(label)}</b>, le <b>${esc(when)}</b>, n’a pas été finalisée : le paiement de l’acompte n’est pas allé jusqu’au bout.</p><p><b>Aucun montant n’a été débité</b> et le créneau a été libéré.</p><p>Pour réserver, recommencez sur <a href="${ENV.site}" style="color:#1A1A1A">blvnbraids.com</a>. Si un message d’erreur s’est affiché ou si vous avez un doute, répondez à cet e-mail ou écrivez-nous sur Instagram @blvn_braids : on vous aide.</p><p>Blvn Braids</p>`),
    text: `Votre réservation du ${when} n’a pas été finalisée : aucun montant débité, créneau libéré. Recommencez sur ${ENV.site}.` }).catch(e => console.error(e));
  await notify('Paiement non abouti', `${b.client_name || 'Une cliente'} · ${label} · ${when} · ${b.contact_phone || ''}`, '/gestion?tab=plan');
  if (ENV.adminEmail) await sendMail({ to: ENV.adminEmail, subject: `Paiement non abouti · ${b.client_name || ''} · ${when}`,
    html: layout('Une réservation n’a pas abouti', rowsHtml([['Cliente', b.client_name || ''], ['Prestation', label], ['Créneau souhaité', when], ['Acompte prévu', eur(b.deposit_cents)], ['E-mail', b.contact_email], ['Téléphone', b.contact_phone || '']]) + '<p>La cliente a commencé à payer puis n’a pas terminé. Aucun montant n’a été débité, le créneau est de nouveau libre. Elle a reçu un e-mail d’explication : vous pouvez la recontacter.</p>'),
    text: `${b.client_name} · ${label} · ${when} : paiement non abouti.` }).catch(e => console.error(e));
  return b;
}
/* Filet de sécurité : on interroge Stripe pour chaque paiement en attente. Un paiement réussi est toujours confirmé, même si Stripe n’a pas pu nous prévenir. */
async function reconcile() {
  const out = { confirmed: 0, abandoned: 0 };
  let rows; try { rows = (await q("SELECT * FROM bookings WHERE checkout_ref IS NOT NULL AND status IN ('held','expired') AND created_at > now() - interval '48 hours' AND COALESCE(snapshot->>'reconciled','') = '' ORDER BY created_at DESC LIMIT 12")).rows; } catch (e) { console.error('reconcile', e); return out; }
  for (const b of rows) {
    try {
      const sess = await stripe('/checkout/sessions/' + b.checkout_ref, null, 'GET');
      if (sess.payment_status === 'paid') { const r = await confirmBooking(b.id, sess); if (r && r.status === 'confirmed') out.confirmed++; }
      else if (sess.status === 'expired' || b.status === 'expired' || (b.hold_expires_at && new Date(b.hold_expires_at).getTime() < Date.now() - 120000)) { if (await abandonBooking(b.id)) out.abandoned++; }
    } catch (e) { console.error('reconcile one', b.id, e.message); }
  }
  return out;
}
/* La même cliente a-t-elle déjà quelque chose sur ce créneau ? */
async function sameClientAt(start, end, email, phone) {
  const r = await q("SELECT * FROM bookings WHERE status IN ('held','confirmed') AND starts_at < $2 AND ends_at > $1 AND (lower(contact_email) = lower($3) OR ($4 <> '' AND right(regexp_replace(contact_phone,'\\D','','g'),9) = $4)) ORDER BY (status='confirmed') DESC, created_at DESC LIMIT 1", [start, end, String(email || '').trim(), digits(phone)]);
  return r.rows[0] || null;
}


/* ---------- Agenda et rappels de la gérante ---------- */
const icalToken = () => crypto.createHmac('sha256', process.env.QUOTE_SECRET || ENV.adminToken || 'blvn').update('ical-feed').digest('hex').slice(0, 40);
const icalUrl = () => `${ENV.site}/api/calendar?k=${icalToken()}`;
/* Rappels sur le téléphone de la gérante : avant chaque rendez-vous, et récap du matin */
async function adminReminders(set) {
  const out = { before: 0, morning: false }, cfg = set.adminReminder || {}, lead = Math.round(+cfg.lead_minutes || 0);
  if (lead > 0) {
    const due = await q(`UPDATE bookings SET snapshot = COALESCE(snapshot,'{}'::jsonb) || '{"adminReminded":true}'::jsonb
      WHERE status='confirmed' AND starts_at > now() AND starts_at <= now() + make_interval(mins => $1::int) AND COALESCE(snapshot->>'adminReminded','') = '' RETURNING *`, [lead]);
    for (const b of due.rows) {
      const mins = Math.max(1, Math.round((new Date(b.starts_at).getTime() - Date.now()) / 60000)), hm = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(b.starts_at));
      await notify(`⏰ Rendez-vous dans ${mins >= 60 ? dur(Math.round(mins / 5) * 5) : mins + ' min'}`, `${b.client_name || 'Cliente'} · ${(b.snapshot || {}).label || ''} · ${hm} · ${b.at_home ? 'à domicile' : 'chez vous'} · reste ${eur(b.balance_cents)}`, '/gestion?tab=plan');
      out.before++;
    }
  }
  if (cfg.morning !== false) {   // un seul récap par jour, entre 8 h et 9 h (heure de Paris)
    const now = new Date(), hour = +new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(now), ymd = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(now);
    if (hour === 8) {
      const first = await q(`INSERT INTO public_settings (key, value) VALUES ('admin_morning_last', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE public_settings.value IS DISTINCT FROM EXCLUDED.value RETURNING key`, [JSON.stringify(ymd)]);
      if (first.rows[0]) {
        const day = await q("SELECT starts_at, client_name, snapshot->>'label' AS label FROM bookings WHERE status='confirmed' AND starts_at >= $1 AND starts_at < $2 ORDER BY starts_at", [parisDate(ymd, '00:00'), new Date(parisDate(ymd, '23:59').getTime() + 60000)]);
        const hm = x => new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(x));
        if (day.rows.length) { await notify(`Aujourd’hui : ${day.rows.length} rendez-vous`, day.rows.map(r => `${hm(r.starts_at)} ${r.client_name || ''}`).join(' · ').slice(0, 180), '/gestion?tab=plan'); out.morning = true; }
      }
    }
  }
  return out;
}
/* Agenda au format iCalendar : s’abonne une fois dans l’appli Calendrier, se met à jour tout seul */
async function icalFeed(set) {
  const lead = Math.round(+(set.adminReminder || {}).lead_minutes || 0);
  const rows = (await q("SELECT * FROM bookings WHERE status IN ('confirmed','completed') AND starts_at > now() - interval '30 days' ORDER BY starts_at LIMIT 500")).rows;
  const z = d => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const tx = s => String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');
  const fold = line => { const out = []; let s = line; while (Buffer.byteLength(s) > 73) { let n = 73; while (Buffer.byteLength(s.slice(0, n)) > 73) n--; out.push(s.slice(0, n)); s = ' ' + s.slice(n); } out.push(s); return out.join('\r\n'); };
  const L_ = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Blvn Braids//Gestion//FR', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Blvn Braids · Rendez-vous', 'X-WR-TIMEZONE:Europe/Paris', 'REFRESH-INTERVAL;VALUE=DURATION:PT15M', 'X-PUBLISHED-TTL:PT15M'];
  for (const b of rows) {
    const sn = b.snapshot || {}, start = new Date(b.starts_at), end = new Date(start.getTime() + (b.duration_min || 60) * 60000);
    const where = b.at_home ? ((a => a ? [a.line1 || a.address, a.postcode, a.city].filter(Boolean).join(' ') : 'À domicile')(b.intervention_address) || 'À domicile') : 'Chez moi';
    const desc = [`Cliente : ${b.client_name || ''}`, `Téléphone : ${b.contact_phone || ''}`, `E-mail : ${b.contact_email || ''}`, `Prestation : ${sn.label || ''}`, ...(sn.summary || []), `Total : ${eur(b.total_cents)} · acompte payé : ${eur(b.deposit_cents)} · reste : ${eur(b.balance_cents)}`, b.client_note ? `Mot de la cliente : ${b.client_note}` : ''].filter(Boolean).join('\n');
    L_.push('BEGIN:VEVENT', `UID:${b.id}@blvnbraids.com`, `DTSTAMP:${z(new Date())}`, `DTSTART:${z(start)}`, `DTEND:${z(end)}`, `SUMMARY:${tx(`${b.client_name || 'Cliente'} · ${sn.label || 'Rendez-vous'}`)}`, `LOCATION:${tx(where)}`, `DESCRIPTION:${tx(desc)}`, 'STATUS:CONFIRMED');
    if (lead > 0 && b.status === 'confirmed') L_.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${tx(`Rendez-vous : ${b.client_name || ''}`)}`, `TRIGGER:-PT${lead}M`, 'END:VALARM');
    L_.push('END:VEVENT');
  }
  L_.push('END:VCALENDAR');
  return L_.map(fold).join('\r\n') + '\r\n';
}

/* ---------- Annulation (par la gérante ou par la cliente) ---------- */
const cancelToken = id => crypto.createHmac('sha256', process.env.QUOTE_SECRET || ENV.adminToken || 'blvn').update('cancel:' + id).digest('hex').slice(0, 32);
/* Détails d’un rendez-vous noté par la gérante : grosseur, longueur, mèches */
const manualSummary = d => [d.size && SIZES[d.size] ? 'Grosseur : ' + SIZES[d.size] : '', d.length && LENGTHS[d.length] && d.length !== 'other' ? 'Longueur : ' + LENGTHS[d.length] : '', d.hair === 'own' ? 'Mèches : la personne les apporte' : d.hair === 'salon' ? 'Mèches : vous les fournissez' : ''].filter(Boolean);
/* Collab : récapitulatif et conditions envoyés à la personne, qui les accepte depuis son e-mail */
const collabToken = id => crypto.createHmac('sha256', process.env.QUOTE_SECRET || ENV.adminToken || 'blvn').update('collab:' + id).digest('hex').slice(0, 32);
const collabLink = id => `${ENV.site}/api/collab?b=${encodeURIComponent(id)}&t=${collabToken(id)}`;
const COLLAB_TERMS = ['Venir avec les cheveux <b>impérativement propres</b> (lavés).', 'Accepter d’être <b>filmé(e) et photographié(e)</b> pendant la prestation.', 'Accepter que ces images et vidéos soient <b>publiées sur les réseaux de Blvn Braids</b> (Instagram, TikTok, Snapchat : @blvn_braids).'];
function collabRows(b) { const sn = b.snapshot || {}, hm = d => new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(d), st = new Date(b.starts_at), en = new Date(st.getTime() + (b.duration_min || 0) * 60000);
  return [['Coiffure', sn.label || ''], ['Date', fmtWhen(st)], ['Horaires', `de ${hm(st)} à ${hm(en)}`], ['Prix', b.total_cents > 0 ? `${eur(b.total_cents)} à régler sur place` : 'Offert (collab)'], ...(sn.size && SIZES[sn.size] ? [['Grosseur', SIZES[sn.size]]] : []), ...(sn.length && LENGTHS[sn.length] ? [['Longueur', LENGTHS[sn.length]]] : []), ...(sn.hair === 'own' ? [['Mèches', 'Vous les apportez']] : sn.hair === 'salon' ? [['Mèches', 'Fournies par la coiffeuse']] : []), ['Lieu', 'Chez la coiffeuse (adresse envoyée par message la veille)']]; }
async function mailCollab(b) {
  if (!b.contact_email) return false; const rows = collabRows(b);
  return !!(await sendMail({ to: b.contact_email, subject: `Votre collab avec Blvn Braids · ${fmtWhen(new Date(b.starts_at))}`,
    html: layout('Votre rendez-vous collab', `<p>Bonjour ${esc(b.client_name || '')},</p><p>Merci de participer à cette collab avec Blvn Braids. Voici le récapitulatif de votre rendez-vous :</p>${rowsHtml(rows)}
<div style="margin:20px 0 0;padding:14px 18px;background:#fdf1e1;border-radius:14px"><p style="margin:0 0 6px"><b>Les conditions de la collab</b></p><ul style="margin:0;padding-left:18px">${COLLAB_TERMS.map(x => `<li style="margin-bottom:4px">${x}</li>`).join('')}</ul></div>
<p style="margin:18px 0 8px">Merci de confirmer que vous êtes d’accord :</p><p style="margin:0 0 18px"><a href="${collabLink(b.id)}" style="display:inline-block;background:#1A1A1A;color:#FAFAFA;text-decoration:none;padding:13px 24px;border-radius:999px;font-weight:bold">Lire et accepter les conditions</a></p>
<p>Un empêchement ou une question ? Répondez simplement à cet e-mail, ou écrivez-nous sur Instagram @blvn_braids.</p><p>À très vite,<br>Blvn Braids</p>`),
    text: `Votre rendez-vous collab avec Blvn Braids\n${rows.map(r => r.join(' : ')).join('\n')}\n\nConditions : cheveux impérativement propres (lavés) ; vous acceptez d’être filmé(e) et photographié(e) pendant la prestation ; vous acceptez que ces images soient publiées sur les réseaux de Blvn Braids (@blvn_braids).\nPour accepter : ${collabLink(b.id)}` }));
}
/* ---------- Disponibilités restantes : heures libres et places pour une coiffure d’une durée donnée ----------
   Même règles que le site (horaires, rendez-vous pris ou en cours de paiement, blocages, marge entre deux rendez-vous).
   starts = ce que la gérante peut encore noter elle-même (à partir de maintenant) ; pub = ce qu’une cliente peut réserver sur le site (délai minimum respecté). */
async function freeOverview(durationMin, set, daysAhead = 62) {
  const dur = Math.max(15, Math.min(900, Math.round(+durationMin || 180))), m = set.margins, now = Date.now(), minStart = now + m.min_notice_hours * 3600000, maxStart = now + m.max_days_ahead * 86400000;
  await q("UPDATE bookings SET status='expired' WHERE status='held' AND hold_expires_at < now()");
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
  const first = parisDate(today, '00:00'), [Y, M, D] = today.split('-').map(Number);
  const dates = []; for (let i = 0; i < daysAhead; i++) dates.push(new Date(Date.UTC(Y, M - 1, D + i, 12)).toISOString().slice(0, 10));
  const last = new Date(parisDate(dates[dates.length - 1], '23:59').getTime() + 60000);
  const [hours, busy, off] = await Promise.all([
    q('SELECT weekday, starts_at, ends_at FROM working_hours ORDER BY starts_at'),
    q("SELECT starts_at, ends_at FROM bookings WHERE status IN ('held','confirmed') AND ends_at > $1 AND starts_at < $2 ORDER BY starts_at", [first, last]),
    q('SELECT lower(during) AS a, upper(during) AS b FROM time_off WHERE during && tstzrange($1,$2)', [first, last]),
  ]);
  const T = x => new Date(x).getTime(), WDS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }, hm = t => new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(t));
  const B = busy.rows.map(b => [T(b.starts_at), T(b.ends_at)]), O = off.rows.map(o => [T(o.a), T(o.b)]), step = m.slot_step_min * 60000, need = (dur + m.buffer_min) * 60000, len = dur * 60000;
  /* Vue générale pour les clientes, sans parler d’une coiffure : les plages encore libres entre l’ouverture et la fermeture.
     Une plage ne compte que si la coiffure la plus courte du site y tient (même règle que le calendrier). */
  const m0 = (await q('SELECT MIN(base_duration_min) AS d FROM service_variants WHERE is_visible AND base_duration_min IS NOT NULL').catch(() => ({ rows: [{}] }))).rows[0];
  const base = Math.max(30, Math.min(180, (m0 && m0.d) || 60)), Q = 900000;
  const days = dates.map(ymd => { const ds = parisDate(ymd, '00:00').getTime();
    const WD = WDS[new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short' }).format(new Date(ds + 43200000))], hs = hours.rows.filter(h => h.weekday === WD);
    if (!hs.length) return { date: ymd, weekday: WD, closed: true, freeMin: 0, places: 0, starts: [], pub: [], openMin: 0, windows: [], level: 'closed' };
    let openMin = 0; const windows = [];
    for (const h of hs) { const open = parisDate(ymd, h.starts_at.slice(0, 5)).getTime(), close = parisDate(ymd, h.ends_at.slice(0, 5)).getTime(); openMin += Math.round((close - open) / 60000);
      let a = null; const push = z => { if (a != null && z - a >= base * 60000 && a <= maxStart) windows.push([a, z]); a = null; };
      for (let t = open; t < close; t += Q) { const e = Math.min(close, t + Q), ok = t >= minStart && !B.some(b => b[0] < e && b[1] > t) && !O.some(o => o[0] < e && o[1] > t); if (ok) { if (a == null) a = t; } else push(t); }
      push(close); }
    const winMin = windows.reduce((t, w) => t + (w[1] - w[0]) / 60000, 0), level = !windows.length ? 'full' : winMin <= openMin / 3 ? 'few' : 'free';
    let freeMin = 0; const st = [], pub = [];
    for (const h of hs) { const open = parisDate(ymd, h.starts_at.slice(0, 5)).getTime(), close = parisDate(ymd, h.ends_at.slice(0, 5)).getTime();
      for (let t = open; t < close; t += 900000) { const e = Math.min(close, t + 900000); if (e <= now) continue; if (!B.some(b => b[0] < e && b[1] > t) && !O.some(o => o[0] < e && o[1] > t)) freeMin += Math.round((e - Math.max(t, now)) / 60000); }
      for (let t = open; t + len <= close; t += step) { if (t < now) continue; if (B.some(b => b[0] < t + need && b[1] > t) || O.some(o => o[0] < t + len && o[1] > t)) continue; st.push(t); if (t >= minStart && t <= maxStart) pub.push(t); } }
    let places = 0, nextOk = 0; for (const t of st) if (t >= nextOk) { places++; nextOk = t + need; }   // combien de coiffures de cette durée tiennent dans la journée, l’une après l’autre
    let pubPlaces = 0; nextOk = 0; for (const t of pub) if (t >= nextOk) { pubPlaces++; nextOk = t + need; }   // la même chose, vue par une cliente sur le site
    return { date: ymd, weekday: WD, closed: false, freeMin, places, pubPlaces, starts: st.map(hm), pub: pub.map(hm), openMin, windows: windows.map(w => [hm(w[0]), hm(w[1])]), level };
  });
  return { today, duration: dur, buffer: m.buffer_min, notice: m.min_notice_hours, days };
}
/* ---------- Bilan mensuel (chiffre d’affaires, rendez-vous, collabs…) ---------- */
const parisYM = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d)).slice(0, 7);
const ymAdd = (ym, n) => { let [y, m] = ym.split('-').map(Number); m += n; while (m < 1) { m += 12; y--; } while (m > 12) { m -= 12; y++; } return `${y}-${String(m).padStart(2, '0')}`; };
const ymLabelFr = ym => new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(ym + '-15T12:00:00Z'));
async function monthlyStats(count = 12) {
  const now = Date.now(), cur = parisYM(now), from = ymAdd(cur, -(count - 1));
  const [bk, firsts] = await Promise.all([
    q(`SELECT id, status, starts_at, total_cents, deposit_cents, balance_cents, lower(contact_email) AS email, client_name, snapshot->>'label' AS label,
        (snapshot->>'collab') = 'true' AS collab, (snapshot->>'manual') = 'true' AS manual, (snapshot->'cancel'->>'refunded') = 'true' AS refunded, (snapshot->'cancel'->>'noShow') = 'true' AS no_show, checkout_ref IS NOT NULL AS online
      FROM bookings WHERE status IN ('confirmed','completed','cancelled') AND starts_at >= $1 ORDER BY starts_at`, [parisDate(from + '-01', '00:00')]),
    q("SELECT lower(contact_email) AS email, min(starts_at) AS first FROM bookings WHERE status='completed' AND contact_email <> '' GROUP BY 1"),
  ]);
  const firstOf = Object.fromEntries(firsts.rows.map(r => [r.email, parisYM(r.first)]));
  const months = []; for (let i = 0; i < count; i++) months.push({ ym: ymAdd(from, i), label: ymLabelFr(ymAdd(from, i)), revenue: 0, done: 0, online: 0, onsite: 0, collabs: 0, collabPaid: 0, cancelled: 0, noShow: 0, kept: 0, toClose: 0, toCloseAmount: 0, upcoming: 0, upcomingAmount: 0, newClients: 0, backClients: 0, top: [], rows: [] });
  const by = Object.fromEntries(months.map(m => [m.ym, m])), tops = {}, seen = {};
  for (const b of bk.rows) { const m = by[parisYM(b.starts_at)]; if (!m) continue; const past = new Date(b.starts_at).getTime() < now;
    let kind;
    if (b.status === 'completed') { if (b.collab) { kind = 'Collab'; m.collabs++; m.collabPaid += b.total_cents; } else { kind = 'Terminé'; m.done++; m.revenue += b.total_cents; m.online += b.deposit_cents; m.onsite += b.balance_cents; (tops[m.ym] = tops[m.ym] || {})[b.label || 'Autre'] = ((tops[m.ym] || {})[b.label || 'Autre'] || 0) + 1;
        if (b.email && !(seen[m.ym] = seen[m.ym] || {})[b.email]) { seen[m.ym][b.email] = 1; if (firstOf[b.email] === m.ym) m.newClients++; else m.backClients++; } } }
    else if (b.status === 'cancelled') { if (b.no_show) { kind = 'Absence'; m.noShow++; } else { kind = 'Annulé'; m.cancelled++; } if (b.online && !b.refunded && b.deposit_cents > 0) m.kept += b.deposit_cents; }
    else if (past) { kind = 'À clôturer'; m.toClose++; m.toCloseAmount += b.total_cents; } else { kind = 'À venir'; m.upcoming++; m.upcomingAmount += b.total_cents; }
    m.rows.push({ date: fmtWhen(new Date(b.starts_at)), name: b.client_name || '', label: b.label || '', kind, total: b.total_cents, deposit: b.deposit_cents, balance: b.balance_cents, collab: !!b.collab, manual: !!b.manual, kept: b.status === 'cancelled' && b.online && !b.refunded ? b.deposit_cents : 0 });
  }
  months.forEach(m => { m.top = Object.entries(tops[m.ym] || {}).sort((a, z) => z[1] - a[1]).slice(0, 5).map(([label, n]) => ({ label, n })); m.avg = m.done ? Math.round(m.revenue / m.done) : 0; m.cashed = m.revenue + m.collabPaid + m.kept; });
  return { current: cur, months };
}
/* Rappel du bilan : le 1er du mois à partir de 9 h (rattrapé jusqu’au 5 si le 1er a été manqué), une seule fois par mois */
async function monthlyReport() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', hour: 'numeric', hour12: false }).formatToParts(new Date()).map(x => [x.type, +x.value]));
  if (!(p.day <= 5 && (p.day > 1 || p.hour >= 9))) return false;
  const cur = parisYM(Date.now()), prev = ymAdd(cur, -1);
  const first = await q(`INSERT INTO public_settings (key, value) VALUES ('bilan_last', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE public_settings.value IS DISTINCT FROM EXCLUDED.value RETURNING key`, [JSON.stringify(prev)]);
  if (!first.rows.length) return false;
  const st = await monthlyStats(13), m = st.months.find(x => x.ym === prev), b = st.months.find(x => x.ym === ymAdd(prev, -1)); if (!m) return false;
  const diff = b && b.revenue ? Math.round((m.revenue - b.revenue) / b.revenue * 100) : null;
  await notify(`Votre bilan de ${m.label}`, `${eur(m.revenue)} · ${m.done} rendez-vous terminé${m.done > 1 ? 's' : ''}${m.collabs ? ` · ${m.collabs} collab${m.collabs > 1 ? 's' : ''}` : ''}`, '/gestion?tab=bilan').catch(() => {});
  if (ENV.adminEmail) await sendMail({ to: ENV.adminEmail, subject: `Votre bilan de ${m.label} · ${eur(m.revenue)}`,
    html: layout(`Votre bilan de ${m.label}`, `<p style="font-size:30px;margin:0 0 4px"><b>${eur(m.revenue)}</b></p><p style="margin:0 0 18px;color:#555">de chiffre d’affaires${diff == null ? '' : ` · ${diff >= 0 ? '+' : ''}${diff} % par rapport à ${b.label}`}</p>
${rowsHtml([['Rendez-vous terminés', String(m.done)], ['Montant moyen par rendez-vous', eur(m.avg)], ['Acomptes reçus en ligne', eur(m.online)], ['Reste réglé sur place', eur(m.onsite)], ['Collabs', m.collabs ? `${m.collabs} (${eur(m.collabPaid)} encaissés)` : '0'], ['Annulations', String(m.cancelled)], ['Absences', String(m.noShow)], ['Acomptes conservés', eur(m.kept)], ['Nouvelles clientes', String(m.newClients)], ['Clientes déjà venues', String(m.backClients)]])}
${m.top.length ? `<p style="margin:18px 0 6px;color:#555">Coiffures les plus demandées</p><ul style="margin:0;padding-left:18px">${m.top.map(t => `<li>${esc(t.label)} · ${t.n}</li>`).join('')}</ul>` : ''}
${m.toClose ? `<p style="margin:18px 0 0;padding:12px 14px;background:#fdf1e1;border-radius:12px"><b>${m.toClose} rendez-vous de ${m.label} ne ${m.toClose > 1 ? 'sont' : 'est'} pas encore clôturé${m.toClose > 1 ? 's' : ''}</b> (${eur(m.toCloseAmount)}). ${m.toClose > 1 ? 'Marquez-les « terminés » pour qu’ils comptent' : 'Marquez-le « terminé » pour qu’il compte'} dans votre bilan.</p>` : ''}
<p style="margin:20px 0"><a href="${ENV.site}/gestion?tab=bilan" style="display:inline-block;background:#1A1A1A;color:#FAFAFA;text-decoration:none;padding:13px 24px;border-radius:999px;font-weight:bold">Voir le bilan et les graphiques</a></p>
<p style="font-size:13px;color:#555">Ce bilan compte les rendez-vous marqués « terminés » sur le site. Les frais Stripe ne sont pas déduits.</p>`),
    text: `Bilan de ${m.label} : ${eur(m.revenue)} · ${m.done} rendez-vous terminés. Détail : ${ENV.site}/gestion?tab=bilan` }).catch(e => console.error(e));
  return true;
}
/* Collab acceptée : confirmation avec tous les détails, à la personne et à la gérante */
async function mailCollabAccepted(b) {
  const rows = collabRows(b), when = fmtWhen(new Date(b.starts_at)), day = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date());
  const terms = `<div style="margin:20px 0 0;padding:14px 18px;background:#e9f6ee;border-radius:14px"><p style="margin:0 0 6px"><b>Conditions acceptées le ${esc(day)}</b></p><ul style="margin:0;padding-left:18px">${COLLAB_TERMS.map(x => `<li style="margin-bottom:4px">${x}</li>`).join('')}</ul></div>`;
  const out = { client: false, admin: false };
  if (b.contact_email) out.client = !!(await sendMail({ to: b.contact_email, subject: `Collab confirmée · ${when}`,
    html: layout('Votre collab est confirmée', `<p>Bonjour ${esc(b.client_name || '')},</p><p>Merci, vous avez accepté les conditions de la collab. Votre rendez-vous est confirmé. Voici le récapitulatif à conserver :</p>${rowsHtml(rows)}${terms}<p style="margin-top:18px"><b>L’adresse</b> du rendez-vous vous est envoyée par message <b>la veille</b>.</p><p>Un empêchement ? Prévenez-nous le plus tôt possible en répondant à cet e-mail ou sur Instagram @blvn_braids.</p><p>À très vite,<br>Blvn Braids</p>`),
    text: `Votre collab avec Blvn Braids est confirmée.\n${rows.map(r => r.join(' : ')).join('\n')}\n\nConditions acceptées le ${day} : cheveux impérativement propres (lavés) ; accord pour être filmé(e) et photographié(e) ; accord pour la publication sur les réseaux de Blvn Braids.\nL’adresse vous est envoyée par message la veille.` }).catch(e => { console.error(e); return false; }));
  if (ENV.adminEmail) out.admin = !!(await sendMail({ to: ENV.adminEmail, subject: `Collab acceptée · ${b.client_name || ''} · ${when}`,
    html: layout('Conditions de la collab acceptées', `<p><b>${esc(b.client_name || 'La personne')}</b> a accepté les conditions de la collab.</p>${rowsHtml([...rows.filter(r => r[0] !== 'Lieu').map(r => r[0] === 'Mèches' ? ['Mèches', (b.snapshot || {}).hair === 'own' ? 'Elle les apporte' : 'Vous les fournissez'] : r), ['E-mail', b.contact_email || ''], ...(b.contact_phone ? [['Téléphone', b.contact_phone]] : []), ...((b.snapshot || {}).note ? [['Votre note', (b.snapshot || {}).note]] : [])])}${terms}<p style="margin-top:18px">Pensez à lui envoyer l’adresse la veille. Gardez cet e-mail : il sert de trace de son accord.</p>`),
    text: `${b.client_name || 'La personne'} a accepté les conditions de la collab du ${when} (le ${day}).` }).catch(e => { console.error(e); return false; }));
  return out;
}
const cancelLink = id => `${ENV.site}/api/cancel?b=${encodeURIComponent(id)}&t=${cancelToken(id)}`;
async function cancelBooking(cur, { refund = false, noShow = false, by = 'admin', message = '' } = {}) {
  let refunded = false;
  if (refund && cur.status === 'confirmed' && cur.checkout_ref && cur.deposit_cents > 0) {
    const sess = await stripe('/checkout/sessions/' + cur.checkout_ref, null, 'GET');
    if (!sess.payment_intent) throw new Error('paiement introuvable');
    await stripe('/refunds', { payment_intent: sess.payment_intent, reason: 'requested_by_customer', metadata: { booking_id: cur.id } });
    refunded = true;
  }
  await q("UPDATE bookings SET status='cancelled', cancelled_at=now(), snapshot = COALESCE(snapshot, '{}'::jsonb) || jsonb_build_object('cancel', jsonb_build_object('refunded', $2::boolean, 'amount', $3::int, 'at', now(), 'noShow', $4::boolean, 'by', $5::text)) WHERE id=$1", [cur.id, refunded, cur.deposit_cents, !!noShow, by]);
  await q("UPDATE reminders SET status='cancelled' WHERE booking_id=$1", [cur.id]);
  // le code promo éventuel redevient utilisable
  const pr = (cur.snapshot || {}).promo; if (pr && pr.code) await q('UPDATE promo_codes SET used_at=NULL, used_booking_id=NULL WHERE code=$1 AND used_booking_id=$2', [pr.code, cur.id]).catch(() => {});
  const when = fmtWhen(new Date(cur.starts_at)), dep = eur(cur.deposit_cents), paid = cur.status === 'confirmed' && cur.deposit_cents > 0;
  const money = !paid ? '' : noShow ? `<p>Vous ne vous êtes pas présentée au rendez-vous : conformément aux conditions acceptées lors de la réservation, l’acompte de ${dep} est conservé.</p>` : refunded
    ? `<p><b>Votre acompte de ${dep} vous est remboursé intégralement.</b> Le remboursement est lancé aujourd’hui et apparaît sur votre moyen de paiement sous 5 à 10 jours ouvrés, selon votre banque.</p>`
    : `<p>Conformément aux conditions d’annulation acceptées lors de la réservation (moins de 24 h avant le rendez-vous), l’acompte de ${dep} n’est pas remboursé.</p>`;
  const who = by === 'client' ? 'Vous avez annulé votre rendez-vous' : 'Votre rendez-vous a été annulé';
  await sendMail({ to: cur.contact_email, subject: 'Votre rendez-vous a été annulé',
    html: layout('Rendez-vous annulé', `<p>Bonjour ${esc(cur.client_name || '')},</p><p>${who} du <b>${esc(when)}</b>.</p>${message ? `<p>${esc(message)}</p>` : ''}${money}<p>Vous pouvez reprendre rendez-vous à tout moment sur <a href="${ENV.site}" style="color:#1A1A1A">blvnbraids.com</a>. Pour toute question, répondez à cet e-mail ou écrivez-nous sur Instagram @blvn_braids.</p><p>Blvn Braids</p>`),
    text: `${who} du ${when}. ${message || ''} ${!paid ? '' : noShow ? `Acompte de ${dep} conservé.` : refunded ? `Votre acompte de ${dep} est remboursé (visible sous 5 à 10 jours ouvrés).` : `L’acompte de ${dep} n’est pas remboursé.`}` });
  if (by === 'client') await notify('Annulation par une cliente', `${cur.client_name || 'Une cliente'} · ${when} · acompte ${paid ? (refunded ? 'remboursé' : 'conservé') : '—'}`, '/gestion?tab=plan');
  if (by === 'client' && ENV.adminEmail) await sendMail({ to: ENV.adminEmail, subject: `Annulation par la cliente · ${when}`,
    html: layout('Une cliente a annulé', rowsHtml([['Cliente', cur.client_name || ''], ['Rendez-vous', when], ['Prestation', (cur.snapshot || {}).label || ''], ['Acompte', paid ? (refunded ? `${dep} remboursé automatiquement` : `${dep} conservé (moins de 24 h)`) : '—'], ['E-mail', cur.contact_email], ['Téléphone', cur.contact_phone || '']]) + '<p>Le créneau est de nouveau disponible sur le site.</p>'),
    text: `${cur.client_name} a annulé son rendez-vous du ${when}.` }).catch(e => console.error(e));
  return { refunded };
}

/* ---------- Stripe (API REST, sans dépendance) ---------- */
async function stripe(path, params, method = 'POST') {
  if (ENV.dryRun) return { id: 'cs_test_dryrun_' + crypto.randomBytes(6).toString('hex'), url: ENV.site + '/?paid=cs_test_dryrun', payment_status: 'paid', payment_intent: 'pi_dryrun', metadata: params ? Object.fromEntries(Object.entries(params).filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v])) : {} };
  const body = params ? new URLSearchParams(flatten(params)).toString() : undefined;
  const r = await fetch('https://api.stripe.com/v1' + path, { method, headers: { authorization: 'Bearer ' + ENV.stripeKey, 'content-type': 'application/x-www-form-urlencoded' }, body });
  const j = await r.json(); if (!r.ok) throw new Error('Stripe: ' + (j.error && j.error.message || r.status)); return j;
}
function flatten(o, prefix = '', out = {}) { for (const [k, v] of Object.entries(o)) { const key = prefix ? `${prefix}[${k}]` : k; if (v && typeof v === 'object') flatten(v, key, out); else if (v != null) out[key] = String(v); } return out; }
function verifyStripeSignature(rawBody, header) {
  if (ENV.dryRun) return JSON.parse(rawBody);
  const parts = Object.fromEntries((header || '').split(',').map(p => p.split('=')));
  const expected = crypto.createHmac('sha256', ENV.stripeWebhook).update(`${parts.t}.${rawBody}`).digest('hex');
  const given = Buffer.from(parts.v1 || '', 'hex'), exp = Buffer.from(expected, 'hex');
  if (given.length !== exp.length || !crypto.timingSafeEqual(given, exp)) throw new Error('Signature Stripe invalide');
  if (Math.abs(Date.now() / 1000 - +parts.t) > 300) throw new Error('Signature Stripe expirée');
  return JSON.parse(rawBody);
}

/* ---------- E-mails (Resend) ---------- */
async function sendMail({ to, subject, html, text, attachments }) {
  if (!to || (Array.isArray(to) && !to.filter(Boolean).length)) return false;
  if (!ENV.resendKey || ENV.dryRun) { (global.__mails ||= []).push({ to, subject, text }); return { id: 'dry' }; }
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { authorization: 'Bearer ' + ENV.resendKey, 'content-type': 'application/json' }, body: JSON.stringify({ from: ENV.from, to: [].concat(to), subject, html, text, reply_to: ENV.adminEmail, ...(attachments ? { attachments } : {}) }) });
  if (!r.ok) console.error('Resend', r.status, await r.text());
  return r.ok;
}
const layout = (title, inner) => `<!doctype html><html lang="fr"><body style="margin:0;background:#FF5A5F;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#1A1A1A">
<div style="max-width:560px;margin:0 auto;background:#FAFAFA;border-radius:22px;padding:28px">
<p style="margin:0 0 4px;font-size:26px;font-style:italic">Blvn Braids</p><p style="margin:0 0 22px;font-size:11px;letter-spacing:.3em">HAIRSTYLIST</p>
<h1 style="font-size:22px;font-weight:normal;margin:0 0 16px">${esc(title)}</h1>${inner}
<p style="margin:26px 0 0;font-size:12px;color:#666">Paris · Instagram @blvn_braids</p></div></body></html>`;
const rowsHtml = rows => `<table style="width:100%;border-collapse:collapse;font-size:15px">${rows.map(([k, v]) => `<tr><td style="padding:7px 0;color:#555;border-bottom:1px solid #eee">${esc(k)}</td><td style="padding:7px 0;text-align:right;border-bottom:1px solid #eee"><b>${esc(v)}</b></td></tr>`).join('')}</table>`;

function bookingRows(b) {
  const sn = b.snapshot || {};
  return [['Prestation', sn.label], ['Date', fmtWhen(new Date(b.starts_at))], ['Durée prévue', dur(b.duration_min)], ...(b.at_home ? [['Lieu', 'À domicile — ' + (b.intervention_address && b.intervention_address.text || '')]] : [['Lieu', 'Chez la coiffeuse (adresse envoyée par message la veille)']]), ['Total', eur(b.total_cents)], ['Acompte payé', eur(b.deposit_cents)], ['Reste à régler le jour J', eur(b.balance_cents)]];
}
async function mailBookingConfirmed(b) {
  const rows = bookingRows(b), sn = b.snapshot || {};
  const details = (sn.summary || []).length ? `<p style="margin:16px 0 6px;color:#555">Vos choix</p><ul style="margin:0;padding-left:18px">${sn.summary.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '';
  const priced = (sn.lines || []).filter(x => x && x[1] != null);
  const breakdown = priced.length > 1 ? `<p style="margin:16px 0 6px;color:#555">Détail du tarif</p>${rowsHtml(priced.map((x, i) => [(i && /^(Grosseur|Longueur) · /.test(x[0]) ? 'Supplément ' + x[0].charAt(0).toLowerCase() + x[0].slice(1) : x[0]), eur(x[1])]))}` : '';
  await sendMail({ to: b.contact_email, subject: `Rendez-vous confirmé · ${fmtWhen(new Date(b.starts_at))}`,
    html: layout('Votre rendez-vous est confirmé', `<p>Bonjour ${esc(b.client_name || '')},</p><p>Merci pour votre réservation. Voici le récapitulatif :</p>${rowsHtml(rows)}${breakdown}${details}<div style="margin:20px 0 0;padding:14px 18px;background:#fdf1e1;border-radius:14px"><p style="margin:0 0 6px"><b>Les consignes que vous avez acceptées</b></p><ul style="margin:0;padding-left:18px"><li>Venez avec les cheveux <b>impérativement propres</b> (lavés).</li><li>Le démêlage préalable n’est pas obligatoire.</li></ul></div><p>Vous recevrez un rappel la veille et 2 h avant.</p><p style="font-size:14px">Un empêchement ? <a href="${cancelLink(b.id)}" style="color:#1A1A1A"><b>Annuler mon rendez-vous</b></a>. Jusqu’à 24 h avant, votre acompte est remboursé automatiquement ; moins de 24 h avant, il est conservé.</p><div style="margin:22px 0;padding:18px 20px;border:1.5px solid #1A1A1A;border-radius:18px"><p style="margin:0 0 8px"><b>Photo du modèle et des accessoires</b></p><p style="margin:0 0 14px">Envoyez-nous la <b>photo du modèle que vous voulez reproduire</b>, et celle des <b>accessoires choisis</b> (perles, bijoux, couleur exacte…), avec votre <b>prénom</b> : la coiffeuse saura exactement ce que vous souhaitez. Deux façons : <b>répondez à cet e-mail</b> en joignant vos photos, ou écrivez sur Instagram.</p><a href="https://ig.me/m/blvn_braids" style="display:inline-block;background:#1A1A1A;color:#FAFAFA;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:bold">Écrire sur Instagram</a><p style="margin:10px 0 0;font-size:13px;color:#555">Votre rendez-vous est déjà confirmé.</p></div><p><b>L’adresse</b> du rendez-vous vous est envoyée par message <b>la veille</b>.</p><p>Pour toute question, répondez simplement à cet e-mail.</p><p>À très vite,<br>Blvn Braids</p>`),
    text: `Rendez-vous confirmé\n${rows.map(r => r.join(' : ')).join('\n')}\n${(sn.summary || []).join('\n')}\n\nConsignes acceptées : venez avec les cheveux impérativement propres (lavés). Le démêlage préalable n’est pas obligatoire.\n\nPhoto du modèle et des accessoires : envoyez-nous la photo du modèle que vous voulez reproduire, et celle des accessoires choisis (perles, bijoux, couleur exacte…), avec votre prénom. Deux façons : répondez à cet e-mail en joignant vos photos, ou écrivez sur Instagram (@blvn_braids, https://ig.me/m/blvn_braids). L’adresse du rendez-vous vous est envoyée par message la veille.` });
  if (ENV.adminEmail) await sendMail({ to: ENV.adminEmail, subject: `Nouvelle réservation · ${b.client_name} · ${fmtWhen(new Date(b.starts_at))}`,
    html: layout('Nouvelle réservation payée', rowsHtml([...rows, ['Cliente', b.client_name], ['E-mail', b.contact_email], ['Téléphone', b.contact_phone], ...(b.client_note ? [['Mot de la cliente', b.client_note]] : [])]) + ((sn.summary || []).length ? `<ul>${sn.summary.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '')),
    text: `Nouvelle réservation\n${rows.map(r => r.join(' : ')).join('\n')}\nCliente : ${b.client_name} ${b.contact_email} ${b.contact_phone}` });
}
async function mailRequest(r, p) {
  await notify('Nouvelle demande de tarif', `${r.client_name || 'Une cliente'} · ${p.label || ''}${r.desired_starts_at ? ' · ' + fmtWhen(new Date(r.desired_starts_at)) : ''}`, '/gestion?tab=todo');
  const when = r.desired_starts_at ? fmtWhen(new Date(r.desired_starts_at)) : 'à définir';
  await sendMail({ to: r.contact_email, subject: 'Votre demande de rendez-vous est bien reçue',
    html: layout('Demande bien reçue', `<p>Bonjour ${esc(r.client_name || '')},</p><p>Votre demande pour <b>${esc(p.label)}</b> (créneau souhaité : ${esc(when)}) est arrivée chez la coiffeuse. Certains montants doivent encore être confirmés : vous recevrez le tarif et la durée par e-mail avant tout paiement. <b>Aucun acompte n’est demandé pour l’instant</b> et le créneau n’est pas encore réservé.</p>${p.summary.length ? `<ul>${p.summary.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}<p>Blvn Braids</p>`),
    text: `Demande reçue pour ${p.label}, créneau souhaité : ${when}. Tarif et durée à confirmer avant tout paiement.` });
  if (ENV.adminEmail) await sendMail({ to: ENV.adminEmail, subject: `Demande à traiter · ${r.client_name} · ${p.label}`,
    html: layout('Demande de tarif à traiter', rowsHtml([['Prestation', p.label], ['Créneau souhaité', when], ['Cliente', r.client_name], ['E-mail', r.contact_email], ['Téléphone', r.contact_phone]]) + `<p>Lignes :</p><ul>${p.lines.map(l => `<li>${esc(l[0])} : ${l[1] == null ? 'à confirmer' : eur(l[1])}</li>`).join('')}</ul><ul>${p.summary.map(x => `<li>${esc(x)}</li>`).join('')}</ul>${r.description ? `<p>Mot de la cliente : ${esc(r.description)}</p>` : ''}<p><a href="${ENV.site}/?admin=1">Ouvrir l’administration</a></p>`),
    text: `Demande à traiter : ${p.label}, ${r.client_name}, ${r.contact_email}, ${r.contact_phone}` });
}
async function mailReminder(b, lead) {
  const when = fmtWhen(new Date(b.starts_at));
  await sendMail({ to: b.contact_email, subject: lead === 1440 ? `Rappel : votre rendez-vous demain · ${when}` : `C’est dans 2 h : ${when}`,
    html: layout(lead === 1440 ? 'À demain !' : 'À tout à l’heure !', `<p>Bonjour ${esc(b.client_name || '')},</p><p>Petit rappel : votre rendez-vous <b>${esc((b.snapshot || {}).label || '')}</b> est prévu ${esc(when)}.</p><p>Cheveux impérativement propres, démêlage non obligatoire. Reste à régler sur place : <b>${eur(b.balance_cents)}</b>.</p><p>Un empêchement ? <a href="${cancelLink(b.id)}" style="color:#1A1A1A"><b>Annuler mon rendez-vous</b></a>${lead === 1440 ? ' (moins de 24 h avant : l’acompte est conservé)' : ''}, ou répondez à cet e-mail.</p><p>Blvn Braids</p>`),
    text: `Rappel : rendez-vous ${when}. Reste à régler : ${eur(b.balance_cents)}.` });
}

/* Lien de paiement personnel envoyé avec un tarif : signé, impossible à deviner */
const quoteToken = id => crypto.createHmac('sha256', process.env.QUOTE_SECRET || ENV.adminToken || 'blvn').update('quote:' + id).digest('hex').slice(0, 32);
const quoteLink = id => `${ENV.site}/api/quote-pay?r=${encodeURIComponent(id)}&t=${quoteToken(id)}`;

/* Galerie et avis du site : les deux tables sont créées toutes seules à la première utilisation (aucun script à lancer). */
let siteReady;
const ensureSite = () => (siteReady ||= q(`
  CREATE TABLE IF NOT EXISTS site_gallery (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL, category text, description text,
    mime text NOT NULL, data text NOT NULL, sort_order integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS site_reviews (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), author text NOT NULL, rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5), comment text NOT NULL,
    admin_reply text, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published','hidden')), source text NOT NULL DEFAULT 'client', created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS site_variant_photos (
    variant_id uuid PRIMARY KEY, mime text NOT NULL, data text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS promo_codes (
    code text PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('loyalty','referral_gift','referral_thanks')),
    owner_email text NOT NULL, owner_name text, amount_cents integer NOT NULL DEFAULT 500,
    created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now() + interval '6 months',
    used_at timestamptz, used_booking_id uuid, source_booking_id uuid);
  CREATE INDEX IF NOT EXISTS promo_codes_owner ON promo_codes (lower(owner_email));
  CREATE TABLE IF NOT EXISTS rate_hits (bucket text NOT NULL, at timestamptz NOT NULL DEFAULT now());
  CREATE INDEX IF NOT EXISTS rate_hits_idx ON rate_hits (bucket, at);
  CREATE TABLE IF NOT EXISTS site_feedback (
    key text PRIMARY KEY, rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 4), issues jsonb NOT NULL DEFAULT '[]'::jsonb, comment text,
    stage text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS push_keys (id integer PRIMARY KEY, public_key text NOT NULL, private_key text NOT NULL);
  CREATE TABLE IF NOT EXISTS push_subs (endpoint text PRIMARY KEY, sub jsonb NOT NULL, label text, created_at timestamptz NOT NULL DEFAULT now());
  ALTER TABLE site_feedback ADD COLUMN IF NOT EXISTS resolved jsonb NOT NULL DEFAULT '[]'::jsonb;
  CREATE TABLE IF NOT EXISTS site_review_likes (review_id uuid NOT NULL, voter text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (review_id, voter));
  CREATE TABLE IF NOT EXISTS site_review_replies (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), review_id uuid NOT NULL, author text NOT NULL, comment text NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published')), created_at timestamptz NOT NULL DEFAULT now());
  CREATE INDEX IF NOT EXISTS site_review_replies_idx ON site_review_replies (review_id, created_at);
  CREATE TABLE IF NOT EXISTS site_variant_hair (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), variant_id uuid NOT NULL, label text NOT NULL, price_cents integer CHECK (price_cents >= 0),
    unit_label text NOT NULL DEFAULT '', sort_order integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now());
  CREATE INDEX IF NOT EXISTS site_variant_hair_idx ON site_variant_hair (variant_id, sort_order, created_at);
  ALTER TABLE site_variant_hair ADD COLUMN IF NOT EXISTS suggested integer;
  CREATE TABLE IF NOT EXISTS site_grid (
    scope text NOT NULL CHECK (scope IN ('group','variant')), scope_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('size','length')), k text NOT NULL,
    price_cents integer CHECK (price_cents >= 0), extra_min integer NOT NULL DEFAULT 0 CHECK (extra_min >= 0), PRIMARY KEY (scope, scope_id, kind, k));
  ALTER TABLE site_grid ENABLE ROW LEVEL SECURITY;
  CREATE TABLE IF NOT EXISTS site_option_meta (option_id uuid PRIMARY KEY, ask text NOT NULL DEFAULT '', own_ok boolean NOT NULL DEFAULT false);
  ALTER TABLE site_option_meta ENABLE ROW LEVEL SECURITY;
  ALTER TABLE site_option_meta ADD COLUMN IF NOT EXISTS free_qty integer NOT NULL DEFAULT 0;
  ALTER TABLE site_variant_hair ADD COLUMN IF NOT EXISTS texture text NOT NULL DEFAULT '';
  ALTER TABLE site_variant_hair ENABLE ROW LEVEL SECURITY;
  ALTER TABLE site_review_likes ENABLE ROW LEVEL SECURITY; ALTER TABLE site_review_replies ENABLE ROW LEVEL SECURITY;
  ALTER TABLE site_gallery ENABLE ROW LEVEL SECURITY; ALTER TABLE site_reviews ENABLE ROW LEVEL SECURITY; ALTER TABLE site_variant_photos ENABLE ROW LEVEL SECURITY;
  ALTER TABLE promo_codes ENABLE ROW LEVEL SECURITY; ALTER TABLE push_keys ENABLE ROW LEVEL SECURITY; ALTER TABLE push_subs ENABLE ROW LEVEL SECURITY;
  ALTER TABLE site_feedback ENABLE ROW LEVEL SECURITY; ALTER TABLE rate_hits ENABLE ROW LEVEL SECURITY;
`).catch(e => { siteReady = null; throw e; }));
const parseImage = dataUrl => { const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || ''); return m && m[2].length <= 3000000 ? { mime: m[1], data: m[2] } : null; };

/* Comparaison à temps constant : on ne peut pas deviner le mot de passe caractère par caractère */
const sameSecret = (a, b) => { const x = crypto.createHash('sha256').update(String(a || '')).digest(), y = crypto.createHash('sha256').update(String(b || '')).digest(); return crypto.timingSafeEqual(x, y); };
const isAdmin = ev => !!ENV.adminToken && sameSecret(ev.headers['x-admin-token'] || ev.headers['X-Admin-Token'] || '', ENV.adminToken);
const clientIp = ev => String((ev.headers || {})['x-nf-client-connection-ip'] || ((ev.headers || {})['x-forwarded-for'] || '').split(',')[0] || 'inconnue').trim().slice(0, 60);
/* Limiteur simple : true si ce « seau » a dépassé max essais sur la période */
async function tooMany(bucket, max, minutes, record = true) {
  try { await ensureSite();
    const n = (await q('SELECT count(*)::int AS n FROM rate_hits WHERE bucket=$1 AND at > now() - make_interval(mins => $2::int)', [bucket, minutes])).rows[0].n;
    if (n >= max) return true;
    if (record) await q('INSERT INTO rate_hits (bucket) VALUES ($1)', [bucket]);
    if (Math.random() < 0.02) await q("DELETE FROM rate_hits WHERE at < now() - interval '2 days'").catch(() => {});
    return false;
  } catch (e) { console.error('rate', e); return false; }   // en cas de souci technique, on ne bloque pas le site
}

module.exports = { gridKey, freeOverview, SIZES, LENGTHS, manualSummary, monthlyStats, monthlyReport, mailCollabAccepted, collabToken, collabLink, collabRows, COLLAB_TERMS, mailCollab, hairOf, mailThanks, ENV, q, json, bad, eur, dur, esc, settings, catalog, price, availability, parisDate, fmtWhen, stripe, verifyStripeSignature, sendMail, mailBookingConfirmed, mailRequest, mailReminder, isAdmin, clientIp, tooMany, crypto, layout, rowsHtml, quoteToken, quoteLink, ensureSite, parseImage, monthCalendar, notify, vapid, confirmBooking, abandonBooking, reconcile, sameClientAt, icalToken, icalUrl, icalFeed, adminReminders, sameSecret, checkPromo, promoUsed, promoLabel, issueCodesOnComplete, basePriceOf, cancelBooking, cancelToken, cancelLink, PROMO_MIN, PROMO_RULE };
