import { MongoClient, type Db } from 'mongodb';

let dbPromise: Promise<Db> | undefined;

export async function getDb(): Promise<Db> {
  const template = process.env.MONGODB_URI;
  if (!template) throw new Error('MONGODB_URI is required');
  if (template.includes('<password>') && !process.env.MONGODB_PASSWORD) {
    throw new Error('MONGODB_PASSWORD is required');
  }
  const uri = template.replace('<password>', encodeURIComponent(process.env.MONGODB_PASSWORD || ''));

  if (!dbPromise) {
    const client = new MongoClient(uri);
    dbPromise = client.connect().then(async () => {
      const db = client.db(process.env.MONGODB_DB || 'arcade');
      await Promise.all([
        db.collection('users').createIndex({ email: 1 }, { unique: true }),
        db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        db.collection('games').createIndex({ status: 1, createdAt: -1 }),
        db.collection('chatMessages').createIndex({ sentAt: -1 })
      ]);
      return db;
    }).catch((error: unknown) => {
      dbPromise = undefined;
      throw error;
    });
  }
  return dbPromise;
}
