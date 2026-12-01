import { connectMongoDB } from '../src/db/connection.ts';
import app from '../src/app.ts';

// Pre-warm MongoDB connection during serverless module cold-start initialization
connectMongoDB().catch(() => {});

export default app;
