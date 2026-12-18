const express = require('express');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const multer = require('multer');
const FormData = require('form-data');
const { masquerEmail } = require('./masquage');
const router = express.Router();

// Logo de l'agence (affiché sur ses vidéos) : PNG, JPG ou WebP, 5 Mo au plus
const TYPES_LOGO = ['image/png', 'image/jpeg', 'image/webp'];
const uploadLogo = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, TYPES_LOGO.includes(file.mimetype)),
});

// Stockage temporaire des codes en mémoire (email -> { code, expiresAt })
global.proAuthCodes = global.proAuthCodes || {};

function generateCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// ─── POST /api/pro/auth/send-code ─────────────────────────────────────────────
router.post('/send-code', async (req, res) => {
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ error: 'Email requis.' });
  }

  try {
    // 1. Vérifier que l'email correspond à un abonnement PRO actif dans Notion
    const response = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
      {
        filter: {
          property: 'Email',
          email: { equals: email.toLowerCase().trim() },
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
      return res.status(404).json({ error: 'Aucun abonnement trouvé avec cet email.' });
    }

    // 2. Générer le code et le stocker temporairement (10 min)
    const code = generateCode();
    global.proAuthCodes[email.toLowerCase().trim()] = {
      code,
      expiresAt: Date.now() + 10 * 60 * 1000,
    };

    // 3. Envoyer le code par email via Resend
    await axios.post('https://api.resend.com/emails', {
      from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
      to: email,
      subject: `Votre code de connexion : ${code}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 32px; background: #f8f7f4;">
          <div style="background: #1a1a1a; padding: 24px; border-radius: 12px; text-align: center; margin-bottom: 24px;">
            <h1 style="color: #c8a96e; margin: 0; font-size: 20px;">Evidence Home Staging</h1>
          </div>
          <div style="background: #fff; border-radius: 12px; padding: 32px; text-align: center;">
            <p style="color: #555; margin-bottom: 16px;">Votre code de connexion :</p>
            <p style="font-size: 32px; font-weight: bold; color: #1a1a1a; letter-spacing: 4px; margin: 16px 0;">${code}</p>
            <p style="color: #888; font-size: 12px; margin-top: 24px;">Ce code expire dans 10 minutes.</p>
          </div>
        </div>
      `,
    }, {
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
    });

    console.log(`[ProAuth] Code envoyé à ${masquerEmail(email)}`);
    res.json({ success: true, message: 'Code envoyé.' });

  } catch (err) {
    console.error('[ProAuth] Erreur send-code:', err.response?.data || err.message);
    res.status(500).json({ error: 'Erreur lors de l\'envoi du code.' });
  }
});

