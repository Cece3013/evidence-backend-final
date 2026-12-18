// backend/routes/proProjects.js
// Projets PRO — branchés sur les systèmes validés (septembre 2026) :
//  - bien vide   : pipeline V1 (photo vérifiée AVANT l'envoi, choix cuisine /
//                  salle de bain, famille de style par projet) ;
//  - bien habité : pipeline habités PRO validé.
// La génération n'est plus faite ici : chaque photo « Avant » est déposée
// dans Notion (Photos PRO) avec « Statut génération : À générer », puis le
// générateur (generateurJob.js) la traite, et l'image « Après » attend votre
// validation, exactement comme pour les particuliers.
//
// Quota :
//  - photos INCLUSES dans l'offre : remises à zéro chaque mois calendaire ;
//  - photos SUPPLÉMENTAIRES achetées : un solde (colonne « Photos
//    supplémentaires » de la fiche abonnement), valable sans limite de durée.
// Un projet consomme d'abord les photos incluses du mois, puis le solde.
// La part prise sur le solde est notée dans « Photos sur supplément » du projet.
//
// Vidéo (lot C, décisions du 21/11/2026) :
//  - 1 vidéo = 1 projet ; 2 / 5 / 10 vidéos par mois calendaire selon l'offre,
//    non reportées d'un mois sur l'autre ;
//  - case « Créer la vidéo » ; photos complémentaires possibles (non transformées,
//    10 photos au total avec celles du projet), NON comptées dans le quota photos ;
//  - la vidéo est fabriquée par videoJob.js une fois le projet « Livré ».
const express = require('express');
const axios = require('axios');
const { masquerEmail } = require('./masquage');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const Stripe = require('stripe');
const roomPromptsHabitesPro = require('./roomPromptsHabitesPro');
const router = express.Router();

const NOTION_HEADERS = {
  Authorization: `Bearer ${process.env.NOTION_API_KEY}`,
  'Notion-Version': '2022-06-28',
  'Content-Type': 'application/json',
};

const SITE_URL = 'https://evidence-platform-pied.vercel.app';

// Prix d'une photo supplémentaire selon l'offre, en centimes
const PRIX_PHOTO_SUP = {
  pro_starter: 1200,
  pro_business: 900,
  pro_agency: 700,
};

const OFFER_PHOTOS_LIMIT = {
  pro_starter: 10,
  pro_business: 30,
  pro_agency: 80,
};

// Types de pièces acceptés
const ROOM_TYPES_VIDE = [
  'salon', 'salon_salle_a_manger', 'cuisine', 'salle_bain', 'chambre_parentale',
  'chambre_enfant', 'chambre_ado', 'balcon_terrasse', 'entree',
];
const ROOM_TYPES_HABITE = Object.keys(roomPromptsHabitesPro);

// Vidéos incluses par mois selon l'offre (non reportées)
const VIDEOS_PAR_MOIS = {
  pro_starter: 2,
  pro_business: 5,
  pro_agency: 10,
};
const MAX_PHOTOS_VIDEO = 10; // photos du projet + photos complémentaires
// Visites interactives incluses par mois (18/12/2026) : compteur séparé des vidéos
const VISITES_PAR_MOIS = {
  pro_starter: 2,
  pro_business: 5,
  pro_agency: 10,
};
const TITRE_VISITE_MAX = 80;

// Lien de la visite 3D Matterport de l'agence (18/12/2026) : seuls les liens
// my.matterport.com/show/?m=<identifiant> sont acceptés, réécrits sous une forme sûre.
// Renvoie le lien propre, '' pour « aucun lien », ou null s'il est invalide.
function normaliserMatterport(brut) {
  const texte = String(brut ?? '').trim();
  if (!texte) return '';
  let u;
  try { u = new URL(texte); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'my.matterport.com') return null;
  if (!/^\/show\/?$/.test(u.pathname)) return null;
  const m = u.searchParams.get('m') || '';
  if (!/^[A-Za-z0-9]{6,30}$/.test(m)) return null;
  return `https://my.matterport.com/show/?m=${m}`;
}
const ERREUR_MATTERPORT = 'Lien Matterport invalide : copiez le lien de partage de votre visite (il commence par https://my.matterport.com/show/?m=).';
// Pièces proposées pour les photos complémentaires (titre affiché dans la vidéo)
const PIECES_COMPLEMENT = ['facade', 'jardin', 'balcon_terrasse', 'vue', 'piscine', 'entree', 'salon',
  'salle_a_manger', 'cuisine', 'chambre', 'salle_bain', 'bureau', 'garage', 'autre'];

const FAMILLES_STYLE = ['A', 'B', 'C', 'D', 'E'];
const ETATS_CUISINE_AVEC_CHOIX = ['CUISINE_EXISTANTE_PRESENTABLE', 'CUISINE_EXISTANTE_DATEE'];
const ETATS_SDB_AVEC_CHOIX = ['SDB_PRESENTABLE', 'SDB_DATEE'];
const CHOIX_VALIDES = ['valorisation_douce', 'projection_modernisee'];

