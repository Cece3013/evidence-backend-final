const axios = require('axios');
const { masquerEmail } = require('./masquage');

const NOTION_HEADERS = {
  'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
  'Notion-Version': '2022-06-28',
  'Content-Type': 'application/json',
};

// Lit TOUS les résultats, page par page (Notion n'en renvoie que 100 à la fois)
async function queryDatabase(databaseId, filter) {
  const results = [];
  let cursor = undefined;
  do {
    const body = { page_size: 100 };
    if (filter) body.filter = filter;
    if (cursor) body.start_cursor = cursor;
    const res = await axios.post(
      `https://api.notion.com/v1/databases/${databaseId}/query`,
      body,
      { headers: NOTION_HEADERS }
    );
    results.push(...res.data.results);
    cursor = res.data.has_more ? res.data.next_cursor : undefined;
  } while (cursor);
  return results;
}

// Photos cochées "Validé" mais pas encore traitées (ni "Validé" ni "Envoyé" en statut)
const FILTRE_PHOTOS_A_TRAITER = {
  and: [
    { property: 'Validé', checkbox: { equals: true } },
    { property: 'Statut', select: { does_not_equal: 'Validé' } },
    { property: 'Statut', select: { does_not_equal: 'Envoyé' } },
  ],
};

async function updatePage(pageId, properties) {
  await axios.patch(
    `https://api.notion.com/v1/pages/${pageId}`,
    { properties },
    { headers: NOTION_HEADERS }
  );
}

async function retrievePage(pageId) {
  const res = await axios.get(
    `https://api.notion.com/v1/pages/${pageId}`,
    { headers: NOTION_HEADERS }
  );
  return res.data;
}

async function updatePhotoStatus(databaseId, photoPage) {
  if (photoPage.properties['Validé']?.checkbox === true &&
      photoPage.properties['Statut']?.select?.name !== 'Validé' &&
      photoPage.properties['Statut']?.select?.name !== 'Envoyé') {
    await updatePage(photoPage.id, { "Statut": { select: { name: "Validé" } } });
    console.log(`[ValidationJob] Photo ${photoPage.id} → Validé`);
  }
}

async function checkProjectComplete(databaseId, relationProperty, parentPage) {
  const photos = await queryDatabase(databaseId, {
    property: relationProperty,
    relation: { contains: parentPage.id },
  });

  if (photos.length === 0) return false;

  // Photos générées (bien vide, PRO) : la livraison dépend des seules photos
  // « Après » — les « Avant » ne sont que les originaux. Sans aucune « Après »
  // (particulier habité), toutes les photos doivent être validées, comme avant.
  const apres = photos.filter(p => p.properties['Type']?.select?.name === 'Après');
  const aValider = apres.length > 0 ? apres : photos;

  // Une photo encore en file du générateur (ou en erreur) bloque la livraison
  const enCours = photos.some(p => {
    const g = p.properties['Statut génération']?.select?.name;
    return p.properties['Type']?.select?.name === 'Avant' && ['À générer', 'En cours', 'Erreur', 'À vérifier'].includes(g);
  });
  if (enCours) return false;

  return aValider.every(p => p.properties['Statut']?.select?.name === 'Validé');
}

