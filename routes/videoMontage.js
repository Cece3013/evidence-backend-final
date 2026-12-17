// backend/routes/videoMontage.js
// Moteur vidéo « Avant → Après » (décision du 21/11/2026).
//
// Fabrique une vidéo MP4 à partir des images DÉJÀ VALIDÉES d'un projet :
//  - pièces transformées : photo Avant, rideau doré, puis photo Après, avec la
//    mention légale (« Projection virtuelle d'aménagement » ou « Projection de
//    rénovation – travaux non inclus ») ;
//  - photos complémentaires du client : montrées telles quelles, sans rideau ni mention ;
//  - écran d'ouverture et écran de fin à la marque (Évidence pour les particuliers,
//    l'agence pour les PRO), sans musique.
// Deux formats : vertical 1080x1920 (Instagram, TikTok) et horizontal 1920x1080
// (portails d'annonces, YouTube).
//
// Aucune IA : c'est un montage. Le texte est dessiné avec la police de la marque
// (Glacial Indifference) en tracés vectoriels, comme mentionImage.js, et la vidéo
// est encodée par ffmpeg (paquet ffmpeg-static : rien à installer sur Railway).
//
// Ce fichier ne dépend d'aucun autre fichier du projet et n'est branché nulle part
// tant que l'étape 2 n'est pas validée.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const axios = require('axios');
const sharp = require('sharp');
// Économie de mémoire : sharp ne garde pas les photos déjà traitées en cache
sharp.cache(false);
const fontkit = require('@pdf-lib/fontkit');

let FFMPEG = 'ffmpeg';
try { FFMPEG = require('ffmpeg-static') || 'ffmpeg'; } catch (e) { /* ffmpeg du système */ }

const FPS = 30;
const MAX_ELEMENTS = 10; // décision : 10 photos au plus par vidéo
const DUREES = { avant: 1.8, rideau: 1.1, apres: 2.6, photo: 3.5, ouverture: 2.2, fin: 3.2, fondu: 8 /* images */ };
const COULEURS = { creme: '#F6F1EA', encre: '#2B2420', or: '#B08D57', gris: '#786C60' };
const CREME_RGB = [246, 241, 234];
const OR_RGB = [176, 141, 87];
const MENTION_AMENAGEMENT = "Projection virtuelle d'aménagement";

// Mise en page de chaque format (en pixels)
const FORMATS_1080P = {
  vertical: {
    W: 1080, H: 1920,
    box: { x: 40, y: 330, w: 1000, h: 1180 },
    marqueY: 90, marqueTaille: 46, titreTaille: 44,
    etiquetteTaille: 34, mentionTaille: 26, etiquetteEnLigne: false, logoEnteteH: 150, logoEnteteCentreY: 150,
    carte: { marqueY: 600, marqueTaille: 96, lignesY: 1010, ligneTaille: 40, logoH: 340 },
  },
  horizontal: {
    W: 1920, H: 1080,
    box: { x: 270, y: 150, w: 1380, h: 776 },
    marqueY: 26, marqueTaille: 30, titreTaille: 32,
    etiquetteTaille: 28, mentionTaille: 24, etiquetteEnLigne: true, logoEnteteH: 58, logoEnteteCentreY: 44,
    carte: { marqueY: 280, marqueTaille: 92, lignesY: 660, ligneTaille: 38, logoH: 300 },
  },
};

// Qualité vidéo : 720p par défaut (tient dans la mémoire du plan Railway Free).
// Pour repasser en 1080p (plan Hobby) : variable Railway VIDEO_1080P = true
const VIDEO_1080P = process.env.VIDEO_1080P === 'true';
function reduireFormat(f, k) {
  const out = {};
  for (const [cle, v] of Object.entries(f)) {
    if (typeof v === 'number') out[cle] = (cle === 'W' || cle === 'H') ? Math.round(v * k / 2) * 2 : Math.round(v * k);
    else if (v && typeof v === 'object') out[cle] = reduireFormat(v, k);
    else out[cle] = v;
  }
  return out;
}
const FORMATS = VIDEO_1080P
  ? FORMATS_1080P
  : { vertical: reduireFormat(FORMATS_1080P.vertical, 2 / 3), horizontal: reduireFormat(FORMATS_1080P.horizontal, 2 / 3) };

