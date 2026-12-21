/* Administration : protégée par un mot de passe (ADMIN_TOKEN). Lecture des rendez-vous et des demandes, réponses, annulations, horaires, durées. */
const L = require('./_lib');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
exports.handler = async ev => {
  /* Protection contre les essais de mot de passe en série : 10 erreurs en 15 min depuis la même connexion = blocage temporaire */
  const ip = L.clientIp(ev);
  if (!L.isAdmin(ev)) {
    if (await L.tooMany('admin-fail:' + ip, 10, 15)) return L.bad('Trop d’essais. Réessayez dans 15 minutes.', 429);
    return L.bad('Accès refusé', 401);
  }
  try {
    await L.ensureSite();
    if (ev.httpMethod === 'GET') {
      if ((ev.queryStringParameters || {}).stats) return L.json(200, await L.monthlyStats(12));
      if ((ev.queryStringParameters || {}).dispo) return L.json(200, await L.freeOverview(+(ev.queryStringParameters || {}).dur || 180, await L.settings()));
      if ((ev.queryStringParameters || {}).push === 'key') return L.json(200, { key: (await L.vapid()).pub });
      const qm = (ev.queryStringParameters || {}).month;
      if (qm) { try { return L.json(200, await L.monthCalendar(qm, await L.settings(), null, true)); } catch (e) { if (/Mois/.test(e.message)) return L.bad('Mois invalide'); throw e; } }
      await L.reconcile().catch(e => console.error(e));   // un paiement réussi est toujours confirmé, même si Stripe n’a pas pu nous prévenir
      const set0 = await L.settings();
      const [bk, rq, wh, cat, gal, rev, promos, fbk, likes, replies] = await Promise.all([
        L.q("SELECT id, variant_id, status, hold_expires_at, starts_at, ends_at, duration_min, at_home, intervention_address, contact_email, contact_phone, client_name, client_note, total_cents, deposit_cents, balance_cents, snapshot, created_at FROM bookings WHERE starts_at > now() - interval '180 days' AND (status IN ('held','confirmed','completed','cancelled') OR (status='expired' AND snapshot->>'abandoned' = 'true' AND created_at > now() - interval '30 days')) ORDER BY starts_at LIMIT 600"),
        L.q("SELECT id, status, client_name, contact_email, contact_phone, description, answers, ai_suggestion, desired_location, desired_starts_at, admin_price_cents, admin_duration_min, admin_message, answered_at, created_at FROM requests WHERE created_at > now() - interval '60 days' ORDER BY created_at DESC"),
        L.q('SELECT weekday, starts_at, ends_at FROM working_hours ORDER BY weekday, starts_at'),
        L.catalog(),
        L.q('SELECT id, title, category, description, created_at FROM site_gallery ORDER BY sort_order, created_at DESC'),
        L.q('SELECT id, author, rating, comment, admin_reply, status, source, created_at FROM site_reviews ORDER BY created_at DESC'),
        L.q('SELECT code, kind, owner_email, owner_name, amount_cents, created_at, expires_at, used_at FROM promo_codes ORDER BY created_at DESC LIMIT 150'),
        L.q('SELECT key, rating, issues, resolved, comment, stage, created_at FROM site_feedback ORDER BY created_at DESC LIMIT 300'),
        L.q("SELECT review_id, count(*)::int AS n, bool_or(voter = 'admin') AS mine FROM site_review_likes GROUP BY review_id"),
        L.q('SELECT id, review_id, author, comment, status, created_at FROM site_review_replies ORDER BY created_at'),
      ]);
      return L.json(200, { bookings: bk.rows.map(b => ({ ...b, when: L.fmtWhen(new Date(b.starts_at)) })), requests: rq.rows.map(r => ({ ...r, when: r.desired_starts_at ? L.fmtWhen(new Date(r.desired_starts_at)) : null })), hours: wh.rows, gallery: gal.rows, reviews: rev.rows.map(r => { const k = likes.rows.find(x => x.review_id === r.id) || {}; return { ...r, likes: k.n || 0, liked: !!k.mine, replies: replies.rows.filter(x => x.review_id === r.id) }; }), promos: promos.rows, feedback: fbk.rows, ical: L.icalUrl(), reminder: set0.adminReminder, notice: set0.margins.min_notice_hours, services: cat.services.map(s => ({ id: s.id, name: s.name, cat: s.cat, visible: s.visible, hair: s.hair, sizeSupp: s.sizeSupp, lengthSupp: s.lengthSupp, groups: (s.groups || []).map(g => ({ id: g.id, l: g.l, kind: g.kind, price: g.price, unit: g.unit, hidden: g.hidden, items: (g.items || []).map(o => ({ id: o.id, l: o.l, p: o.p, d: o.d, unit: o.unit, hidden: o.hidden })) })) })), categories: cat.categories, variants: cat.services.flatMap(s => s.variants.map(v => ({ id: v.id, serviceId: s.id, service: s.name, group: v.g, label: v.l, price: v.p, duration: v.d, refSize: v.refSize, refLen: v.refLen, askSize: v.askSize, askLen: v.askLen, hidden: v.hidden, photo: v.photo, hair: v.hair ? v.hair.types : [], grid: v.grid }))), grids: (await L.q("SELECT scope_id, kind, k, price_cents, extra_min FROM site_grid WHERE scope='group'")).rows });
    }
    const b = JSON.parse(ev.body || '{}');
    if (b.action === 'cancel') {
      const cur = (await L.q("SELECT * FROM bookings WHERE id=$1 AND status IN ('held','confirmed')", [b.id])).rows[0];
      if (!cur) return L.json(200, { ok: false });
      try { const r = await L.cancelBooking(cur, { refund: !!b.refund, noShow: !!b.noShow, by: 'admin', message: String(b.message || '').slice(0, 500) }); return L.json(200, { ok: true, refunded: r.refunded }); }
      catch (e) { console.error('refund', e); return L.bad('Le remboursement n’a pas pu être lancé (' + String(e.message || e).slice(0, 120) + '). Le rendez-vous n’a pas été annulé.', 502); }
    }
    if (b.action === 'complete') {
      const r = await L.q("UPDATE bookings SET status='completed' WHERE id=$1 AND status='confirmed' RETURNING *", [b.id]);
      const bk = r.rows[0]; if (!bk) return L.json(200, { ok: true, already: true, codes: [] });   // déjà terminé : aucun e-mail renvoyé
      const codes = await L.issueCodesOnComplete(bk).catch(e => { console.error(e); return []; });
      const thanked = await L.mailThanks(bk, codes).catch(e => { console.error('thanks', e); return false; });   // un e-mail n’empêche pas l’autre : merci à chaque fois, code(s) à part si la cliente y a droit
      await L.q("UPDATE bookings SET snapshot = COALESCE(snapshot,'{}'::jsonb) || $2::jsonb WHERE id=$1", [bk.id, JSON.stringify({ done: { at: new Date().toISOString(), thanked: !!thanked, noEmail: !bk.contact_email, codes: codes.map(c => c.kind) } })]).catch(e => console.error(e));
      return L.json(200, { ok: true, thanked: !!thanked, noEmail: !bk.contact_email, email: bk.contact_email, codes });
    }
    if (b.action === 'variant_photo') {
      const img = L.parseImage(b.image); if (!img) return L.bad('Photo invalide ou trop lourde');
      await L.q('INSERT INTO site_variant_photos (variant_id, mime, data, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (variant_id) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data, updated_at=now()', [b.id, img.mime, img.data]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'variant_photo_delete') { await L.q('DELETE FROM site_variant_photos WHERE variant_id=$1', [b.id]); return L.json(200, { ok: true }); }
    if (b.action === 'answer') {
      const price = Math.round(+b.price * 100), d = Math.round(+b.duration); if (!(price >= 0) || !(d > 0)) return L.bad('Tarif et durée requis');
      const r = await L.q("UPDATE requests SET status='quote_sent', admin_price_cents=$2, admin_duration_min=$3, admin_message=$4, answered_at=now(), updated_at=now() WHERE id=$1 RETURNING *", [b.id, price, d, (b.message || '').trim() || null]);
      const rq = r.rows[0]; if (!rq) return L.bad('Demande introuvable', 404);
      const set = await L.settings();
      const raw = (rq.answers || {}).raw || {}; let promo = null;
      if (raw.promo && rq.variant_id) { const pr = await L.checkPromo({ code: raw.promo, email: rq.contact_email, phone: rq.contact_phone, basePrice: await L.basePriceOf(rq.variant_id) }); if (pr.ok) promo = pr; }
      const net = Math.max(0, price - (promo ? promo.amount : 0));
      const dep = set.depositFixed != null ? Math.min(net, set.depositFixed) : Math.round(net * set.depositRate);
      const canPay = !!(rq.variant_id && rq.desired_starts_at && new Date(rq.desired_starts_at).getTime() > Date.now() + 3600000);
      const label = (rq.answers || {}).label || 'votre prestation';
      const when = rq.desired_starts_at ? L.fmtWhen(new Date(rq.desired_starts_at)) : null;
      const btn = canPay ? `<p style="margin:22px 0"><a href="${L.quoteLink(rq.id)}" style="display:inline-block;background:#1A1A1A;color:#FAFAFA;text-decoration:none;padding:14px 26px;border-radius:999px;font-weight:bold">Payer l’acompte et réserver</a></p><p style="font-size:13px;color:#555">Le créneau est réservé dès que l’acompte est payé. Paiement sécurisé par Stripe.</p>`
        : `<p>Pour fixer votre rendez-vous, répondez simplement à cet e-mail ou écrivez-nous sur Instagram @blvn_braids.</p>`;
      await L.sendMail({ to: rq.contact_email, subject: 'Votre tarif Blvn Braids',
        html: L.layout('Votre tarif', `<p>Bonjour ${L.esc(rq.client_name || '')},</p><p>Pour <b>${L.esc(label)}</b>${when ? ' (créneau souhaité : ' + L.esc(when) + ')' : ''} :</p>${L.rowsHtml([['Tarif', L.eur(price)], ...(promo ? [[L.promoLabel(promo), '− ' + L.eur(promo.amount)], ['Total', L.eur(net)]] : []), ['Durée', L.dur(d)], ['Acompte pour réserver', L.eur(dep)], ['Reste à régler le jour J', L.eur(net - dep)]])}${rq.admin_message ? `<p>${L.esc(rq.admin_message)}</p>` : ''}${btn}<p>Blvn Braids</p>`),
        text: `Tarif : ${L.eur(price)}${promo ? ` (${L.promoLabel(promo)} : − ${L.eur(promo.amount)}, total ${L.eur(net)})` : ''}, durée : ${L.dur(d)}, acompte : ${L.eur(dep)}. ${rq.admin_message || ''} ${canPay ? 'Payer l’acompte : ' + L.quoteLink(rq.id) : 'Répondez à cet e-mail pour réserver.'}` });
      return L.json(200, { ok: true });
    }
    if (b.action === 'close') {
      const r = await L.q("UPDATE requests SET status='closed', updated_at=now() WHERE id=$1 AND status <> 'closed' RETURNING *", [b.id]);
      const rq = r.rows[0];
      let sent = false, mailErr = null;
      if (rq && rq.contact_email && b.notify !== false) {
        const label = (rq.answers || {}).label || 'votre demande', msg = String(b.message || '').trim().slice(0, 500);
        sent = await L.sendMail({ to: rq.contact_email, subject: 'Votre demande Blvn Braids',
          html: L.layout('Votre demande n’a pas pu être retenue', `<p>Bonjour ${L.esc(rq.client_name || '')},</p><p>Nous ne pouvons malheureusement pas donner suite à votre demande pour <b>${L.esc(label)}</b>${rq.desired_starts_at ? ' (' + L.esc(L.fmtWhen(new Date(rq.desired_starts_at))) + ')' : ''}.</p>${msg ? `<p>${L.esc(msg)}</p>` : ''}<p><b>Aucun paiement n’a été effectué</b> et aucun créneau n’a été réservé.</p><p>Vous pouvez faire une nouvelle demande sur <a href="${L.ENV.site}" style="color:#1A1A1A">blvnbraids.com</a> ou nous écrire sur Instagram @blvn_braids.</p><p>Blvn Braids</p>`),
          text: `Nous ne pouvons pas donner suite à votre demande pour ${label}. ${msg} Aucun paiement n’a été effectué.` }).then(ok => { if (!ok) mailErr = 'refusé par le service d’e-mails'; return !!ok; }, e => { console.error('refus mail', e); mailErr = String(e.message || e).slice(0, 160); return false; });
      }
      return L.json(200, { ok: true, notified: !!sent, already: !rq, email: rq ? rq.contact_email : null, mailError: mailErr });
    }
    if (b.action === 'variant') {   // durée, prix, référence d’un modèle
      const d = b.duration === '' || b.duration == null ? null : Math.round(+b.duration); const p = b.price === '' || b.price == null ? null : Math.round(+b.price * 100);
      if ((d != null && !(d > 0)) || (p != null && !(p >= 0))) return L.bad('Valeurs invalides');
      await L.q('UPDATE service_variants SET base_duration_min=COALESCE($2, base_duration_min), base_price_cents=COALESCE($3, base_price_cents) WHERE id=$1', [b.id, d, p]);
      await L.q('UPDATE services s SET is_visible=true, is_bookable=true WHERE s.id=(SELECT service_id FROM service_variants WHERE id=$1) AND NOT s.is_visible AND NOT s.is_bookable AND EXISTS (SELECT 1 FROM service_variants v WHERE v.service_id=s.id AND v.base_price_cents IS NOT NULL AND NOT v.is_from_price)', [b.id]);   // une prestation jamais publiée s’affiche dès qu’un de ses modèles a un prix
      const S_OK = ['micro', 'extra_small', 'small', 'medium', 'large', 'extra_large'], L_OK = ['bob', 'shoulder', 'upper_back', 'mid_back', 'lower_back', 'waist', 'hips', 'below_hips'];
      if ('askSize' in b || 'askLen' in b) {   // nouvelle fiche : ce que la cliente choisit, et ce qui est compris dans le prix
        const as = !!b.askSize, al = !!b.askLen;
        await L.q('UPDATE service_variants SET asks_size=$2, asks_length=$3, reference_size=$4, reference_length=$5 WHERE id=$1', [b.id, as, al, as && S_OK.includes(b.refSize) ? b.refSize : null, al && L_OK.includes(b.refLen) ? b.refLen : null]);
      } else await L.q('UPDATE service_variants SET reference_size=COALESCE($2, reference_size), reference_length=COALESCE($3, reference_length) WHERE id=$1', [b.id, b.refSize || null, b.refLen || null]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'hours') {   // [{weekday, starts, ends}]
      await L.q('DELETE FROM working_hours');
      for (const h of b.hours || []) if (h.weekday >= 1 && h.weekday <= 7 && /^\d\d:\d\d$/.test(h.starts) && /^\d\d:\d\d$/.test(h.ends) && h.ends > h.starts) await L.q('INSERT INTO working_hours (weekday, starts_at, ends_at) VALUES ($1,$2,$3)', [h.weekday, h.starts, h.ends]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'feedback_resolve') {   // « C’est réglé » : le point disparaît de « Ce qui coince », et revient seulement si une nouvelle cliente le signale
      const k = String(b.issue || ''); if (!['modele', 'prix', 'date', 'paiement', 'autre'].includes(k)) return L.bad('Point inconnu');
      await L.q('UPDATE site_feedback SET resolved = resolved || to_jsonb($1::text) WHERE issues ? $1 AND NOT (resolved ? $1)', [k]); return L.json(200, { ok: true });
    }
    if (b.action === 'feedback_delete') { await L.q('DELETE FROM site_feedback WHERE key=$1', [String(b.key || '')]); return L.json(200, { ok: true }); }
    if (b.action === 'admin_reminder') {   // rappels de la gérante : délai avant chaque rendez-vous et récap du matin
      const lead = Math.round(+b.lead); if (!(lead >= 0 && lead <= 1440)) return L.bad('Délai invalide');
      await L.q(`INSERT INTO public_settings (key, value) VALUES ('admin_reminder', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`, [JSON.stringify({ lead_minutes: lead, morning: !!b.morning })]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'notice') {   // délai minimum entre la réservation et le rendez-vous
      const h = Math.round(+b.hours); if (!(h >= 0 && h <= 168)) return L.bad('Délai invalide');
      await L.q(`INSERT INTO public_settings (key, value) VALUES ('schedule_margins', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = COALESCE(public_settings.value, '{}'::jsonb) || $1::jsonb`, [JSON.stringify({ min_notice_hours: h })]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'release') {   // libérer un créneau gardé par un paiement en cours
      const cur = (await L.q("SELECT * FROM bookings WHERE id=$1 AND status='held'", [b.id])).rows[0]; if (!cur) return L.json(200, { ok: false });
      if (cur.checkout_ref) { const sess = await L.stripe('/checkout/sessions/' + cur.checkout_ref, null, 'GET').catch(() => ({})); if (sess.payment_status === 'paid') { await L.confirmBooking(cur.id, sess); return L.json(200, { ok: true, paid: true }); }
        await L.stripe('/checkout/sessions/' + cur.checkout_ref + '/expire', {}).catch(() => {}); }
      await L.abandonBooking(cur.id); return L.json(200, { ok: true });
    }
    if (b.action === 'timeoff_reason') {   // écrire ou corriger le motif d’un blocage
      if (!UUID.test(b.id || '')) return L.bad('Blocage introuvable');
      await L.q('UPDATE time_off SET reason=$2 WHERE id=$1', [b.id, String(b.reason || '').trim().slice(0, 120) || null]); return L.json(200, { ok: true });
    }
    if (b.action === 'manual_booking') {   // rendez-vous noté par la gérante (proche, prise de rendez-vous en direct) : aucun acompte, aucun paiement
      const name = String(b.name || '').trim().slice(0, 80); if (!name) return L.bad('Indiquez le nom de la personne');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '') || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time || '')) return L.bad('Indiquez le jour et l’heure');
      const email = String(b.email || '').trim().slice(0, 160); if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return L.bad('L’adresse e-mail n’est pas valide');
      const cat = await L.catalog(); let sv = null, vr = null;
      for (const s of cat.services) { const v = s.variants.find(x => x.id === b.variantId); if (v) { sv = s; vr = v; } }
      if (!vr) return L.bad('Choisissez un modèle');
      const HMx = /^([01]\d|2[0-3]):[0-5]\d$/, hasEnd = HMx.test(b.end || ''), mins = t => +t.slice(0, 2) * 60 + +t.slice(3);
      if (b.end && !hasEnd) return L.bad('L’heure de fin n’est pas valide');
      if (hasEnd && mins(b.end) <= mins(b.time)) return L.bad('L’heure de fin doit être après l’heure de début');
      const duration = hasEnd ? mins(b.end) - mins(b.time) : Math.round(+b.duration || vr.d || 0); if (!(duration >= 15 && duration <= 900)) return L.bad(hasEnd ? 'Le rendez-vous doit durer au moins 15 minutes' : 'Indiquez l’heure de fin : ce modèle n’a pas de durée enregistrée');
      const total = b.price === '' || b.price == null ? (vr.p || 0) : Math.round(+b.price * 100); if (!(total >= 0 && total <= 500000)) return L.bad('Le prix n’est pas valide');
      const startsAt = L.parisDate(b.date, b.time); if (isNaN(startsAt)) return L.bad('Date invalide');
      if (startsAt.getTime() < Date.now() - 30 * 86400000) return L.bad('Cette date est trop ancienne');
      const set = await L.settings(), buf = hasEnd ? 0 : set.margins.buffer_min, endsAt = new Date(startsAt.getTime() + (duration + buf) * 60000);   // heure de fin saisie : le créneau est occupé exactement de l’heure de début à l’heure de fin
      const pol = await L.q("SELECT id, kind FROM policy_versions WHERE published_at IS NOT NULL ORDER BY version DESC");
      const rulesId = (pol.rows.find(r => r.kind === 'rules') || {}).id, cancelId = (pol.rows.find(r => r.kind === 'cancellation') || {}).id;
      if (!rulesId || !cancelId) return L.bad('Les règles du salon ne sont pas publiées', 500);
      const note = String(b.note || '').trim().slice(0, 500), label = `${sv.name} · ${vr.l}`, past = startsAt.getTime() + duration * 60000 < Date.now();
      const hair = b.hair === 'own' || b.hair === 'salon' ? b.hair : '';
      const size = L.SIZES[b.size] ? b.size : '', length = L.LENGTHS[b.length] && b.length !== 'other' ? b.length : '';
      const snapshot = { label, lines: [[label, total]], summary: L.manualSummary({ size, length, hair }), duration, manual: true, collab: !!b.collab, hair, size, length, note, adminReminded: past ? true : undefined };
      try {
        const r = await L.q(`INSERT INTO bookings (service_id, variant_id, status, starts_at, ends_at, duration_min, travel_buffer_min, at_home, contact_email, contact_phone, client_name, client_note, total_cents, deposit_cents, balance_cents, snapshot, rules_version_id, cancellation_version_id, rules_accepted_at, cancellation_accepted_at, idempotency_key, confirmed_at)
          VALUES ($1,$2,'confirmed',$3,$4,$5,$6,false,$7,$8,$9,$10,$11,0,$11,$12,$13,$14, now(), now(), 'man:' || gen_random_uuid(), now()) RETURNING id`,
          [sv.id, vr.id, startsAt, endsAt, duration, buf, email, String(b.phone || '').trim().slice(0, 30), name, note || null, total, JSON.stringify(snapshot), rulesId, cancelId]);
        let mailed = null;   // collab avec e-mail : la personne reçoit le récapitulatif et les conditions à accepter
        if (b.collab && email) { mailed = await L.mailCollab({ id: r.rows[0].id, contact_email: email, client_name: name, starts_at: startsAt, duration_min: duration, total_cents: total, snapshot }).catch(e => { console.error('collab mail', e); return false; });
          await L.q("UPDATE bookings SET snapshot = COALESCE(snapshot,'{}'::jsonb) || jsonb_build_object('collabMail', $2::boolean) WHERE id=$1", [r.rows[0].id, !!mailed]).catch(() => {}); }
        return L.json(200, { ok: true, id: r.rows[0].id, when: L.fmtWhen(startsAt), mailed });
      } catch (e) { if (/bookings_no_overlap/.test(e.message)) return L.bad('Ce créneau chevauche un autre rendez-vous (la marge entre deux rendez-vous compte aussi). Choisissez une autre heure, ou libérez d’abord le créneau.', 409); throw e; }
    }
    if (b.action === 'extra') {
      if (!UUID.test(b.id || '')) return L.bad('Rendez-vous introuvable');
      const label = String(b.label || '').trim().slice(0, 80); if (!label) return L.bad('Indiquez ce que vous ajoutez (ex. : 2 paquets de mèches en plus)');
      const amt = Math.round(+b.amount * 100); if (!(amt > 0 && amt <= 100000)) return L.bad('Indiquez le montant à ajouter');
      const r = await L.q(`UPDATE bookings SET total_cents = total_cents + $2, balance_cents = balance_cents + $2,
          snapshot = jsonb_set(jsonb_set(COALESCE(snapshot,'{}'::jsonb), '{lines}', COALESCE(snapshot->'lines','[]'::jsonb) || jsonb_build_array(jsonb_build_array($3::text, $2::int))), '{extras}', COALESCE(snapshot->'extras','[]'::jsonb) || jsonb_build_array(jsonb_build_object('label', $4::text, 'amount', $2::int, 'at', now())))
        WHERE id=$1 AND status IN ('confirmed','completed') RETURNING total_cents, balance_cents`, [b.id, amt, 'Ajouté sur place · ' + label, label]);
      if (!r.rows[0]) return L.bad('Ce rendez-vous ne peut plus être modifié');
      return L.json(200, { ok: true, total: r.rows[0].total_cents, balance: r.rows[0].balance_cents });
    }
    if (b.action === 'collab_mail') {   // (r)envoyer le récapitulatif et les conditions de la collab
      if (!UUID.test(b.id || '')) return L.bad('Rendez-vous introuvable');
      const bk = (await L.q('SELECT * FROM bookings WHERE id=$1', [b.id])).rows[0]; if (!bk || !(bk.snapshot || {}).collab) return L.bad('Ce rendez-vous n’est pas une collab');
      if (!bk.contact_email) return L.bad('Aucune adresse e-mail pour ce rendez-vous');
      const mailed = await L.mailCollab(bk).catch(() => false);
      await L.q("UPDATE bookings SET snapshot = COALESCE(snapshot,'{}'::jsonb) || jsonb_build_object('collabMail', $2::boolean) WHERE id=$1", [bk.id, !!mailed]);
      return mailed ? L.json(200, { ok: true }) : L.bad('L’e-mail n’a pas pu partir', 502);
    }
    if (b.action === 'collab') {   // noter (ou retirer) qu’un rendez-vous est une collab : prix réduit ou offert
      if (!UUID.test(b.id || '')) return L.bad('Rendez-vous introuvable');
      await L.q("UPDATE bookings SET snapshot = COALESCE(snapshot,'{}'::jsonb) || jsonb_build_object('collab', $2::boolean) WHERE id=$1", [b.id, !!b.on]); return L.json(200, { ok: true });
    }
    if (b.action === 'manual_update') {   // compléter ou corriger un rendez-vous noté par la gérante, tant qu’il n’est pas terminé
      if (!UUID.test(b.id || '')) return L.bad('Rendez-vous introuvable');
      const cur = (await L.q('SELECT * FROM bookings WHERE id=$1', [b.id])).rows[0]; if (!cur || !(cur.snapshot || {}).manual) return L.bad('Seuls les rendez-vous notés par vous peuvent être modifiés ici');
      if (cur.status !== 'confirmed') return L.bad('Ce rendez-vous est terminé ou annulé : il ne peut plus être modifié');
      const sn = cur.snapshot || {}, size = L.SIZES[b.size] ? b.size : '', length = L.LENGTHS[b.length] && b.length !== 'other' ? b.length : '', hair = b.hair === 'own' || b.hair === 'salon' ? b.hair : '';
      const total = b.price === '' || b.price == null ? cur.total_cents : Math.round(+b.price * 100); if (!(total >= cur.deposit_cents && total <= 500000)) return L.bad('Le prix n’est pas valide');
      const note = String(b.note || '').trim().slice(0, 500), extras = (sn.extras || []).reduce((t, x) => t + (+x.amount || 0), 0), base = Math.max(0, total - extras);
      const lines = [[sn.label, base], ...(sn.lines || []).slice(1)];
      await L.q("UPDATE bookings SET total_cents=$2, balance_cents=$2 - deposit_cents, client_note=$3, snapshot = COALESCE(snapshot,'{}'::jsonb) || $4::jsonb WHERE id=$1",
        [cur.id, total, note || null, JSON.stringify({ size, length, hair, note, summary: L.manualSummary({ size, length, hair }), lines })]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'booking_note') {   // note personnelle de la gérante sur n’importe quel rendez-vous (la cliente ne la voit pas)
      if (!UUID.test(b.id || '')) return L.bad('Rendez-vous introuvable'); const note = String(b.note || '').trim().slice(0, 500);
      await L.q("UPDATE bookings SET snapshot = COALESCE(snapshot,'{}'::jsonb) || jsonb_build_object('myNote', $2::text) WHERE id=$1", [b.id, note]); return L.json(200, { ok: true });
    }
    if (b.action === 'manual_note') {   // corriger la note d’un rendez-vous
      if (!UUID.test(b.id || '')) return L.bad('Rendez-vous introuvable'); const note = String(b.note || '').trim().slice(0, 500);
      await L.q("UPDATE bookings SET client_note=$2, snapshot = COALESCE(snapshot,'{}'::jsonb) || jsonb_build_object('note', $2::text) WHERE id=$1", [b.id, note]); return L.json(200, { ok: true });
    }
    if (b.action === 'grid_save') {   // grille de prix et de temps : pour une famille, ou exception pour un modèle
      let scope, scopeId;
      if (b.scope === 'variant') { if (!UUID.test(b.variantId || '')) return L.bad('Modèle introuvable'); scope = 'variant'; scopeId = b.variantId; }
      else { if (!UUID.test(b.serviceId || '')) return L.bad('Prestation introuvable'); scope = 'group'; scopeId = L.gridKey(b.serviceId, String(b.group || '')); }
      const rows = [];
      for (const r of (Array.isArray(b.rows) ? b.rows : []).slice(0, 40)) { const kind = r.kind === 'size' ? 'size' : r.kind === 'length' ? 'length' : null; if (!kind) continue;
        if (!(kind === 'size' ? L.SIZES : L.LENGTHS)[r.k] || r.k === 'other') continue; if (r.price === '' || r.price == null) continue;
        const p = Math.round(+r.price * 100), m = Math.round(+r.min || 0); if (!(p >= 0 && p <= 100000)) return L.bad('Un montant n’est pas valide'); if (!(m >= 0 && m <= 600)) return L.bad('Un temps n’est pas valide (en minutes)');
        rows.push([kind, r.k, p, m]); }
      await L.catalog();   // crée la table au besoin
      await L.q('DELETE FROM site_grid WHERE scope=$1 AND scope_id=$2', [scope, scopeId]);
      for (const [kind, k, p, m] of rows) await L.q('INSERT INTO site_grid (scope, scope_id, kind, k, price_cents, extra_min) VALUES ($1,$2,$3,$4,$5,$6)', [scope, scopeId, kind, k, p, m]);
      return L.json(200, { ok: true, count: rows.length });
    }
    if (b.action === 'grid_copy') {   // reprendre la grille d’une famille sur une autre
      if (!UUID.test(b.serviceId || '') || !UUID.test(b.toServiceId || '')) return L.bad('Famille introuvable');
      const from = L.gridKey(b.serviceId, String(b.group || '')), to = L.gridKey(b.toServiceId, String(b.toGroup || '')); if (from === to) return L.bad('Choisissez une autre famille');
      await L.catalog();
      const src = (await L.q("SELECT kind, k, price_cents, extra_min FROM site_grid WHERE scope='group' AND scope_id=$1", [from])).rows; if (!src.length) return L.bad('Cette grille est vide : enregistrez-la d’abord');
      await L.q("DELETE FROM site_grid WHERE scope='group' AND scope_id=$1", [to]);
      for (const r of src) await L.q("INSERT INTO site_grid (scope, scope_id, kind, k, price_cents, extra_min) VALUES ('group',$1,$2,$3,$4,$5)", [to, r.kind, r.k, r.price_cents, r.extra_min]);
      return L.json(200, { ok: true, count: src.length });
    }
    if (b.action === 'hair_mode') {   // mèches incluses ou non dans le prix de la prestation
      const mode = ['no', 'incl', 'na'].includes(b.mode) ? b.mode : null; if (!mode) return L.bad('Choix invalide');
      const svc = (await L.q('SELECT id FROM services WHERE id=$1', [b.serviceId])).rows[0]; if (!svc) return L.bad('Prestation introuvable', 404);
      await L.q(`INSERT INTO public_settings (key, value) VALUES ('hair_modes', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = COALESCE(public_settings.value, '{}'::jsonb) || $1::jsonb`, [JSON.stringify({ [svc.id]: mode })]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'hair_add') {   // mèches fournies : prix propre à un modèle (ou à toute sa famille)
      const label = String(b.label || '').trim().slice(0, 60); if (!label) return L.bad('Indiquez la matière des mèches');
      const texture = String(b.texture || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      const price = b.price === '' || b.price == null ? null : Math.round(+b.price * 100); if (price != null && !(price >= 0 && price <= 200000)) return L.bad('Le prix n’est pas valide');
      const unit = String(b.unit || '').trim().toLowerCase().slice(0, 20), sug = unit && +b.suggested >= 1 ? Math.min(40, Math.round(+b.suggested)) : null;
      if (!UUID.test(b.variantId || '')) return L.bad('Modèle introuvable');
      await L.catalog();   // crée la table au besoin
      const me = (await L.q('SELECT id, service_id, grp FROM service_variants WHERE id=$1', [b.variantId])).rows[0]; if (!me) return L.bad('Modèle introuvable');
      const ids = b.scope === 'group' ? (await L.q('SELECT id FROM service_variants WHERE service_id=$1 AND COALESCE(grp, \'\') = COALESCE($2, \'\')', [me.service_id, me.grp])).rows.map(x => x.id) : b.scope === 'service' ? (await L.q('SELECT id FROM service_variants WHERE service_id=$1', [me.service_id])).rows.map(x => x.id) : [me.id];
      for (const id of ids) {
        const ex = (await L.q('SELECT id FROM site_variant_hair WHERE variant_id=$1 AND lower(label)=lower($2) AND lower(texture)=lower($3)', [id, label, texture])).rows[0];
        if (ex) await L.q('UPDATE site_variant_hair SET price_cents=$2, unit_label=$3, suggested=$4 WHERE id=$1', [ex.id, price, unit, sug]);
        else await L.q('INSERT INTO site_variant_hair (variant_id, label, price_cents, unit_label, suggested, texture, sort_order) VALUES ($1,$2,$3,$4,$5,$6, (SELECT COALESCE(max(sort_order),0)+1 FROM site_variant_hair WHERE variant_id=$1))', [id, label, price, unit, sug, texture]);
      }
      return L.json(200, { ok: true, count: ids.length });
    }
    if (b.action === 'hair_save') {
      if (!UUID.test(b.id || '')) return L.bad('Ligne introuvable');
      const label = String(b.label || '').trim().slice(0, 60); if (!label) return L.bad('Indiquez le type de mèches');
      const price = b.price === '' || b.price == null ? null : Math.round(+b.price * 100); if (price != null && !(price >= 0 && price <= 200000)) return L.bad('Le prix n’est pas valide');
      const sug = +b.suggested >= 1 ? Math.min(40, Math.round(+b.suggested)) : null;
      await L.q("UPDATE site_variant_hair SET label=$2, price_cents=$3, suggested = CASE WHEN unit_label <> '' THEN $4::int ELSE NULL END, texture=$5 WHERE id=$1", [b.id, label, price, sug, String(b.texture || '').replace(/\s+/g, ' ').trim().slice(0, 60)]); return L.json(200, { ok: true });
    }
    if (b.action === 'hair_delete') { if (!UUID.test(b.id || '')) return L.bad('Ligne introuvable'); await L.q('DELETE FROM site_variant_hair WHERE id=$1', [b.id]); return L.json(200, { ok: true }); }
    if (b.action === 'timeoff_remove') {   // retirer un blocage précis (id) ou tous ceux d’un jour
      if (b.id) { if (!UUID.test(b.id)) return L.bad('Blocage introuvable'); await L.q('DELETE FROM time_off WHERE id=$1', [b.id]); return L.json(200, { ok: true }); }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return L.bad('Date invalide'); await L.q('DELETE FROM time_off WHERE during && tstzrange($1,$2)', [L.parisDate(b.date, '00:00'), new Date(L.parisDate(b.date, '23:59').getTime() + 60000)]); return L.json(200, { ok: true });
    }
    if (b.action === 'timeoff') {   // bloquer une journée entière, ou seulement d’une heure à une autre
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return L.bad('Date invalide');
      const HM = /^([01]\d|2[0-3]):[0-5]\d$/, from = b.from || '00:00', to = b.to || '24:00';
      if (!HM.test(from) || !(HM.test(to) || to === '24:00')) return L.bad('Heures invalides');
      if (to <= from) return L.bad('L’heure de fin doit être après l’heure de début');
      const a = L.parisDate(b.date, from), z = to === '24:00' ? new Date(L.parisDate(b.date, '23:59').getTime() + 60000) : L.parisDate(b.date, to);
      if (from === '00:00' && to === '24:00') await L.q('DELETE FROM time_off WHERE during && tstzrange($1,$2)', [a, z]);   // une journée entière remplace les blocages partiels
      await L.q('INSERT INTO time_off (during, reason) VALUES (tstzrange($1,$2), $3)', [a, z, String(b.reason || '').trim().slice(0, 120) || null]); return L.json(200, { ok: true });
    }
    /* --- Galerie --- */
    if (b.action === 'gallery_add') {
      const img = L.parseImage(b.image), title = String(b.title || '').trim().slice(0, 80);
      if (!img) return L.bad('Photo invalide ou trop lourde'); if (!title) return L.bad('Donnez un titre à la photo');
      await L.q('INSERT INTO site_gallery (title, category, description, mime, data) VALUES ($1,$2,$3,$4,$5)', [title, String(b.category || '').trim().slice(0, 40) || null, String(b.description || '').trim().slice(0, 300) || null, img.mime, img.data]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'gallery_delete') { await L.q('DELETE FROM site_gallery WHERE id=$1', [b.id]); return L.json(200, { ok: true }); }
    /* --- Avis --- */
    if (b.action === 'review_add') {
      const author = String(b.author || '').trim().slice(0, 60), comment = String(b.comment || '').trim().slice(0, 600), n = Math.round(+b.rating);
      if (!author || !comment || !(n >= 1 && n <= 5)) return L.bad('Prénom, note et commentaire requis');
      await L.q("INSERT INTO site_reviews (author, rating, comment, status, source) VALUES ($1,$2,$3,'published','admin')", [author, n, comment]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'review_status') { if (!['published', 'hidden'].includes(b.status)) return L.bad('Statut invalide'); await L.q('UPDATE site_reviews SET status=$2 WHERE id=$1', [b.id, b.status]); return L.json(200, { ok: true }); }
    if (b.action === 'review_reply') { await L.q('UPDATE site_reviews SET admin_reply=$2 WHERE id=$1', [b.id, String(b.reply || '').trim().slice(0, 400) || null]); return L.json(200, { ok: true }); }
    if (b.action === 'review_delete') { await L.q('DELETE FROM site_reviews WHERE id=$1', [b.id]); await L.q('DELETE FROM site_review_likes WHERE review_id=$1', [b.id]); await L.q('DELETE FROM site_review_replies WHERE review_id=$1', [b.id]); return L.json(200, { ok: true }); }
    if (b.action === 'review_like') {   // le « j’aime » de la gérante, affiché « Aimé par blvn_braids »
      if (!UUID.test(b.id || '')) return L.bad('Avis introuvable');
      if (b.on) await L.q("INSERT INTO site_review_likes (review_id, voter) VALUES ($1,'admin') ON CONFLICT DO NOTHING", [b.id]); else await L.q("DELETE FROM site_review_likes WHERE review_id=$1 AND voter='admin'", [b.id]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'reply_status') { if (!UUID.test(b.id || '')) return L.bad('Commentaire introuvable'); await L.q("UPDATE site_review_replies SET status='published' WHERE id=$1", [b.id]); return L.json(200, { ok: true }); }
    if (b.action === 'reply_delete') { if (!UUID.test(b.id || '')) return L.bad('Commentaire introuvable'); await L.q('DELETE FROM site_review_replies WHERE id=$1', [b.id]); return L.json(200, { ok: true }); }
    /* --- Prestations et modèles : ajout, renommage, masquage, suppression --- */
    const slugify = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'modele';
    const SIZE_OK = ['micro', 'extra_small', 'small', 'medium', 'large', 'extra_large'], LEN_OK = ['bob', 'shoulder', 'upper_back', 'mid_back', 'lower_back', 'waist', 'hips', 'below_hips'];
    if (b.action === 'variant_add') {
      const label = String(b.label || '').trim().slice(0, 80); if (!label) return L.bad('Donnez un nom au modèle');
      const svc = (await L.q('SELECT id FROM services WHERE id=$1', [b.serviceId])).rows[0]; if (!svc) return L.bad('Prestation introuvable', 404);
      const p = b.price === '' || b.price == null ? null : Math.round(+b.price * 100), d = b.duration === '' || b.duration == null ? null : Math.round(+b.duration);
      if ((p != null && !(p >= 0)) || (d != null && !(d > 0))) return L.bad('Prix ou durée invalide');
      const ord = (await L.q('SELECT COALESCE(MAX(sort_order),0)+1 AS n FROM service_variants WHERE service_id=$1', [svc.id])).rows[0].n;
      const insV = await L.q(`INSERT INTO service_variants (service_id, slug, grp, label, base_price_cents, base_duration_min, asks_size, asks_length, reference_size, reference_length, is_visible, sort_order)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,$11) RETURNING id`,
        [svc.id, slugify(label) + '-' + L.crypto.randomBytes(3).toString('hex'), String(b.group || '').trim().slice(0, 60), label, p, d, !!b.askSize, !!b.askLen,
         b.askSize && SIZE_OK.includes(b.refSize) ? b.refSize : null, b.askLen && LEN_OK.includes(b.refLen) ? b.refLen : null, ord]);
      if (p != null && insV.rows && insV.rows[0]) await L.q('UPDATE services s SET is_visible=true, is_bookable=true WHERE s.id=(SELECT service_id FROM service_variants WHERE id=$1) AND NOT s.is_visible AND NOT s.is_bookable AND EXISTS (SELECT 1 FROM service_variants v WHERE v.service_id=s.id AND v.base_price_cents IS NOT NULL AND NOT v.is_from_price)', [insV.rows[0].id]);   // une prestation jamais publiée s’affiche dès qu’un de ses modèles a un prix
      return L.json(200, { ok: true });
    }
    if (b.action === 'variant_meta') {   // nom, famille et prestation d’un modèle
      const label = String(b.label || '').trim().slice(0, 80); if (!label) return L.bad('Nom requis');
      const cur = (await L.q('SELECT service_id FROM service_variants WHERE id=$1', [b.id])).rows[0]; if (!cur) return L.bad('Modèle introuvable', 404);
      const sid = b.serviceId || cur.service_id;
      if (sid !== cur.service_id && !(await L.q('SELECT 1 FROM services WHERE id=$1', [sid])).rows[0]) return L.bad('Prestation introuvable');
      const moved = sid !== cur.service_id;
      await L.q(`UPDATE service_variants SET label=$2, grp=$3, service_id=$4${moved ? ', sort_order=(SELECT COALESCE(MAX(sort_order),0)+1 FROM service_variants WHERE service_id=$4)' : ''} WHERE id=$1`, [b.id, label, String(b.group || '').trim().slice(0, 60), sid]);
      return L.json(200, { ok: true, moved });
    }
    if (b.action === 'variant_rename') { const label = String(b.label || '').trim().slice(0, 80); if (!label) return L.bad('Nom requis'); await L.q('UPDATE service_variants SET label=$2 WHERE id=$1', [b.id, label]); return L.json(200, { ok: true }); }
    if (b.action === 'variant_visible') { await L.q('UPDATE service_variants SET is_visible=$2 WHERE id=$1', [b.id, !!b.visible]); return L.json(200, { ok: true }); }
    if (b.action === 'variant_delete') {
      try { await L.q('DELETE FROM service_variants WHERE id=$1', [b.id]); return L.json(200, { ok: true, deleted: true }); }
      catch (e) { if (e.code === '23503') { await L.q('UPDATE service_variants SET is_visible=false WHERE id=$1', [b.id]); return L.json(200, { ok: true, deleted: false }); } throw e; }
    }
    if (b.action === 'family_visible') {   // afficher ou masquer tous les modèles d’une famille
      const r = await L.q("UPDATE service_variants SET is_visible=$3 WHERE service_id=$1 AND COALESCE(grp,'')=$2", [b.serviceId, String(b.group || ''), !!b.visible]); return L.json(200, { ok: true, count: r.rowCount || 0 });
    }
    if (b.action === 'family_delete') {   // supprimer une famille : chaque modèle est supprimé, ou masqué s’il a déjà des réservations
      const vs = (await L.q("SELECT id FROM service_variants WHERE service_id=$1 AND COALESCE(grp,'')=$2", [b.serviceId, String(b.group || '')])).rows; let deleted = 0, hidden = 0;
      for (const v of vs) { try { await L.q('DELETE FROM service_variants WHERE id=$1', [v.id]); deleted++; } catch (e) { if (e.code !== '23503') throw e; await L.q('UPDATE service_variants SET is_visible=false WHERE id=$1', [v.id]); hidden++; } }
      return L.json(200, { ok: true, deleted, hidden });
    }
    if (b.action === 'service_delete') {   // supprimer une prestation : impossible si elle a déjà des réservations (elle est alors masquée)
      try { await L.q('DELETE FROM services WHERE id=$1', [b.id]); return L.json(200, { ok: true, deleted: true }); }
      catch (e) { if (e.code === '23503') { await L.q('UPDATE services SET is_visible=false WHERE id=$1', [b.id]); return L.json(200, { ok: true, deleted: false }); } throw e; }
    }
    if (b.action === 'service_add') {
      const name = String(b.name || '').trim().slice(0, 60); if (!name) return L.bad('Donnez un nom à la prestation');
      const cat = (await L.q('SELECT id FROM service_categories WHERE slug=$1', [b.category])).rows[0]; if (!cat) return L.bad('Catégorie introuvable');
      const ord = (await L.q('SELECT COALESCE(MAX(sort_order),0)+1 AS n FROM services')).rows[0].n;
      await L.q("INSERT INTO services (category_id, slug, name, is_visible, is_bookable, home_allowed, menu_template, sort_order) VALUES ($1,$2,$3,false,false,true,'coiffure',$4)",
        [cat.id, slugify(name) + '-' + L.crypto.randomBytes(3).toString('hex'), name, ord]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'supplements') {   // suppléments de prix selon la grosseur et la longueur, pour une prestation
      const svc = (await L.q('SELECT id FROM services WHERE id=$1', [b.serviceId])).rows[0]; if (!svc) return L.bad('Prestation introuvable', 404);
      const rows = [];
      for (const [kind, ok, src] of [['size', SIZE_OK, b.size || {}], ['length', LEN_OK, b.length || {}]])
        for (const k of ok) { const v = src[k]; if (v === '' || v == null) continue; const c = Math.round(+v * 100); if (!(c >= 0)) return L.bad('Montant invalide'); rows.push([kind, k, c]); }
      await L.q("DELETE FROM adjustment_rules WHERE service_id=$1 AND kind IN ('size','length')", [svc.id]);
      for (const [kind, k, c] of rows) await L.q(`INSERT INTO adjustment_rules (service_id, kind, ${kind}, supplement_cents) VALUES ($1,$2,$3,$4)`, [svc.id, kind, k, c]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'push_subscribe') {
      const sub = b.sub || {}; if (!sub.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys) return L.bad('Abonnement invalide');
      await L.q('INSERT INTO push_subs (endpoint, sub, label) VALUES ($1,$2,$3) ON CONFLICT (endpoint) DO UPDATE SET sub=EXCLUDED.sub, label=EXCLUDED.label', [sub.endpoint, JSON.stringify(sub), String(b.label || '').slice(0, 80)]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'push_unsubscribe') { await L.q('DELETE FROM push_subs WHERE endpoint=$1', [String(b.endpoint || '')]); return L.json(200, { ok: true }); }
    if (b.action === 'push_test') { await L.notify('Notifications activées 🔔', 'Vous serez prévenue à chaque demande, réservation ou annulation.', '/gestion'); return L.json(200, { ok: true }); }
    if (b.action === 'option_add') {   // nouvelle option : case à cocher (flat) ou quantité (per_unit)
      const label = String(b.label || '').trim().slice(0, 120); if (!label) return L.bad('Donnez un nom à l’option');
      const kind = b.kind === 'per_unit' ? 'per_unit' : 'flat', unit = kind === 'per_unit' ? (String(b.unit || '').trim().slice(0, 30) || 'unité') : null;
      const pc = b.price === '' || b.price == null ? null : Math.round(+b.price * 100), dm = b.duration === '' || b.duration == null ? 0 : Math.round(+b.duration);
      if ((pc != null && !(pc >= 0)) || !(dm >= 0)) return L.bad('Prix ou durée invalide');
      const svc = (await L.q('SELECT id FROM services WHERE id=$1', [b.serviceId])).rows[0]; if (!svc) return L.bad('Prestation introuvable', 404);
      let gid = b.groupId;
      if (!gid || gid === '__new') {
        const gl = String(b.groupLabel || '').trim().slice(0, 80) || 'Suppléments';
        gid = (await L.q(`INSERT INTO option_groups (service_id, slug, label, kind, required, sort_order, is_visible) VALUES ($1,$2,$3,'multi',false,(SELECT COALESCE(MAX(sort_order),0)+1 FROM option_groups WHERE service_id=$1),true) RETURNING id`, [svc.id, slugify(gl) + '-' + L.crypto.randomBytes(3).toString('hex'), gl])).rows[0].id;
      } else if (!(await L.q("SELECT 1 FROM option_groups WHERE id=$1 AND service_id=$2 AND kind IN ('multi','single')", [gid, svc.id])).rows[0]) return L.bad('Bloc introuvable');
      const ins = await L.q(`INSERT INTO service_options (group_id, slug, label, kind, unit_label, price_cents, extra_duration_min, sort_order, is_visible) VALUES ($1,$2,$3,$4,$5,$6,$7,(SELECT COALESCE(MAX(sort_order),0)+1 FROM service_options WHERE group_id=$1),true) RETURNING id`,
        [gid, slugify(label) + '-' + L.crypto.randomBytes(3).toString('hex'), label, kind, unit, pc, dm]);
      const ask = String(b.ask || '').replace(/\s+/g, ' ').trim().slice(0, 160), own = !!b.own, oid = ((ins.rows || [])[0] || {}).id;   // précision demandée à la cliente ; elle peut apporter les siens
      const fq = kind === 'per_unit' ? Math.min(99, Math.max(0, Math.round(+b.freeQty || 0))) : 0;   // nombre offert (ex. : les 2 premiers paquets)
      if (oid && (ask || own || fq)) await L.q('INSERT INTO site_option_meta (option_id, ask, own_ok, free_qty) VALUES ($1,$2,$3,$4) ON CONFLICT (option_id) DO UPDATE SET ask=EXCLUDED.ask, own_ok=EXCLUDED.own_ok, free_qty=EXCLUDED.free_qty', [oid, ask, own, fq]);
      return L.json(200, { ok: true });
    }
    if (b.action === 'option_delete') { await L.q('DELETE FROM service_options WHERE id=$1', [b.id]); await L.q('DELETE FROM site_option_meta WHERE option_id=$1', [b.id]).catch(() => {}); await L.q('DELETE FROM option_groups g WHERE g.id=$1 AND NOT EXISTS (SELECT 1 FROM service_options o WHERE o.group_id=g.id)', [b.groupId || null]).catch(() => {}); return L.json(200, { ok: true }); }
    if (b.action === 'options_save') {   // tarifs des options et suppléments (cases à cocher, quantités)
      const cents = v => v === '' || v == null ? null : Math.round(+v * 100), mins = v => v === '' || v == null ? null : Math.round(+v);
      for (const o of (b.options || []).slice(0, 200)) {
        const pc = cents(o.price), dm = mins(o.duration), lb = String(o.label || '').trim().slice(0, 120);
        if ((pc != null && !(pc >= 0)) || (dm != null && !(dm >= 0))) return L.bad('Prix ou durée invalide');
        await L.q('UPDATE service_options SET price_cents=$2, extra_duration_min=$3, label=COALESCE(NULLIF($4,\'\'), label), is_visible=$5 WHERE id=$1', [o.id, pc, dm, lb, o.visible !== false]);
        if (o.ask !== undefined || o.own !== undefined) await L.q('INSERT INTO site_option_meta (option_id, ask, own_ok, free_qty) VALUES ($1,$2,$3,$4) ON CONFLICT (option_id) DO UPDATE SET ask=EXCLUDED.ask, own_ok=EXCLUDED.own_ok, free_qty=EXCLUDED.free_qty', [o.id, String(o.ask || '').replace(/\s+/g, ' ').trim().slice(0, 160), !!o.own, Math.min(99, Math.max(0, Math.round(+o.freeQty || 0)))]);
      }
      for (const g of (b.groups || []).slice(0, 100)) {
        const pc = cents(g.price); if (pc != null && !(pc >= 0)) return L.bad('Prix invalide');
        await L.q('UPDATE option_groups SET price_cents=$2 WHERE id=$1', [g.id, pc]);
      }
      return L.json(200, { ok: true });
    }
    if (b.action === 'service_visible') {
      if (b.visible) {   // la base refuse d’afficher une prestation sans aucun modèle avec un prix : on le dit clairement
        const ok = (await L.q('SELECT 1 FROM service_variants WHERE service_id=$1 AND base_price_cents IS NOT NULL AND NOT is_from_price LIMIT 1', [b.id])).rows[0];
        if (!ok) return L.bad('Ajoutez d’abord à cette prestation un modèle avec un prix : elle pourra ensuite être affichée.');
        await L.q('UPDATE services SET is_visible=true, is_bookable=true WHERE id=$1', [b.id]);
      } else await L.q('UPDATE services SET is_visible=false WHERE id=$1', [b.id]);
      return L.json(200, { ok: true });
    }
    return L.bad('Action inconnue');
  } catch (e) { console.error(e);
    if (/sans tarif exact/.test(String(e && e.message))) return L.bad('Ajoutez d’abord à cette prestation un modèle avec un prix : elle pourra ensuite être affichée.');
    return L.bad('Erreur administration', 500); }
};