function verifyToken(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  try {
    return jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET || 'evidence-secret-temp');
  } catch {
    return null;
  }
}

// Même jeton que celui délivré par /api/payments/verifier-photo
// (preuve que la photo a été vérifiée sur notre serveur).
function jetonValide(url, roomType, verification, jeton) {
  if (typeof jeton !== 'string' || jeton.length !== 64) return false;
  const attendu = crypto
    .createHmac('sha256', process.env.JWT_SECRET)
    .update(JSON.stringify([url, roomType, verification]))
    .digest('hex');
  return crypto.timingSafeEqual(Buffer.from(attendu), Buffer.from(jeton));
}

async function trouverAbonnement(email) {
  const res = await axios.post(
    `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_DATABASE_ID}/query`,
    { filter: { property: 'Email', email: { equals: email } } },
    { headers: NOTION_HEADERS }
  );
  return res.data.results[0] || null;
}

// État de l'abonnement Stripe pour cet email :
//  'actif'  → abonnement payé ou essai gratuit en cours
//  'impaye' → dernier paiement en échec, Stripe retente le prélèvement (accès suspendu)
//  'inactif'→ aucun abonnement en cours
async function etatAbonnement(email) {
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const clients = await stripe.customers.list({ email, limit: 10 });
  let impaye = false;
  for (const c of clients.data) {
    const subs = await stripe.subscriptions.list({ customer: c.id, status: 'all', limit: 10 });
    if (subs.data.some((s) => ['active', 'trialing'].includes(s.status))) return 'actif';
    if (subs.data.some((s) => ['past_due', 'unpaid', 'incomplete'].includes(s.status))) impaye = true;
  }
  return impaye ? 'impaye' : 'inactif';
}

// Abonnement Stripe actif (ou en période d'essai) pour cet email
async function abonnementActif(email) {
  return (await etatAbonnement(email)) === 'actif';
}

function messageAccesRefuse(etat) {
  return etat === 'impaye'
    ? "Votre dernier paiement n'a pas abouti. Mettez à jour votre moyen de paiement dans Facturation pour retrouver l'accès."
    : "Votre abonnement n'est pas actif. Vérifiez votre facturation.";
}

// Ce qui a déjà été utilisé ce mois-ci (mois calendaire) par cet abonnement :
// photos INCLUSES, vidéos (« Vidéo demandée ») et visites (« Visite demandée »)
async function consommationDuMois(subPageId) {
  const now = new Date();
  const debutMois = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  let total = 0;
  let videos = 0;
  let visites = 0;
  let cursor;
  do {
    const res = await axios.post(
      `https://api.notion.com/v1/databases/${process.env.NOTION_PRO_PROJECTS_DATABASE_ID}/query`,
      {
        filter: {
          and: [
            { property: 'Nom entreprise', relation: { contains: subPageId } },
            { timestamp: 'created_time', created_time: { on_or_after: debutMois } },
          ],
        },
        start_cursor: cursor,
      },
      { headers: NOTION_HEADERS }
    );
    for (const p of res.data.results) {
      const recues = p.properties['Photos reçues']?.number || 0;
      const surSupplement = p.properties['Photos sur supplément']?.number || 0;
      total += Math.max(0, recues - surSupplement);
      if (p.properties['Vidéo demandée']?.checkbox === true) videos += 1;
      if (p.properties['Visite demandée']?.checkbox === true) visites += 1;
    }
    cursor = res.data.has_more ? res.data.next_cursor : undefined;
  } while (cursor);
  return { photos: total, videos, visites };
}

async function quotaDe(subPage) {
  const offre = subPage.properties['Offre']?.select?.name || 'pro_starter';
  const inclus = OFFER_PHOTOS_LIMIT[offre] || 0;
  const supplementaires = Math.max(0, subPage.properties['Photos supplémentaires']?.number || 0);
  const conso = await consommationDuMois(subPage.id);
  const utilisees = conso.photos;
  const inclusRestantes = Math.max(0, inclus - utilisees);
  const videosIncluses = VIDEOS_PAR_MOIS[offre] || 0;
  return {
    offre,
    inclus,
    utilisees,
    inclusRestantes,
    supplementaires,
    restantes: inclusRestantes + supplementaires,
    total: inclus + supplementaires,
    prixPhotoSup: (PRIX_PHOTO_SUP[offre] || PRIX_PHOTO_SUP.pro_starter) / 100,
    videosIncluses,
    videosUtilisees: conso.videos,
    videosRestantes: Math.max(0, videosIncluses - conso.videos),
    maxPhotosVideo: MAX_PHOTOS_VIDEO,
    visitesIncluses: VISITES_PAR_MOIS[offre] || 0,
    visitesUtilisees: conso.visites,
    visitesRestantes: Math.max(0, (VISITES_PAR_MOIS[offre] || 0) - conso.visites),
  };
}

