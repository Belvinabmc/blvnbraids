/* Contenu public du site : galerie et avis publiés. En POST : une cliente dépose un avis (publié après validation par la gérante). */
const L = require('./_lib');
exports.handler = async ev => {
  try {
    await L.ensureSite();
    if (ev.httpMethod === 'POST') {
      let b; try { b = JSON.parse(ev.body || '{}'); } catch { return L.bad('Requête illisible'); }
      if (b.website) return L.json(200, { ok: true });   // piège à robots
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (b.kind === 'like') {   // « j’aime » sur un avis : un par appareil
        const voter = String(b.voter || '');
        if (!UUID.test(b.id || '') || !/^[a-z0-9]{8,40}$/i.test(voter) || voter === 'admin') return L.bad('Demande invalide');
        if (await L.tooMany('like:' + L.clientIp(ev), 60, 10)) return L.bad('Trop de clics, réessayez dans quelques minutes', 429);
        if (b.on) await L.q("INSERT INTO site_review_likes (review_id, voter) SELECT id, $2 FROM site_reviews WHERE id=$1 AND status='published' ON CONFLICT DO NOTHING", [b.id, voter]);
        else await L.q('DELETE FROM site_review_likes WHERE review_id=$1 AND voter=$2', [b.id, voter]);
        const n = (await L.q('SELECT count(*)::int AS n FROM site_review_likes WHERE review_id=$1', [b.id])).rows[0].n;
        return L.json(200, { ok: true, likes: n });
      }
      if (b.kind === 'reply') {   // commentaire d’une cliente sous un avis : publié après validation par la gérante
        const author = String(b.author || '').trim().slice(0, 60), comment = String(b.comment || '').trim().slice(0, 400);
        if (!UUID.test(b.id || '')) return L.bad('Avis introuvable');
        if (author.length < 2 || comment.length < 2) return L.bad('Indiquez votre prénom et votre commentaire');
        if (await L.tooMany('reply:' + L.clientIp(ev), 6, 30)) return L.bad('Trop de commentaires en peu de temps, réessayez plus tard', 429);
        const rv = (await L.q("SELECT author FROM site_reviews WHERE id=$1 AND status='published'", [b.id])).rows[0]; if (!rv) return L.bad('Avis introuvable');
        await L.q("INSERT INTO site_review_replies (review_id, author, comment, status) VALUES ($1,$2,$3,'pending')", [b.id, author, comment]);
        await L.notify('Nouveau commentaire à valider', `${author} · « ${comment.slice(0, 90)} »`, '/gestion?tab=content').catch(() => {});
        if (L.ENV.adminEmail) await L.sendMail({ to: L.ENV.adminEmail, subject: 'Nouveau commentaire à valider',
          html: L.layout('Nouveau commentaire à valider', L.rowsHtml([['De', author], ['Sous l’avis de', rv.author]]) + `<p>« ${L.esc(comment)} »</p><p>Publiez-le ou supprimez-le depuis votre gestion, onglet « Galerie et avis ».</p>`), text: `Commentaire de ${author} sous l’avis de ${rv.author} : ${comment}` }).catch(() => {});
        return L.json(200, { ok: true });
      }
      if (b.kind === 'feedback') {   // mini-questionnaire après la réservation : anonyme, 1 à 3 touchers
        const n = Math.round(+b.rating), key = String(b.key || ''), ISSUES = ['modele', 'prix', 'date', 'paiement', 'autre'];
        if (!(n >= 1 && n <= 4) || !/^[a-z0-9]{8,40}$/i.test(key)) return L.bad('Réponse invalide');
        const issues = (Array.isArray(b.issues) ? b.issues : []).filter(x => ISSUES.includes(x)).slice(0, 5), comment = String(b.comment || '').trim().slice(0, 500) || null;
        const recent = await L.q("SELECT count(*)::int AS n FROM site_feedback WHERE created_at > now() - interval '1 hour'");
        if (recent.rows[0].n >= 80) return L.json(200, { ok: true });
        await L.q(`INSERT INTO site_feedback (key, rating, issues, comment, stage) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (key) DO UPDATE SET rating=EXCLUDED.rating, issues=EXCLUDED.issues, comment=EXCLUDED.comment, updated_at=now()`, [key, n, JSON.stringify(issues), comment, b.stage === 'request' ? 'request' : 'booking']);
        return L.json(200, { ok: true });
      }
      const author = String(b.author || '').trim().slice(0, 60), comment = String(b.comment || '').trim().slice(0, 600), n = Math.round(+b.rating);
      if (author.length < 2 || comment.length < 5 || !(n >= 1 && n <= 5)) return L.bad('Indiquez votre prénom, une note et un commentaire');
      const recent = await L.q("SELECT count(*)::int AS n FROM site_reviews WHERE source='client' AND created_at > now() - interval '1 hour'");
      if (recent.rows[0].n >= 20) return L.bad('Trop d’avis reçus pour le moment, réessayez plus tard', 429);
      await L.q("INSERT INTO site_reviews (author, rating, comment, status, source) VALUES ($1,$2,$3,'pending','client')", [author, n, comment]);
      if (L.ENV.adminEmail) await L.sendMail({ to: L.ENV.adminEmail, subject: 'Nouvel avis à valider',
        html: L.layout('Nouvel avis à valider', L.rowsHtml([['De', author], ['Note', n + ' / 5']]) + `<p>« ${L.esc(comment)} »</p><p>Publiez-le ou supprimez-le depuis l’administration, onglet « Galerie et avis ».</p>`), text: `Avis de ${author} (${n}/5) : ${comment}` }).catch(() => {});
      return L.json(200, { ok: true });
    }
    const [g, r, lk, rp] = await Promise.all([
      L.q('SELECT id, title, category, description FROM site_gallery ORDER BY sort_order, created_at DESC LIMIT 60'),
      L.q("SELECT id, author, rating, comment, admin_reply FROM site_reviews WHERE status='published' ORDER BY created_at DESC LIMIT 60"),
      L.q("SELECT review_id, count(*)::int AS n, bool_or(voter = 'admin') AS owner FROM site_review_likes GROUP BY review_id"),
      L.q("SELECT review_id, author, comment FROM site_review_replies WHERE status='published' ORDER BY created_at LIMIT 400"),
    ]);
    const reviews = r.rows.map(x => { const k = lk.rows.find(y => y.review_id === x.id) || {}; return { ...x, likes: k.n || 0, owner_liked: !!k.owner, replies: rp.rows.filter(y => y.review_id === x.id).map(y => ({ author: y.author, comment: y.comment })) }; });
    return L.json(200, { gallery: g.rows, reviews }, { 'cache-control': 'public, max-age=30' });
  } catch (e) { console.error(e); return L.bad('Contenu indisponible', 500); }
};