// ─── POST /api/pro/auth/verify-code ───────────────────────────────────────────
router.post('/verify-code', async (req, res) => {
  const { email, code } = req.body;
  const normalizedEmail = (email || '').toLowerCase().trim();

  if (!email || !code) {
    return res.status(400).json({ error: 'Email et code requis.' });
  }

  const stored = global.proAuthCodes[normalizedEmail];

  if (!stored || stored.code !== code) {
    return res.status(401).json({ error: 'Code invalide.' });
  }

  if (Date.now() > stored.expiresAt) {
    delete global.proAuthCodes[normalizedEmail];
    return res.status(401).json({ error: 'Code expiré, veuillez en demander un nouveau.' });
  }

  // Code valide → supprimer et générer le token de session
  delete global.proAuthCodes[normalizedEmail];

  const token = jwt.sign(
    { email: normalizedEmail },
    process.env.JWT_SECRET || 'evidence-secret-temp',
    { expiresIn: '30d' }
  );

  console.log(`[ProAuth] ✅ Connexion réussie: ${masquerEmail(normalizedEmail)}`);
  res.json({ success: true, token });
});
// ─── GET /api/pro/auth/me ──────────────────────────────────────────────────
router.get('/me', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant.' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'evidence-secret-temp');
    const email = decoded.email;

    const response = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
      {
        filter: {
          property: 'Email',
          email: { equals: email },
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
      return res.status(404).json({ error: 'Abonnement non trouvé.' });
    }

    const page = results[0].properties;
    const offerId = page['Offre']?.select?.name || '';

        let cancelAtPeriodEnd = false;
    let periodEnd = null;
    try {
      const Stripe = require('stripe');
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
      const { subscription } = await findCustomerAndActiveSubscription(stripe, email);
      if (subscription) {
        cancelAtPeriodEnd = subscription.cancel_at_period_end;
        periodEnd = finDePeriode(subscription);
      }
    } catch (stripeErr) {
      console.error('[ProAuth] Erreur lecture Stripe dans /me:', stripeErr.message);
    }

    res.json({
      companyName: page['Nom entreprise']?.title?.[0]?.plain_text || '—',
      email: page['Email']?.email || email,
      phone: page['Téléphone']?.phone_number || '—',
      address: page['Adresse']?.rich_text?.[0]?.plain_text || '—',
      siret: page['SIRET']?.rich_text?.[0]?.plain_text || '—',
      offerId,
      offerName: offerId === 'pro_starter' ? 'PRO Starter'
        : offerId === 'pro_business' ? 'PRO Business'
        : 'PRO Agency',
      status: page['Statut']?.select?.name || '—',
      subscriptionDate: page['Date souscription']?.date?.start || '—',
      accordCommunication: page['Accord communication']?.checkbox === true,
      logo: page['Logo']?.url || null,
      website: page['Site web']?.rich_text?.[0]?.plain_text || '',
      cancelAtPeriodEnd,
      periodEnd,
    });
  } catch (err) {
    console.error('[ProAuth] Erreur /me:', err.response?.data || err.message);
    res.status(401).json({ error: 'Token invalide ou expiré.' });
  }
});
// ─── GET /api/pro/auth/invoices ────────────────────────────────────────────
router.get('/invoices', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant.' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'evidence-secret-temp');
    const email = decoded.email;

    const Stripe = require('stripe');
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

    // 1. Trouver le client Stripe par email
    const customers = await stripe.customers.list({ email, limit: 1 });
    if (!customers.data.length) {
      return res.json({ invoices: [] });
    }

    const customerId = customers.data[0].id;

    // 2. Récupérer ses factures
    const invoices = await stripe.invoices.list({ customer: customerId, limit: 12 });

    const formatted = invoices.data.map(inv => ({
      id: inv.id,
      amount: inv.amount_paid / 100,
      date: new Date(inv.created * 1000).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }),
      status: inv.status,
      pdfUrl: inv.invoice_pdf,
      number: inv.number,
    }));

    res.json({ invoices: formatted });

  } catch (err) {
    console.error('[ProAuth] Erreur /invoices:', err.message);
    res.status(401).json({ error: 'Erreur lors de la récupération des factures.' });
  }
});
// ─── GET /api/pro/auth/projects ────────────────────────────────────────────
router.get('/projects', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant.' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'evidence-secret-temp');
    const email = decoded.email;

    // 1. Trouver la fiche abonnement
    const subRes = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
      { filter: { property: 'Email', email: { equals: email } } },
      { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
    );

    if (!subRes.data.results.length) {
      return res.json({ projects: [] });
    }

    const subPageId = subRes.data.results[0].id;

    // 2. Trouver tous les projets liés
    const projectsRes = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_PROJECTS_DATABASE_ID}/query`,
      {
        filter: { property: 'Nom entreprise', relation: { contains: subPageId } },
        sorts: [{ property: 'Date de création', direction: 'descending' }],
      },
      { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
    );

    const projects = projectsRes.data.results.map(p => ({
      id: p.id,
      name: p.properties['Nom du projet']?.title?.[0]?.plain_text || '—',
      projectId: p.properties['ID projet']?.unique_id ? `${p.properties['ID projet'].unique_id.prefix}-${p.properties['ID projet'].unique_id.number}` : '—',
      status: p.properties['Statut']?.select?.name || '—',
      createdDate: p.properties['Date de création']?.date?.start || null,
      photosReceived: p.properties['Photos reçues']?.number || 0,
      photosDelivered: p.properties['Photos livrées']?.number || 0,
      videoDemandee: p.properties['Vidéo demandée']?.checkbox === true,
      statutVideo: p.properties['Statut vidéo']?.select?.name || null,
    }));

    res.json({ projects });

  } catch (err) {
    console.error('[ProAuth] Erreur /projects:', err.response?.data || err.message);
    res.status(401).json({ error: 'Erreur lors de la récupération des projets.' });
  }
});
// ─── PATCH /api/pro/auth/update ────────────────────────────────────────────
router.patch('/update', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant.' });
  }

  const token = authHeader.split(' ')[1];
  const { companyName, phone, address, siret, website, accordCommunication } = req.body;

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'evidence-secret-temp');
    const email = decoded.email;

    const subRes = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
      { filter: { property: 'Email', email: { equals: email } } },
      { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
    );

    if (!subRes.data.results.length) {
      return res.status(404).json({ error: 'Abonnement non trouvé.' });
    }

    const pageId = subRes.data.results[0].id;
    const properties = {};

    if (companyName) properties['Nom entreprise'] = { title: [{ text: { content: companyName } }] };
    if (phone) properties['Téléphone'] = { phone_number: phone };
    if (address) properties['Adresse'] = { rich_text: [{ text: { content: address } }] };
    if (siret) properties['SIRET'] = { rich_text: [{ text: { content: siret } }] };
    // Site web affiché à la fin des vidéos (peut être vidé)
    if (typeof website === 'string') {
      const site = website.trim().slice(0, 200);
      properties['Site web'] = { rich_text: site ? [{ text: { content: site } }] : [] };
    }

    await axios.patch(
      `https://api.notion.com/v1/pages/${pageId}`,
      { properties },
      { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
    );

    // Accord facultatif pour la communication d'Évidence (réglage séparé, désactivé par défaut)
    if (typeof accordCommunication === 'boolean') {
      const notionHdr = { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' };
      const page = subRes.data.results[0].properties || {};
      const avant = page['Accord communication']?.checkbox === true;
      try {
        await axios.patch(
          `https://api.notion.com/v1/pages/${pageId}`,
          { properties: { 'Accord communication': { checkbox: accordCommunication } } },
          { headers: notionHdr }
        );
        console.log(`[ProAuth] Accord communication ${accordCommunication ? 'donné' : 'retiré'}: ${masquerEmail(email)}`);
      } catch (err) {
        console.error('[ProAuth] Accord communication non enregistré:', err.response?.data?.message || err.message);
        return res.status(500).json({ error: "Votre choix concernant la communication n'a pas pu être enregistré. Réessayez." });
      }

      // Preuve : date du dernier changement + historique complet (une ligne par changement,
      // les précédentes ne sont jamais effacées)
      if (avant !== accordCommunication) {
        const maintenant = new Date();
        try {
          await axios.patch(
            `https://api.notion.com/v1/pages/${pageId}`,
            { properties: { 'Date accord communication': { date: { start: maintenant.toISOString() } } } },
            { headers: notionHdr }
          );
        } catch (err) {
          console.error('[ProAuth] Date de l\'accord non enregistrée:', err.response?.data?.message || err.message);
        }
        try {
          const ligne = `${maintenant.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' })} — ${accordCommunication ? 'activé' : 'retiré'}`;
          const lignes = (page['Historique accord communication']?.rich_text || [])
            .map((r) => r.plain_text || '').join('').split('\n').filter(Boolean);
          lignes.push(ligne);
          // Notion : 100 blocs de texte au plus par champ → on garde les 100 derniers changements
          const blocs = lignes.slice(-100).map((l) => ({ type: 'text', text: { content: `${l}\n`.slice(0, 2000) } }));
          await axios.patch(
            `https://api.notion.com/v1/pages/${pageId}`,
            { properties: { 'Historique accord communication': { rich_text: blocs } } },
            { headers: notionHdr }
          );
        } catch (err) {
          console.error('[ProAuth] Historique de l\'accord non enregistré:', err.response?.data?.message || err.message);
        }
      }

      // Retrait de l'accord : Évidence est prévenue pour retirer les publications
      if (avant && !accordCommunication) {
        const agence = page['Nom entreprise']?.title?.[0]?.plain_text || '(agence)';
        const echapper = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        try {
          await axios.post('https://api.resend.com/emails', {
            from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
            to: 'contact@evidence-homestaging.fr',
            subject: `Retrait d'accord communication — ${agence}`,
            html: `<div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6;">
              <p><strong>L'agence ${echapper(agence)} (${echapper(email)}) a retiré son accord pour l'utilisation de ses visuels et vidéos dans la communication d'Évidence.</strong></p>
              <p>Retrait enregistré le ${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}.</p>
              <p>À faire : ne plus utiliser ses visuels et retirer, dans la mesure du possible, les publications existantes (site, réseaux sociaux).</p>
            </div>`,
          }, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' } });
        } catch (err) {
          console.error('[ProAuth] Alerte de retrait non envoyée:', err.response?.data || err.message);
        }
      }
    }

    res.json({ success: true });

  } catch (err) {
    console.error('[ProAuth] Erreur /update:', err.response?.data || err.message);
    res.status(401).json({ error: 'Erreur lors de la mise à jour.' });
  }
});
// ─── POST /api/pro/auth/logo ───────────────────────────────────────────────
// Envoi du logo de l'agence (champ « logo » du formulaire). Il est stocké sur
// Cloudinary et son adresse est notée dans la colonne « Logo » de l'abonnement.
async function pageAbonnement(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  let decoded;
  try {
    decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET || 'evidence-secret-temp');
  } catch {
    return null;
  }
  const subRes = await axios.post(
    `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
    { filter: { property: 'Email', email: { equals: decoded.email } } },
    { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
  );
  return subRes.data.results[0] || false;
}

router.post('/logo', (req, res) => {
  uploadLogo.single('logo')(req, res, async (errUpload) => {
    if (errUpload) {
      return res.status(400).json({ error: errUpload.code === 'LIMIT_FILE_SIZE' ? 'Logo trop lourd (5 Mo au plus).' : "Envoi du logo impossible." });
    }
    if (!req.file) return res.status(400).json({ error: 'Choisissez une image PNG, JPG ou WebP.' });
    try {
      const page = await pageAbonnement(req);
      if (page === null) return res.status(401).json({ error: 'Non authentifié.' });
      if (!page) return res.status(404).json({ error: 'Abonnement non trouvé.' });

      const params = { folder: 'evidence-homestaging/logos', timestamp: Math.round(Date.now() / 1000) };
      const chaine = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
      const form = new FormData();
      form.append('file', req.file.buffer, { filename: req.file.originalname || 'logo' });
      form.append('folder', params.folder);
      form.append('timestamp', String(params.timestamp));
      form.append('api_key', process.env.CLOUDINARY_API_KEY);
      form.append('signature', crypto.createHash('sha1').update(chaine + process.env.CLOUDINARY_API_SECRET).digest('hex'));
      const cloudRes = await axios.post(
        `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/image/upload`,
        form,
        { headers: form.getHeaders(), maxBodyLength: Infinity }
      );
      const url = cloudRes.data.secure_url;

      await axios.patch(
        `https://api.notion.com/v1/pages/${page.id}`,
        { properties: { 'Logo': { url } } },
        { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
      );
      console.log('[ProAuth] Logo mis à jour');
      res.json({ success: true, logo: url });
    } catch (err) {
      console.error('[ProAuth] Erreur logo:', err.response?.data || err.message);
      res.status(500).json({ error: "Erreur lors de l'envoi du logo." });
    }
  });
});

