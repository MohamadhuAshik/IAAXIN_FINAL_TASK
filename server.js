
import 'dotenv/config';
import express from 'express';
import { MongoClient } from 'mongodb';
import {
  MongoRepository,
  createGstRouter
} from '@nde/gst-core';

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const MONGODB_DB = process.env.MONGODB_DB || 'ndedb';

// Temporary authentication for local testing only
function testAuth(req, res, next) {
  req.orgId = 'test-org-001';
  next();
}

// Portal integration is not configured yet
async function portalFor(orgId) {
  throw new Error(
    'GST portal provider is not configured yet'
  );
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

    await repo.ensureIndexes();

    console.log('MongoDB connected successfully');
    console.log('GST Repository initialized successfully');

    app.get('/health', (req, res) => {
      res.json({
        success: true,
        message: 'GST backend is running',
        database: 'connected'
      });
    });

    // Mount GST API routes
    app.use(
      '/gst/v1',
      testAuth,
      createGstRouter({ repo, portalFor })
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
