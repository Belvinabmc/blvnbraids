/* Collab : la personne lit le récapitulatif et accepte les conditions depuis le lien reçu par e-mail. */
const L = require('./_lib');
const page = (title, inner) => ({ statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  body: `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${L.esc(title)} – Blvn Braids</title></head>
<body style="margin:0;background:#FF5A5F;font-family:Arial,Helvetica,sans-serif;color:#1A1A1A;padding:20px"><div style="max-width:480px;margin:30px auto;background:#FAFAFA;border-radius:22px;padding:28px">
<p style="margin:0 0 4px;font-size:26px;font-style:italic">Blvn Braids</p><p style="margin:0 0 22px;font-size:11px;letter-spacing:.3em">HAIRSTYLIST</p>
<h1 style="font-size:22px;font-weight:normal;margin:0 0 14px">${L.esc(title)}</h1>${inner}
<p style="margin-top:22px;font-size:14px"><a href="${L.ENV.site}" style="color:#1A1A1A">blvnbraids.com</a> · Instagram <a href="https://ig.me/m/blvn_braids" style="color:#1A1A1A">@blvn_braids</a></p></div></body></html>` });
const row = (k, v) => `<tr><td style="padding:7px 0;color:#555;border-bottom:1px solid #e5e5e5">${L.esc(k)}</td><td style="padding:7px 0;text-align:right;font-weight:bold;border-bottom:1px solid #e5e5e5">${L.esc(v)}</td></tr>`;
exports.handler = async ev => {
  const qs = ev.queryStringParameters || {}; let id = qs.b, t = qs.t, ok = false;
  if (ev.httpMethod === 'POST') { const f = new URLSearchParams(ev.isBase64Encoded ? Buffer.from(ev.body || '', 'base64').toString() : (ev.body || '')); id = f.get('b'); t = f.get('t'); ok = f.get('accept') === '1'; }
  if (!id || !t || !L.sameSecret(String(t), L.collabToken(id))) return page('Lien invalide', '<p>Ce lien n’est pas valide. Répondez à l’e-mail reçu ou écrivez-nous sur Instagram.</p>');
  try {
    const b = (await L.q('SELECT * FROM bookings WHERE id=$1', [id])).rows[0];
    if (!b || !(b.snapshot || {}).collab) return page('Rendez-vous introuvable', '<p>Ce rendez-vous n’existe pas ou plus.</p>');
    if (b.status === 'cancelled') return page('Rendez-vous annulé', '<p>Ce rendez-vous a été annulé.</p>');
    const terms = `<ul style="padding-left:18px">${L.COLLAB_TERMS.map(x => `<li style="margin-bottom:6px">${x}</li>`).join('')}</ul>`, recap = `<table style="width:100%;border-collapse:collapse;font-size:15px">${L.collabRows(b).map(r => row(r[0], r[1])).join('')}</table>`;
    const done = (b.snapshot || {}).collabAccepted;
    if (done) return page('Conditions acceptées', `<p>Merci ${L.esc(b.client_name || '')}, vous avez accepté les conditions de la collab.</p>${recap}<p style="margin-top:16px"><b>Conditions acceptées :</b></p>${terms}`);
    if (!ok) return page('Votre collab avec Blvn Braids', `<p>Bonjour ${L.esc(b.client_name || '')}, voici le récapitulatif de votre rendez-vous :</p>${recap}<p style="margin-top:18px"><b>Les conditions de la collab</b></p>${terms}
<form method="post" action="/api/collab"><input type="hidden" name="b" value="${L.esc(id)}"><input type="hidden" name="t" value="${L.esc(t)}"><input type="hidden" name="accept" value="1"><button type="submit" style="width:100%;margin-top:12px;padding:15px;border-radius:999px;border:2px solid #1A1A1A;background:#1A1A1A;color:#FAFAFA;font-size:16px;font-weight:bold;cursor:pointer">J’accepte ces conditions</button></form>
<p style="font-size:14px;margin-top:14px">Pas d’accord, ou une question ? Répondez à l’e-mail reçu ou écrivez-nous sur Instagram avant le rendez-vous.</p>`);
    await L.q("UPDATE bookings SET snapshot = COALESCE(snapshot,'{}'::jsonb) || jsonb_build_object('collabAccepted', jsonb_build_object('at', now(), 'ip', $2::text)) WHERE id=$1", [id, String(L.clientIp(ev) || '').slice(0, 60)]);
    const sent = await L.mailCollabAccepted(b).catch(e => { console.error(e); return { client: false, admin: false }; });   // confirmation avec tous les détails : à elle et à vous
    await L.q("UPDATE bookings SET snapshot = COALESCE(snapshot,'{}'::jsonb) || jsonb_build_object('collabConfirmMail', $2::boolean) WHERE id=$1", [id, !!sent.client]).catch(() => {});
    await L.notify('Collab : conditions acceptées', `${b.client_name || 'La personne'} · ${L.fmtWhen(new Date(b.starts_at))}`, '/gestion?tab=plan').catch(() => {});
    return page('Merci, c’est noté', `<p>Vous avez accepté les conditions de la collab. ${sent.client ? 'Un e-mail de confirmation avec tous les détails vient de vous être envoyé.' : 'Gardez cette page comme récapitulatif.'} À très vite !</p>${recap}<p style="margin-top:16px"><b>Conditions acceptées :</b></p>${terms}`);
  } catch (e) { console.error(e); return page('Un souci technique', '<p>Réessayez dans un instant, ou écrivez-nous sur Instagram.</p>'); }
};
