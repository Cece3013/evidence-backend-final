// backend/server.js
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const stripeWebhook = require('./webhooks/stripeWebhook');
const paymentsRouter = require('./routes/payments');
const invoicesRouter = require('./routes/invoices');
const adminRouter = require('./routes/admin');
const authRouter = require('./routes/auth');
const stagingRouter = require('./routes/staging');
const proSubscriptionRouter = require('./routes/proSubscription');

const app = express();

// ─── Trust proxy (requis pour Railway / reverse proxy) ───────────────────────────
app.set('trust proxy', 1);


// ─── Security ────────────────────────────────────────────────────────────────────
// La page /admin utilise du script intégré : on désactive la politique de contenu
// uniquement pour cette route, le reste de l'API conserve la protection complète.
app.use((req, res, next) => {
  if (req.path.startsWith('/admin')) {
    return helmet({ contentSecurityPolicy: false })(req, res, next);
  }
  return helmet()(req, res, next);
});

app.use(cors({
  origin: true,
  credentials: true,
}));

// ─── Stripe webhook MUST use raw body ────────────────────────────────────────────
app.use('/webhooks', stripeWebhook);

// ─── JSON body parser for all other routes ───────────────────────────────────────
app.use(express.json({ limit: '25mb' }));

// ─── Rate limiting ────────────────────────────────────────────────────────────────
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: 'Trop de requêtes. Réessayez dans 15 minutes.' },
});

const freeTrialLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: parseInt(process.env.FREE_TRIAL_REQUESTS_PER_IP || '1'),
  keyGenerator: (req) => req.ip,
  message: {
    error: 'Essai gratuit déjà utilisé.',
    retryAfter: '24h',
    upsell: 'Découvrez nos formules payantes pour des résultats illimités.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api', apiLimiter);

// ─── Routes ──────────────────────────────────────────────────────────────────────
// Retirées : routes/orders.js et routes/notion.js (anciennes routes inactives)
// Débranchées le 01/10/2026 : /api/ai (ancien système de génération) et
// /api/test-staging (ancienne page de test) — publiques et plus utilisées.
app.use('/api/payments', paymentsRouter);
// Fonction de rétractation en ligne (obligatoire depuis le 19/06/2026)
app.use('/api/retractation', require('./routes/retractation'));
const clientAuthRouter = require('./routes/clientAuth');
app.use('/api', clientAuthRouter);
app.use('/api/staging', stagingRouter);
app.use('/api/invoices', invoicesRouter);
app.use('/admin', adminRouter);
app.use('/api/auth', authRouter);
app.use('/api/orders/client', authRouter);
app.use('/api/pro', proSubscriptionRouter);
app.use('/api/pro/auth', require('./routes/proAuth'));
app.use('/api/pro/projects', require('./routes/proProjects'));
// Visite interactive Évidence (18/12/2026) : page publique /visite/[code] du site
app.use('/api/visite', require('./routes/visite'));
const testStagingV1Router = require('./routes/testStagingV1');
app.use('/api/test-staging-v1', testStagingV1Router);

// ─── Health check ─────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', version: '2.0.0' }));

// ─── Error handler ────────────────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('[Error]', err.message);
  res.status(err.status || 500).json({ error: err.message || 'Erreur serveur.' });
});

const { runValidationCheck } = require('./routes/validationJob');
const { runGenerateurCheck } = require('./routes/generateurJob');
const { runVideoCheck } = require('./routes/videoJob');
const { runConservationCheck } = require('./routes/conservationJob');
const { runVisiteCheck } = require('./routes/visite');

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[Server] Running on port ${PORT}`);
  // Lancer la vérification toutes les 5 minutes
  setInterval(runValidationCheck, 5 * 60 * 1000);
  // Première vérification au démarrage
  runValidationCheck();
  // Générateur (pipeline V1) toutes les 2 minutes — inactif tant que la
  // variable Railway GENERATEUR_ACTIF n'est pas égale à "true"
  setInterval(runGenerateurCheck, 2 * 60 * 1000);
  setTimeout(runGenerateurCheck, 30 * 1000);
  // Vidéos Avant / Après des dossiers livrés, toutes les 5 minutes (arrêt possible :
  // variable Railway VIDEO_ACTIVE = "false")
  setInterval(runVideoCheck, 5 * 60 * 1000);
  setTimeout(runVideoCheck, 90 * 1000);
  // Conservation des données (3 ans) : une fois par jour, SIMULATION tant que la
  // variable Railway PHOTOS_SUPPRESSION n'est pas égale à "active"
  setInterval(runConservationCheck, 6 * 60 * 60 * 1000);
  setTimeout(runConservationCheck, 10 * 60 * 1000);
  // Visites interactives des dossiers livrés, toutes les 5 minutes (arrêt possible :
  // variable Railway VISITE_ACTIVE = "false")
  setInterval(runVisiteCheck, 5 * 60 * 1000);
  setTimeout(runVisiteCheck, 2 * 60 * 1000);
});

module.exports = app;