// Visite interactive du projet : lien, date de fin (6 mois) et expiration
function lireVisite(pp) {
  const code = (pp['Code visite']?.rich_text || []).map((t) => t.plain_text).join('');
  if (!code) return null;
  const { finDeVisite, estExpiree } = require('./visite');
  const date = pp['Date visite']?.date?.start || null;
  return { url: `${SITE_URL}/visite/${code}`, disponibleJusquau: finDeVisite(date), expiree: estExpiree(date) };
}

// ─── GET /api/pro/projects/quota ────────────────────────────────────────────
router.get('/quota', async (req, res) => {
  const decoded = verifyToken(req);
  if (!decoded) return res.status(401).json({ error: 'Non authentifié.' });
  try {
    const subPage = await trouverAbonnement(decoded.email);
    if (!subPage) return res.status(404).json({ error: 'Abonnement non trouvé.' });
    res.json(await quotaDe(subPage));
  } catch (err) {
    console.error('[ProProjects] Erreur quota:', err.response?.data || err.message);
    res.status(500).json({ error: 'Impossible de lire votre quota.' });
  }
});

// Vérifie les photos d'un projet. Retourne null si tout est bon, sinon un message.
function erreurPhotos(photos, typeBien) {
  const prefixeCloudinary = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/`;
  const types = typeBien === 'habite' ? ROOM_TYPES_HABITE : ROOM_TYPES_VIDE;

  for (let i = 0; i < photos.length; i++) {
    const p = photos[i] || {};
    const n = i + 1;
    if (typeof p.url !== 'string' || !p.url.startsWith(prefixeCloudinary)) return `Photo ${n} : photo invalide.`;
    if (!types.includes(p.roomType)) return `Photo ${n} : type de pièce inconnu.`;
    if (typeBien === 'habite') continue;

    if (!p.verification || !jetonValide(p.url, p.roomType, p.verification, p.jeton)) {
      return `Photo ${n} : elle n'a pas été vérifiée. Merci de la renvoyer.`;
    }
    const choixCuisine = p.roomType === 'cuisine' && ETATS_CUISINE_AVEC_CHOIX.includes(p.verification.cuisine);
    const choixSdb = p.roomType === 'salle_bain' && ETATS_SDB_AVEC_CHOIX.includes(p.verification.sdb);
    if ((choixCuisine || choixSdb) && !CHOIX_VALIDES.includes(p.choixCuisine)) {
      return `Photo ${n} : merci de choisir le niveau de traitement.`;
    }
  }
  return null;
}

