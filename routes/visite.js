// backend/routes/visite.js
// Visite interactive Évidence (décision du 18/12/2026).
//
// 1. GET /api/visite/:code — contenu PUBLIC d'une visite, pour la page
//    /visite/[code] du site : pièces (avant / après pour un bien vide, visuels
//    valorisés pour un bien habité), photos complémentaires, vidéo si elle est
//    prête, marque (agence PRO ou Évidence). AUCUNE donnée personnelle : ni nom
//    du client, ni e-mail, ni adresse du bien. Le code (20 caractères au hasard)
//    est impossible à deviner. Une visite reste en ligne 6 mois.
//
// 2. runVisiteCheck() — toutes les 5 minutes, crée les visites des dossiers livrés :
//    - PRO (Projets PRO) : « Visite demandée » cochée + Statut « Livré » ;
//    - Particuliers (Clients) : « Vidéo demandée » cochée (Pack Vente accélérée)
//      + Statut « Terminé », sans rétractation.
//    Elle écrit « Code visite » et « Date visite » dans Notion et envoie l'e-mail
//    « Votre visite en images est prête ». Elle ne modifie ni les photos, ni la
//    livraison, ni la vidéo.
//    Seuls les dossiers créés à partir du VISITE_DEPUIS (variable Railway,
//    par défaut 2026-12-18) sont concernés : pas de visite surprise pour les
//    anciens dossiers.
//    Interrupteur : variable Railway VISITE_ACTIVE = "false" pour arrêter la
//    création des visites (les visites existantes restent consultables).

const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const { masquerEmail } = require('./masquage');
const { queryAll, getPage, patchPage } = require('./notionHelpers');

const router = express.Router();

const SITE_URL = 'https://evidence-platform-pied.vercel.app';
const DUREE_VISITE_JOURS = 183; // environ 6 mois, comme les vidéos
const MENTION_AMENAGEMENT = "Projection virtuelle d'aménagement";
const MENTION_RENOVATION = 'Projection de rénovation – travaux non inclus';
const MENTION_HABITE = 'Mise en valeur virtuelle';
const FORMAT_CODE = /^[a-f0-9]{20}$/;

const SOURCES = [
  {
    type: 'pro',
    base: () => process.env.NOTION_PRO_PROJECTS_DATABASE_ID,
    basePhotos: () => process.env.NOTION_PHOTOS_PRO_DATABASE_ID,
    relation: 'Projet',
    statutLivre: 'Livré',
    caseDemande: 'Visite demandée',
  },
  {
    type: 'particulier',
    base: () => process.env.NOTION_DATABASE_ID,
    basePhotos: () => process.env.NOTION_PHOTOS_DATABASE_ID,
    relation: 'Nom du Client',
    statutLivre: 'Terminé',
    caseDemande: 'Vidéo demandée', // Pack Vente accélérée = vidéo + visite
  },
];