// ─── Police et texte ─────────────────────────────────────────────────────────
const CHEMIN_POLICE = path.join(__dirname, '..', 'GlacialIndifference-Regular.otf');
let police = null;
function chargerPolice() {
  if (!police) police = fontkit.create(fs.readFileSync(CHEMIN_POLICE));
  return police;
}
// Police élégante (empattements) pour le nom de l'agence sur les écrans d'ouverture et de fin
const CHEMIN_POLICE_NOM = path.join(__dirname, '..', 'CormorantGaramond-SemiBold.woff');
let policeNom = null;
function chargerPoliceNom() {
  if (!policeNom) {
    try { policeNom = fontkit.create(fs.readFileSync(CHEMIN_POLICE_NOM)); } catch (e) { policeNom = chargerPolice(); }
  }
  return policeNom;
}

function echapper(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/** Largeur d'un texte (px) avec espacement entre lettres. */
// Chiffres alignés sur la ligne (sinon le « 3 » de « 3G Immo » descend sous la ligne)
const mettreEnForme = (f, texte) => (f === policeNom ? f.layout(String(texte), ['lnum']) : f.layout(String(texte)));

function largeurTexte(texte, taille, espacement = 0, f = chargerPolice()) {
  const run = mettreEnForme(f, texte);
  const ech = taille / f.unitsPerEm;
  const brut = run.positions.reduce((s, p) => s + p.xAdvance, 0) * ech;
  return brut + espacement * Math.max(0, run.glyphs.length - 1);
}

/** Tracés SVG d'un texte. align : 'gauche' | 'centre'. y = ligne de base. */
function texteSVG(texte, taille, couleur, x, y, { align = 'gauche', espacement = 0, police: f = chargerPolice() } = {}) {
  const run = mettreEnForme(f, texte);
  const ech = taille / f.unitsPerEm;
  const larg = largeurTexte(texte, taille, espacement, f);
  let curseur = align === 'centre' ? x - larg / 2 : x;
  const chemins = run.glyphs.map((g, i) => {
    const pos = run.positions[i];
    const d = g.path.toSVG();
    const tx = curseur + pos.xOffset * ech;
    const ty = y - pos.yOffset * ech;
    curseur += pos.xAdvance * ech + espacement;
    return d ? `<path transform="translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${ech.toFixed(5)} ${(-ech).toFixed(5)})" d="${d}"/>` : '';
  });
  return `<g fill="${couleur}">${chemins.join('')}</g>`;
}

/** Réduit la taille d'un texte pour qu'il tienne dans la largeur donnée. */
function tailleAjustee(texte, taille, largeurMax, ratioEspacement = 0, police = chargerPolice()) {
  const l = largeurTexte(texte, taille, Math.round(taille * ratioEspacement), police);
  return l <= largeurMax ? taille : Math.floor(taille * largeurMax / l);
}

// ─── Images ──────────────────────────────────────────────────────────────────
// Côté maximal des photos téléchargées pour la vidéo (la vidéo fait au plus 1920 px)
const COTE_MAX = VIDEO_1080P ? 2000 : 1400;

/** Photo Cloudinary : on demande directement une version réduite, plus légère à charger. */
function urlReduite(url) {
  const u = String(url);
  if (!/^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\//.test(u)) return u;
  return u.replace('/image/upload/', `/image/upload/c_limit,w_${COTE_MAX},h_${COTE_MAX}/`);
}

async function chargerImage(source) {
  if (!source) return null;
  if (Buffer.isBuffer(source)) return source;
  const res = await axios.get(urlReduite(source), { responseType: 'arraybuffer', timeout: 60000 });
  return Buffer.from(res.data);
}

/** Redimensionne une photo pour couvrir le cadre (avec 4 % de marge pour le travelling). */
async function preparerPhoto(buffer, box) {
  const meta = await sharp(buffer).rotate().metadata();
  const w0 = meta.orientation >= 5 ? meta.height : meta.width;
  const h0 = meta.orientation >= 5 ? meta.width : meta.height;
  const s = Math.max(box.w / w0, box.h / h0) * 1.04;
  const w = Math.max(box.w, Math.round(w0 * s));
  const h = Math.max(box.h, Math.round(h0 * s));
  const data = await sharp(buffer).rotate().resize(w, h, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  return { data, w, h };
}

function ease(t) { const u = Math.max(0, Math.min(1, t)); return 0.5 - 0.5 * Math.cos(Math.PI * u); }

/** Décalage du travelling : lent, sur l'axe où la photo dépasse du cadre. */
function decalage(photo, box, progression) {
  const dx = photo.w - box.w, dy = photo.h - box.h;
  const k = 0.1 + 0.8 * ease(progression);
  const ox = dx > dy ? Math.round(dx * k) : Math.round(dx / 2);
  const oy = dy >= dx ? Math.round(dy * k) : Math.round(dy / 2);
  return { ox, oy };
}

/** Pixels des coins arrondis du cadre (avec anticrénelage). */
function coinsArrondis(box, r) {
  const liste = [];
  for (let y = 0; y < r; y++) {
    for (let x = 0; x < r; x++) {
      const dxc = r - x - 0.5, dyc = r - y - 0.5;
      const d = Math.sqrt(dxc * dxc + dyc * dyc);
      const a = Math.max(0, Math.min(1, r - d + 0.5)); // 1 = photo, 0 = fond
      if (a >= 1) continue;
      liste.push([x, y, a], [box.w - 1 - x, y, a], [x, box.h - 1 - y, a], [box.w - 1 - x, box.h - 1 - y, a]);
    }
  }
  return liste;
}

// ─── Calques fixes (fond, textes, étiquettes) ────────────────────────────────
function svgMarque(marque, fmt, y, taille) {
  // Logo : dessiné à part (composite). Sans logo : nom en lettres espacées.
  if (marque.logoPng) return '';
  const nom = marque.nom.toUpperCase();
  const t1 = tailleAjustee(nom, taille, fmt.W * 0.86, 0.15);
  const esp = Math.round(t1 * 0.15);
  let s = texteSVG(nom, t1, COULEURS.encre, fmt.W / 2, y + taille * 0.8, { align: 'centre', espacement: esp });
  if (marque.sousTitre) {
    const t2 = Math.round(taille * 0.42);
    s += texteSVG(marque.sousTitre.toUpperCase(), t2, COULEURS.or, fmt.W / 2, y + taille * 0.8 + t2 * 1.9, { align: 'centre', espacement: Math.round(t2 * 0.3) });
  }
  return s;
}

async function rendreCalque(fmt, svgInterieur, logos = []) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt.W}" height="${fmt.H}">
  <defs><filter id="ombre" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="18"/></filter></defs>
  <rect width="100%" height="100%" fill="${COULEURS.creme}"/>${svgInterieur}</svg>`;
  let img = sharp(Buffer.from(svg));
  if (logos.length) {
    const base = await img.png().toBuffer();
    img = sharp(base).composite(logos);
  }
  return img.removeAlpha().raw().toBuffer();
}

async function logoComposite(marque, fmt, centreY, hauteurMax, largeurMax) {
  if (!marque.logoPng) return [];
  const logo = await sharp(marque.logoPng).resize({ width: largeurMax, height: hauteurMax, fit: 'inside', withoutEnlargement: false }).png().toBuffer();
  const m = await sharp(logo).metadata();
  return [{ input: logo, left: Math.round((fmt.W - m.width) / 2), top: Math.round(centreY - m.height / 2) }];
}

/** Calque d'un écran de pièce : en-tête marque, titre, ombre du cadre, étiquette et mention. */
async function calquePiece(fmt, marque, titre, etiquette, mention) {
  const b = fmt.box;
  let s = '';
  s += `<rect x="${b.x + 6}" y="${b.y + 14}" width="${b.w}" height="${b.h}" rx="28" fill="rgb(60,40,20)" fill-opacity="0.27" filter="url(#ombre)"/>`;
  s += svgMarque(marque, fmt, fmt.marqueY - (fmt.etiquetteEnLigne ? 6 : 0), fmt.marqueTaille);
  if (titre) {
    const ty = b.y - Math.round(fmt.titreTaille * 1.2);
    const tt = tailleAjustee(titre.toUpperCase(), fmt.titreTaille, fmt.W * 0.86, 0.14);
    s += texteSVG(titre.toUpperCase(), tt, COULEURS.encre, fmt.W / 2, ty, { align: 'centre', espacement: Math.round(fmt.titreTaille * 0.14) });
  }
  if (etiquette) {
    const t = fmt.etiquetteTaille;
    const pw = largeurTexte(etiquette.texte, t) + t * 1.9;
    const ph = Math.round(t * 1.95);
    const ligneY = b.y + b.h + Math.round(t * 1.1);
    let px;
    if (fmt.etiquetteEnLigne && mention) {
      const mw = largeurTexte(mention, fmt.mentionTaille);
      const total = pw + 24 + mw;
      px = fmt.W / 2 - total / 2;
      s += texteSVG(mention, fmt.mentionTaille, COULEURS.gris, px + pw + 24, ligneY + ph / 2 + fmt.mentionTaille * 0.33);
    } else {
      px = fmt.W / 2 - pw / 2;
      if (mention) s += texteSVG(mention, fmt.mentionTaille, COULEURS.gris, fmt.W / 2, ligneY + ph + fmt.mentionTaille * 1.6, { align: 'centre' });
    }
    s += `<rect x="${px.toFixed(1)}" y="${ligneY}" width="${pw.toFixed(1)}" height="${ph}" rx="${ph / 2}" fill="${etiquette.couleur}"/>`;
    s += texteSVG(etiquette.texte, t, COULEURS.creme, px + pw / 2, ligneY + ph / 2 + t * 0.33, { align: 'centre' });
  } else if (mention) {
    // Photo seule sans étiquette (bien habité) : la mention légale reste affichée sous la photo
    const tm = Math.round(fmt.mentionTaille * 1.15);
    s += texteSVG(mention, tm, COULEURS.gris, fmt.W / 2, b.y + b.h + Math.round(fmt.etiquetteTaille * 1.1) + tm, { align: 'centre' });
  }
  const logos = await logoComposite(marque, fmt, fmt.logoEnteteCentreY, fmt.logoEnteteH, Math.round(fmt.W * 0.4));
  return rendreCalque(fmt, s, logos);
}

/** Écran d'ouverture ou de fin : grande marque + lignes de texte. */
/**
 * Écran d'ouverture / de fin avec le NOM de l'agence mis en valeur (PRO) :
 * logo (s'il y en a un), nom en lettres à empattements, filet doré, puis les lignes.
 * Le tout est centré verticalement.
 */
async function calqueCarteNom(fmt, marque, lignes, petiteLigne) {
  const c = fmt.carte;
  const polNom = chargerPoliceNom();
  const k = fmt.W / 1080 < fmt.H / 1920 ? fmt.W / 1080 : fmt.H / 1920; // échelle du format
  const avecLogo = !!marque.logoPng;
  const vertical = fmt.H > fmt.W;
  // Hauteurs des blocs
  let logo = null;
  if (avecLogo) {
    const hMax = Math.round(c.logoH * (vertical ? 0.85 : 0.75));
    const buf = await sharp(marque.logoPng).resize({ width: Math.round(fmt.W * (vertical ? 0.68 : 0.5)), height: hMax, fit: 'inside', withoutEnlargement: false }).png().toBuffer();
    const m = await sharp(buf).metadata();
    logo = { buf, w: m.width, h: m.height };
  }
  const tNomBase = Math.round(c.marqueTaille * (avecLogo ? 0.78 : 1.05) * (vertical ? 1.15 : 1));
  const tNom = tailleAjustee(marque.nom, tNomBase, fmt.W * 0.84, 0.02, polNom);
  const lignesOk = lignes.filter(([t]) => t).map(([texte, couleur, facteur = 1]) => {
    const t = tailleAjustee(texte, Math.round(c.ligneTaille * facteur * (vertical ? 1.15 : 1)), fmt.W * 0.86);
    return { texte, couleur, t };
  });
  const ecartLogo = Math.round(c.marqueTaille * 0.55);
  const ecartFilet = Math.round(tNom * 0.45);
  const hFilet = Math.max(2, Math.round(3 * k));
  const ecartLignes = Math.round(c.ligneTaille * 1.3);
  const hLignes = lignesOk.reduce((s, l) => s + l.t, 0) + Math.max(0, lignesOk.length - 1) * Math.round(30 * k);
  const total = (logo ? logo.h + ecartLogo : 0) + tNom + ecartFilet + hFilet + (lignesOk.length ? ecartLignes + hLignes : 0);
  let y = Math.round(fmt.H * 0.47 - total / 2);

  const logos = [];
  if (logo) {
    logos.push({ input: logo.buf, left: Math.round((fmt.W - logo.w) / 2), top: y });
    y += logo.h + ecartLogo;
  }
  let s = texteSVG(marque.nom, tNom, COULEURS.encre, fmt.W / 2, y + tNom * 0.78, { align: 'centre', espacement: Math.round(tNom * 0.02), police: polNom });
  y += tNom + ecartFilet;
  const lFilet = Math.round(fmt.W * (fmt.W > fmt.H ? 0.07 : 0.12));
  s += `<rect x="${Math.round((fmt.W - lFilet) / 2)}" y="${y}" width="${lFilet}" height="${hFilet}" fill="${COULEURS.or}"/>`;
  y += hFilet + ecartLignes;
  for (const l of lignesOk) {
    s += texteSVG(l.texte, l.t, l.couleur, fmt.W / 2, y + l.t * 0.8, { align: 'centre' });
    y += l.t + Math.round(30 * k);
  }
  if (petiteLigne) {
    s += texteSVG(petiteLigne, Math.round(c.ligneTaille * 0.62), COULEURS.gris, fmt.W / 2, fmt.H - Math.round(fmt.H * 0.06), { align: 'centre' });
  }
  return rendreCalque(fmt, s, logos);
}

async function calqueCarte(fmt, marque, lignes, petiteLigne) {
  if (marque.afficherNom) return calqueCarteNom(fmt, marque, lignes, petiteLigne);
  const c = fmt.carte;
  let s = svgMarque(marque, fmt, c.marqueY, c.marqueTaille);
  let y = c.lignesY;
  for (const [texte, couleur, facteur = 1] of lignes) {
    if (!texte) continue;
    const t = tailleAjustee(texte, Math.round(c.ligneTaille * facteur), fmt.W * 0.86);
    s += texteSVG(texte, t, couleur, fmt.W / 2, y + t * 0.8, { align: 'centre' });
    y += t + 30;
  }
  if (petiteLigne) {
    s += texteSVG(petiteLigne, Math.round(c.ligneTaille * 0.62), COULEURS.gris, fmt.W / 2, fmt.H - Math.round(fmt.H * 0.06), { align: 'centre' });
  }
  const logos = await logoComposite(marque, fmt, c.marqueY + c.marqueTaille * 0.9, c.logoH, Math.round(fmt.W * 0.6));
  return rendreCalque(fmt, s, logos);
}

// ─── Assemblage des images de la vidéo ───────────────────────────────────────
function poserPhoto(cadre, calque, fmt, photoA, posA, photoB, posB, xr, coins) {
  const { W } = fmt; const b = fmt.box;
  for (let r = 0; r < b.h; r++) {
    const dst = ((b.y + r) * W + b.x) * 3;
    if (xr > 0 && photoB) {
      const srcB = ((posB.oy + r) * photoB.w + posB.ox) * 3;
      photoB.data.copy(cadre, dst, srcB, srcB + xr * 3);
    }
    if (xr < b.w) {
      const srcA = ((posA.oy + r) * photoA.w + posA.ox + xr) * 3;
      photoA.data.copy(cadre, dst + xr * 3, srcA, srcA + (b.w - xr) * 3);
    }
  }
  for (const [x, y, a] of coins) {
    const i = ((b.y + y) * W + b.x + x) * 3;
    for (let k = 0; k < 3; k++) cadre[i + k] = Math.round(calque[i + k] * (1 - a) + cadre[i + k] * a);
  }
  if (xr > 0 && xr < b.w) {
    for (let r = 0; r < b.h; r++) {
      for (let x = Math.max(0, xr - 3); x <= Math.min(b.w - 1, xr + 3); x++) {
        const i = ((b.y + r) * W + b.x + x) * 3;
        cadre[i] = OR_RGB[0]; cadre[i + 1] = OR_RGB[1]; cadre[i + 2] = OR_RGB[2];
      }
    }
  }
}

function melanger(a, b, t, out = Buffer.allocUnsafe(a.length)) {
  const u = 1 - t;
  for (let i = 0; i < a.length; i++) out[i] = (a[i] * u + b[i] * t + 0.5) | 0;
  return out;
}

/** Normalise la marque : logo (Buffer ou URL) converti en PNG. */
async function preparerMarque(marque = {}) {
  const m = { nom: marque.nom || 'Évidence', sousTitre: marque.sousTitre ?? null, logoPng: null, afficherNom: marque.afficherNom === true };
  if (marque.logo) {
    try {
      m.logoPng = await sharp(await chargerImage(marque.logo)).png().toBuffer();
    } catch (err) {
      console.error('[VideoMontage] Logo illisible, nom affiché à la place :', err.message);
    }
  }
  return m;
}

/**
 * Fabrique la vidéo et renvoie un Buffer MP4.
 * @param {object} p
 * @param {'vertical'|'horizontal'} p.format
 * @param {Array} p.elements  [{ type: 'avant_apres', titre, avant, apres, mention? } | { type: 'photo', titre?, image }]
 *                            (avant / apres / image : Buffer ou URL ; 10 éléments au plus)
 * @param {object} p.marque   { nom, sousTitre?, logo? (Buffer ou URL) }
 * @param {object} p.ouverture { lignes: [[texte, couleur?, facteur?]] }
 * @param {object} p.fin      { lignes: [[texte, couleur?, facteur?]], mentionEvidence: bool }
 */
async function fabriquerVideo({ format = 'vertical', elements = [], marque = {}, ouverture = {}, fin = {} } = {}) {
  const fmt = FORMATS[format];
  if (!fmt) throw new Error(`Format vidéo inconnu : ${format}`);
  const liste = elements.filter(Boolean).slice(0, MAX_ELEMENTS);
  if (!liste.length) throw new Error('Vidéo : aucune image.');
  const m = await preparerMarque(marque);
  const coins = coinsArrondis(fmt.box, 28);

  const fichier = path.join(os.tmpdir(), `video-${crypto.randomBytes(6).toString('hex')}.mp4`);
  const ff = spawn(FFMPEG, [
    '-y', '-loglevel', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${fmt.W}x${fmt.H}`, '-r', String(FPS), '-i', '-',
    // Réglages économes en mémoire (serveur Railway) : peu de fils et d'images en avance
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-threads', '1',
    '-tune', 'zerolatency', '-x264-params', 'ref=2',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    fichier,
  ]);
  let erreurs = '';
  ff.stderr.on('data', (d) => { erreurs += d.toString(); });
  const fini = new Promise((ok, ko) => {
    ff.on('error', ko);
    ff.on('close', (code, signal) => (code === 0 ? ok() : ko(new Error(
      `ffmpeg arrêté (code ${code}, signal ${signal || 'aucun'})${signal === 'SIGKILL' ? ' — probablement mémoire insuffisante' : ''} : ${erreurs.slice(-500)}`
    ))));
  });
  let erreurEcriture = null;
  ff.stdin.on('error', (e) => { erreurEcriture = e; });
  fini.catch(() => {}); // l'erreur éventuelle est relevée plus bas
  // Écrit une image et attend qu'elle soit transmise à ffmpeg : le tampon peut
  // ensuite être réutilisé pour l'image suivante (économie de mémoire).
  const ecrire = (buf) => {
    if (erreurEcriture) return Promise.reject(erreurEcriture);
    return new Promise((ok, ko) => {
      ff.stdin.write(buf, (err) => (err ? ko(err) : ok()));
      fini.catch(ko);
    });
  };
  const tampon = Buffer.alloc(fmt.W * fmt.H * 3); // image en cours de composition
  const tamponFondu = Buffer.alloc(fmt.W * fmt.H * 3); // image de fondu (réutilisée)
  const memoire = Buffer.alloc(fmt.W * fmt.H * 3); // dernière image d'une séquence (réutilisée)

  try {
    let dernier = null;
    const fondu = async (suivant) => {
      if (!dernier) return;
      for (let j = 1; j <= DUREES.fondu; j++) await ecrire(melanger(dernier, suivant, j / (DUREES.fondu + 1), tamponFondu));
    };

    // 1. Ouverture (fondu depuis la couleur crème)
    const cOuv = await calqueCarte(fmt, m, (ouverture.lignes || []).map(([t, c, f]) => [t, c || COULEURS.encre, f]));
    const fondCreme = Buffer.alloc(fmt.W * fmt.H * 3);
    for (let i = 0; i < fondCreme.length; i += 3) { fondCreme[i] = CREME_RGB[0]; fondCreme[i + 1] = CREME_RGB[1]; fondCreme[i + 2] = CREME_RGB[2]; }
    const nOuv = Math.round(DUREES.ouverture * FPS);
    for (let i = 0; i < nOuv; i++) await ecrire(i < 12 ? melanger(fondCreme, cOuv, (i + 1) / 13, tamponFondu) : cOuv);
    dernier = cOuv;

    // 2. Une séquence par élément
    for (const el of liste) {
      if (el.type === 'avant_apres') {
        const [bAv, bAp] = await Promise.all([chargerImage(el.avant), chargerImage(el.apres)]);
        const [pAv, pAp] = await Promise.all([preparerPhoto(bAv, fmt.box), preparerPhoto(bAp, fmt.box)]);
        const mention = el.mention || MENTION_AMENAGEMENT;
        const calqueAv = await calquePiece(fmt, m, el.titre, { texte: 'AVANT', couleur: COULEURS.gris }, null);
        const calqueAp = await calquePiece(fmt, m, el.titre, { texte: 'APRÈS', couleur: COULEURS.or }, mention);
        const total = DUREES.avant + DUREES.rideau + DUREES.apres;
        const n = Math.round(total * FPS);
        for (let i = 0; i < n; i++) {
          const t = i / FPS;
          const prog = t / total;
          const p = ease((t - DUREES.avant) / DUREES.rideau);
          const xr = Math.round(fmt.box.w * p);
          const calque = p > 0.5 ? calqueAp : calqueAv;
          const cadre = tampon;
          calque.copy(cadre);
          poserPhoto(cadre, calque, fmt, pAv, decalage(pAv, fmt.box, prog), pAp, decalage(pAp, fmt.box, prog), xr, coins);
          if (i === 0) await fondu(cadre);
          await ecrire(cadre);
          if (i === n - 1) { cadre.copy(memoire); dernier = memoire; } // gardée pour le fondu suivant
        }
      } else {
        const b = await chargerImage(el.image);
        const ph = await preparerPhoto(b, fmt.box);
        // Photo seule : complément du client (ni étiquette ni mention) ou, si son
        // « Avant » n'a pas pu être retrouvé, image « Après » seule (étiquette + mention)
        const calque = await calquePiece(
          fmt, m, el.titre || null,
          el.etiquette ? { texte: el.etiquette, couleur: COULEURS.or } : null,
          el.mention || null
        );
        const n = Math.round(DUREES.photo * FPS);
        for (let i = 0; i < n; i++) {
          const cadre = tampon;
          calque.copy(cadre);
          poserPhoto(cadre, calque, fmt, ph, decalage(ph, fmt.box, i / n), null, null, 0, coins);
          if (i === 0) await fondu(cadre);
          await ecrire(cadre);
          if (i === n - 1) { cadre.copy(memoire); dernier = memoire; } // gardée pour le fondu suivant
        }
      }
    }

    // 3. Écran de fin
    const cFin = await calqueCarte(
      fmt, m,
      (fin.lignes || []).map(([t, c, f]) => [t, c || COULEURS.encre, f]),
      fin.mentionEvidence ? 'Réalisé avec Évidence Home Staging' : null
    );
    await fondu(cFin);
    const nFin = Math.round(DUREES.fin * FPS);
    for (let i = 0; i < nFin; i++) await ecrire(cFin);

    ff.stdin.end();
    await fini;
    const video = fs.readFileSync(fichier);
    return video;
  } catch (err) {
    try { ff.stdin.destroy(); ff.kill('SIGKILL'); } catch (e) { /* déjà arrêté */ }
    throw err;
  } finally {
    fs.rm(fichier, { force: true }, () => {});
  }
}

module.exports = { fabriquerVideo, FORMATS, MAX_ELEMENTS, MENTION_AMENAGEMENT, COULEURS };