// Vérifie les photos complémentaires de la vidéo. Retourne null si tout est bon.
function erreurPhotosVideo(photosVideo, video, nbPhotos) {
  if (photosVideo === undefined || photosVideo === null) return null;
  if (!Array.isArray(photosVideo)) return 'Photos complémentaires invalides.';
  if (photosVideo.length === 0) return null;
  if (!video) return 'Les photos complémentaires ne sont possibles qu\'avec la vidéo.';
  const permises = Math.max(0, MAX_PHOTOS_VIDEO - nbPhotos);
  if (photosVideo.length > permises) {
    return permises === 0
      ? `La vidéo compte déjà ${MAX_PHOTOS_VIDEO} photos : retirez les photos complémentaires.`
      : `Vous pouvez ajouter au plus ${permises} photo(s) complémentaire(s) (${MAX_PHOTOS_VIDEO} photos au total dans la vidéo).`;
  }
  const prefixeCloudinary = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/`;
  for (let i = 0; i < photosVideo.length; i++) {
    const u = photosVideo[i]?.url;
    if (typeof u !== 'string' || !u.startsWith(prefixeCloudinary)) return `Photo complémentaire ${i + 1} : photo invalide.`;
  }
  return null;
}

// ─── Projet « Photos telles quelles » (18/12/2026) ──────────────────────────
// Corps : { mode: 'sans_retouche', projectName, photosOriginales: [{ url, piece? }],
//           video?: boolean, visite?: boolean, titreVisite? }
// Les photos ne passent pas par l'IA et ne sont PAS décomptées du quota photos :
// seuls les crédits vidéo et / ou visite sont utilisés. Le projet est créé
// directement « Livré » : la vidéo et la visite sont fabriquées dans les minutes
// qui suivent (videoJob, visiteJob), sans validation par l'équipe.
const MAX_PHOTOS_SANS_RETOUCHE = 20; // la vidéo reprend les 10 premières

async function creerProjetSansRetouche(req, res, decoded) {
  const { projectName, photosOriginales } = req.body || {};
  const video = req.body?.video === true;
  const visite = req.body?.visite === true;
  const titreVisite = visite
    ? String(req.body?.titreVisite || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, TITRE_VISITE_MAX)
    : '';
  const lienMatterport = visite ? normaliserMatterport(req.body?.lienMatterport) : '';
  if (lienMatterport === null) return res.status(400).json({ error: ERREUR_MATTERPORT });
  if (!projectName || !String(projectName).trim()) {
    return res.status(400).json({ error: 'Nom du projet requis.' });
  }
  if (!video && !visite) {
    return res.status(400).json({ error: 'Cochez « Créer la vidéo », « Créer la visite » ou les deux.' });
  }
  if (!Array.isArray(photosOriginales) || photosOriginales.length === 0) {
    return res.status(400).json({ error: 'Ajoutez au moins une photo.' });
  }
  if (photosOriginales.length > MAX_PHOTOS_SANS_RETOUCHE) {
    return res.status(400).json({ error: `${MAX_PHOTOS_SANS_RETOUCHE} photos au maximum par projet.` });
  }
  const prefixeCloudinary = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/`;
  for (let i = 0; i < photosOriginales.length; i++) {
    const u = photosOriginales[i]?.url;
    if (typeof u !== 'string' || !u.startsWith(prefixeCloudinary)) return res.status(400).json({ error: `Photo ${i + 1} : photo invalide.` });
  }

  try {
    const subPage = await trouverAbonnement(decoded.email);
    if (!subPage) return res.status(404).json({ error: 'Abonnement non trouvé.' });
    const etat = await etatAbonnement(decoded.email);
    if (etat !== 'actif') {
      return res.status(403).json({ error: messageAccesRefuse(etat), etatAbonnement: etat });
    }
    const q = await quotaDe(subPage);
    if (video && q.videosRestantes <= 0) {
      return res.status(403).json({ error: `Quota vidéo du mois atteint (${q.videosIncluses} vidéo(s) incluse(s) dans votre offre).`, videosRestantes: 0 });
    }
    if (visite && q.visitesRestantes <= 0) {
      return res.status(403).json({ error: `Quota visite du mois atteint (${q.visitesIncluses} visite(s) incluse(s) dans votre offre).`, visitesRestantes: 0 });
    }

    const nom = String(projectName).trim();
    const projetRes = await axios.post(
      'https://api.notion.com/v1/pages',
      {
        parent: { database_id: process.env.NOTION_PRO_PROJECTS_DATABASE_ID },
        properties: {
          'Nom du projet': { title: [{ text: { content: nom } }] },
          'Nom entreprise': { relation: [{ id: subPage.id }] },
          'Statut': { select: { name: 'Livré' } },
          'Photos reçues': { number: 0 },
          'Photos livrées': { number: 0 },
          'Photos sur supplément': { number: 0 },
          'Type de bien': { select: { name: 'Sans retouche' } },
          ...(video ? { 'Vidéo demandée': { checkbox: true } } : {}),
          ...(visite ? { 'Visite demandée': { checkbox: true } } : {}),
          ...(visite && titreVisite ? { 'Titre visite': { rich_text: [{ text: { content: titreVisite } }] } } : {}),
          ...(visite && lienMatterport ? { 'Lien Matterport': { url: lienMatterport } } : {}),
        },
      },
      { headers: NOTION_HEADERS }
    );
    const projetId = projetRes.data.id;

    // Photos montrées telles quelles (comme les photos complémentaires) :
    // pas de « Statut génération », donc jamais envoyées au générateur
    for (let i = 0; i < photosOriginales.length; i++) {
      const c = photosOriginales[i];
      const piece = PIECES_COMPLEMENT.includes(c.piece) && c.piece !== 'autre' ? c.piece : null;
      const properties = {
        'Titre': { title: [{ text: { content: `${nom} — Photo ${i + 1}` } }] },
        'Projet': { relation: [{ id: projetId }] },
        'Type': { select: { name: 'Complément vidéo' } },
        'URL photo': { url: c.url },
        'Statut': { select: { name: 'En attente' } },
      };
      const parent = { database_id: process.env.NOTION_PHOTOS_PRO_DATABASE_ID };
      try {
        await axios.post('https://api.notion.com/v1/pages',
          { parent, properties: piece ? { ...properties, 'Pièce': { select: { name: piece } } } : properties },
          { headers: NOTION_HEADERS });
      } catch (err) {
        if (!piece || err.response?.status !== 400) throw err;
        console.error('[ProProjects] Pièce refusée par Notion, photo enregistrée sans pièce:', err.response?.data?.message);
        await axios.post('https://api.notion.com/v1/pages', { parent, properties }, { headers: NOTION_HEADERS });
      }
    }

    console.log(`[ProProjects] Projet sans retouche créé — ${nom} — ${photosOriginales.length} photo(s)` +
      (video ? ' — vidéo' : '') + (visite ? ' — visite' : ''));
    res.json({
      success: true,
      restantes: q.restantes,
      videosRestantes: video ? q.videosRestantes - 1 : q.videosRestantes,
      visitesRestantes: visite ? q.visitesRestantes - 1 : q.visitesRestantes,
    });
  } catch (err) {
    console.error('[ProProjects] Erreur création sans retouche:', err.response?.data || err.message);
    res.status(500).json({ error: 'Erreur lors de la création du projet.' });
  }
}

