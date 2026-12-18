// backend/routes/retractation.js
//
// Fonction de rétractation en ligne (obligatoire depuis le 19/06/2026,
// directive (UE) 2023/2673 transposée par l'ordonnance n° 2026-2 et le décret n° 2026-3).
// Décision du 18/12/2026.
//
// POST /api/retractation  { nom, reference, email }
//  - retrouve la commande particulier (référence + e-mail de la commande) ;
//  - note la date de rétractation dans Notion (colonne « Rétractation ») ;
//  - arrête la génération des photos pas encore commencées (« Annulé ») ;
//    la livraison et la vidéo sont ignorées par les tâches automatiques ;
//  - envoie au client un accusé de réception (contenu, date et heure) ;
//  - prévient Évidence (contact@) pour le remboursement, fait à la main dans Stripe.
// Les abonnements professionnels ne sont pas concernés.

const express = require('express');
const axios = require('axios');
const { masquerEmail } = require('./masquage');

const router = express.Router();

const EMAIL_EVIDENCE = 'contact@evidence-homestaging.fr';
const DELAI_JOURS = 14;

function notionHeaders() {
  return {
    'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
    'Notion-Version': '2022-06-28',
    'Content-Type': 'application/json',
  };
}

const echapper = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const dateHeureFr = (d) => new Date(d).toLocaleString('fr-FR', {
  day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris',
});

