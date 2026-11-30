/**
 * Punctul de intrare principal al aplicației
 * Asamblează toate modulele și configurează serverul Apollo
 * Respectă principiile SOLID prin injectarea dependențelor și separarea responsabilităților
 * Adaptat pentru funcționarea ca serverless function pe Vercel
 */

/**
 * Calculează complexitatea unui query GraphQL
 * @param {Object} document - Documentul GraphQL
 * @returns {number} Complexitatea calculată
 */
function calculateQueryComplexity(document) {
  let complexity = 0;
  
  if (document.definitions) {
    document.definitions.forEach(definition => {
      if (definition.selectionSet && definition.selectionSet.selections) {
        complexity += calculateSelectionComplexity(definition.selectionSet.selections);
      }
    });
  }
  
  return complexity;
}

/**
 * Calculează complexitatea selecțiilor
 * @param {Array} selections - Array de selecții
 * @returns {number} Complexitatea calculată
 */
function calculateSelectionComplexity(selections) {
  let complexity = 0;
  
  selections.forEach(selection => {
    complexity += 1; // Cost de bază pentru fiecare câmp
    
    if (selection.selectionSet && selection.selectionSet.selections) {
      complexity += calculateSelectionComplexity(selection.selectionSet.selections);
    }
  });
  
  return complexity;
}

import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@apollo/server/express4';
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer';
import { ApolloServerPluginLandingPageLocalDefault, ApolloServerPluginLandingPageProductionDefault } from '@apollo/server/plugin/landingPage/default';
import { GraphQLError } from 'graphql';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import depthLimit from 'graphql-depth-limit';
import http from 'http';
import crypto from 'crypto';

// Utilitar simplu pentru a extrage o valoare din header-ul Cookie fără dependențe
function getCookieValue(cookieHeader, name) {
  try {
    if (!cookieHeader || !name) return undefined;
    const cookies = String(cookieHeader).split(';');
    for (const part of cookies) {
      const [k, v] = part.split('=');
      if (k && k.trim() === name) {
        return decodeURIComponent((v || '').trim());
      }
    }
  } catch (_) {}
  return undefined;
}

// Importă configurația
import { 
  apolloConfig, 
  securityConfig, 
  validateEnvironment 
} from './config/index.js';

// Importă clientul Supabase
import supabaseClient from './database/supabaseClient.js';
import { isMaintenanceMode } from './utils/maintenanceMode.js';

// Importă repository-urile
import StiriRepository from './database/repositories/StiriRepository.js';
import UserRepository from './database/repositories/UserRepository.js';
import NewsletterRepository from './database/repositories/NewsletterRepository.js';
import DailySynthesesRepository from './database/repositories/DailySynthesesRepository.js';
import AnalyticsRepository from './database/repositories/AnalyticsRepository.js';
import { SavedSearchRepository } from './database/repositories/SavedSearchRepository.js';

// Importă serviciile
import UserService from './core/services/UserService.js';
import StiriService from './core/services/StiriService.js';
import NewsletterService from './core/services/NewsletterService.js';
import DailySynthesesService from './core/services/DailySynthesesService.js';
import AnalyticsService from './core/services/AnalyticsService.js';
import LegislativeConnectionsService from './core/services/LegislativeConnectionsService.js';
import { SavedSearchService } from './core/services/SavedSearchService.js';
import { LegislationWatchRepository } from './database/repositories/LegislationWatchRepository.js';
import { LegislationWatchService } from './core/services/LegislationWatchService.js';
import { ProfessionPackService } from './core/services/ProfessionPackService.js';
import { NotificationService } from './core/services/NotificationService.js';
import { DailyDigestService } from './core/services/DailyDigestService.js';
import { EmailTemplateRepository } from './database/repositories/EmailTemplateRepository.js';
import { EmailTemplateService } from './core/services/EmailTemplateService.js';
import { ResendEmailService } from './core/services/ResendEmailService.js';
import { AdminAlertService } from './core/services/AdminAlertService.js';