// ─── POST /api/pro/projects/create ──────────────────────────────────────────
// Corps : { projectName, typeBien: 'vide' | 'habite',
//           photos: [{ url, roomType, verification?, jeton?, choixCuisine? }],
//           video?: boolean, photosVideo?: [{ url, piece? }] }
// Sans « video » (ancienne version du site), aucune vidéo n'est demandée.
router.post('/create', async (req, res) => {
  const decoded = verifyToken(req);
  if (!decoded) return res.status(401).json({ error: 'Non authentifié.' });
  // Vidéo et / ou visite avec les photos telles quelles (18/12/2026)
  if (req.body?.mode === 'sans_retouche') return creerProjetSansRetouche(req, res, decoded);

  const { projectName, typeBien, photos, photosVideo } = req.body || {};
  const video = req.body?.video === true;
  const visite = req.body?.visite === true;
  const titreVisite = visite
    ? String(req.body?.titreVisite || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, TITRE_VISITE_MAX)
    : '';
  const lienMatterport = visite ? normaliserMatterport(req.body?.lienMatterport) : '';
  if (lienMatterport === null) return res.status(400).json({ error: ERREUR_MATTERPORT });
  if (!projectName || !String(projectName).trim()) {
    return res.status(400).json({ error: 'Nom du projet requis.' });
  }
  if (!['vide', 'habite'].includes(typeBien)) {
    return res.status(400).json({ error: 'Choisissez bien vide ou bien habité.' });
  }
  if (!Array.isArray(photos) || photos.length === 0) {
    return res.status(400).json({ error: 'Ajoutez au moins une photo.' });
  }

  const erreur = erreurPhotos(photos, typeBien) || erreurPhotosVideo(photosVideo, video, photos.length);
  if (erreur) return res.status(400).json({ error: erreur });
  const complements = video && Array.isArray(photosVideo) ? photosVideo : [];

  try {
    const subPage = await trouverAbonnement(decoded.email);
    if (!subPage) return res.status(404).json({ error: 'Abonnement non trouvé.' });

    const etat = await etatAbonnement(decoded.email);
    if (etat !== 'actif') {
      return res.status(403).json({ error: messageAccesRefuse(etat), etatAbonnement: etat });
    }

    const q = await quotaDe(subPage);
    const restantes = q.restantes;
    if (photos.length > restantes) {
      return res.status(403).json({
        error: `Quota atteint : il vous reste ${restantes} photo(s). Retirez des photos, achetez des photos supplémentaires ou changez d'offre.`,
        restantes,
      });
    }
    if (video && q.videosRestantes <= 0) {
      return res.status(403).json({
        error: `Quota vidéo du mois atteint (${q.videosIncluses} vidéo(s) incluse(s) dans votre offre). Décochez « Créer la vidéo » pour envoyer le projet.`,
        videosRestantes: 0,
      });
    }
    if (visite && q.visitesRestantes <= 0) {
      return res.status(403).json({
        error: `Quota visite du mois atteint (${q.visitesIncluses} visite(s) incluse(s) dans votre offre). Décochez « Créer la visite » pour envoyer le projet.`,
        visitesRestantes: 0,
      });
    }
    // D'abord les photos incluses du mois, puis le solde de photos supplémentaires
    const surSupplement = Math.max(0, photos.length - q.inclusRestantes);

    // 1. Le projet
    const famille = FAMILLES_STYLE[crypto.randomInt(FAMILLES_STYLE.length)];
    const nom = String(projectName).trim();
    const projetRes = await axios.post(
      'https://api.notion.com/v1/pages',
      {
        parent: { database_id: process.env.NOTION_PRO_PROJECTS_DATABASE_ID },
        properties: {
          'Nom du projet': { title: [{ text: { content: nom } }] },
          'Nom entreprise': { relation: [{ id: subPage.id }] },
          'Statut': { select: { name: 'Nouveau' } },
          'Photos reçues': { number: photos.length },
          'Photos livrées': { number: 0 },
          'Photos sur supplément': { number: surSupplement },
          'Type de bien': { select: { name: typeBien === 'habite' ? 'Bien habité' : 'Bien vide' } },
          ...(typeBien === 'vide' ? { 'Famille style': { select: { name: famille } } } : {}),
          ...(video ? { 'Vidéo demandée': { checkbox: true } } : {}),
          ...(visite ? { 'Visite demandée': { checkbox: true } } : {}),
          ...(visite && titreVisite ? { 'Titre visite': { rich_text: [{ text: { content: titreVisite } }] } } : {}),
          ...(visite && lienMatterport ? { 'Lien Matterport': { url: lienMatterport } } : {}),
        },
      },
      { headers: NOTION_HEADERS }
    );
    const projetId = projetRes.data.id;

    // Le solde de photos supplémentaires est débité de la part utilisée
    if (surSupplement > 0) {
      await axios.patch(
        `https://api.notion.com/v1/pages/${subPage.id}`,
        { properties: { 'Photos supplémentaires': { number: q.supplementaires - surSupplement } } },
        { headers: NOTION_HEADERS }
      );
    }

    // 2. Une ligne « Avant » par photo, directement dans la file du générateur
    for (let i = 0; i < photos.length; i++) {
      const p = photos[i];
      // Bien vide : choix cuisine / SDB. Bien habité (24/10/2026) : choix « conserver » ou
      // « projection modernisée » pour le salon et le salon / salle à manger.
      const piecesAvecChoix = typeBien === 'habite'
        ? ['salon', 'salon_salle_a_manger', 'chambre_parentale', 'chambre_enfant', 'chambre_ado', 'cuisine', 'salle_bain']
        : ['cuisine', 'salle_bain'];
      const avecChoix = piecesAvecChoix.includes(p.roomType) && CHOIX_VALIDES.includes(p.choixCuisine);
      await axios.post(
        'https://api.notion.com/v1/pages',
        {
          parent: { database_id: process.env.NOTION_PHOTOS_PRO_DATABASE_ID },
          properties: {
            'Titre': { title: [{ text: { content: `${nom} — ${p.roomType} — Avant` } }] },
            'Projet': { relation: [{ id: projetId }] },
            'Type': { select: { name: 'Avant' } },
            'URL photo': { url: p.url },
            'Pièce': { select: { name: p.roomType } },
            'Statut': { select: { name: 'En attente' } },
            'Statut génération': { select: { name: 'À générer' } },
            ...(typeBien === 'vide'
              ? { 'Contrôle photo': { rich_text: [{ text: { content: JSON.stringify(p.verification).slice(0, 1900) } }] } }
              : {}),
            ...(avecChoix ? { 'Choix cuisine': { select: { name: p.choixCuisine } } } : {}),
          },
        },
        { headers: NOTION_HEADERS }
      );
    }

    // 3. Photos complémentaires de la vidéo : utilisées telles quelles (pas de
    //    « Statut génération », donc jamais envoyées au générateur)
    for (let i = 0; i < complements.length; i++) {
      const c = complements[i];
      const piece = PIECES_COMPLEMENT.includes(c.piece) && c.piece !== 'autre' ? c.piece : null;
      const properties = {
        'Titre': { title: [{ text: { content: `${nom} — Complément vidéo ${i + 1}` } }] },
        'Projet': { relation: [{ id: projetId }] },
        'Type': { select: { name: 'Complément vidéo' } },
        'URL photo': { url: c.url },
        'Statut': { select: { name: 'En attente' } },
      };
      const parent = { database_id: process.env.NOTION_PHOTOS_PRO_DATABASE_ID };
      try {
        await axios.post('https://api.notion.com/v1/pages',
          { parent, properties: piece ? { ...properties, 'Pièce': { select: { name: piece } } } : properties },
          { headers: NOTION_HEADERS });
      } catch (err) {
        // Pièce refusée par Notion : la photo est enregistrée sans titre plutôt que de bloquer le projet
        if (!piece || err.response?.status !== 400) throw err;
        console.error('[ProProjects] Pièce du complément refusée par Notion, enregistrée sans pièce:', err.response?.data?.message);
        await axios.post('https://api.notion.com/v1/pages', { parent, properties }, { headers: NOTION_HEADERS });
      }
    }

    console.log(`[ProProjects] Projet créé — ${nom} — ${typeBien} — ${photos.length} photo(s)` +
      (video ? ` — vidéo demandée (${complements.length} complément(s))` : '') +
      (visite ? ' — visite demandée' : ''));
    res.json({
      success: true,
      restantes: restantes - photos.length,
      videosRestantes: video ? q.videosRestantes - 1 : q.videosRestantes,
      visitesRestantes: visite ? q.visitesRestantes - 1 : q.visitesRestantes,
    });
  } catch (err) {
    console.error('[ProProjects] Erreur création:', err.response?.data || err.message);
    res.status(500).json({ error: 'Erreur lors de la création du projet.' });
  }
});