async function envoyerEmail(to, subject, paragraphes) {
  await axios.post('https://api.resend.com/emails', {
    from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
    to,
    subject,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 32px; background: #f8f7f4;">
        <div style="background: #1a1a1a; padding: 24px; border-radius: 12px; text-align: center; margin-bottom: 24px;">
          <h1 style="color: #c8a96e; margin: 0; font-size: 20px;">Evidence Home Staging</h1>
        </div>
        <div style="background: #fff; border-radius: 12px; padding: 32px;">
          ${paragraphes.map((p) => `<p style="color: #555; line-height: 1.6;">${p}</p>`).join('')}
        </div>
      </div>
    `,
  }, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' } });
}

/** Retrouve la fiche client à partir de la référence (ex. « EVD-42 »). */
async function trouverCommande(reference) {
  const m = String(reference).trim().toUpperCase().match(/^([A-Z]*)-?(\d+)$/);
  if (!m) return null;
  const res = await axios.post(
    `https://api.notion.com/v1/databases/${process.env.NOTION_DATABASE_ID}/query`,
    { filter: { property: 'Référence Dossier', unique_id: { equals: Number(m[2]) } }, page_size: 5 },
    { headers: notionHeaders() }
  );
  return res.data.results.find((p) => {
    const ref = p.properties['Référence Dossier']?.unique_id;
    return ref && (!m[1] || (ref.prefix || '').toUpperCase() === m[1]);
  }) || null;
}

/**
 * Avancement réel de la commande au moment de la rétractation, pour calculer
 * le montant proportionnel à la part déjà réalisée (remboursement fait à la main).
 */
async function avancementCommande(clientId) {
  const res = await axios.post(
    `https://api.notion.com/v1/databases/${process.env.NOTION_PHOTOS_DATABASE_ID}/query`,
    { filter: { property: 'Nom du Client', relation: { contains: clientId } }, page_size: 100 },
    { headers: notionHeaders() }
  );
  const type = (p) => p.properties['Type']?.select?.name;
  const commandees = res.data.results.filter((p) => type(p) === 'Avant').length;
  const apres = res.data.results.filter((p) => type(p) === 'Après');
  const valides = apres.filter((p) => ['Validé', 'Envoyé'].includes(p.properties['Statut']?.select?.name) || p.properties['Validé']?.checkbox === true).length;
  return { commandees, generees: apres.length, valides };
}

/** Photos dont la génération n'a pas commencé : passées en « Annulé ». */
async function annulerGeneration(clientId) {
  const res = await axios.post(
    `https://api.notion.com/v1/databases/${process.env.NOTION_PHOTOS_DATABASE_ID}/query`,
    {
      filter: {
        and: [
          { property: 'Nom du Client', relation: { contains: clientId } },
          { property: 'Statut génération', select: { equals: 'À générer' } },
        ],
      },
      page_size: 100,
    },
    { headers: notionHeaders() }
  );
  for (const ph of res.data.results) {
    await axios.patch(`https://api.notion.com/v1/pages/${ph.id}`,
      { properties: { 'Statut génération': { select: { name: 'Annulé' } } } },
      { headers: notionHeaders() });
  }
  return res.data.results.length;
}

router.post('/', async (req, res) => {
  const nom = String(req.body?.nom || '').trim().slice(0, 120);
  const reference = String(req.body?.reference || '').trim().toUpperCase().slice(0, 30);
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 200);

  if (!nom) return res.status(400).json({ error: 'Indiquez votre nom.' });
  if (!/^[A-Z]*-?\d+$/.test(reference)) return res.status(400).json({ error: 'Indiquez la référence de votre commande (par exemple EVD-42).' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Indiquez une adresse e-mail valide.' });

  const maintenant = new Date();
  try {
    const commande = await trouverCommande(reference);
    const emailCommande = (commande?.properties['Email']?.email || '').trim().toLowerCase();
    const payee = commande?.properties['Paiement réussi']?.checkbox === true;

    if (!commande || emailCommande !== email || !payee) {
      // Introuvable : on n'écrit pas à l'adresse saisie (elle n'est pas vérifiée),
      // mais Évidence est prévenue pour que la demande ne se perde pas.
      console.log(`[Retractation] Demande non rapprochée — ${reference} — ${masquerEmail(email)}`);
      await envoyerEmail(EMAIL_EVIDENCE, `Rétractation à vérifier — ${reference}`, [
        '<strong>Une demande de rétractation n\'a pas pu être rapprochée automatiquement d\'une commande payée.</strong>',
        `Nom : ${echapper(nom)}<br/>Référence saisie : ${echapper(reference)}<br/>E-mail saisi : ${echapper(email)}<br/>Reçue le ${dateHeureFr(maintenant)}`,
        'Le client a été invité à vérifier sa référence et son adresse e-mail. Contactez-le si besoin.',
      ]).catch((err) => console.error('[Retractation] Alerte non envoyée :', err.response?.data || err.message));
      return res.status(404).json({
        error: "Nous ne retrouvons pas de commande avec cette référence et cette adresse e-mail. Vérifiez qu'il s'agit bien de l'adresse utilisée lors de la commande, ou écrivez-nous à contact@evidence-homestaging.fr.",
      });
    }

    const props = commande.properties;
    const ref = props['Référence Dossier'].unique_id;
    const refTexte = `${ref.prefix || ''}-${ref.number}`;
    const dejaDemandee = props['Rétractation']?.date?.start || null;
    const dateCommande = props['Date de commande']?.date?.start || commande.created_time;
    const horsDelai = dateCommande && (maintenant - new Date(dateCommande)) > DELAI_JOURS * 24 * 3600 * 1000;
    const livree = props['Statut']?.select?.name === 'Terminé';

    // Avancement mesuré AVANT d'arrêter les travaux
    let avancement = null;
    try {
      avancement = await avancementCommande(commande.id);
    } catch (err) {
      console.error('[Retractation] Avancement non calculé :', err.response?.data?.message || err.message);
    }
    const isHabite = (props['Type de prestation']?.select?.name || '').toLowerCase().includes('habité');
    const rapportEnvoye = !!(props['Rapport PDF']?.files?.length || props['Rapport PDF']?.url);

    let photosAnnulees = 0;
    if (!dejaDemandee) {
      await axios.patch(`https://api.notion.com/v1/pages/${commande.id}`,
        { properties: { 'Rétractation': { date: { start: maintenant.toISOString() } } } },
        { headers: notionHeaders() });
      photosAnnulees = await annulerGeneration(commande.id);
    }
    console.log(`[Retractation] ${refTexte} — ${masquerEmail(email)}${dejaDemandee ? ' (déjà demandée)' : ''}`);

    // Accusé de réception au client, sur support durable
    let accuse = true;
    try {
      await envoyerEmail(emailCommande, `Accusé de réception de votre rétractation — ${refTexte}`, [
        `Bonjour ${echapper(nom)},`,
        `Nous accusons réception de votre demande de rétractation, reçue le <strong>${dateHeureFr(dejaDemandee || maintenant)}</strong>.`,
        `<strong>Contenu de votre demande</strong><br/>Je notifie par la présente ma rétractation du contrat portant sur la prestation de home staging virtuel ci-dessous.<br/>Commande : ${refTexte}<br/>Commandée le : ${dateCommande ? new Date(dateCommande).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' }) : '—'}<br/>Nom : ${echapper(nom)}<br/>E-mail : ${echapper(emailCommande)}`,
        'Les travaux qui n\'avaient pas encore commencé sur votre commande ont été arrêtés.',
        `Le remboursement sera effectué sur votre moyen de paiement dans un délai de ${DELAI_JOURS} jours, conformément à nos conditions générales de vente. Si la prestation avait déjà commencé à votre demande, le montant correspondant à la part déjà réalisée restera dû.`,
        'Pour toute question : contact@evidence-homestaging.fr',
        'Cécile et Céline<br/>Evidence Home Staging',
      ]);
    } catch (err) {
      accuse = false;
      console.error('[Retractation] Accusé de réception non envoyé :', err.response?.data || err.message);
    }

    // Alerte à Évidence pour le remboursement
    await envoyerEmail(EMAIL_EVIDENCE, `Rétractation ${refTexte} — remboursement à traiter`, [
      `<strong>Le client a exercé son droit de rétractation${dejaDemandee ? ' (nouvelle demande, déjà enregistrée le ' + dateHeureFr(dejaDemandee) + ')' : ''}.</strong>`,
      `Commande : ${refTexte}<br/>Nom : ${echapper(nom)}<br/>E-mail : ${echapper(emailCommande)}<br/>Commandée le : ${dateCommande ? dateHeureFr(dateCommande) : '—'}<br/>Rétractation reçue le : ${dateHeureFr(dejaDemandee || maintenant)}`,
      `État : ${livree ? '<strong>commande déjà livrée</strong>' : 'commande non livrée'}${horsDelai ? ' — <strong>demande reçue après le délai de 14 jours</strong>' : ''}. ${photosAnnulees} photo(s) en attente de génération annulée(s). La livraison, le rapport et la vidéo ne seront plus envoyés automatiquement.`,
      avancement
        ? `<strong>Avancement au moment de la rétractation</strong> (${isHabite ? 'bien habité' : 'bien vide'}) : ${avancement.commandees} photo(s) commandée(s), ${avancement.generees} visuel(s) généré(s), dont ${avancement.valides} validé(s) par l'équipe${isHabite ? ` ; rapport PDF ${rapportEnvoye ? '<strong>déjà envoyé</strong>' : 'non envoyé'}` : ''}.<br/>Règle de calcul : montant dû = prix payé × (part réalisée ÷ part commandée). ${avancement.generees === 0 ? '<strong>Aucun visuel réalisé : remboursement intégral.</strong>' : `Part réalisée indicative : ${avancement.generees} / ${avancement.commandees}.`}`
        : "<strong>Avancement non disponible</strong> : vérifiez la commande dans Notion avant de rembourser.",
      `À faire : rembourser dans Stripe sous ${DELAI_JOURS} jours (en entier, ou déduction faite de la part déjà réalisée).${accuse ? '' : ' <strong>L\'accusé de réception au client n\'a pas pu être envoyé : envoyez-le à la main.</strong>'}`,
    ]).catch((err) => console.error('[Retractation] Alerte non envoyée :', err.response?.data || err.message));

    res.json({ success: true, reference: refTexte, date: dejaDemandee || maintenant.toISOString(), accuseEnvoye: accuse });
  } catch (err) {
    console.error('[Retractation] Erreur :', err.response?.data?.message || err.message);
    res.status(500).json({ error: 'Votre demande n\'a pas pu être enregistrée. Réessayez dans quelques minutes ou écrivez-nous à contact@evidence-homestaging.fr.' });
  }
});

module.exports = router;