const NOMS_PIECES = {
  salon: 'Salon',
  salon_salle_a_manger: 'Salon / Salle à manger',
  cuisine: 'Cuisine',
  salle_bain: 'Salle de bain',
  chambre_parentale: 'Chambre parentale',
  chambre_enfant: 'Chambre enfant',
  chambre_ado: 'Chambre ado',
  balcon_terrasse: 'Balcon / Terrasse',
  entree: 'Entrée',
  bureau: 'Bureau',
  jardin: 'Jardin',
  facade: 'Façade',
  vue: 'Vue',
  piscine: 'Piscine',
  salle_a_manger: 'Salle à manger',
  chambre: 'Chambre',
  garage: 'Garage',
};
function nomPiece(code) {
  if (!code || code === 'autre') return null;
  if (NOMS_PIECES[code]) return NOMS_PIECES[code];
  const t = String(code).replace(/_/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

const texte = (prop) => (prop?.title || prop?.rich_text || []).map((t) => t.plain_text).join('');
const echapper = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function estHabite(source, dossier) {
  const pr = dossier.properties || {};
  const t = source.type === 'particulier'
    ? pr['Type de prestation']?.select?.name || ''
    : pr['Type de bien']?.select?.name || '';
  return t.toLowerCase().includes('habité');
}

/** Date de fin de la visite (AAAA-MM-JJ), 6 mois après sa création */
function finDeVisite(dateVisite) {
  if (!dateVisite) return null;
  const d = new Date(`${dateVisite}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + DUREE_VISITE_JOURS);
  return d.toISOString().slice(0, 10);
}
function estExpiree(dateVisite, maintenant = new Date()) {
  const fin = finDeVisite(dateVisite);
  return !!fin && maintenant.toISOString().slice(0, 10) > fin;
}

// ─── Contenu de la visite ────────────────────────────────────────────────────
/**
 * Même logique que la vidéo (videoJob.js), sans limite de nombre :
 * bien vide → avant / après validés, associés par pièce ; si le nombre d'« Avant »
 * et d'« Après » d'une pièce diffère, ses « Après » sont montrés seuls (jamais un
 * mauvais avant / après) ; bien habité → uniquement les visuels valorisés ;
 * puis les photos complémentaires, telles quelles.
 */
function construirePieces(photos, { habite = false } = {}) {
  const parDate = (a, b) => new Date(a.created_time) - new Date(b.created_time);
  const typeDe = (p) => p.properties['Type']?.select?.name;
  const url = (p) => p.properties['URL photo']?.url;
  const piece = (p) => p.properties['Pièce']?.select?.name || '';
  const valide = (p) => ['Validé', 'Envoyé'].includes(p.properties['Statut']?.select?.name) || p.properties['Validé']?.checkbox === true;

  const avants = photos.filter((p) => typeDe(p) === 'Avant' && url(p)).sort(parDate);
  const apres = photos.filter((p) => typeDe(p) === 'Après' && valide(p) && url(p)).sort(parDate);
  const complements = photos.filter((p) => typeDe(p) === 'Complément vidéo' && url(p)).sort(parDate);

  const mentionPour = (avant, codePiece) => {
    const choix = avant?.properties['Choix cuisine']?.select?.name;
    return ['cuisine', 'salle_bain'].includes(codePiece) && choix === 'projection_modernisee'
      ? MENTION_RENOVATION
      : MENTION_AMENAGEMENT;
  };

  const pieces = [];
  if (habite) {
    for (const ap of apres) {
      const p = piece(ap);
      const m = mentionPour(avants.find((x) => piece(x) === p), p);
      pieces.push({ type: 'photo', titre: nomPiece(p), image: url(ap), mention: m === MENTION_RENOVATION ? m : MENTION_HABITE });
    }
  } else {
    const vues = [];
    for (const a of avants) {
      const p = piece(a);
      if (vues.includes(p)) continue;
      vues.push(p);
      const avantsPiece = avants.filter((x) => piece(x) === p);
      const apresPiece = apres.filter((x) => piece(x) === p);
      if (apresPiece.length === 0) continue;
      if (apresPiece.length === avantsPiece.length) {
        avantsPiece.forEach((av, i) => pieces.push({
          type: 'avant_apres', titre: nomPiece(p), avant: url(av), apres: url(apresPiece[i]), mention: mentionPour(av, p),
        }));
      } else {
        apresPiece.forEach((ap) => pieces.push({
          type: 'photo', titre: nomPiece(p), image: url(ap), mention: mentionPour(avantsPiece[0], p),
        }));
      }
    }
  }
  for (const c of complements) {
    pieces.push({ type: 'photo', titre: nomPiece(c.properties['Pièce']?.select?.name || null), image: url(c), mention: null });
  }

  // Titres uniques pour la navigation : « Chambre », « Chambre 2 »…
  const compte = {};
  for (const p of pieces) {
    const base = p.titre || 'Le bien';
    compte[base] = (compte[base] || 0) + 1;
    p.titre = compte[base] > 1 ? `${base} ${compte[base]}` : base;
  }
  return pieces;
}

function lienMatterportSur(url) {
  try {
    const u = new URL(String(url || ''));
    const m = u.searchParams.get('m') || '';
    return u.protocol === 'https:' && u.hostname === 'my.matterport.com' && /^[A-Za-z0-9]{6,30}$/.test(m)
      ? `https://my.matterport.com/show/?m=${m}`
      : null;
  } catch {
    return null;
  }
}

async function marqueDe(source, dossier) {
  if (source.type === 'particulier') {
    return { type: 'evidence', nom: 'Évidence Home Staging', logo: null, telephone: null, site: 'evidence-homestaging.fr' };
  }
  const subId = dossier.properties['Nom entreprise']?.relation?.[0]?.id;
  const sp = subId ? (await getPage(subId)).properties || {} : {};
  return {
    type: 'pro',
    nom: texte(sp['Nom entreprise']) || 'Votre agence',
    logo: sp['Logo']?.url || null,
    telephone: sp['Téléphone']?.phone_number || null,
    site: texte(sp['Site web']) || sp['Email']?.email || null,
  };
}

async function trouverDossier(code) {
  for (const source of SOURCES) {
    const base = source.base();
    if (!base) continue;
    const res = await queryAll(base, { filter: { property: 'Code visite', rich_text: { equals: code } } });
    if (res.length > 0) return { source, dossier: res[0] };
  }
  return null;
}

async function contenuVisite(code) {
  const trouve = await trouverDossier(code);
  if (!trouve) return { statut: 404 };
  const { source, dossier } = trouve;
  const pr = dossier.properties;
  if (pr['Rétractation']?.date?.start) return { statut: 404 };
  const dateVisite = pr['Date visite']?.date?.start || null;
  if (estExpiree(dateVisite)) return { statut: 410 };

  const habite = estHabite(source, dossier);
  const photos = await queryAll(source.basePhotos(), {
    filter: { property: source.relation, relation: { contains: dossier.id } },
  });
  const video = pr['Statut vidéo']?.select?.name === 'Prête'
    ? { verticale: pr['Vidéo verticale']?.url || null, horizontale: pr['Vidéo horizontale']?.url || null }
    : null;

  return {
    statut: 200,
    donnees: {
      habite,
      titre: source.type === 'pro' ? texte(pr['Titre visite']).slice(0, 80) || null : null,
      marque: await marqueDe(source, dossier),
      pieces: construirePieces(photos, { habite }),
      video,
      // Visite 3D Matterport de l'agence (lien vérifié à l'enregistrement, revérifié ici)
      matterport: source.type === 'pro' ? lienMatterportSur(pr['Lien Matterport']?.url) : null,
      disponibleJusquau: finDeVisite(dateVisite),
    },
  };
}

// Petite mémoire de 5 minutes : une visite partagée peut être ouverte souvent,
// sans interroger Notion à chaque fois
const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();

router.get('/:code', async (req, res) => {
  const code = String(req.params.code || '').toLowerCase();
  if (!FORMAT_CODE.test(code)) return res.status(404).json({ error: 'Visite introuvable.' });

  const enCache = cache.get(code);
  let resultat = enCache && Date.now() - enCache.t < CACHE_MS ? enCache.r : null;
  try {
    if (!resultat) {
      resultat = await contenuVisite(code);
      if (cache.size > 500) cache.clear();
      cache.set(code, { t: Date.now(), r: resultat });
    }
  } catch (err) {
    console.error('[Visite] Erreur lecture :', err.response?.data || err.message);
    return res.status(500).json({ error: 'Visite momentanément indisponible.' });
  }

  res.set('X-Robots-Tag', 'noindex');
  if (resultat.statut === 404) return res.status(404).json({ error: 'Visite introuvable.' });
  if (resultat.statut === 410) return res.status(410).json({ error: "Cette visite n'est plus disponible.", expiree: true });
  res.json(resultat.donnees);
});

// ─── Création des visites à la livraison ─────────────────────────────────────
const nouveauCode = () => crypto.randomBytes(10).toString('hex');
const lienVisite = (code) => `${SITE_URL}/visite/${code}`;

async function envoyerEmailVisite(source, dossier, code) {
  let email = null;
  let nom = 'cher client';
  if (source.type === 'particulier') {
    email = dossier.properties['Email']?.email || null;
    nom = texte(dossier.properties['Nom du Client']) || nom;
  } else {
    const subId = dossier.properties['Nom entreprise']?.relation?.[0]?.id;
    if (subId) {
      const sp = (await getPage(subId)).properties || {};
      email = sp['Email']?.email || null;
      nom = texte(sp['Nom entreprise']) || nom;
    }
  }
  if (!email) {
    console.log('[Visite] Email introuvable, envoi annulé.');
    return;
  }
  const ou = source.type === 'pro'
    ? 'Le lien et son QR code sont aussi dans votre espace professionnel, sur la page du projet.'
    : 'Le lien et son QR code sont aussi sur votre page de suivi de commande.';
  try {
    await axios.post('https://api.resend.com/emails', {
      from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
      to: email,
      subject: 'Votre visite en images est prête',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #f8f7f4; padding: 32px;">
          <div style="background: #1a1a1a; padding: 24px; border-radius: 12px; text-align: center; margin-bottom: 24px;">
            <h1 style="color: #c8a96e; margin: 0; font-size: 22px;">Evidence Home Staging</h1>
          </div>
          <div style="background: #fff; border-radius: 12px; padding: 24px;">
            <h2 style="color: #1a1a1a; font-size: 18px;">Bonjour ${echapper(nom)},</h2>
            <p style="color: #555; line-height: 1.6;">
              La visite en images de votre bien est prête. Partagez ce lien avec vos acquéreurs :
              ils parcourent le bien pièce par pièce, sur téléphone comme sur ordinateur.
            </p>
            <div style="text-align: center; margin: 28px 0;">
              <a href="${lienVisite(code)}" style="background: #b88a44; color: #fff; text-decoration: none; padding: 14px 28px; border-radius: 8px; display: inline-block; font-size: 14px;">
                Voir la visite
              </a>
            </div>
            <p style="color: #555; line-height: 1.6; font-size: 13px; word-break: break-all;">${lienVisite(code)}</p>
            <p style="color: #888; font-size: 12px; line-height: 1.6;">
              ${ou} La visite reste en ligne pendant 6 mois.
            </p>
          </div>
        </div>
      `,
    }, {
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    });
    console.log(`[Visite] Email visite envoyé à ${masquerEmail(email)}`);
  } catch (err) {
    console.error('[Visite] Erreur email :', err.response?.data || err.message);
  }
}

let occupe = false;
async function runVisiteCheck() {
  if (occupe) return;
  if (String(process.env.VISITE_ACTIVE || '').toLowerCase() === 'false') return;
  occupe = true;
  try {
    const depuis = /^\d{4}-\d{2}-\d{2}$/.test(process.env.VISITE_DEPUIS || '') ? process.env.VISITE_DEPUIS : '2026-12-18';
    for (const source of SOURCES) {
      const base = source.base();
      if (!base) continue;
      const aFaire = await queryAll(base, {
        filter: {
          and: [
            { property: source.caseDemande, checkbox: { equals: true } },
            { property: 'Statut', select: { equals: source.statutLivre } },
            { property: 'Code visite', rich_text: { is_empty: true } },
            { timestamp: 'created_time', created_time: { on_or_after: depuis } },
          ],
        },
      });
      for (const dossier of aFaire.slice(0, 10)) {
        if (dossier.properties['Rétractation']?.date?.start) continue;
        const code = nouveauCode();
        await patchPage(dossier.id, {
          'Code visite': { rich_text: [{ text: { content: code } }] },
          'Date visite': { date: { start: new Date().toISOString().slice(0, 10) } },
        });
        console.log(`[Visite] ${source.type} — visite créée pour le dossier ${dossier.id}`);
        await envoyerEmailVisite(source, dossier, code);
      }
    }
  } catch (err) {
    console.error('[Visite] Erreur création :', err.response?.data || err.message);
  } finally {
    occupe = false;
  }
}

module.exports = router;
module.exports.runVisiteCheck = runVisiteCheck;
module.exports.construirePieces = construirePieces;
module.exports.finDeVisite = finDeVisite;
module.exports.estExpiree = estExpiree;
module.exports.lienVisite = lienVisite;
module.exports.viderCache = () => cache.clear();