// ─── POST /api/pro/projects/acheter-photos ──────────────────────────────────
// Corps : { quantite } — crée un paiement Stripe ponctuel. Le solde est
// crédité par le webhook Stripe à la confirmation du paiement.
router.post('/acheter-photos', async (req, res) => {
  const decoded = verifyToken(req);
  if (!decoded) return res.status(401).json({ error: 'Non authentifié.' });

  const quantite = parseInt(req.body?.quantite, 10);
  if (!Number.isInteger(quantite) || quantite < 1 || quantite > 100) {
    return res.status(400).json({ error: 'Choisissez entre 1 et 100 photos.' });
  }

  try {
    const subPage = await trouverAbonnement(decoded.email);
    if (!subPage) return res.status(404).json({ error: 'Abonnement non trouvé.' });
    const etat = await etatAbonnement(decoded.email);
    if (etat !== 'actif') {
      return res.status(403).json({ error: messageAccesRefuse(etat), etatAbonnement: etat });
    }

    const offre = subPage.properties['Offre']?.select?.name || 'pro_starter';
    const prix = PRIX_PHOTO_SUP[offre] || PRIX_PHOTO_SUP.pro_starter;

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: decoded.email,
      line_items: [{
        price_data: {
          currency: 'eur',
          unit_amount: prix,
          product_data: { name: 'Photos supplémentaires — Evidence PRO' },
        },
        quantity: quantite,
      }],
      success_url: `${SITE_URL}/dashboard?achat={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE_URL}/dashboard`,
      metadata: {
        type: 'pro_photos_sup',
        subPageId: subPage.id,
        quantite: String(quantite),
        email: decoded.email,
      },
    });

    console.log(`[ProProjects] Achat photos sup. — ${masquerEmail(decoded.email)} — ${quantite} photo(s)`);
    res.json({ checkoutUrl: session.url });
  } catch (err) {
    console.error('[ProProjects] Erreur achat photos:', err.response?.data || err.message);
    res.status(500).json({ error: "Impossible de lancer l'achat." });
  }
});