async function sendClientEmail(parentPage, type) {
  let email, name, reference = null, codeSuivi = null;

  if (type === 'particulier') {
    email = parentPage.properties['Email']?.email;
    name = parentPage.properties['Nom du Client']?.title?.[0]?.plain_text || 'cher client';
    const ref = parentPage.properties['Référence Dossier']?.unique_id;
    if (ref) reference = `${ref.prefix || ''}-${ref.number}`;
    codeSuivi = parentPage.properties['Code suivi']?.rich_text?.[0]?.plain_text || null;
  } else {
    const relationId = parentPage.properties['Nom entreprise']?.relation?.[0]?.id;
    if (relationId) {
      const subPage = await retrievePage(relationId);
      email = subPage.properties['Email']?.email;
      name = subPage.properties['Nom entreprise']?.title?.[0]?.plain_text || 'cher client';
    }
  }

  if (!email) {
    console.log('[ValidationJob] Email introuvable, envoi annulé.');
    return;
  }

  // Lien de suivi sécurisé : uniquement si le dossier possède un code secret
  const suiviUrl = reference && codeSuivi
    ? `https://evidence-platform-pied.vercel.app/commande/suivi/${reference}?code=${codeSuivi}`
    : null;

  const accesHtml = type === 'pro'
    ? `<p style="color: #555; line-height: 1.6;">Retrouvez-les dès maintenant dans votre espace professionnel.</p>
       <div style="text-align: center; margin: 28px 0;">
         <a href="https://evidence-platform-pied.vercel.app/login" style="background: #b88a44; color: #fff; text-decoration: none; padding: 14px 28px; border-radius: 8px; display: inline-block; font-size: 14px;">
           Accéder à ma plateforme
         </a>
       </div>`
    : suiviUrl
      ? `<p style="color: #555; line-height: 1.6;">Retrouvez-les dès maintenant sur votre page de suivi, en téléchargement illimité.</p>
         <div style="text-align: center; margin: 28px 0;">
           <a href="${suiviUrl}" style="background: #b88a44; color: #fff; text-decoration: none; padding: 14px 28px; border-radius: 8px; display: inline-block; font-size: 14px;">
             Voir mes photos
           </a>
         </div>
         <p style="color: #888; font-size: 12px; text-align: center;">
           Vos photos sont également accessibles depuis l'application Evidence Home Staging, dans votre espace client.
         </p>`
      : `<p style="color: #555; line-height: 1.6;">Retrouvez-les dans votre espace client, sur l'application Evidence Home Staging.</p>`;

  try {
    await axios.post('https://api.resend.com/emails', {
      from: 'Evidence Home Staging <contact@evidence-homestaging.fr>',
      to: email,
      subject: 'Vos photos sont prêtes',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #f8f7f4; padding: 32px;">
          <div style="background: #1a1a1a; padding: 24px; border-radius: 12px; text-align: center; margin-bottom: 24px;">
            <h1 style="color: #c8a96e; margin: 0; font-size: 22px;">Evidence Home Staging</h1>
          </div>
          <div style="background: #fff; border-radius: 12px; padding: 24px;">
            <h2 style="color: #1a1a1a; font-size: 18px;">Bonjour ${name},</h2>
            <p style="color: #555; line-height: 1.6;">
              Vos visuels ont été vérifiés et validés par notre équipe. Ils sont maintenant disponibles.
            </p>
            ${accesHtml}
            ${reference ? `<p style="color: #888; font-size: 12px; margin-top: 20px;">Référence : ${reference}</p>` : ''}
          </div>
        </div>
      `,
    }, {
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
    });
    console.log(`[ValidationJob] Email envoyé à ${masquerEmail(email)}${reference ? ` (${reference})` : ''}`);
  } catch (err) {
    console.error('[ValidationJob] Erreur email:', err.response?.data || err.message);
  }
}

// À la livraison, les photos « Avant » (originaux) passent aussi en « Validé »,
// pour que la commande apparaisse entièrement validée dans Notion.
async function marquerAvantsValides(databaseId, relationProperty, parentPage) {
  const photos = await queryDatabase(databaseId, {
    property: relationProperty,
    relation: { contains: parentPage.id },
  });
  for (const p of photos) {
    if (p.properties['Type']?.select?.name === 'Avant' &&
        !['Validé', 'Envoyé'].includes(p.properties['Statut']?.select?.name)) {
      await updatePage(p.id, { "Statut": { select: { name: "Validé" } } });
    }
  }
}

async function runValidationCheck() {
  console.log('[ValidationJob] Démarrage vérification...');

  try {
    const particuliersPhotos = await queryDatabase(process.env.NOTION_PHOTOS_DATABASE_ID, FILTRE_PHOTOS_A_TRAITER);
    for (const photo of particuliersPhotos) {
      await updatePhotoStatus(process.env.NOTION_PHOTOS_DATABASE_ID, photo);
    }

    const proPhotos = await queryDatabase(process.env.NOTION_PHOTOS_PRO_DATABASE_ID, FILTRE_PHOTOS_A_TRAITER);
    for (const photo of proPhotos) {
      await updatePhotoStatus(process.env.NOTION_PHOTOS_PRO_DATABASE_ID, photo);
    }

    // Uniquement les dossiers payés et pas encore terminés (les paniers abandonnés sont ignorés)
    const clients = await queryDatabase(process.env.NOTION_DATABASE_ID, {
      and: [
        { property: 'Statut', select: { does_not_equal: 'Terminé' } },
        { property: 'Paiement réussi', checkbox: { equals: true } },
      ],
    });

    for (const client of clients) {
      // Rétractation exercée : plus aucune livraison automatique
      if (client.properties['Rétractation']?.date?.start) continue;
      // Bien habité : livraison UNIQUEMENT par le rapport PDF (page admin).
      // Les images générées sont internes : ni email, ni « Terminé » ici.
      const typePrestation = client.properties['Type de prestation']?.select?.name || '';
      if (typePrestation.toLowerCase().includes('habité')) continue;

      const isComplete = await checkProjectComplete(
        process.env.NOTION_PHOTOS_DATABASE_ID, 'Nom du Client', client
      );
      if (isComplete) {
        await marquerAvantsValides(process.env.NOTION_PHOTOS_DATABASE_ID, 'Nom du Client', client);
        await sendClientEmail(client, 'particulier');
        await updatePage(client.id, { "Statut": { select: { name: "Terminé" } } });
      }
    }

    const projects = await queryDatabase(process.env.NOTION_PRO_PROJECTS_DATABASE_ID, {
      property: 'Statut', select: { does_not_equal: 'Livré' },
    });

    for (const project of projects) {
      // « Photos livrées » = images « Après » validées, tenu à jour à chaque passage
      try {
        const photosProjet = await queryDatabase(process.env.NOTION_PHOTOS_PRO_DATABASE_ID, {
          property: 'Projet', relation: { contains: project.id },
        });
        const livrees = photosProjet.filter(p =>
          p.properties['Type']?.select?.name === 'Après' &&
          ['Validé', 'Envoyé'].includes(p.properties['Statut']?.select?.name)
        ).length;
        if ((project.properties['Photos livrées']?.number || 0) !== livrees) {
          await updatePage(project.id, { 'Photos livrées': { number: livrees } });
        }
      } catch (err) {
        console.error('[ValidationJob] Photos livrées non mises à jour:', err.response?.data || err.message);
      }

      const isComplete = await checkProjectComplete(
        process.env.NOTION_PHOTOS_PRO_DATABASE_ID, 'Projet', project
      );
      if (isComplete) {
        await marquerAvantsValides(process.env.NOTION_PHOTOS_PRO_DATABASE_ID, 'Projet', project);
        await sendClientEmail(project, 'pro');
        await updatePage(project.id, { "Statut": { select: { name: "Livré" } } });
      }
    }

    console.log('[ValidationJob] Vérification terminée.');
  } catch (err) {
    console.error('[ValidationJob] Erreur:', err.response?.data || err.message);
  }
}

module.exports = { runValidationCheck };
