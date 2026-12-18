const express = require('express');
const axios = require('axios');
const { masquerEmail } = require('./masquage');
const router = express.Router();

// Prix Stripe des abonnements, choisis par le SERVEUR à partir de l'offre
// (la page web ne peut plus imposer un prix). Pour passer en mode réel :
// créer les 3 abonnements dans Stripe en mode live, puis renseigner ces
// 3 variables dans Railway (aucune modification de code).
const PRIX_PRO = {
  pro_starter: process.env.STRIPE_PRICE_PRO_STARTER || 'price_1TjdIzBtigY0O7pljXLznLIs',
  pro_business: process.env.STRIPE_PRICE_PRO_BUSINESS || 'price_1TjdJIBtigY0O7plmAViGr2c',
  pro_agency: process.env.STRIPE_PRICE_PRO_AGENCY || 'price_1TjdJbBtigY0O7plhTK1GXe4',
};
const SITE_URL = 'https://evidence-platform-pied.vercel.app';

// Codes d'essai gratuit (décision du 15/12/2026), réglés dans Railway, sans
// modifier le code : variable CODES_ESSAI = "CODE:jours:offre", plusieurs codes
// séparés par des virgules. Exemple : "AMIS2027:21:pro_starter".
// Avec un code valide : abonnement en période d'essai, sans carte bancaire,
// annulé automatiquement à la fin de l'essai si aucune carte n'a été ajoutée.
function lireCodesEssai() {
  const codes = {};
  for (const morceau of String(process.env.CODES_ESSAI || '').split(',')) {
    const [code, jours, offre] = morceau.split(':').map((s) => (s || '').trim());
    const nbJours = parseInt(jours, 10);
    if (!code || !(nbJours > 0) || nbJours > 90) continue;
    codes[code.toUpperCase()] = { jours: nbJours, offre: PRIX_PRO[offre] ? offre : null };
  }
  return codes;
}

const NOTION_HEADERS = () => ({
  'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
  'Notion-Version': '2022-06-28',
  'Content-Type': 'application/json',
});

// Abonnement Stripe actif ou en période d'essai pour cet email ?
async function abonnementEnCours(email) {
  const Stripe = require('stripe');
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const clients = await stripe.customers.list({ email, limit: 10 });
  for (const c of clients.data) {
    const subs = await stripe.subscriptions.list({ customer: c.id, status: 'all', limit: 10 });
    if (subs.data.some((s) => ['active', 'trialing'].includes(s.status))) return true;
  }
  return false;
}

