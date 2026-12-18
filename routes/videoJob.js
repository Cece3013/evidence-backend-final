// backend/routes/videoJob.js
// Tâche « vidéo Avant / Après » (décisions du 21/11 et du 15/12/2026).
// 17/12/2026 : bien habité → uniquement les photos valorisées (pas d'avant / après),
// ouverture « Visite en images » ; nom de l'agence mis en valeur (PRO) ;
// pièce choisie pour les photos complémentaires.
//
// Toutes les 5 minutes, elle cherche dans Notion UN dossier livré dont la vidéo
// est demandée et pas encore faite :
//   - Particuliers (base Clients) : « Vidéo demandée » cochée + Statut « Terminé »
//     (bien vide livré, ou bien habité dont le rapport PDF est envoyé) ;
//   - PRO (base Projets PRO) : « Vidéo demandée » cochée + Statut « Livré ».
// Elle fabrique les deux formats (vertical, horizontal), les envoie sur Cloudinary,
// écrit les liens dans Notion et envoie l'e-mail « Votre vidéo est prête ».
//
// Elle ne fait que LIRE les photos : la génération, la validation et la livraison
// des images ne sont pas modifiées. Pour refaire une vidéo : remettre
// « Statut vidéo » sur « À faire » dans Notion.
// Interrupteur : variable Railway VIDEO_ACTIVE = "false" pour arrêter la fabrication
// (la suppression des vidéos de plus de 6 mois continue).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { masquerEmail } = require('./masquage');
const FormData = require('form-data');
const { queryAll, getPage, patchPage } = require('./notionHelpers');
const { fabriquerVideo, MAX_ELEMENTS, MENTION_AMENAGEMENT } = require('./videoMontage');

const SITE_URL = 'https://evidence-platform-pied.vercel.app';
const MENTION_RENOVATION = 'Projection de rénovation – travaux non inclus';
// Bien habité : pièce rangée et mise en valeur, sans nouveaux meubles (choix du 17/12/2026)
const MENTION_HABITE = 'Mise en valeur virtuelle';
const DUREE_CONSERVATION_JOURS = 183; // environ 6 mois
const BLOCAGE_MINUTES = 30;
const LOGO_EVIDENCE = path.join(__dirname, '..', 'logo-evidence-video.png');

