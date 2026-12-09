require('dotenv').config();
const isProduction = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
if (isProduction && (!process.env.MONGODB_URI || !process.env.JWT_SECRET || !process.env.CLIENT_URL)) {
  throw new Error('MONGODB_URI, JWT_SECRET, and CLIENT_URL must be configured in production');
}
global.fallbackLogs = [];
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');

const authRoutes = require('./routes/auth');
const taskRoutes = require('./routes/tasks');
const analyticsRoutes = require('./routes/analytics');

const app = express();

// Security
app.use(helmet());
app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:5173',
  credentials: true,
}));

// Rate limiting
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 500 });
app.use('/api/', limiter);

// Logging + Parsing
if (process.env.NODE_ENV !== 'test') app.use(morgan('dev'));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// DB Connection Caching for Serverless
let cachedDbConnection = null;
const connectDB = async () => {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }
  if (cachedDbConnection) {
    return cachedDbConnection;
  }
  const MONGODB_URI = process.env.MONGODB_URI || (!isProduction ? 'mongodb://localhost:27017/nexus-task-os' : undefined);
  if (!MONGODB_URI) throw new Error('MONGODB_URI environment variable is required');
  cachedDbConnection = await mongoose.connect(MONGODB_URI);
  console.log('✅ MongoDB connected (serverless)');
  return cachedDbConnection;
};

// Database connection middleware for serverless environment
app.use(async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (err) {
    console.error('❌ Serverless MongoDB connection failed:', err.message);
    if (global.logToDB) {
      global.logToDB('DB_CONNECTION_ERROR', { error: err.message, stack: err.stack });
    }
    res.status(503).json({ message: 'Database connection failed' });
  }
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/analytics', analyticsRoutes);


// Health check
app.get('/api/health', (req, res) => res.json({ status: 'OK', timestamp: new Date() }));


// Global DB Logger Helper
global.logToDB = async (type, data) => {
  const logEntry = {
    timestamp: new Date(),
    type,
    data
  };
  
  // Always push to in-memory fallback logs
  if (global.fallbackLogs) {
    global.fallbackLogs.push(logEntry);
    if (global.fallbackLogs.length > 100) {
      global.fallbackLogs.shift();
    }
  }

  try {
    if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
      await mongoose.connection.db.collection('vercel_logs').insertOne(logEntry);
    } else {
      console.log('DB Logger: Mongoose not connected yet.');
    }
  } catch (e) {
    console.error('Failed to log to DB:', e);
  }
};

// Protect diagnostic log endpoints; they may contain sensitive operational details.
const logsAdminToken = process.env.LOGS_ADMIN_TOKEN;
const requireLogsAdmin = (req, res, next) => {
  const supplied = req.get('authorization')?.replace(/^Bearer\\s+/i, '');
  if (!logsAdminToken || !supplied) return res.sendStatus(404);
  const expectedBuffer = Buffer.from(logsAdminToken);
  const suppliedBuffer = Buffer.from(supplied);
  if (expectedBuffer.length !== suppliedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
    return res.sendStatus(404);
  }
  next();
};

// Route to inspect production logs
app.get('/api/vercel-logs', requireLogsAdmin, async (req, res) => {
  try {
    const isDbConnected = mongoose.connection.readyState === 1 && mongoose.connection.db;
    let dbLogs = [];
    if (isDbConnected) {
      dbLogs = await mongoose.connection.db.collection('vercel_logs')
        .find({})
        .sort({ timestamp: -1 })
        .limit(50)
        .toArray();
    }
    
    res.json({
      dbConnected: !!isDbConnected,
      fallbackLogs: global.fallbackLogs || [],
      dbLogs
    });
  } catch (err) {
    res.json({
      dbConnected: mongoose.connection.readyState === 1,
      fallbackLogs: global.fallbackLogs || [],
      error: err.message
    });
  }
});

// Route to clear production logs
app.delete('/api/vercel-logs', requireLogsAdmin, async (req, res) => {
  try {
    if (global.fallbackLogs) {
      global.fallbackLogs = [];
    }
    const isDbConnected = mongoose.connection.readyState === 1 && mongoose.connection.db;
    if (isDbConnected) {
      await mongoose.connection.db.collection('vercel_logs').deleteMany({});
    }
    res.json({ success: true, message: 'Logs cleared', dbConnected: !!isDbConnected });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 404 handler
app.use((req, res) => res.status(404).json({ message: 'Route not found' }));

// Error handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  if (global.logToDB) {
    global.logToDB('EXPRESS_ERROR', {
      message: err.message,
      stack: err.stack,
      url: req.originalUrl,
      method: req.method
    });
  }
  res.status(err.status || 500).json({ message: err.message || 'Internal server error' });
});

// Local listener for non-Vercel environments
const PORT = process.env.PORT || 5001;

if (!process.env.VERCEL) {
  app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
}

module.exports = app;