// Importă middleware-urile
import { createAuthMiddleware } from './middleware/auth.js';
import { createRateLimiterMiddleware } from './middleware/rateLimiter.js';
import { createSecurityMiddleware } from './middleware/security.js';
import { createInternalApiKeyMiddleware } from './middleware/internalApiKey.js';
import { createCaptchaMiddleware } from './middleware/captcha.js';

// Importă schema și resolver-ii
import typeDefs from './api/schema.js';
import { createResolvers } from './api/resolvers.js';

// Importă webhook routes
import { classifyActor, clientIp, hashClient, logCompletedApiResponse, operationNameFromBody } from './logging/originLog.js';
import webhookRoutes from './routes/webhook.js';
import paymentStripeRoutes from './routes/payment-stripe.js';
import paymentStripeWebhookApiRoutes from './routes/payment-stripe-webhook-api.js';

// Variabile globale pentru serverless
let server = null;
let app = null;
let httpServer = null;

/**
 * Inițializează serverul Apollo și Express pentru serverless
 */
async function initializeServer() {
  if (server && app && httpServer) {
    return { server, app, httpServer };
  }

  try {
    // Validează variabilele de mediu
    validateEnvironment();
    console.log('✅ Variabilele de mediu validate cu succes');

    // Verifică configurația captcha
    if (process.env.RECAPTCHA_SECRET_KEY) {
      console.log('✅ reCAPTCHA v3 configurat cu succes');
    } else {
      console.warn('⚠️  reCAPTCHA v3 nu este configurat - captcha validation va fi dezactivat');
    }

    // Inițializează Express și HTTP server
    app = express();
    // Respectă IP-urile reale din spatele proxy-urilor (Vercel/Cloudflare)
    app.set('trust proxy', true);
    httpServer = http.createServer(app);

    // Configurează middleware-urile de securitate
    const enableGraphQLUI = process.env.ENABLE_GRAPHQL_UI === 'true' || process.env.NODE_ENV === 'development';
    const helmetOptions = { ...securityConfig.helmet };
    if (enableGraphQLUI) {
      // Relaxează CSP doar pentru UI-ul Apollo Sandbox
      const csp = helmetOptions.contentSecurityPolicy || { directives: {} };
      csp.directives = csp.directives || {};
      const existingFrameSrc = Array.isArray(csp.directives.frameSrc)
        ? csp.directives.frameSrc.filter((v) => v !== "'none'")
        : ["'self'"];
      csp.directives.frameSrc = [...new Set([...existingFrameSrc, 'https://sandbox.embed.apollographql.com'])];
      csp.directives.connectSrc = [...new Set([...(csp.directives.connectSrc || ["'self'"]), 'https://sandbox.embed.apollographql.com', 'https://embeddable-sandbox.cdn.apollographql.com', 'https://apollo-server-landing-page.cdn.apollographql.com'])];
      csp.directives.scriptSrc = [...new Set([...(csp.directives.scriptSrc || ["'self'"]), 'https://embeddable-sandbox.cdn.apollographql.com', "'unsafe-inline'"])]
      csp.directives.styleSrc = [...new Set([...(csp.directives.styleSrc || ["'self'", "'unsafe-inline'"]), "'unsafe-inline'", 'https://fonts.googleapis.com'])];
      csp.directives.fontSrc = [...new Set([...(csp.directives.fontSrc || ["'self'"]), 'https://fonts.gstatic.com'])];
      csp.directives.defaultSrc = [...new Set([...(csp.directives.defaultSrc || ["'self'"]), 'https://apollo-server-landing-page.cdn.apollographql.com'])];
      csp.directives.manifestSrc = [...new Set([...(csp.directives.manifestSrc || ["'self'"]), 'https://apollo-server-landing-page.cdn.apollographql.com'])];
      helmetOptions.contentSecurityPolicy = csp;
    }
    app.use(helmet(helmetOptions));

    // Configurează CORS
    app.use(cors(securityConfig.cors));
    console.warn('✅!!!!!!! CORS configurat', securityConfig.cors.origin);
    // Parsează JSON, dar păstrează și rawBody pentru verificări de semnătură (ex: Stripe Webhook)
    app.use(express.json({
      limit: '10mb',
      verify: (req, res, buf) => {
        // Stripe verifică semnătura pe payload-ul brut.
        // Nu suprascriem dacă există deja (poate veni din alt layer).
        if (!req.rawBody) req.rawBody = buf;
      }
    }));

    // Inițializează repository-urile
    const serviceClient = supabaseClient.getServiceClient();
    const stiriRepository = new StiriRepository(serviceClient);
    const userRepository = new UserRepository(serviceClient);
    const newsletterRepository = new NewsletterRepository(serviceClient);
    const dailySynthesesRepository = new DailySynthesesRepository(serviceClient);
    const analyticsRepository = new AnalyticsRepository(serviceClient);
    const savedSearchRepository = new SavedSearchRepository(serviceClient);
    const legislationWatchRepository = new LegislationWatchRepository(serviceClient);

    // Inițializează serviciile (injectăm explicit clientul Supabase și repository-urile)
    const stiriService = new StiriService(stiriRepository);
    const newsletterService = new NewsletterService(newsletterRepository);
    const userService = new UserService(serviceClient, userRepository, newsletterService);
    const dailySynthesesService = new DailySynthesesService(dailySynthesesRepository);
    const analyticsService = new AnalyticsService(analyticsRepository);
    const legislativeConnectionsService = new LegislativeConnectionsService(serviceClient);
    const savedSearchService = new SavedSearchService(savedSearchRepository, userService);
    const legislationWatchService = new LegislationWatchService(legislationWatchRepository, serviceClient);
    const professionPackService = new ProfessionPackService(
      serviceClient,
      legislationWatchService,
      savedSearchRepository
    );
    const notificationService = new NotificationService(serviceClient);

    const emailTemplateRepository = new EmailTemplateRepository(serviceClient);
    const emailTemplateService = new EmailTemplateService(emailTemplateRepository);
    const resendEmailService = new ResendEmailService();
    const adminAlertService = new AdminAlertService(serviceClient, resendEmailService);
    const dailyDigestService = new DailyDigestService(
      serviceClient,
      emailTemplateService,
      newsletterRepository,
      { resendService: resendEmailService, adminAlertService, stiriService }
    );

    // Creează resolver-ii
    const resolvers = createResolvers({
      userService,
      stiriService,
      userRepository,
      newsletterService,
      dailySynthesesService,
      analyticsService,
      legislativeConnectionsService,
      savedSearchService,
      legislationWatchService,
      professionPackService,
      notificationService,
      dailyDigestService,
      supabaseClient: serviceClient,
    });

    // Configurează serverul Apollo
    server = new ApolloServer({
      typeDefs,
      resolvers,
      plugins: [
        ApolloServerPluginDrainHttpServer({ httpServer }),
        {
          requestDidStart: async ({ request, document }) => {
            // Validarea complexității query-ului
            if (document) {
              const complexity = calculateQueryComplexity(document);
              const maxComplexity = parseInt(process.env.MAX_QUERY_COMPLEXITY) || 1000;
              
              if (complexity > maxComplexity) {
                throw new GraphQLError(
                  `Query prea complex. Complexitatea: ${complexity}, Maxim permis: ${maxComplexity}`,
                  null,
                  null,
                  null,
                  null,
                  null,
                  { code: 'QUERY_TOO_COMPLEX' }
                );
              }
            }
          },
          // Integrează rate limiting pe întreg request-ul după rezolvarea operației
          // pentru a avea contextul (utilizatorul) disponibil
          didResolveOperation: async (requestContext) => {
            try {
              const rateLimiter = createRateLimiterMiddleware(userRepository);
              await rateLimiter(requestContext);
            } catch (err) {
              throw err;
            }
          }
        },
        // Activează landing page doar când UI-ul este permis
        ...(enableGraphQLUI
          ? [process.env.NODE_ENV === 'production'
              ? ApolloServerPluginLandingPageProductionDefault({ embed: true })
              : ApolloServerPluginLandingPageLocalDefault({ embed: true })]
          : [])
      ],
      introspection: apolloConfig.introspection,
      formatError: (error) => {
        console.error('GraphQL Error:', error);
        
        // Nu expune detalii interne în producție
        if (process.env.NODE_ENV === 'production') {
          return {
            message: error.message,
            code: error.extensions?.code || 'INTERNAL_ERROR'
          };
        }
        
        return error;
      },
      validationRules: [
        depthLimit(parseInt(process.env.MAX_QUERY_DEPTH) || 7)
      ]
    });

    // Pornește serverul Apollo
    await server.start();
    console.log('✅ Serverul Apollo pornit cu succes');

    // Configurează middleware-urile
    const authMiddleware = createAuthMiddleware(userService);
    const captchaMiddleware = createCaptchaMiddleware();

    // Aplică middleware-urile de securitate adiționale
    const securityMiddlewares = createSecurityMiddleware();
    const internalApiKeyMiddleware = createInternalApiKeyMiddleware();

    // Aplică middleware-urile la Express
    const graphqlMiddlewares = [
      ...securityMiddlewares,
      authMiddleware,     // Auth middleware - verifică autentificarea înainte de captcha
      captchaMiddleware,  // Captcha middleware - poate verifica dacă utilizatorul este autentificat
      expressMiddleware(server, {
        context: async ({ req }) => {
          // Contextul GraphQL - utilizatorul este setat de middleware-ul de autentificare
          const isInternalRequest = (() => {
            const expected = process.env.INTERNAL_API_KEY;
            if (!expected) return false;
            const raw = req?.headers?.['x-internal-api-key'];
            if (raw == null || raw === '') return false;
            const provided = String(raw);
            const a = Buffer.from(provided, 'utf8');
            const b = Buffer.from(expected, 'utf8');
            if (a.length !== b.length) return false;
            try {
              return crypto.timingSafeEqual(a, b);
            } catch (_) {
              return false;
            }
          })();
          return {
            user: req.user,
            supabase: supabaseClient.getServiceClient(),
            req,
            isInternalRequest
          };
        }
      })
    ];

    // Only apply internal API key middleware in production
    if (process.env.NODE_ENV === 'production') {
      graphqlMiddlewares.unshift(internalApiKeyMiddleware);
    }

    app.use('/graphql', ...graphqlMiddlewares);

    // Endpoint de health check (liveness — fără ping DB)
    app.get('/health', (req, res) => {
      res.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        version: '1.0.0',
        environment: process.env.NODE_ENV || 'development'
      });
    });

    // Readiness: mentenanță planificată sau probe ieftin pe Supabase Data API
    app.get('/health/ready', async (req, res) => {
      const timestamp = new Date().toISOString();

      if (isMaintenanceMode()) {
        return res.status(503).json({
          ok: false,
          code: 'MAINTENANCE',
          db: 'unknown',
          timestamp
        });
      }

      const PROBE_MS = 3000;
      try {
        const serviceClient = supabaseClient.getServiceClient();
        const probe = serviceClient
          .from('subscription_tiers')
          .select('id', { head: true, count: 'exact' })
          .limit(1);

        const { error } = await Promise.race([
          probe,
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error('DB_PROBE_TIMEOUT')), PROBE_MS);
          })
        ]);

        if (error) {
          console.error('GET /health/ready supabase error:', error.message || error);
          return res.status(503).json({
            ok: false,
            code: 'DB_UNAVAILABLE',
            db: 'down',
            timestamp
          });
        }

        return res.status(200).json({
          ok: true,
          db: 'up',
          timestamp
        });
      } catch (err) {
        console.error('GET /health/ready failed:', err?.message || err);
        return res.status(503).json({
          ok: false,
          code: 'DB_UNAVAILABLE',
          db: 'down',
          timestamp
        });
      }
    });

    // Endpoint REST: Vizualizare știre după ID cu tracking vizualizări
    app.get('/news/:id', async (req, res) => {
      try {
        const { id } = req.params;
        const ip =
          (req.headers['cf-connecting-ip'])
          || (req.headers['x-real-ip'])
          || (req.headers['x-forwarded-for']?.split(',')[0]?.trim())
          || req.ip
          || req.connection?.remoteAddress;
        const userAgent = req.headers['user-agent'];
        // Folosește o sesiune simplă pe cookie pentru deduplicări mai inteligente
        const sessionId = getCookieValue(req.headers?.cookie, 'mo_session')
          || req.headers['x-session-id'];
        if (ip) {
          try { await stiriService.trackStireView(id, { ip, userAgent, sessionId }); } catch (e) {}
        }
        const stire = await stiriService.getStireById(id);
        if (!stire) {
          return res.status(404).json({ error: 'Not Found' });
        }
        res.json(stire);
      } catch (err) {
        console.error('Eroare GET /news/:id', err);
        res.status(500).json({ error: 'Eroare internă a serverului' });
      }
    });

    // Endpoint REST: Cele mai citite știri
    app.get('/news/most-read', async (req, res) => {
      try {
        const period = typeof req.query.period === 'string' ? req.query.period : undefined;
        const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : undefined;
        const result = await stiriService.getMostReadStiri({ period, limit });
        res.json(result);
      } catch (err) {
        console.error('Eroare GET /news/most-read', err);
        res.status(500).json({ error: 'Eroare internă a serverului' });
      }
    });

    // Endpoint REST: Sinteza zilnică de tip detailed pentru o zi dată
    app.get('/syntheses/daily', async (req, res) => {
      try {
        const dateParam = typeof req.query.date === 'string' ? req.query.date : undefined;
        if (!dateParam) {
          return res.status(400).json({ error: 'Parametrul "date" este obligatoriu (YYYY-MM-DD).' });
        }
        const synthesis = await dailySynthesesService.getDetailedByDate(dateParam);
        if (!synthesis) {
          return res.status(404).json({ error: 'Sinteză inexistentă pentru data cerută.' });
        }
        // Returnăm câmpurile necesare exact cum sunt în DB (content este HTML brut)
        return res.json({
          synthesis_date: synthesis.synthesis_date,
          title: synthesis.title,
          content: synthesis.content,
          summary: synthesis.summary,
          metadata: synthesis.metadata
        });
      } catch (err) {
        console.error('Eroare GET /syntheses/daily', err);
        if (err?.extensions?.code === 'BAD_USER_INPUT') {
          return res.status(400).json({ error: err.message });
        }
        return res.status(500).json({ error: 'Eroare internă a serverului' });
      }
    });

    // Webhook routes
    app.use('/webhook', webhookRoutes);

    // Stripe webhook (același handler ca /webhook/stripe); body brut în req.rawBody
    app.use('/api/payment/stripe', paymentStripeWebhookApiRoutes);

    // Stripe: Checkout session + Customer Portal (JWT / auth ca pentru GraphQL)
    app.use('/payment/stripe', authMiddleware, paymentStripeRoutes);

    // Endpoint pentru informații despre API
    app.get('/', (req, res) => {
      res.json({
        name: 'Monitorul Oficial API',
        version: '1.0.0',
        description: 'API GraphQL pentru Monitorul Oficial',
        environment: process.env.NODE_ENV || 'development',
        endpoints: {
          graphql: '/graphql',
          health: '/health',
          healthReady: '/health/ready',
          webhook: '/webhook',
          stripeWebhook: '/webhook/stripe',
          stripeWebhookApi: '/api/payment/stripe/webhook',
          stripeCheckout: '/payment/stripe/checkout-session',
          stripeCustomerPortal: '/payment/stripe/customer-portal'
        },
        documentation: 'Schema GraphQL; plăți Stripe: docs/STRIPE_PAYMENTS.md în repository'
      });
    });

    // Middleware pentru gestionarea erorilor
    app.use((error, req, res, next) => {
      console.error('Express Error:', error);
      res.status(500).json({
        error: 'Eroare internă a serverului',
        message: process.env.NODE_ENV === 'development' ? error.message : 'O eroare neașteptată a apărut'
      });
    });

    return { server, app, httpServer };

  } catch (error) {
    console.error('❌ Eroare la inițializarea serverului:', error);
    throw error;
  }
}

