import mongoose from 'mongoose';
import { connectMongoDB, disconnectMongoDB } from './connection.ts';
// Import models so all schemas and indexes are registered on mongoose.models
import './models.ts';

async function main() {
  const connected = await connectMongoDB();
  if (!connected) {
    console.error('[BOQ WIZ] Cannot sync indexes: MongoDB connection failed.');
    process.exit(1);
  }

  const modelNames = Object.keys(mongoose.models);
  console.log(`[BOQ WIZ] Synchronizing MongoDB indexes across ${modelNames.length} models...`);

  let synced = 0;
  for (const name of modelNames) {
    const model = mongoose.models[name];
    await model.syncIndexes();
    synced += 1;
  }

  console.log(`[BOQ WIZ] Successfully synchronized indexes for ${synced} collections.`);
  await disconnectMongoDB();
}

main().catch(async (err) => {
  console.error('[BOQ WIZ] Index sync failed:', err?.message || err);
  await disconnectMongoDB();
  process.exit(1);
});
