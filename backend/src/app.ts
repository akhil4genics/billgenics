import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import mongoSanitize from 'express-mongo-sanitize';
import { registerRoutes } from './routes';

const app = express();

// No `trust proxy`: serverless-http hands Express the caller's address straight from the API
// Gateway request context (`requestContext.http.sourceIp`), so `req.ip` is already the real peer.
// Trusting X-Forwarded-For on top of that would let any caller pick their own "IP" by sending the
// header, and with it a fresh rate-limit bucket on every request.

// Security headers (CSP intentionally off — this is a JSON API, not an
// HTML-rendering service, so the default helmet headers are the right
// surface).
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  })
);

// Strip Mongo operators (`$`-prefixed keys, dotted keys) from query/body/params.
// Defends against NoSQL injection in dynamic Mongoose queries.
app.use(mongoSanitize());

// CORS — allow the configured frontend origin (comma-separated env supports
// preview environments) and credentials for cookie-bearing flows.
const allowedOrigins = (process.env.FRONTEND_URL || 'http://localhost:3000')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
app.use(
  cors({
    origin: (origin, callback) => {
      // Same-origin / server-to-server / curl have no Origin header — allow.
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      callback(new Error(`Origin ${origin} not allowed by CORS`));
    },
    credentials: true,
    // Lets the browser read the filename of CSV exports.
    exposedHeaders: ['Content-Disposition'],
  })
);

// Body parsers with strict size caps. Receipt scanning posts base64 images,
// which are large but bounded — keep the JSON limit modest and rely on
// presigned S3 uploads for big payloads.
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Routes
registerRoutes(app);

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

export default app;