/**
 * Funcția principală pentru serverless (Vercel)
 */
export default async function handler(req, res) {
  try {
    const { server, app, httpServer } = await initializeServer();
    
    // Simulează un request Express pentru serverless
    const expressReq = {
      ...req,
      url: req.url.replace('/api', ''),
      originalUrl: req.url.replace('/api', '')
    };
    
    const started = Date.now();
    // Express rewrites req.url to "/" inside app.use('/graphql'), so capture
    // the path before the app runs.
    const requestPath = String(req.url || '').split('?')[0];
    let bytesOut = 0;
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    const countChunk = (chunk) => {
      if (chunk == null || typeof chunk === 'function') return 0;
      if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) return chunk.byteLength ?? chunk.length;
      if (typeof chunk === 'string') return Buffer.byteLength(chunk);
      return 0;
    };
    res.write = function writeWithCount(...args) {
      bytesOut += countChunk(args[0]);
      return originalWrite(...args);
    };
    res.end = function endWithLog(...args) {
      bytesOut += countChunk(args[0]);
      const path = requestPath.replace('/api', '');
      const isGraphql = path === '/graphql' || path.endsWith('/graphql');
      const isReady = path === '/health/ready' || path.endsWith('/health/ready');
      if (isGraphql || isReady) {
        const bytesIn = Buffer.isBuffer(expressReq.rawBody)
          ? expressReq.rawBody.length
          : Number(req.headers?.['content-length'] || 0) || 0;
        logCompletedApiResponse({
          route: isGraphql ? '/graphql' : '/health/ready',
          method: req.method || 'GET',
          status: res.statusCode || 200,
          bytesIn,
          bytesOut,
          durationMs: Date.now() - started,
          op: isGraphql ? operationNameFromBody(expressReq.body) : null,
          actor: classifyActor(req.headers?.['user-agent']),
          clientHash: hashClient(clientIp(req)),
          rollup: isReady,
        });
      }
      return originalEnd(...args);
    };

    const expressRes = {
      ...res,
      setHeader: (name, value) => res.setHeader(name, value),
      write: (...args) => res.write(...args),
      end: (...args) => res.end(...args)
    };

    await new Promise((resolve, reject) => {
      res.once('finish', resolve);
      res.once('error', reject);
      app(expressReq, expressRes);
    });

  } catch (error) {
    console.error('❌ Eroare în handler serverless:', error);
    res.status(500).json({
      error: 'Eroare internă a serverului',
      message: process.env.NODE_ENV === 'development' ? error.message : 'O eroare neașteptată a apărut'
    });
  }
}

