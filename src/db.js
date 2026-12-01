import { MongoClient } from 'mongodb';

let clientPromise;

export async function getDb() {
  const template = process.env.MONGODB_URI;
  if (!template) throw new Error('MONGODB_URI is required');
  const uri = template.includes('<password>')
    ? template.replace('<password>', encodeURIComponent(process.env.MONGODB_PASSWORD || ''))
    : template;
  if (uri.includes('<password>') || (template.includes('<password>') && !process.env.MONGODB_PASSWORD)) {
    throw new Error('MONGODB_PASSWORD is required');
  }

  if (!clientPromise) {
    const client = new MongoClient(uri);
    clientPromise = client.connect().then(async () => {
      const db = client.db(process.env.MONGODB_DB || 'arcade');
      await Promise.all([
        db.collection('users').createIndex({ email: 1 }, { unique: true }),
        db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        db.collection('games').createIndex({ status: 1, createdAt: -1 })
      ]);
      return db;
    }).catch((error) => {
      clientPromise = undefined;
      throw error;
    });
  }

  return clientPromise;
}
