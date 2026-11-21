import mongoose from 'mongoose';

export async function connectDB(uri) {
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  const { host, port, name } = mongoose.connection;
  console.log(`✓ MongoDB connected → ${host}:${port}/${name}`);
}

export const disconnectDB = () => mongoose.disconnect();