router.post('/subscribe', async (req, res) => {
  const { companyName, siret, phone, address, subscriptionDate, cgvAcceptees, codeEssai } = req.body;
  // Email enregistré en minuscules : la connexion PRO le cherche ainsi
  const email = String(req.body.email || '').toLowerCase().trim();
  let offerId = req.body.offerId;

  // Code d'essai : un code faux est refusé (jamais de bascule silencieuse vers le payant)
  let essai = null;
  const codeSaisi = String(codeEssai || '').trim().toUpperCase();
  if (codeSaisi) {
    essai = lireCodesEssai()[codeSaisi] || null;
    if (!essai) {
      return res.status(400).json({ error: 'Code d\'essai invalide.' });
    }
    if (essai.offre) offerId = essai.offre; // la formule est fixée par le code
  }

  const priceId = PRIX_PRO[offerId];

  if (!priceId || !companyName || !siret || !email || !phone || !address) {
    return res.status(400).json({ error: 'Données manquantes' });
  }
  // Acceptation des CGV obligatoire (case cochée sur la page d'inscription)
  if (cgvAcceptees !== true) {
    return res.status(400).json({ error: 'Merci d\'accepter les conditions générales de vente.' });
  }

  try {
    console.log('[ProSubscription] Nouvelle demande abonnement:', { offerId, email: masquerEmail(email), essai: essai ? codeSaisi : null });

    // Une seule fiche Notion par email : si elle existe, elle est mise à jour
    // (sauf si un abonnement est déjà en cours, pour éviter de changer d'offre
    // sans payer : le changement passe alors par l'espace PRO).
    const existante = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
      { filter: { property: 'Email', email: { equals: email } } },
      { headers: NOTION_HEADERS() }
    );
    const ficheExistante = existante.data.results?.[0] || null;
    if (ficheExistante && (await abonnementEnCours(email))) {
      return res.status(409).json({
        error: 'Un abonnement est déjà en cours pour cet e-mail. Pour changer d\'offre, connectez-vous à votre espace PRO.',
      });
    }

    const stripeCustomerResponse = await axios.post(
      'https://api.stripe.com/v1/customers',
      `email=${encodeURIComponent(email)}&description=${encodeURIComponent(companyName)}`,
      {
        headers: {
          'Authorization': `Bearer ${process.env.STRIPE_SECRET_KEY}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    );

    const customerId = stripeCustomerResponse.data.id;

    let checkoutUrl;
    let sessionId;

    if (essai) {
      // Essai gratuit : l'abonnement d'essai est créé directement chez Stripe,
      // sans page de paiement (Stripe y afficherait « puis 49 € par mois »).
      // Pas de carte : il est annulé automatiquement à la fin de l'essai.
      const abonnementEssai = await axios.post(
        'https://api.stripe.com/v1/subscriptions',
        new URLSearchParams({
          customer: customerId,
          'items[0][price]': priceId,
          trial_period_days: String(essai.jours),
          'trial_settings[end_behavior][missing_payment_method]': 'cancel',
          // Preuve de l'acceptation des CGV, conservée dans Stripe
          'metadata[cgvAcceptees]': new Date().toISOString(),
          'metadata[codeEssai]': codeSaisi,
        }),
        {
          headers: {
            'Authorization': `Bearer ${process.env.STRIPE_SECRET_KEY}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        }
      );
      sessionId = abonnementEssai.data.id;
      // L'agent arrive directement sur la connexion PRO
      checkoutUrl = `${SITE_URL}/login?essai=1`;
    } else {
      const parametres = new URLSearchParams({
        'payment_method_types[0]': 'card',
        'line_items[0][price]': priceId,
        'line_items[0][quantity]': '1',
        mode: 'subscription',
        customer: customerId,
        success_url: `${SITE_URL}/dashboard?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${SITE_URL}/inscription`,
        // Preuve de l'acceptation des CGV, conservée dans Stripe
        'metadata[cgvAcceptees]': new Date().toISOString(),
        'subscription_data[metadata][cgvAcceptees]': new Date().toISOString(),
        // Champ « Code promo » sur la page Stripe (codes créés dans Stripe)
        allow_promotion_codes: 'true',
      });

      const checkoutSessionResponse = await axios.post(
        'https://api.stripe.com/v1/checkout/sessions',
        parametres,
        {
          headers: {
            'Authorization': `Bearer ${process.env.STRIPE_SECRET_KEY}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        }
      );

      checkoutUrl = checkoutSessionResponse.data.url;
      sessionId = checkoutSessionResponse.data.id;
    }

    const proprietes = {
      'Nom entreprise': { title: [{ text: { content: companyName } }] },
      'SIRET': { rich_text: [{ text: { content: siret } }] },
      'Email': { email: email },
      'Téléphone': { phone_number: phone },
      'Adresse': { rich_text: [{ text: { content: address } }] },
      'Offre': { select: { name: offerId } },
      'Date souscription': { date: { start: subscriptionDate } },
      'Statut': { select: { name: essai ? 'Essai gratuit' : 'En attente paiement' } },
      'Session stripe': { rich_text: [{ text: { content: sessionId } }] },
    };

    if (ficheExistante) {
      await axios.patch(`https://api.notion.com/v1/pages/${ficheExistante.id}`, { properties: proprietes }, {
        headers: NOTION_HEADERS(),
      });
    } else {
      await axios.post('https://api.notion.com/v1/pages', {
        parent: { database_id: process.env.NOTION_PRO_DATABASE_ID },
        properties: proprietes,
      }, {
        headers: {
          'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
          'Notion-Version': '2022-06-28',
        },
      });
    }

    res.json({ success: true, checkoutUrl, sessionId });

  } catch (error) {
    console.error('[ProSubscription Error]:', error.response?.data || error.message);
    res.status(500).json({
      error: error.response?.data?.error?.message || 'Erreur lors de la création de l\'abonnement',
    });
  }
});

// ─── GET /api/pro/subscription/:sessionId ─────────────────────────────────────
router.get('/subscription/:sessionId', async (req, res) => {
  const { sessionId } = req.params;

  try {
    const response = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
      {
        filter: {
          property: 'Session stripe',
          rich_text: { equals: sessionId },
        },
      },
      {
        headers: {
          'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
          'Notion-Version': '2022-06-28',
          'Content-Type': 'application/json',
        },
      }
    );

    const results = response.data.results;
    if (!results || results.length === 0) {
      return res.status(404).json({ error: 'Abonnement non trouvé' });
    }

    const page = results[0].properties;
    const offerId = page['Offre']?.select?.name || '';

    res.json({
      companyName: page['Nom entreprise']?.title?.[0]?.plain_text || '—',
      siret: page['SIRET']?.rich_text?.[0]?.plain_text || '—',
      email: page['Email']?.email || '—',
      phone: page['Téléphone']?.phone_number || '—',
      address: page['Adresse']?.rich_text?.[0]?.plain_text || '—',
      offerId,
      offerName: offerId === 'pro_starter' ? 'PRO Starter' 
               : offerId === 'pro_business' ? 'PRO Business' 
               : 'PRO Agency',
      subscriptionDate: page['Date souscription']?.date?.start || '—',
      status: page['Statut']?.select?.name || '—',
      price: offerId === 'pro_starter' ? 49 
           : offerId === 'pro_business' ? 99 
           : 199,
    });

  } catch (error) {
    console.error('[ProSubscription GET Error]:', error.response?.data || error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;
