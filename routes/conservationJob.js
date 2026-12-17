// backend/routes/conservationJob.js
//
// Durée de conservation des données (politique de confidentialité : 3 ans maximum
// après le dernier contact). Décision du 17/12/2026. Tourne une fois par jour.
//
//  1. Dossiers particuliers sans activité depuis plus de 3 ans : photos (Cloudinary),
//     rapport PDF, fiches photos et fiche client (Notion) supprimés.
//  2. Projets PRO sans activité depuis plus de 3 ans : photos et fiches supprimées.
//  3. Agences dont l'abonnement Stripe est terminé depuis plus de 3 ans :
//     logo et fiche abonnement supprimés. Une agence abonnée n'est jamais touchée.
//  4. Photos et rapports PDF de plus de 3 ans restés sur Cloudinary sans dossier.
//
// SÉCURITÉ : simulation par défaut. Rien n'est supprimé tant que la variable
// Railway PHOTOS_SUPPRESSION ne vaut pas « active » : la tâche écrit seulement
// dans les logs ce qu'elle supprimerait. Les fiches Notion supprimées passent
// par la corbeille de Notion (récupérables 30 jours). Les factures restent dans Stripe.
// Les vidéos (6 mois) sont gérées par videoJob.js.

const crypto = require('crypto');
const axios = require('axios');
const FormData = require('form-data');
const { queryAll } = require('./notionHelpers');

const DUREE_ANS = 3;
const UN_JOUR = 24 * 3600 * 1000;
const ETATS_ABONNEMENT_EN_COURS = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'];

const actif = () => String(process.env.PHOTOS_SUPPRESSION || '').toLowerCase() === 'active';
const limite = () => new Date(Date.now() - DUREE_ANS * 365.25 * UN_JOUR);
const LOG = '[Conservation]';

function notionHeaders() {
  return {
    'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
    'Notion-Version': '2022-06-28',
    'Content-Type': 'application/json',
  };
}

// ── Cloudinary ──────────────────────────────────────────────────────────────

/** Retrouve le type et l'identifiant Cloudinary à partir d'une adresse de NOTRE compte. */
function identifiantCloudinary(url) {
  if (typeof url !== 'string') return null;
  const m = url.match(/^https:\/\/res\.cloudinary\.com\/([^/]+)\/(image|raw|video)\/upload\/(.+)$/);
  if (!m || m[1] !== process.env.CLOUDINARY_CLOUD_NAME) return null;
  const segments = m[3].split('?')[0].split('/');
  const iVersion = segments.findIndex((s) => /^v\d+$/.test(s));
  // Sans numéro de version, on écarte les éventuelles transformations (ex. « c_limit,w_2000 »)
  const reste = iVersion >= 0 ? segments.slice(iVersion + 1) : segments.filter((s) => !/^[a-z]{1,3}_[^/]*$/.test(s));
  let publicId = decodeURIComponent(reste.join('/'));
  if (m[2] !== 'raw') publicId = publicId.replace(/\.[a-zA-Z0-9]+$/, ''); // l'extension ne fait pas partie de l'identifiant
  return publicId ? { type: m[2], publicId } : null;
}

function signer(params) {
  const chaine = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  return crypto.createHash('sha1').update(chaine + process.env.CLOUDINARY_API_SECRET).digest('hex');
}

async function supprimerCloudinary({ type, publicId }) {
  const params = { invalidate: 'true', public_id: publicId, timestamp: Math.round(Date.now() / 1000) };
  const form = new FormData();
  for (const [k, v] of Object.entries(params)) form.append(k, String(v));
  form.append('api_key', process.env.CLOUDINARY_API_KEY);
  form.append('signature', signer(params));
  await axios.post(`https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/${type}/destroy`, form, { headers: form.getHeaders() });
}

/** Supprime un fichier Cloudinary (ou l'annonce en simulation). Retourne true si traité. */
async function effacerFichier(url, bilan) {
  const id = identifiantCloudinary(url);
  if (!id) return false;
  if (actif()) await supprimerCloudinary(id);
  bilan.fichiers += 1;
  return true;
}

// ── Notion ──────────────────────────────────────────────────────────────────

/** Met une fiche Notion à la corbeille (récupérable 30 jours), ou l'annonce en simulation. */
async function effacerFiche(pageId, bilan) {
  if (actif()) {
    await axios.patch(`https://api.notion.com/v1/pages/${pageId}`, { archived: true }, { headers: notionHeaders() });
  }
  bilan.fiches += 1;
}

const inactifDepuis3Ans = () => ({ timestamp: 'last_edited_time', last_edited_time: { before: limite().toISOString() } });

/** Supprime un dossier (client ou projet) : ses photos, son rapport PDF, puis les fiches. */
async function effacerDossier(dossier, basePhotos, relation, bilan) {
  const photos = await queryAll(basePhotos, { filter: { property: relation, relation: { contains: dossier.id } } });
  for (const ph of photos) {
    await effacerFichier(ph.properties['URL photo']?.url, bilan);
    await effacerFiche(ph.id, bilan);
  }
  for (const f of dossier.properties['Rapport PDF']?.files || []) {
    await effacerFichier(f.external?.url || f.file?.url, bilan);
  }
  await effacerFiche(dossier.id, bilan);
  bilan.dossiers += 1;
}

