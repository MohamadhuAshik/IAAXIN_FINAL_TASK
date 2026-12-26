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
} from '@nde/gst-core';
import { buildPortalForFromEnv, buildReturnsApiForFromEnv } from './src/portal/factory.js';

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(cors());

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const MONGODB_DB = process.env.MONGODB_DB || 'ndedb';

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

// Temporary authentication for local testing only
function testAuth(req, res, next) {
  // req.orgId = 'test-org-001';
  req.orgId = 'org-1';
  next();
}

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

    const portalFor = await buildPortalFor(repo);
    const returnsApiFor = await buildReturnsApiForFromEnv(repo);
    const temporalClientFor = await buildTemporalClientFor();
    console.log('MongoDB connected successfully');
    console.log('GST Repository initialized successfully');

    app.get('/health', (req, res) => {
      res.json({
        success: true,
        message: 'GST backend is running',
        database: 'connected',
      });
    });

    // Mount GST API routes
    app.use(
      '/gst/v1',
      testAuth,
      createGstRouter({ repo, portalFor, returnsApiFor, temporalClientFor }),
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