// Crédit du solde après paiement — appelé par le webhook Stripe ET au retour
// du pro sur son tableau de bord (le premier arrivé crédite).
// Protection contre un double crédit : le paiement Stripe est marqué
// « credite = oui » (repère permanent, qui survit aux redémarrages).
const sessionsCreditees = new Set();
async function crediterPhotosSupplementaires(session) {
  const m = session.metadata || {};
  if (m.type !== 'pro_photos_sup' || session.payment_status !== 'paid') return false;
  if (sessionsCreditees.has(session.id)) return false;
  sessionsCreditees.add(session.id);

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  if (paymentIntentId) {
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (pi.metadata?.credite === 'oui') return false;
  }

  const quantite = parseInt(m.quantite, 10) || 0;
  const pageRes = await axios.get(`https://api.notion.com/v1/pages/${m.subPageId}`, { headers: NOTION_HEADERS });
  const solde = pageRes.data.properties['Photos supplémentaires']?.number || 0;
  await axios.patch(
    `https://api.notion.com/v1/pages/${m.subPageId}`,
    { properties: { 'Photos supplémentaires': { number: solde + quantite } } },
    { headers: NOTION_HEADERS }
  );
  if (paymentIntentId) {
    await stripe.paymentIntents.update(paymentIntentId, { metadata: { credite: 'oui' } });
  }
  console.log(`[ProProjects] ${quantite} photo(s) supplémentaire(s) créditée(s) — ${masquerEmail(m.email)} — solde ${solde + quantite}`);
  return true;
}

// ─── POST /api/pro/projects/confirmer-achat ─────────────────────────────────
// Retour de Stripe sur le tableau de bord : { sessionId }.
router.post('/confirmer-achat', async (req, res) => {
  const decoded = verifyToken(req);
  if (!decoded) return res.status(401).json({ error: 'Non authentifié.' });

  const { sessionId } = req.body || {};
  if (typeof sessionId !== 'string' || !sessionId.startsWith('cs_')) {
    return res.status(400).json({ error: 'Paiement introuvable.' });
  }

  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.metadata?.type !== 'pro_photos_sup' || session.metadata?.email !== decoded.email) {
      return res.status(404).json({ error: 'Paiement introuvable.' });
    }
    if (session.payment_status !== 'paid') {
      return res.status(400).json({ error: "Le paiement n'est pas encore confirmé." });
    }
    await crediterPhotosSupplementaires(session);
    res.json({ success: true, quantite: parseInt(session.metadata.quantite, 10) || 0 });
  } catch (err) {
    console.error('[ProProjects] Erreur confirmation achat:', err.response?.data || err.message);
    res.status(500).json({ error: "Impossible de confirmer l'achat." });
  }
});

