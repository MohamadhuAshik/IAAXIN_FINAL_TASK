import 'dotenv/config';
import express from 'express';
import { MongoClient } from 'mongodb';
import cors from "cors"
import dotenv from "dotenv"
dotenv.config()

import {
  MongoRepository,
  createGstRouter,
  ensureCollections,
  ensureDemoUser,
  createLoginHandler,
  createJwtAuthMiddleware,
  createMailerService,
} from '@nde/gst-core';
import { buildPortalForFromEnv, buildReturnsApiForFromEnv } from './src/portal/factory.js';

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(cors());

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const MONGODB_DB = process.env.MONGODB_DB || 'ndedb';
const JWT_SECRET = process.env.JWT_SECRET || 'nde-gst-demo-jwt-secret-key';

async function buildTemporalClientFor() {
  let cachedClient = null;
  const address = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE || 'default';
  return async () => {
    if (cachedClient) return cachedClient;
    try {
      const { Connection, Client } = await import('@temporalio/client');
      const connection = await Connection.connect({ address, connectTimeout: '2 seconds' });
      cachedClient = new Client({ connection, namespace });
      return cachedClient;
    } catch {
      return null;
    }
  };
}

// JWT auth has replaced static testAuth; see createLoginHandler & createJwtAuthMiddleware.

async function buildPortalFor(repo) {
  return buildPortalForFromEnv(repo);
}

async function startServer() {
  let client;

  try {
    if (!MONGODB_URI) {
      throw new Error('MONGODB_URI is missing');
    }

    client = new MongoClient(MONGODB_URI);
    await client.connect();

    const db = client.db(MONGODB_DB);
    const repo = new MongoRepository(db);

    await ensureCollections(db);
    await ensureDemoUser(repo);

    const portalFor = await buildPortalFor(repo);
    const returnsApiFor = await buildReturnsApiForFromEnv(repo);
    const temporalClientFor = await buildTemporalClientFor();
    const mailer = createMailerService(repo);
    console.log('MongoDB connected successfully');
    console.log('GST Repository initialized successfully');
    console.log(`Email mailer: ${mailer.isConfigured ? mailer.provider : 'not-configured (set SMTP_HOST or RESEND_API_KEY)'}`);

    app.get('/health', (req, res) => {
      res.json({
        success: true,
        message: 'GST backend is running',
        database: 'connected',
      });
    });

    // Public single login API (returns JWT for demo auth)
    app.post('/gst/v1/auth/login', createLoginHandler(repo, { secret: JWT_SECRET }));

    // Protected GST API routes (authenticated by JWT Bearer token)
    app.use(
      '/gst/v1',
      createJwtAuthMiddleware({ secret: JWT_SECRET }),
      createGstRouter({ repo, portalFor, returnsApiFor, temporalClientFor, mailer }),
    );

    app.listen(PORT, () => {
      console.log(`GST backend running at http://localhost:${PORT}`);
      console.log(`GST API available at http://localhost:${PORT}/gst/v1`);
    });
  } catch (error) {
    console.error('Server startup failed:', error);
    if (client) await client.close();
    process.exit(1);
  }
}

startServer();
