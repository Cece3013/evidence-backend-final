// backend/routes/masquage.js
//
// Masquage des données personnelles dans les journaux (logs Railway).
// Décision du 18/12/2026 : les journaux ne doivent pas contenir d'adresse e-mail
// complète. On garde la 1re lettre et le domaine (ex. « c***@gmail.com »), ce qui
// suffit pour s'y retrouver ; les données complètes restent dans Notion, Stripe et Resend.

function masquerEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) return '(adresse inconnue)';
  const [nom, domaine] = email.trim().split('@');
  return `${nom.charAt(0) || '?'}***@${domaine || '?'}`;
}

module.exports = { masquerEmail };
