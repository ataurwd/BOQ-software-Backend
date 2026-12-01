import { env } from './config/env.ts';
import { connectMongoDB } from './db/connection.ts';
import app from './app.ts';

async function startServer() {
  await connectMongoDB();
  app.listen(env.port, '0.0.0.0', () => {
    console.log(`BOQ WIZ backend API listening on http://0.0.0.0:${env.port}`);
  });
}

startServer();