// ─── DELETE /api/pro/auth/logo ─────────────────────────────────────────────
// Retire le logo : la vidéo affichera alors le nom de l'agence.
router.delete('/logo', async (req, res) => {
  try {
    const page = await pageAbonnement(req);
    if (page === null) return res.status(401).json({ error: 'Non authentifié.' });
    if (!page) return res.status(404).json({ error: 'Abonnement non trouvé.' });
    await axios.patch(
      `https://api.notion.com/v1/pages/${page.id}`,
      { properties: { 'Logo': { url: null } } },
      { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
    );
    res.json({ success: true });
  } catch (err) {
    console.error('[ProAuth] Erreur suppression logo:', err.response?.data || err.message);
    res.status(500).json({ error: 'Erreur lors de la suppression du logo.' });
  }
});

// ─── POST /api/pro/auth/change-plan ────────────────────────────────────────
router.post('/change-plan', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant.' });
  }
  const token = authHeader.split(' ')[1];
  const { newOfferId } = req.body;

  const PRICE_IDS = {
    pro_starter: 'price_1TjdIzBtigY0O7pljXLznLIs',
    pro_business: 'price_1TjdJIBtigY0O7plmAViGr2c',
    pro_agency: 'price_1TjdJbBtigY0O7plhTK1GXe4',
  };
  const newPriceId = PRICE_IDS[newOfferId];
  if (!newPriceId) {
    return res.status(400).json({ error: 'Offre invalide.' });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'evidencesecret-temp');
    const email = decoded.email;

            // 1. Trouver le client Stripe (comparaison insensible à la casse)
    const Stripe = require('stripe');
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const matchingCustomers = await clientsStripeParEmail(stripe, email);

    if (!matchingCustomers.length) {
      return res.status(404).json({ error: 'Client Stripe non trouvé.' });
    }

    // 2. Parcourir chaque client jusqu'à trouver celui qui a un abonnement actif
    let subscription = null;
    for (const customer of matchingCustomers) {
      const subs = await stripe.subscriptions.list({
        customer: customer.id,
        limit: 10,
      });
      const activeSub = subs.data.find(s => s.status === 'active');
      if (activeSub) {
        subscription = activeSub;
        break;
      }
    }

    if (!subscription) {
      return res.status(404).json({ error: 'Abonnement actif non trouvé.' });
    }

    const subscriptionItemId = subscription.items.data[0].id;

    // 3. Changer le prix de l'abonnement
    await stripe.subscriptions.update(subscription.id, {
      items: [{ id: subscriptionItemId, price: newPriceId }],
      proration_behavior: 'create_prorations',
    });

    // 4. Mettre à jour Notion
    const subRes = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
      { filter: { property: 'Email', email: { equals: email } } },
      { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
        'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
    );
    if (subRes.data.results.length) {
      await axios.patch(
        `https://api.notion.com/v1/pages/${subRes.data.results[0].id}`,
        { properties: { 'Offre': { select: { name: newOfferId } } } },
        { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
          'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
      );
    }

    console.log(`[ProAuth] Changement d'offre: ${masquerEmail(email)} → ${newOfferId}`);
    res.json({ success: true });
  } catch (err) {
    console.error('[ProAuth] Erreur change-plan:', err.response?.data || err.message);
    res.status(500).json({ error: "Erreur lors du changement d'offre." });
  }
});
// ─── Fonction utilitaire : trouver le client + abonnement actif (insensible à la casse) ──
// Clients Stripe ayant cet e-mail. On interroge Stripe directement par e-mail
// (avant : lecture des 100 premiers clients seulement, insuffisant au-delà de 100).
async function clientsStripeParEmail(stripe, email) {
  const variantes = [...new Set([email, String(email).toLowerCase()])];
  const vus = new Map();
  for (const e of variantes) {
    const res = await stripe.customers.list({ email: e, limit: 100 });
    for (const c of res.data) vus.set(c.id, c);
  }
  return [...vus.values()];
}