async function traiterDossiers(nom, base, basePhotos, relation, bilan) {
  if (!base || !basePhotos) return;
  const anciens = await queryAll(base, { filter: inactifDepuis3Ans() });
  for (const d of anciens) {
    try {
      await effacerDossier(d, basePhotos, relation, bilan);
    } catch (err) {
      bilan.erreurs += 1;
      console.error(`${LOG} ${nom} ${d.id} :`, err.response?.data?.message || err.message);
    }
  }
}

// ── Agences ─────────────────────────────────────────────────────────────────

/** Date de fin de l'abonnement Stripe, ou null si un abonnement est en cours. */
async function finAbonnement(email, dateParDefaut) {
  const Stripe = require('stripe');
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const clients = await stripe.customers.list({ email, limit: 100 });
  let fin = 0;
  for (const c of clients.data) {
    const abos = await stripe.subscriptions.list({ customer: c.id, status: 'all', limit: 100 });
    for (const a of abos.data) {
      if (ETATS_ABONNEMENT_EN_COURS.includes(a.status)) return null;
      fin = Math.max(fin, (a.ended_at || a.canceled_at || a.created || 0) * 1000);
    }
  }
  return fin ? new Date(fin) : dateParDefaut; // jamais abonné : dernière modification de la fiche
}

async function traiterAgences(bilan) {
  const base = process.env.NOTION_PRO_DATABASE_ID;
  if (!base) return;
  const anciennes = await queryAll(base, { filter: inactifDepuis3Ans() });
  for (const ag of anciennes) {
    try {
      const email = ag.properties['Email']?.email;
      const fin = email ? await finAbonnement(email, new Date(ag.last_edited_time)) : new Date(ag.last_edited_time);
      if (!fin || fin >= limite()) continue; // abonnée, ou fin trop récente
      await effacerFichier(ag.properties['Logo']?.url, bilan);
      await effacerFiche(ag.id, bilan);
      bilan.agences += 1;
    } catch (err) {
      bilan.erreurs += 1;
      console.error(`${LOG} Agence ${ag.id} :`, err.response?.data?.message || err.message);
    }
  }
}

// ── Fichiers orphelins sur Cloudinary ───────────────────────────────────────

async function traiterOrphelins(type, prefixe, exclure, bilan) {
  const auth = { username: process.env.CLOUDINARY_API_KEY, password: process.env.CLOUDINARY_API_SECRET };
  let cursor;
  do {
    const res = await axios.get(
      `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/resources/${type}/upload`,
      { auth, params: { max_results: 500, ...(prefixe ? { prefix: prefixe } : {}), ...(cursor ? { next_cursor: cursor } : {}) }, timeout: 60000 }
    );
    for (const r of res.data.resources || []) {
      if (exclure.some((p) => r.public_id.startsWith(p))) continue;
      if (new Date(r.created_at) >= limite()) continue;
      try {
        if (actif()) await supprimerCloudinary({ type, publicId: r.public_id });
        bilan.orphelins += 1;
      } catch (err) {
        bilan.erreurs += 1;
        console.error(`${LOG} Cloudinary ${r.public_id} :`, err.response?.data?.error?.message || err.message);
      }
    }
    cursor = res.data.next_cursor;
  } while (cursor);
}

// ── Tâche quotidienne ───────────────────────────────────────────────────────

let derniereFois = 0;
let occupe = false;

async function runConservationCheck() {
  if (occupe || Date.now() - derniereFois < UN_JOUR) return;
  occupe = true;
  derniereFois = Date.now();
  const bilan = { dossiers: 0, agences: 0, fiches: 0, fichiers: 0, orphelins: 0, erreurs: 0 };
  const etapes = [
    ['Particuliers', () => traiterDossiers('Particulier', process.env.NOTION_DATABASE_ID, process.env.NOTION_PHOTOS_DATABASE_ID, 'Nom du Client', bilan)],
    ['PRO', () => traiterDossiers('Projet PRO', process.env.NOTION_PRO_PROJECTS_DATABASE_ID, process.env.NOTION_PHOTOS_PRO_DATABASE_ID, 'Projet', bilan)],
    ['Agences', () => traiterAgences(bilan)],
    // Photos : à la racine du compte (les logos sont traités avec les agences, les vidéos par videoJob)
    ['Photos orphelines', () => traiterOrphelins('image', null, ['evidence-homestaging/logos/'], bilan)],
    ['Rapports orphelins', () => traiterOrphelins('raw', 'evidence-homestaging/rapports/', [], bilan)],
  ];
  try {
    for (const [nom, etape] of etapes) {
      try {
        await etape();
      } catch (err) {
        // Une étape en panne (Notion, Stripe, Cloudinary) n'empêche pas les autres
        bilan.erreurs += 1;
        console.error(`${LOG} Étape ${nom} impossible :`, err.response?.data?.message || err.response?.data?.error?.message || err.message);
      }
    }
    const verbe = actif() ? 'supprimé(s)' : 'à supprimer (SIMULATION, rien n\'a été effacé)';
    console.log(`${LOG} Données de plus de ${DUREE_ANS} ans ${verbe} : ${bilan.dossiers} dossier(s), ${bilan.agences} agence(s), ` +
      `${bilan.fiches} fiche(s) Notion, ${bilan.fichiers + bilan.orphelins} fichier(s) Cloudinary dont ${bilan.orphelins} sans dossier` +
      (bilan.erreurs ? ` — ${bilan.erreurs} erreur(s)` : ''));
  } finally {
    occupe = false;
  }
  return bilan;
}

module.exports = { runConservationCheck, identifiantCloudinary };