/**
 * Funcția pentru pornirea serverului local (dezvoltare)
 */
async function startServer() {
  try {
    const { server, app, httpServer } = await initializeServer();

    // Pornește serverul HTTP
    const port = apolloConfig.port;
    await new Promise((resolve) => httpServer.listen({ port }, resolve));
    
    console.log(`🚀 Serverul rulează pe http://localhost:${port}`);
    console.log(`📊 GraphQL endpoint: http://localhost:${port}/graphql`);
    console.log(`🏥 Health check: http://localhost:${port}/health`);
    
    if (apolloConfig.introspection) {
      console.log(`🔍 GraphQL Playground: http://localhost:${port}/graphql`);
    }

    // Gestionarea închiderii graceful
    process.on('SIGTERM', async () => {
      console.log('🛑 Primit semnal SIGTERM, închidere graceful...');
      await server.stop();
      httpServer.close(() => {
        console.log('✅ Server închis cu succes');
        process.exit(0);
      });
    });

    process.on('SIGINT', async () => {
      console.log('🛑 Primit semnal SIGINT, închidere graceful...');
      await server.stop();
      httpServer.close(() => {
        console.log('✅ Server închis cu succes');
        process.exit(0);
      });
    });

  } catch (error) {
    console.error('❌ Eroare la pornirea serverului:', error);
    process.exit(1);
  }
}

// Pornește serverul dacă acest fișier este rulat direct (dezvoltare locală)
if (import.meta.url === `file://${process.argv[1]}`) {
  startServer();
}
