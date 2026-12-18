// backend/routes/confirmationCommande.js
// Confirmation d'une commande particulier payée (site).
// Appelée par DEUX chemins, pour ne jamais perdre une commande :
//  - le webhook Stripe (fiable même si le client ferme son navigateur) ;
//  - la page de confirmation du site (/api/payments/finalize).
// Le premier arrivé fait le travail ; le second voit "Paiement réussi" déjà
// coché dans Notion et ne refait rien (pas de double email).
const axios = require('axios');
const { getPage, patchPage, queryAll } = require('./notionHelpers');
const { masquerEmail } = require('./masquage');

const SITE_URL = 'https://evidence-platform-pied.vercel.app';

function buildSuiviUrl(reference, suiviCode) {
  if (!reference || !suiviCode) return null;
  return `${SITE_URL}/commande/suivi/${reference}?code=${suiviCode}`;
}

// Évite que le webhook et la page de confirmation traitent la même commande
// exactement au même instant.
const enCours = new Set();

// Texte EXACT des cases cochées à la commande (page de commande, 18/12/2026).
// Repris dans l'e-mail de confirmation = confirmation sur support durable.
const CASES_COMMANDE = {
  cgv: "J'ai lu et j'accepte les conditions générales de vente.",
  execution: "Je demande expressément que la prestation commence immédiatement, avant la fin du délai de rétractation de 14 jours.",
  perteDroit: "Je reconnais que je perdrai mon droit de rétractation une fois la prestation entièrement exécutée, c'est-à-dire à la livraison de mes visuels. Si je me rétracte avant, le montant correspondant à la part déjà réalisée restera dû.",
  communication: "J'accepte qu'Évidence Home Staging utilise les visuels et la vidéo de mon bien pour illustrer sa communication (site internet, réseaux sociaux).",
};
// Ancienne version du site (une seule case, avant le 18/12/2026)
const CASE_ANCIENNE = "J'ai lu et j'accepte les conditions générales de vente. Je demande l'exécution immédiate de la prestation et je renonce expressément à mon droit de rétractation dès le début de celle-ci.";

const dateHeureFr = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
};

/** Récapitulatif des déclarations cochées par le client, avec date et heure. */
function blocDeclarations(m) {
  const ligne = (texte, iso) => `<li style="margin-bottom: 8px;">☑ « ${texte} »${dateHeureFr(iso) ? ` <span style="color: #999;">— le ${dateHeureFr(iso)}</span>` : ''}</li>`;
  const items = [];
  if (m.executionImmediateDemandee) {
    items.push(ligne(CASES_COMMANDE.cgv, m.cgvAcceptees));
    items.push(ligne(CASES_COMMANDE.execution, m.executionImmediateDemandee));
    items.push(ligne(CASES_COMMANDE.perteDroit, m.perteDroitRetractationReconnue || m.executionImmediateDemandee));
  } else if (m.cgvAcceptees) {
    items.push(ligne(CASE_ANCIENNE, m.cgvAcceptees));
  }
  if (m.accordCommunication) {
    items.push(m.accordCommunication === 'non'
      ? '<li style="margin-bottom: 8px;">☐ Utilisation de vos visuels pour la communication d\'Évidence Home Staging : <strong>non autorisée</strong>.</li>'
      : ligne(CASES_COMMANDE.communication, m.accordCommunication));
  }
  if (!items.length) return '';
  return `<div style="margin-top: 24px; padding: 16px; border: 1px solid #efe6d8; border-radius: 8px; background: #fdfaf5;">
       <p style="color: #1a1a1a; font-size: 13px; font-weight: bold; margin: 0 0 8px;">Récapitulatif de vos déclarations lors de la commande</p>
       <ul style="color: #555; font-size: 12px; line-height: 1.5; padding-left: 0; list-style: none; margin: 0;">${items.join('')}</ul>
       <p style="color: #999; font-size: 11px; margin: 8px 0 0;">Conservez cet e-mail : il confirme votre commande et vos déclarations.</p>
     </div>`;
}