// Abonnement en cours : payant (« active ») ou essai gratuit (« trialing »)
async function findCustomerAndActiveSubscription(stripe, email) {
  const matchingCustomers = await clientsStripeParEmail(stripe, email);

  for (const customer of matchingCustomers) {
    const subs = await stripe.subscriptions.list({
      customer: customer.id,
      limit: 10,
    });
    const activeSub = subs.data.find(s => s.status === 'active' || s.status === 'trialing');
    if (activeSub) {
      return { customer, subscription: activeSub };
    }
  }
  return { customer: null, subscription: null };
}

// Date de fin de la période en cours (fin d'essai pour un essai gratuit)
function finDePeriode(sub) {
  if (sub.status === 'trialing' && sub.trial_end) return sub.trial_end;
  return sub.current_period_end || sub.items?.data?.[0]?.current_period_end || null;
}

const NOMS_OFFRES = { pro_starter: 'PRO Starter', pro_business: 'PRO Business', pro_agency: 'PRO Agency' };

async function nomOffre(email) {
  try {
    const r = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
      { filter: { property: 'Email', email: { equals: email } } },
      { headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' } }
    );
    return NOMS_OFFRES[r.data.results[0]?.properties?.['Offre']?.select?.name] || 'PRO';
  } catch {
    return 'PRO';
  }
}