const SOURCES = [
  {
    type: 'particulier',
    base: () => process.env.NOTION_DATABASE_ID,
    basePhotos: () => process.env.NOTION_PHOTOS_DATABASE_ID,
    relation: 'Nom du Client',
    statutLivre: 'Terminé',
  },
  {
    type: 'pro',
    base: () => process.env.NOTION_PRO_PROJECTS_DATABASE_ID,
    basePhotos: () => process.env.NOTION_PHOTOS_PRO_DATABASE_ID,
    relation: 'Projet',
    statutLivre: 'Livré',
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
  // Pièces proposées pour les photos complémentaires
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

const statutVideo = (nom) => ({ 'Statut vidéo': { select: { name: nom } } });
const texte = (prop) => prop?.title?.[0]?.plain_text || prop?.rich_text?.[0]?.plain_text || '';

// ─── Choix des images de la vidéo ────────────────────────────────────────────
/**
 * Avant / Après validés, associés par pièce dans l'ordre de création ; puis les
 * compléments du client ; 10 au plus. Une pièce dont le nombre d'« Avant » et
 * d'« Après » validés diffère (régénération…) : ses « Après » sont montrés seuls,
 * jamais un mauvais avant / après.
 */
function construireElements(photos, { habite = false } = {}) {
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

  const elements = [];
  const titreComplement = (c) => nomPiece(c.properties['Pièce']?.select?.name || null);

  // Bien habité : uniquement les photos valorisées, une par une (pas d'avant / après)
  if (habite) {
    for (const ap of apres) {
      const p = piece(ap);
      const avantPiece = avants.find((x) => piece(x) === p);
      const m = mentionPour(avantPiece, p);
      elements.push({ type: 'photo', titre: nomPiece(p), image: url(ap), mention: m === MENTION_RENOVATION ? m : MENTION_HABITE });
    }
    for (const c of complements) elements.push({ type: 'photo', titre: titreComplement(c), image: url(c) });
    return elements.slice(0, MAX_ELEMENTS);
  }

  const piecesVues = [];
  for (const a of avants) {
    const p = piece(a);
    if (piecesVues.includes(p)) continue;
    piecesVues.push(p);
    const avantsPiece = avants.filter((x) => piece(x) === p);
    const apresPiece = apres.filter((x) => piece(x) === p);
    if (apresPiece.length === 0) continue; // pièce non livrée (ex. image écartée du rapport)
    if (apresPiece.length === avantsPiece.length) {
      avantsPiece.forEach((av, i) => elements.push({
        type: 'avant_apres', titre: nomPiece(p), avant: url(av), apres: url(apresPiece[i]), mention: mentionPour(av, p),
      }));
    } else {
      apresPiece.forEach((ap) => elements.push({
        type: 'photo', titre: nomPiece(p), image: url(ap), etiquette: 'APRÈS', mention: mentionPour(avantsPiece[0], p),
      }));
    }
  }
  for (const c of complements) elements.push({ type: 'photo', titre: titreComplement(c), image: url(c) });
  return elements.slice(0, MAX_ELEMENTS);
}

/** Bien habité ? (particulier : « Type de prestation » ; PRO : « Type de bien ») */
function estHabite(source, dossier) {
  const pr = dossier.properties || {};
  const t = source.type === 'particulier'
    ? pr['Type de prestation']?.select?.name || ''
    : pr['Type de bien']?.select?.name || '';
  return t.toLowerCase().includes('habité');
}

// ─── Marque, ouverture et fin selon le client ────────────────────────────────
const OUVERTURE = { lignes: [['Avant / Après', null, 1.3], ['Projection virtuelle', '#786C60', 0.85]] };
// Bien habité (choix B du 17/12/2026)
const OUVERTURE_HABITE = { lignes: [['Visite en images', null, 1.3], ['Mise en valeur virtuelle', '#786C60', 0.85]] };
// Projet « Photos telles quelles » (18/12/2026) : rien n'est transformé, donc ni
// « Avant / Après » ni mention de projection
const OUVERTURE_PHOTOS = { lignes: [['Visite en images', null, 1.3]] };

async function habillage(source, dossier) {
  const habite = estHabite(source, dossier);
  const ouverture = habite ? OUVERTURE_HABITE : OUVERTURE;
  if (source.type === 'particulier') {
    return {
      habite,
      marque: { nom: 'Évidence', sousTitre: 'Home Staging', logo: fs.existsSync(LOGO_EVIDENCE) ? fs.readFileSync(LOGO_EVIDENCE) : null },
      ouverture,
      fin: { lignes: [['Mettez en valeur votre bien', null, 1.15], ['evidence-homestaging.fr', '#B08D57']], mentionEvidence: true },
      email: dossier.properties['Email']?.email || null,
      nomClient: texte(dossier.properties['Nom du Client']) || 'cher client',
    };
  }
  // PRO : marque et coordonnées de l'agence (fiche abonnement)
  const subId = dossier.properties['Nom entreprise']?.relation?.[0]?.id;
  const sub = subId ? await getPage(subId) : null;
  const sp = sub?.properties || {};
  const nomAgence = texte(sp['Nom entreprise']) || 'Votre agence';
  const logo = sp['Logo']?.url || null;
  const tel = sp['Téléphone']?.phone_number || '';
  const emailAgence = sp['Email']?.email || null;
  const site = texte(sp['Site web']) || emailAgence || '';
  const offre = sp['Offre']?.select?.name || 'pro_starter';
  // Le nom de l'agence est écrit par l'écran lui-même (police élégante, sous le logo)
  const lignes = [];
  if (tel) lignes.push([tel, '#B08D57']);
  if (site) lignes.push([site, '#B08D57']);
  return {
    habite,
    marque: { nom: nomAgence, logo, afficherNom: true },
    ouverture,
    // « Réalisé avec Évidence » : Starter et Business, pas Agency (décision du 21/11/2026)
    // 17/12/2026 : plus de « Réalisé avec Évidence » sur les vidéos PRO (logo et site de l'agence suffisent)
    fin: { lignes, mentionEvidence: false },
    email: emailAgence,
    nomClient: nomAgence,
  };
}

// ─── Cloudinary ──────────────────────────────────────────────────────────────
function signer(params) {
  const chaine = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  return crypto.createHash('sha1').update(chaine + process.env.CLOUDINARY_API_SECRET).digest('hex');
}

async function envoyerVideo(buffer, publicId) {
  const params = { folder: 'evidence-homestaging/videos', public_id: publicId, timestamp: Math.round(Date.now() / 1000) };
  const form = new FormData();
  form.append('file', buffer, { filename: `${publicId}.mp4`, contentType: 'video/mp4' });
  for (const [k, v] of Object.entries(params)) form.append(k, String(v));
  form.append('api_key', process.env.CLOUDINARY_API_KEY);
  form.append('signature', signer(params));
  const res = await axios.post(
    `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/video/upload`,
    form,
    { headers: form.getHeaders(), maxBodyLength: Infinity, maxContentLength: Infinity, timeout: 180000 }
  );
  return res.data.secure_url;
}

async function supprimerVideo(publicIdComplet) {
  // invalidate : vide aussi le cache de Cloudinary, pour que l'ancien lien cesse de fonctionner
  const params = { invalidate: 'true', public_id: publicIdComplet, timestamp: Math.round(Date.now() / 1000) };
  const form = new FormData();
  for (const [k, v] of Object.entries(params)) form.append(k, String(v));
  form.append('api_key', process.env.CLOUDINARY_API_KEY);
  form.append('signature', signer(params));
  await axios.post(
    `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/video/destroy`,
    form,
    { headers: form.getHeaders() }
  );
}

function prefixeVideo(source, dossier) {
  const ref = dossier.properties['Référence Dossier']?.unique_id;
  if (source.type === 'particulier' && ref) return `video-${ref.prefix || ''}-${ref.number}`;
  return `video-${source.type}-${dossier.id.replace(/-/g, '').slice(0, 12)}`;
}

// ─── E-mail « Votre vidéo est prête » ────────────────────────────────────────
async function envoyerEmail(source, dossier, h, urls) {
  if (!h.email) {
    console.log('[VideoJob] Email introuvable, envoi annulé.');
    return;
  }
  let lienPrincipal = `${SITE_URL}/login`;
  let texteBouton = 'Accéder à ma plateforme';
  if (source.type === 'particulier') {
    const ref = dossier.properties['Référence Dossier']?.unique_id;
    const code = texte(dossier.properties['Code suivi']);
    if (ref && code) {
      lienPrincipal = `${SITE_URL}/commande/suivi/${ref.prefix || ''}-${ref.number}?code=${code}`;
      texteBouton = 'Voir ma page de suivi';
    } else {
      lienPrincipal = null;
    }
  }
  const bouton = (href, libelle) => `<a href="${href}" style="background: #b88a44; color: #fff; text-decoration: none; padding: 12px 22px; border-radius: 8px; display: inline-block; font-size: 14px; margin: 6px;">${libelle}</a>`;
  try {
    await axios.post('https://api.resend.com/emails', {
      from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
      to: h.email,
      subject: h.habite || h.sansRetouche ? 'Votre vidéo est prête' : 'Votre vidéo Avant / Après est prête',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #f8f7f4; padding: 32px;">
          <div style="background: #1a1a1a; padding: 24px; border-radius: 12px; text-align: center; margin-bottom: 24px;">
            <h1 style="color: #c8a96e; margin: 0; font-size: 22px;">Evidence Home Staging</h1>
          </div>
          <div style="background: #fff; border-radius: 12px; padding: 24px;">
            <h2 style="color: #1a1a1a; font-size: 18px;">Bonjour ${h.nomClient},</h2>
            <p style="color: #555; line-height: 1.6;">Votre vidéo ${h.habite || h.sansRetouche ? '' : 'Avant / Après '}est prête, en deux formats :</p>
            <div style="text-align: center; margin: 20px 0;">
              ${bouton(urls.vertical, 'Format vertical (Instagram, TikTok)')}
              ${bouton(urls.horizontal, 'Format horizontal (annonces)')}
            </div>
            ${lienPrincipal ? `<p style="color: #555; line-height: 1.6; text-align: center;">Retrouvez-la aussi ici : <a href="${lienPrincipal}" style="color: #8c6b34;">${texteBouton}</a></p>` : ''}
            <p style="color: #888; font-size: 12px; line-height: 1.6;">
              La vidéo est livrée sans musique : ajoutez celle de votre choix directement dans Instagram ou TikTok.
              Elle reste disponible pendant 6 mois.
            </p>
          </div>
        </div>
      `,
    }, {
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    });
    const refLog = dossier.properties['Référence Dossier']?.unique_id;
    console.log(`[VideoJob] Email vidéo envoyé à ${masquerEmail(h.email)}${refLog ? ` (${refLog.prefix || ''}-${refLog.number})` : ''}`);
  } catch (err) {
    console.error('[VideoJob] Erreur email:', err.response?.data || err.message);
  }
}

// ─── Un dossier ──────────────────────────────────────────────────────────────
async function traiterDossier(source, dossier) {
  console.log(`[VideoJob] ${source.type} — dossier ${dossier.id} : fabrication de la vidéo`);
  await patchPage(dossier.id, statutVideo('En cours'));
  try {
    const photos = await queryAll(source.basePhotos(), {
      filter: { property: source.relation, relation: { contains: dossier.id } },
    });
    const h = await habillage(source, dossier);
    const elements = construireElements(photos, { habite: h.habite });
    if (elements.length === 0) throw new Error('aucune image validée pour la vidéo');
    // Aucune image transformée (projet « Photos telles quelles ») : ouverture neutre
    if (elements.every((e) => e.type === 'photo' && !e.mention)) {
      h.ouverture = OUVERTURE_PHOTOS;
      h.sansRetouche = true;
    }

    const prefixe = prefixeVideo(source, dossier);
    const urls = {};
    for (const format of ['vertical', 'horizontal']) {
      const buffer = await fabriquerVideo({ format, elements, marque: h.marque, ouverture: h.ouverture, fin: h.fin });
      urls[format] = await envoyerVideo(buffer, `${prefixe}-${format}`);
    }

    await patchPage(dossier.id, {
      ...statutVideo('Prête'),
      'Vidéo verticale': { url: urls.vertical },
      'Vidéo horizontale': { url: urls.horizontal },
      'Date vidéo': { date: { start: new Date().toISOString().slice(0, 10) } },
    });
    console.log(`[VideoJob] ${source.type} — vidéo prête (${elements.length} image(s))`);
    await envoyerEmail(source, dossier, h, urls);
  } catch (err) {
    console.error(`[VideoJob] ${source.type} — erreur sur ${dossier.id} :`, err.response?.data || err.message);
    try { await patchPage(dossier.id, statutVideo('Erreur')); } catch (e) { /* rien de plus à faire */ }
  }
}

// ─── Suppression après 6 mois (une fois par jour) ────────────────────────────
let dernierNettoyage = 0;
// 2e passage : toute vidéo de plus de 6 mois encore présente sur Cloudinary est supprimée,
// même si sa fiche Notion a disparu (dossier supprimé, données de test…).
async function nettoyerCloudinary() {
  const limite = Date.now() - DUREE_CONSERVATION_JOURS * 24 * 3600 * 1000;
  const auth = { username: process.env.CLOUDINARY_API_KEY, password: process.env.CLOUDINARY_API_SECRET };
  let cursor;
  let supprimees = 0;
  do {
    const res = await axios.get(
      `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/resources/video/upload`,
      { auth, params: { prefix: 'evidence-homestaging/videos/', max_results: 500, ...(cursor ? { next_cursor: cursor } : {}) }, timeout: 60000 }
    );
    for (const r of res.data.resources || []) {
      if (new Date(r.created_at).getTime() < limite) {
        try {
          await supprimerVideo(r.public_id);
          supprimees += 1;
        } catch (err) {
          console.error('[VideoJob] Suppression Cloudinary impossible :', r.public_id, err.response?.data || err.message);
        }
      }
    }
    cursor = res.data.next_cursor;
  } while (cursor);
  if (supprimees) console.log(`[VideoJob] ${supprimees} vidéo(s) de plus de 6 mois supprimée(s) directement sur Cloudinary`);
}

async function nettoyerAnciennesVideos() {
  if (Date.now() - dernierNettoyage < 24 * 3600 * 1000) return;
  dernierNettoyage = Date.now();
  const limite = new Date(Date.now() - DUREE_CONSERVATION_JOURS * 24 * 3600 * 1000).toISOString().slice(0, 10);
  for (const source of SOURCES) {
    let anciens = [];
    try {
      anciens = await queryAll(source.base(), {
      filter: {
        and: [
          { property: 'Statut vidéo', select: { equals: 'Prête' } },
          { property: 'Date vidéo', date: { before: limite } },
        ],
      },
      });
    } catch (err) {
      // Une base mal configurée ne doit pas bloquer la fabrication des vidéos
      console.error(`[VideoJob] Nettoyage ${source.type} impossible :`, err.response?.data?.message || err.message);
      continue;
    }
    for (const dossier of anciens) {
      const prefixe = prefixeVideo(source, dossier);
      try {
        for (const format of ['vertical', 'horizontal']) {
          await supprimerVideo(`evidence-homestaging/videos/${prefixe}-${format}`);
        }
        await patchPage(dossier.id, {
          ...statutVideo('Expirée'),
          'Vidéo verticale': { url: null },
          'Vidéo horizontale': { url: null },
        });
        console.log(`[VideoJob] Vidéo de plus de 6 mois supprimée — ${prefixe}`);
      } catch (err) {
        console.error('[VideoJob] Suppression impossible :', err.response?.data || err.message);
      }
    }
  }
  try {
    await nettoyerCloudinary();
  } catch (err) {
    console.error('[VideoJob] Nettoyage Cloudinary impossible :', err.response?.data?.error?.message || err.message);
  }
}

// ─── Passage ─────────────────────────────────────────────────────────────────
let occupe = false;
async function runVideoCheck() {
  if (occupe) return; // une seule fabrication à la fois
  // Vidéo en pause (VIDEO_ACTIVE = false) : plus de fabrication, mais la suppression
  // des vidéos de plus de 6 mois continue (engagement des CGV)
  if (String(process.env.VIDEO_ACTIVE || '').toLowerCase() === 'false') {
    occupe = true;
    try {
      await nettoyerAnciennesVideos();
    } catch (err) {
      console.error('[VideoJob] Erreur nettoyage :', err.response?.data || err.message);
    } finally {
      occupe = false;
    }
    return;
  }
  occupe = true;
  try {
    const limiteBlocage = new Date(Date.now() - BLOCAGE_MINUTES * 60 * 1000).toISOString();
    for (const source of SOURCES) {
      // Vidéo restée « En cours » (redémarrage du serveur) : reprise
      const bloques = await queryAll(source.base(), {
        filter: {
          and: [
            { property: 'Statut vidéo', select: { equals: 'En cours' } },
            { timestamp: 'last_edited_time', last_edited_time: { before: limiteBlocage } },
          ],
        },
      });
      for (const d of bloques) await patchPage(d.id, statutVideo('À faire'));

      const aFaire = await queryAll(source.base(), {
        filter: {
          and: [
            { property: 'Vidéo demandée', checkbox: { equals: true } },
            { property: 'Statut', select: { equals: source.statutLivre } },
            {
              or: [
                { property: 'Statut vidéo', select: { is_empty: true } },
                { property: 'Statut vidéo', select: { equals: 'À faire' } },
              ],
            },
          ],
        },
        sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }],
      });
      // Rétractation exercée (particuliers) : pas de vidéo
      const candidats = aFaire.filter((d) => !d.properties['Rétractation']?.date?.start);
      if (candidats.length > 0) await traiterDossier(source, candidats[0]);
    }
    await nettoyerAnciennesVideos();
  } catch (err) {
    console.error('[VideoJob] Erreur :', err.response?.data || err.message);
  } finally {
    occupe = false;
  }
}

module.exports = { runVideoCheck, construireElements, habillage };