async function envoyerEmailConfirmation(m, isHabite, suiviUrl, montantCentimes) {
  const montant = Number.isFinite(montantCentimes)
    ? (montantCentimes / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' })
    : null;
  const boutonSuivi = suiviUrl
    ? `<div style="text-align: center; margin: 28px 0;">
         <a href="${suiviUrl}" style="background: #b88a44; color: #fff; text-decoration: none; padding: 14px 28px; border-radius: 8px; display: inline-block; font-size: 14px;">
           Suivre ma commande
         </a>
       </div>`
    : '';
  // Fonction de rétractation en ligne (obligatoire depuis le 19/06/2026)
  const lienRetractation = `<p style="color: #888; font-size: 12px; line-height: 1.6; text-align: center; margin-top: 24px;">
       Vous pouvez vous rétracter jusqu'à la livraison de vos ${isHabite ? 'livrables' : 'visuels'}, dans le délai de 14 jours et les conditions prévues par nos conditions générales de vente.
       En cas de rétractation avant la livraison, le montant correspondant à la part déjà réalisée reste dû et le solde vous est remboursé sous 14 jours.<br/>
       <a href="${SITE_URL}/retractation?reference=${encodeURIComponent(m.referenceDossier || '')}" style="color: #8c6b34;">Se rétracter du contrat ici</a>
     </p>`;

  await axios.post('https://api.resend.com/emails', {
    from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
    to: m.clientEmail,
    subject: 'Votre commande Evidence Home Staging a bien été reçue',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #f8f7f4; padding: 32px;">
        <div style="background: #1a1a1a; padding: 24px; border-radius: 12px; text-align: center; margin-bottom: 24px;">
          <h1 style="color: #c8a96e; margin: 0; font-size: 22px;">Evidence Home Staging</h1>
        </div>
        <div style="background: #fff; border-radius: 12px; padding: 24px;">
          <h2 style="color: #1a1a1a; font-size: 18px;">Bonjour ${m.clientName || 'cher client'},</h2>
          <p style="color: #555; line-height: 1.6;">
            Nous avons bien reçu votre commande ainsi que vos ${m.photoCount} photo(s).
          </p>
          <p style="color: #555; line-height: 1.6;">
            ${isHabite
              ? "Notre équipe analyse votre bien et vous enverra votre rapport personnalisé sous 48 à 72h."
              : "Vos visuels sont en cours de préparation et vous seront livrés sous 12h."}
          </p>
          ${boutonSuivi}
          <p style="color: #888; font-size: 12px; margin-top: 24px;">
            Référence : ${m.referenceDossier}<br/>
            Formule : ${m.formulaLabel || ''}<br/>
            ${montant ? `Montant payé : ${montant}<br/>` : ''}
            Conservez ce lien, il vous permettra de récupérer vos fichiers.
          </p>
          ${blocDeclarations(m)}
          ${lienRetractation}
        </div>
      </div>
    `,
  }, {
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
  });
}

/**
 * session : la session Stripe Checkout (déjà récupérée auprès de Stripe).
 * Retourne { traite: true } si le travail a été fait maintenant,
 * { traite: false, raison } sinon (déjà fait, pas payé, pas une commande site…).
 */
async function confirmerPaiementCommande(session) {
  const m = session.metadata || {};

  if (!m.notionPageId) return { traite: false, raison: 'pas une commande du site' };
  if (session.payment_status !== 'paid') return { traite: false, raison: 'paiement non confirmé' };
  if (enCours.has(m.notionPageId)) return { traite: false, raison: 'déjà en cours de traitement' };

  enCours.add(m.notionPageId);
  try {
    // Source de vérité : la case "Paiement réussi" dans Notion
    const page = await getPage(m.notionPageId);
    if (page.properties['Paiement réussi']?.checkbox === true) {
      return { traite: false, raison: 'déjà confirmée' };
    }

    // Paiement confirmé : la commande apparaît comme « Nouveau » dans Gestion Clients
    // (une commande abandonnée avant paiement reste sans statut)
    await patchPage(m.notionPageId, {
      'Paiement réussi': { checkbox: true },
      'Statut': { select: { name: 'Nouveau' } },
    });
    console.log(`[Confirmation] Paiement confirmé — ${m.referenceDossier}`);

    const isHabite = m.isHabite === 'true';

    // 1. D'ABORD l'e-mail de confirmation (commande + déclarations cochées, sur support
    //    durable), AVANT tout démarrage de la prestation (18/12/2026).
    try {
      await envoyerEmailConfirmation(m, isHabite, buildSuiviUrl(m.referenceDossier, m.suiviCode), session.amount_total);
      console.log(`[Confirmation] Email envoyé à ${masquerEmail(m.clientEmail)} (${m.referenceDossier})`);
    } catch (err) {
      console.error('[Confirmation] Erreur email:', err.response?.data || err.message);
      // La commande n'est pas bloquée, mais Évidence est prévenue pour renvoyer la confirmation
      try {
        await axios.post('https://api.resend.com/emails', {
          from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
          to: 'contact@evidence-homestaging.fr',
          subject: `Confirmation de commande NON envoyée — ${m.referenceDossier}`,
          html: `<div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6;">
            <p><strong>L'e-mail de confirmation de la commande ${m.referenceDossier} n'a pas pu être envoyé au client.</strong></p>
            <p>Client : ${String(m.clientName || '—').replace(/[<>&]/g, '')} — ${String(m.clientEmail || '—').replace(/[<>&]/g, '')}</p>
            <p>La prestation a démarré normalement. À faire : renvoyer au client la confirmation de sa commande avec le récapitulatif de ses déclarations (conditions générales, démarrage immédiat, droit de rétractation).</p>
          </div>`,
        }, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' } });
      } catch (err2) {
        console.error('[Confirmation] Alerte non envoyée:', err2.response?.data || err2.message);
      }
    }

    // 2. ENSUITE les photos "Avant" passent dans la file d'attente du générateur.
    // Bien habité : les images générées servent UNIQUEMENT au rapport PDF
    // (jamais envoyées au client, jamais comptées dans la livraison).
    {
      const photos = await queryAll(process.env.NOTION_PHOTOS_DATABASE_ID, {
        filter: {
          and: [
            { property: 'Nom du Client', relation: { contains: m.notionPageId } },
            { property: 'Type', select: { equals: 'Avant' } },
          ],
        },
      });
      for (const photo of photos) {
        await patchPage(photo.id, { 'Statut génération': { select: { name: 'À générer' } } });
      }
      console.log(`[Confirmation] ${photos.length} photo(s) mises en file d'attente — ${m.referenceDossier}`);
    }


    return { traite: true };
  } finally {
    enCours.delete(m.notionPageId);
  }
}

module.exports = { confirmerPaiementCommande, buildSuiviUrl, SITE_URL };