// ─── GET /api/pro/projects/:id ──────────────────────────────────────────────
// Détail d'un projet pour son propriétaire : infos + paires avant / après.
// Seules les images « Après » VALIDÉES par l'équipe sont visibles.
router.get('/:id', async (req, res) => {
  const decoded = verifyToken(req);
  if (!decoded) return res.status(401).json({ error: 'Non authentifié.' });

  try {
    const subPage = await trouverAbonnement(decoded.email);
    if (!subPage) return res.status(404).json({ error: 'Abonnement non trouvé.' });

    const projetRes = await axios.get(`https://api.notion.com/v1/pages/${req.params.id}`, { headers: NOTION_HEADERS });
    const projet = projetRes.data;
    const proprietaire = (projet.properties['Nom entreprise']?.relation || []).some((r) => r.id === subPage.id);
    if (!proprietaire) return res.status(404).json({ error: 'Projet introuvable.' });

    // Toutes les photos du projet, dans l'ordre de création
    const photos = [];
    let cursor;
    do {
      const r = await axios.post(
        `https://api.notion.com/v1/databases/${process.env.NOTION_PHOTOS_PRO_DATABASE_ID}/query`,
        {
          filter: { property: 'Projet', relation: { contains: projet.id } },
          sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
          start_cursor: cursor,
        },
        { headers: NOTION_HEADERS }
      );
      photos.push(...r.data.results);
      cursor = r.data.has_more ? r.data.next_cursor : undefined;
    } while (cursor);

    const lire = (ph) => ({
      piece: (ph.properties['Pièce']?.select?.name || '').toLowerCase(),
      url: ph.properties['URL photo']?.url || null,
      statut: ph.properties['Statut']?.select?.name || '',
    });
    const avants = photos.filter((ph) => ph.properties['Type']?.select?.name === 'Avant').map(lire);
    const apresValides = photos
      .filter((ph) => ph.properties['Type']?.select?.name === 'Après')
      .map(lire)
      .filter((a) => ['Validé', 'Envoyé'].includes(a.statut));

    // Chaque « Après » validée est associée à une « Avant » de la même pièce
    const utilisees = new Set();
    const paires = apresValides.map((apres) => {
      const i = avants.findIndex((av, idx) => !utilisees.has(idx) && av.piece === apres.piece);
      if (i >= 0) utilisees.add(i);
      return { piece: apres.piece, avant: i >= 0 ? avants[i].url : null, apres: apres.url };
    });

    const pp = projet.properties;
    res.json({
      id: projet.id,
      name: pp['Nom du projet']?.title?.[0]?.plain_text || '—',
      projectId: pp['ID projet']?.unique_id ? `${pp['ID projet'].unique_id.prefix}-${pp['ID projet'].unique_id.number}` : '—',
      status: pp['Statut']?.select?.name || '—',
      typeBien: pp['Type de bien']?.select?.name || null,
      createdDate: pp['Date de création']?.date?.start || projet.created_time,
      photosReceived: avants.length,
      photosDelivered: paires.length,
      paires,
      videoDemandee: pp['Vidéo demandée']?.checkbox === true,
      statutVideo: pp['Statut vidéo']?.select?.name || null,
      video: pp['Statut vidéo']?.select?.name === 'Prête'
        ? { verticale: pp['Vidéo verticale']?.url || null, horizontale: pp['Vidéo horizontale']?.url || null }
        : null,
      visiteDemandee: pp['Visite demandée']?.checkbox === true,
      titreVisite: (pp['Titre visite']?.rich_text || []).map((t) => t.plain_text).join('') || null,
      visite: lireVisite(pp),
      lienMatterport: pp['Lien Matterport']?.url || null,
    });
  } catch (err) {
    console.error('[ProProjects] Erreur détail:', err.response?.data || err.message);
    res.status(500).json({ error: 'Impossible de charger le projet.' });
  }
});

// ─── PATCH /api/pro/projects/:id/matterport ─────────────────────────────────
// Corps : { lien } — ajoute, modifie ou retire ('') le lien Matterport d'un projet
// avec visite. Souvent le scan est fait après l'envoi des photos.
router.patch('/:id/matterport', express.json(), async (req, res) => {
  const decoded = verifyToken(req);
  if (!decoded) return res.status(401).json({ error: 'Non authentifié.' });
  const lien = normaliserMatterport(req.body?.lien);
  if (lien === null) return res.status(400).json({ error: ERREUR_MATTERPORT });
  try {
    const subPage = await trouverAbonnement(decoded.email);
    if (!subPage) return res.status(404).json({ error: 'Abonnement non trouvé.' });
    const projetRes = await axios.get(`https://api.notion.com/v1/pages/${req.params.id}`, { headers: NOTION_HEADERS });
    const projet = projetRes.data;
    const proprietaire = (projet.properties['Nom entreprise']?.relation || []).some((r) => r.id === subPage.id);
    if (!proprietaire) return res.status(404).json({ error: 'Projet introuvable.' });
    if (projet.properties['Visite demandée']?.checkbox !== true) {
      return res.status(400).json({ error: 'Ce projet n\'a pas de visite.' });
    }
    await axios.patch(
      `https://api.notion.com/v1/pages/${projet.id}`,
      { properties: { 'Lien Matterport': { url: lien || null } } },
      { headers: NOTION_HEADERS }
    );
    require('./visite').viderCache(); // la visite affiche le nouveau lien tout de suite
    res.json({ success: true, lienMatterport: lien || null });
  } catch (err) {
    console.error('[ProProjects] Erreur lien Matterport:', err.response?.data || err.message);
    res.status(500).json({ error: "Impossible d'enregistrer le lien." });
  }
});

module.exports = router;
module.exports.normaliserMatterport = normaliserMatterport;
module.exports.ROOM_TYPES_HABITE = ROOM_TYPES_HABITE;
module.exports.crediterPhotosSupplementaires = crediterPhotosSupplementaires;