// E-mail de confirmation (résiliation / annulation de la résiliation). Un échec
// d'envoi n'empêche jamais l'opération elle-même.
async function envoyerConfirmationAbonnement(email, sujet, paragraphes) {
  try {
    await axios.post('https://api.resend.com/emails', {
      from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
      to: email,
      subject: sujet,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 32px; background: #f8f7f4;">
          <div style="background: #1a1a1a; padding: 24px; border-radius: 12px; text-align: center; margin-bottom: 24px;">
            <h1 style="color: #c8a96e; margin: 0; font-size: 20px;">Evidence Home Staging</h1>
          </div>
          <div style="background: #fff; border-radius: 12px; padding: 32px;">
            <p style="color: #1a1a1a; font-weight: bold; margin-top: 0;">Bonjour,</p>
            ${paragraphes.map((p) => `<p style="color: #555; line-height: 1.6;">${p}</p>`).join('')}
            <p style="color: #555; line-height: 1.6;">Votre espace : <a href="${process.env.SITE_URL || 'https://evidence-platform-pied.vercel.app'}/billing" style="color: #b08d57;">Facturation</a></p>
            <p style="color: #555; line-height: 1.6; margin-bottom: 0;">Cécile et Céline<br/>Evidence Home Staging</p>
          </div>
        </div>
      `,
    }, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' } });
  } catch (err) {
    console.error('[ProAuth] E-mail de confirmation non envoyé :', err.response?.data || err.message);
  }
}

const dateFr = (secondes) => new Date(secondes * 1000).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' });

// ─── POST /api/pro/auth/cancel-subscription ────────────────────────────────
router.post('/cancel-subscription', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant.' });
  }
  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'evidencesecret-temp');
    const email = decoded.email;

    const Stripe = require('stripe');
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

    const { subscription } = await findCustomerAndActiveSubscription(stripe, email);
    if (!subscription) {
      return res.status(404).json({ error: 'Abonnement actif non trouvé.' });
    }

    const updated = await stripe.subscriptions.update(subscription.id, {
      cancel_at_period_end: true,
    });
    const fin = finDePeriode(updated);
    const essai = updated.status === 'trialing';

    console.log(`[ProAuth] Résiliation programmée: ${masquerEmail(email)} → fin le ${fin ? dateFr(fin) : '?'}`);

    const offre = await nomOffre(email);
    await envoyerConfirmationAbonnement(
      email,
      essai ? 'Confirmation de la fin de votre essai gratuit' : 'Confirmation de la résiliation de votre abonnement',
      [
        essai
          ? `Nous confirmons l'arrêt de votre essai gratuit de l'offre <strong>${offre}</strong>.`
          : `Nous confirmons la résiliation de votre abonnement <strong>${offre}</strong>.`,
        fin
          ? `Vous conservez l'accès à toutes vos fonctionnalités et à vos quotas jusqu'au <strong>${dateFr(fin)}</strong>. ${essai ? 'Aucun paiement ne vous sera demandé.' : 'Aucun nouveau prélèvement ne sera effectué.'}`
          : `Vous conservez l'accès à toutes vos fonctionnalités jusqu'à la fin de la période en cours. Aucun nouveau prélèvement ne sera effectué.`,
        "Vos visuels restent téléchargeables depuis votre espace jusqu'à cette date ; pensez à les enregistrer. Les vidéos restent disponibles 6 mois après leur création.",
        "Vous changez d'avis ? Vous pouvez annuler la résiliation à tout moment avant cette date, depuis la page Facturation de votre espace.",
      ]
    );

    res.json({
      success: true,
      cancelAtPeriodEnd: true,
      periodEnd: fin,
    });
  } catch (err) {
    console.error('[ProAuth] Erreur cancel-subscription:', err.response?.data || err.message);
    res.status(500).json({ error: 'Erreur lors de la résiliation.' });
  }
});

// ─── POST /api/pro/auth/reactivate-subscription ────────────────────────────
router.post('/reactivate-subscription', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant.' });
  }
  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'evidencesecret-temp');
    const email = decoded.email;

    const Stripe = require('stripe');
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

    const { subscription } = await findCustomerAndActiveSubscription(stripe, email);
    if (!subscription) {
      return res.status(404).json({ error: 'Abonnement actif non trouvé.' });
    }

    const reactive = await stripe.subscriptions.update(subscription.id, {
      cancel_at_period_end: false,
    });

    console.log(`[ProAuth] Réactivation abonnement: ${masquerEmail(email)}`);

    const offre = await nomOffre(email);
    await envoyerConfirmationAbonnement(email, 'Votre abonnement est maintenu', [
      reactive.status === 'trialing'
        ? `Bonne nouvelle : votre essai gratuit de l'offre <strong>${offre}</strong> continue.`
        : `Bonne nouvelle : la résiliation de votre abonnement <strong>${offre}</strong> est annulée. Il se poursuit normalement et sera renouvelé à son échéance.`,
    ]);
    res.json({ success: true, cancelAtPeriodEnd: false });
  } catch (err) {
    console.error('[ProAuth] Erreur reactivate-subscription:', err.response?.data || err.message);
    res.status(500).json({ error: 'Erreur lors de la réactivation.' });
  }
});
// ─── POST /api/pro/auth/billing-portal ─────────────────────────────────────
router.post('/billing-portal', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant.' });
  }
  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'evidencesecret-temp');
    const email = decoded.email;

    const Stripe = require('stripe');
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

    // Client retrouvé quel que soit l'état de son abonnement : un client dont le
    // paiement a échoué doit pouvoir mettre à jour sa carte pour régulariser.
    let { customer } = await findCustomerAndActiveSubscription(stripe, email);
    if (!customer) customer = (await clientsStripeParEmail(stripe, email))[0] || null;
    if (!customer) {
      return res.status(404).json({ error: 'Client Stripe non trouvé.' });
    }

    const session = await stripe.billingPortal.sessions.create({
      customer: customer.id,
      return_url: 'https://evidence-platform-pied.vercel.app/billing',
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('[ProAuth] Erreur billing-portal:', err.response?.data || err.message);
    res.status(500).json({ error: "Erreur lors de l'ouverture du portail." });
  }
});
// ─── POST /api/pro/auth/support-request ────────────────────────────────────
router.post('/support-request', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant.' });
  }
  const token = authHeader.split(' ')[1];
  const { subject, message, companyName } = req.body;

  if (!subject || !message) {
    return res.status(400).json({ error: 'Sujet et message requis.' });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'evidencesecret-temp');
    const email = decoded.email;

    // 1. Envoyer l'email via Resend
    await axios.post('https://api.resend.com/emails', {
      from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
      to: 'contact@evidence-homestaging.fr',
      reply_to: email,
      subject: `[Support PRO] ${subject}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #f8f7f4; padding: 32px;">
          <div style="background: #1a1a1a; padding: 24px; border-radius: 12px; text-align: center; margin-bottom: 24px;">
            <h1 style="color: #c8a96e; margin: 0; font-size: 22px;">Evidence Home Staging</h1>
          </div>
          <div style="background: #fff; border-radius: 12px; padding: 24px;">
            <h2 style="color: #1a1a1a; font-size: 18px;">Nouvelle demande de support</h2>
            <p style="color: #555;"><strong>Entreprise :</strong> ${companyName || '—'}</p>
            <p style="color: #555;"><strong>Email :</strong> ${email}</p>
            <p style="color: #555;"><strong>Sujet :</strong> ${subject}</p>
            <p style="color: #555; line-height: 1.6; white-space: pre-wrap;">${message}</p>
          </div>
        </div>
      `,
    }, {
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
    });

    // 2. Créer l'entrée dans Notion
    await axios.post(
      'https://api.notion.com/v1/pages',
      {
        parent: { database_id: process.env.NOTION_SUPPORT_DATABASE_ID },
        properties: {
          'Nom': { title: [{ text: { content: companyName || email } }] },
          'Email': { email: email },
          'Entreprise': { rich_text: [{ text: { content: companyName || '' } }] },
          'Sujet': { rich_text: [{ text: { content: subject } }] },
          'Message': { rich_text: [{ text: { content: message } }] },
          'Statut': { select: { name: 'Nouveau' } },
          'Date': { date: { start: new Date().toISOString() } },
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

    console.log(`[ProAuth] Demande de support envoyée: ${masquerEmail(email)}`);
    res.json({ success: true });
  } catch (err) {
    console.error('[ProAuth] Erreur support-request:', err.response?.data || err.message);
    res.status(500).json({ error: "Erreur lors de l'envoi de la demande." });
  }
});
module.exports = router;
