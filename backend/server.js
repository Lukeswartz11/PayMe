import express from 'express';
import cors from 'cors';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { receiptScanImage, scanReceipt } from './receipt-scan.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = process.env.PORT || 3000;
const dataPath = path.resolve(__dirname, 'data.json');
const publicRoot = path.resolve(__dirname, '..');
const firebaseDbUrl = process.env.FIREBASE_DATABASE_URL?.replace(/\/$/, '');
const firebaseServiceAccountRaw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '';
const developerAccountName = process.env.DEVELOPER_ACCOUNT_NAME || 'Luke';
const developerAccountPassword = process.env.DEVELOPER_ACCOUNT_PASSWORD || '';
const backupCronSecret = process.env.BACKUP_CRON_SECRET || '';
const configuredHouseholdInviteCode = process.env.HOUSEHOLD_INVITE_CODE || '';
const allowedOrigins = new Set((process.env.ALLOWED_ORIGINS || 'https://lukeswartz11.github.io,https://payme-9w80.onrender.com,http://localhost:3000,http://localhost:5500').split(',').map((origin) => origin.trim()).filter(Boolean));
const publicAssetPaths = new Set(['/', '/index.html', '/app.js', '/style.css', '/manifest.webmanifest', '/push-sw.js', '/Brutus_Front.png', '/brutus_back.jpg']);
const legacyStarterPeople = ['Luke', 'Andrew', 'Logan', 'Kai', 'Carson', 'conner'];
const maxAccounts = 6;
let firebaseAccessToken = null;
let firebaseAccessTokenExpiresAt = 0;
const authAttempts = new Map();
let verifiedDeveloperPassword;

function getFirebaseServiceAccount() {
  if (!firebaseDbUrl) return null;
  if (!firebaseServiceAccountRaw) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is required when FIREBASE_DATABASE_URL is set.');
  try {
    const serviceAccount = JSON.parse(firebaseServiceAccountRaw);
    if (!serviceAccount.client_email || !serviceAccount.private_key) throw new Error('Missing client_email or private_key.');
    return serviceAccount;
  } catch (error) {
    throw new Error(`FIREBASE_SERVICE_ACCOUNT_JSON is invalid: ${error.message}`);
  }
}

const firebaseServiceAccount = getFirebaseServiceAccount();

function base64Url(value) {
  return Buffer.from(value).toString('base64url');
}

async function getFirebaseAccessToken() {
  if (!firebaseServiceAccount) return null;
  if (firebaseAccessToken && Date.now() < firebaseAccessTokenExpiresAt) return firebaseAccessToken;

  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(JSON.stringify({
    iss: firebaseServiceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
    aud: firebaseServiceAccount.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const unsignedToken = `${header}.${claim}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsignedToken).end().sign(firebaseServiceAccount.private_key, 'base64url');
  const response = await fetch(firebaseServiceAccount.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsignedToken}.${signature}`,
    }),
  });
  const payload = await response.json();
  if (!response.ok || !payload.access_token) throw new Error(payload.error_description || payload.error || 'Could not authenticate with Firebase.');
  firebaseAccessToken = payload.access_token;
  firebaseAccessTokenExpiresAt = Date.now() + Math.max(60, Number(payload.expires_in || 3600) - 60) * 1000;
  return firebaseAccessToken;
}

async function firebaseFetch(pathname, options = {}) {
  const token = await getFirebaseAccessToken();
  return fetch(`${firebaseDbUrl}${pathname}`, {
    ...options,
    headers: { ...options.headers, Authorization: `Bearer ${token}` },
  });
}

const defaultData = {
  people: [],
  expenses: [],
  settlements: [],
  budgetExpenses: [],
  personalReceipts: [],
  users: [],
};

app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), geolocation=(), microphone=()',
  });
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store, private, max-age=0');
  next();
});
app.use(cors({ origin(origin, callback) { callback(null, !origin || allowedOrigins.has(origin)); }, credentials: false, allowedHeaders: ['Content-Type', 'Authorization'], maxAge: 600 }));
app.use(express.json({ limit: '3mb' }));
app.get('/exceljs.min.js', (req, res) => {
  res.type('application/javascript').sendFile(path.resolve(__dirname, 'node_modules/exceljs/dist/exceljs.min.js'));
});
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  if (!publicAssetPaths.has(req.path)) return res.status(404).end();
  next();
});
app.use(express.static(publicRoot, {
  dotfiles: 'deny', index: 'index.html', maxAge: '1h', etag: true,
  setHeaders(res, filePath) {
    // Revalidate the app shell and code so reopened phones receive fixes.
    if (['.html', '.js', '.css'].includes(path.extname(filePath))) res.setHeader('Cache-Control', 'no-cache');
  },
}));

function authRateLimit(req, res, next) {
  const now = Date.now();
  const key = `${req.ip}:${req.path}`;
  const entry = authAttempts.get(key) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + 15 * 60 * 1000; }
  entry.count += 1;
  authAttempts.set(key, entry);
  if (authAttempts.size > 10000) authAttempts.clear();
  if (entry.count > 10) return res.status(429).json({ error: 'Too many attempts. Please wait 15 minutes and try again.' });
  next();
}

async function readData() {
  if (firebaseDbUrl) {
    const response = await firebaseFetch('/state.json', { headers: { 'X-Firebase-ETag': 'true' } });
    if (!response.ok) throw new Error(`Firebase read failed: ${response.status}`);
    const value = await response.text();
    const data = !value || value === 'null' ? normalizeData(defaultData) : normalizeData(JSON.parse(value));
    Object.defineProperty(data, '__firebaseEtag', { value: response.headers.get('etag'), writable: true, enumerable: false });
    return data;
  }

  try {
    const raw = await fs.readFile(dataPath, 'utf-8');
    return normalizeData(JSON.parse(raw));
  } catch (error) {
    console.error('Failed to read data.json:', error);
    if (error.code === 'ENOENT' || error.name === 'SyntaxError') {
      await writeData(defaultData);
      return defaultData;
    }
    throw error;
  }
}

function normalizeData(data) {
  return {
    ...defaultData,
    ...data,
    people: Array.isArray(data?.people) ? data.people : defaultData.people,
    expenses: Array.isArray(data?.expenses) ? data.expenses : [],
    settlements: Array.isArray(data?.settlements) ? data.settlements : [],
    budgetExpenses: Array.isArray(data?.budgetExpenses) ? data.budgetExpenses : [],
    personalReceipts: Array.isArray(data?.personalReceipts) ? data.personalReceipts : [],
    users: Array.isArray(data?.users) ? data.users : [],
  };
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

function validPassword(password, user) {
  if (!user?.salt || !user?.passwordHash) return false;
  const hash = crypto.scryptSync(password, user.salt, 64);
  return crypto.timingSafeEqual(hash, Buffer.from(user.passwordHash, 'hex'));
}

function getUserLoginName(user) {
  return String(user.name || user.username || '').trim().toLowerCase();
}

function strongPassword(password) {
  return password.length >= 12 && password.length <= 128 && /[a-z]/.test(password) && /[A-Z]/.test(password) && /\d/.test(password);
}

function secretMatches(value, expected) {
  const actual = Buffer.from(String(value));
  const target = Buffer.from(expected);
  return actual.length === target.length && crypto.timingSafeEqual(actual, target);
}

function publicUser(user) {
  return { id: user.id, name: user.name || '', isDeveloper: Boolean(user.isDeveloper), zelle: user.zelle || '', venmo: user.venmo || '', bank: user.bank || '', budgetGraphCategories: Array.isArray(user.budgetGraphCategories) ? user.budgetGraphCategories : null };
}

function validName(name) {
  return /^[a-zA-Z][a-zA-Z '-]{0,30}$/.test(name);
}

function prepareHousehold(data) {
  if (developerAccountPassword && !strongPassword(developerAccountPassword)) throw new Error('DEVELOPER_ACCOUNT_PASSWORD must use 12+ characters with uppercase, lowercase, and a number.');
  if (configuredHouseholdInviteCode && configuredHouseholdInviteCode.length < 12) throw new Error('HOUSEHOLD_INVITE_CODE must be at least 12 characters.');
  let changed = false;
  const isUntouchedLegacyHousehold = data.people.length === legacyStarterPeople.length && legacyStarterPeople.every((person, index) => data.people[index] === person) && data.expenses.length === 0 && data.settlements.length === 0;
  if (isUntouchedLegacyHousehold) {
    data.people = [];
    changed = true;
  }
  const developerUser = data.users.find((user) => getUserLoginName(user) === developerAccountName.toLowerCase());
  if (!developerUser && developerAccountPassword) {
    const { salt, hash } = hashPassword(developerAccountPassword);
    data.users.push({ id: crypto.randomUUID(), name: developerAccountName, isDeveloper: true, salt, passwordHash: hash, createdAt: new Date().toISOString() });
    changed = true;
  } else if (developerUser && !developerUser.isDeveloper && developerAccountPassword) {
    developerUser.isDeveloper = true;
    changed = true;
  }
  if (developerUser && !developerAccountPassword) {
    if (developerUser.isDeveloper || developerUser.salt || developerUser.passwordHash || (developerUser.authSessions || []).length) {
      developerUser.isDeveloper = false;
      developerUser.salt = '';
      developerUser.passwordHash = '';
      developerUser.authSessions = [];
      changed = true;
    }
  }
  if (developerUser && developerAccountPassword &&
      (!verifiedDeveloperPassword || verifiedDeveloperPassword.salt !== developerUser.salt || verifiedDeveloperPassword.hash !== developerUser.passwordHash)) {
    if (!validPassword(developerAccountPassword, developerUser)) {
      const { salt, hash } = hashPassword(developerAccountPassword);
      developerUser.salt = salt;
      developerUser.passwordHash = hash;
      developerUser.authSessions = [];
      changed = true;
    }
    verifiedDeveloperPassword = { salt: developerUser.salt, hash: developerUser.passwordHash };
  }
  if ((developerUser || developerAccountPassword) && !data.people.some((person) => person.toLowerCase() === developerAccountName.toLowerCase())) {
    data.people.push(developerAccountName);
    changed = true;
  }
  return changed;
}

async function readPreparedData() {
  const data = await readData();
  if (prepareHousehold(data)) {
    await writeData(data);
    return readData();
  }
  return data;
}

function sessionTokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function createSession(user, response, remember) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const activeSessions = Array.isArray(user.authSessions)
    ? user.authSessions.filter((session) => Number.isFinite(session.expiresAt) && session.expiresAt > now)
    : [];
  user.authSessions = [...activeSessions.slice(-9), {
    tokenHash: sessionTokenHash(token),
    createdAt: new Date(now).toISOString(),
    expiresAt: now + (remember ? 30 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000),
  }];
  return token;
}

async function requireAuth(request, response, next) {
  try {
    const authorization = request.get('authorization') || '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice(7)
      : '';
    if (!token) return response.status(401).json({ error: 'Sign in required.' });
    const tokenHash = sessionTokenHash(token);
    const data = await readPreparedData();
    const now = Date.now();
    const user = data.users.find((candidate) => Array.isArray(candidate.authSessions) && candidate.authSessions.some((session) => session.tokenHash === tokenHash && Number.isFinite(session.expiresAt) && session.expiresAt > now));
    if (!user) return response.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    request.authenticatedData = data;
    request.userId = user.id;
    request.sessionTokenHash = tokenHash;
    next();
  } catch (error) {
    console.error('Session authorization error:', error);
    response.status(500).json({ error: 'Could not verify your session.' });
  }
}

async function requireDeveloper(request, response, next) {
  try {
    const data = await readPreparedData();
    const user = data.users.find((candidate) => candidate.id === request.userId);
    if (!user?.isDeveloper) return response.status(403).json({ error: 'Developer access required.' });
    request.developer = user;
    next();
  } catch (error) {
    console.error('Developer authorization error:', error);
    response.status(500).json({ error: 'Could not verify developer access.' });
  }
}

async function writeData(data) {
  if (firebaseDbUrl) {
    if (!data.__firebaseEtag) throw new Error('Missing ledger revision.');
    const response = await firebaseFetch('/state.json', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'if-match': data.__firebaseEtag },
      body: JSON.stringify(data),
    });
    await response.body?.cancel();
    if (response.status === 412) throw new Error('Data changed on another device. Refresh and try again.');
    if (!response.ok) throw new Error(`Firebase write failed: ${response.status}`);
    return;
  }

  await fs.writeFile(dataPath, JSON.stringify(data, null, 2));
}

app.post('/api/auth/signup', authRateLimit, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const password = String(req.body?.password || '');
    if (!validName(name)) return res.status(400).json({ error: 'Enter a valid first name.' });
    const data = await readPreparedData();
    const householdInviteCode = configuredHouseholdInviteCode || String(data.householdInviteCode || '');
    if (!householdInviteCode) return res.status(503).json({ error: 'Registration is closed until the household invite code is configured.' });
    if (!secretMatches(req.body?.inviteCode || '', householdInviteCode)) return res.status(403).json({ error: 'That household invite code is not correct.' });
    if (!strongPassword(password)) return res.status(400).json({ error: 'Use 12+ characters with uppercase, lowercase, and a number.' });
    if (data.users.length >= maxAccounts) return res.status(403).json({ error: 'This household already has the maximum of 6 accounts.' });
    if (data.users.some((user) => getUserLoginName(user) === name.toLowerCase())) return res.status(409).json({ error: 'An account already uses that first name.' });
    const { salt, hash } = hashPassword(password);
    const user = { id: crypto.randomUUID(), name, salt, passwordHash: hash, createdAt: new Date().toISOString() };
    data.users.push(user);
    if (!data.people.some((person) => person.toLowerCase() === name.toLowerCase())) data.people.push(name);
    const sessionToken = createSession(user, res, Boolean(req.body?.remember));
    await writeData(data);
    res.status(201).json({ user: publicUser(user), sessionToken });
  } catch (error) {
    console.error('POST /api/auth/signup error:', error);
    res.status(500).json({ error: 'Could not create account.' });
  }
});

async function updateAccount(data, user, update) {
  if (!firebaseDbUrl) {
    const result = update(user);
    await writeData(data);
    return result;
  }

  // Keep account writes independent of ledger size and unrelated edits.
  const path = `/state/users/${data.users.indexOf(user)}.json`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = await firebaseFetch(path, { headers: { 'X-Firebase-ETag': 'true' } });
    const etag = read.headers.get('etag');
    if (!read.ok || !etag) throw new Error(`Account read failed: ${read.status}`);
    const current = await read.json();
    if (!current || current.id !== user.id || current.salt !== user.salt ||
        current.passwordHash !== user.passwordHash || getUserLoginName(current) !== getUserLoginName(user)) {
      return null;
    }
    const result = update(current);
    const write = await firebaseFetch(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'if-match': etag },
      body: JSON.stringify(current),
    });
    await write.body?.cancel();
    if (write.status === 412) continue;
    if (!write.ok) throw new Error(`Account write failed: ${write.status}`);
    return result;
  }
  return null;
}

function saveSignIn(data, user, remember) {
  return updateAccount(data, user, (current) => ({
    user: publicUser(current),
    sessionToken: createSession(current, null, remember),
  }));
}

app.post('/api/auth/signin', authRateLimit, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const password = String(req.body?.password || '');
    const data = await readPreparedData();
    const user = data.users.find((candidate) => getUserLoginName(candidate) === name.toLowerCase());
    if (!user || !validPassword(password, user)) return res.status(401).json({ error: 'Incorrect first name or password.' });
    const session = await saveSignIn(data, user, Boolean(req.body?.remember));
    if (!session) return res.status(409).json({ error: 'Account changed. Please sign in again.' });
    res.json(session);
  } catch (error) {
    console.error('POST /api/auth/signin error:', error);
    res.status(500).json({ error: 'Could not sign in.' });
  }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  const data = req.authenticatedData;
  const user = data.users.find((candidate) => candidate.id === req.userId);
  if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    res.json({ user: publicUser(user) });
});

app.put('/api/auth/payment-info', requireAuth, async (req, res) => {
  try {
    const type = String(req.body?.type || '');
    const value = String(req.body?.value || '').trim();
    if (!['zelle', 'venmo', 'bank'].includes(type)) return res.status(400).json({ error: 'Invalid payment method.' });
    if (!value || value.length > 100) return res.status(400).json({ error: 'Enter valid payment information.' });
    const data = await readPreparedData();
    const user = data.users.find((candidate) => candidate.id === req.userId);
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    if (type === 'bank' && !['huntington', 'keybank', 'usbank'].includes(value)) return res.status(400).json({ error: 'Unsupported banking app.' });
    user[type] = type === 'venmo' ? value.replace(/^@/, '') : value;
    await writeData(data);
    res.json({ zelle: user.zelle || '', venmo: user.venmo || '', bank: user.bank || '' });
  } catch (error) {
    console.error('PUT /api/auth/payment-info error:', error);
    res.status(500).json({ error: 'Could not save payment information.' });
  }
});

app.get('/api/payment-info/:name', requireAuth, async (req, res) => {
  try {
    const data = await readPreparedData();
    const name = decodeURIComponent(req.params.name).toLowerCase();
    const user = data.users.find((candidate) => String(candidate.name || '').toLowerCase() === name);
    if (!user) return res.status(404).json({ error: 'Recipient account not found.' });
    res.json({ name: user.name, zelle: user.zelle || '', venmo: user.venmo || '', bank: user.bank || '' });
  } catch (error) {
    res.status(500).json({ error: 'Could not load payment information.' });
  }
});

app.put('/api/auth/account', requireAuth, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!validName(name)) return res.status(400).json({ error: 'Enter a valid first name.' });
    const data = await readPreparedData();
    const user = data.users.find((candidate) => candidate.id === req.userId);
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    if (user.isDeveloper) return res.status(403).json({ error: 'The developer account name cannot be changed here.' });
    if (data.users.some((candidate) => candidate.id !== user.id && getUserLoginName(candidate) === name.toLowerCase())) return res.status(409).json({ error: 'An account already uses that first name.' });
    const oldName = user.name;
    user.name = name;
    if (oldName !== name) {
      data.people = data.people.map((person) => person === oldName ? name : person);
      data.expenses.forEach((expense) => {
        if (expense.paidBy === oldName) expense.paidBy = name;
        if (Array.isArray(expense.splitAmong)) expense.splitAmong = expense.splitAmong.map((person) => person === oldName ? name : person);
      });
      data.settlements.forEach((settlement) => {
        if (settlement.from === oldName) settlement.from = name;
        if (settlement.to === oldName) settlement.to = name;
      });
    }
    await writeData(data);
    res.json({ user: publicUser(user) });
  } catch (error) {
    console.error('PUT /api/auth/account error:', error);
    res.status(500).json({ error: 'Could not update account.' });
  }
});

app.get('/api/developer/accounts', requireAuth, requireDeveloper, async (req, res) => {
  const data = await readPreparedData();
  res.json({ accounts: data.users.map((user) => ({ id: user.id, name: user.name, isDeveloper: Boolean(user.isDeveloper), createdAt: user.createdAt })) });
});

app.get('/api/developer/invite-code', requireAuth, requireDeveloper, async (req, res) => {
  const data = await readPreparedData();
  res.json({ inviteCode: configuredHouseholdInviteCode || String(data.householdInviteCode || ''), managedByEnvironment: Boolean(configuredHouseholdInviteCode) });
});

app.put('/api/developer/invite-code', requireAuth, requireDeveloper, async (req, res) => {
  try {
    if (configuredHouseholdInviteCode) return res.status(409).json({ error: 'The invite code is managed by the HOUSEHOLD_INVITE_CODE environment variable. Remove it there before changing the code in the app.' });
    const inviteCode = String(req.body?.inviteCode || '').trim();
    if (inviteCode.length < 12 || inviteCode.length > 128) return res.status(400).json({ error: 'Use an invite code between 12 and 128 characters.' });
    const data = await readPreparedData();
    data.householdInviteCode = inviteCode;
    await writeData(data);
    res.json({ inviteCode, managedByEnvironment: false });
  } catch (error) {
    console.error('PUT /api/developer/invite-code error:', error);
    res.status(500).json({ error: 'Could not save the household invite code.' });
  }
});

app.put('/api/developer/accounts/:id', requireAuth, requireDeveloper, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const password = String(req.body?.password || '');
    if (!validName(name)) return res.status(400).json({ error: 'Enter a valid first name.' });
    if (password && !strongPassword(password)) return res.status(400).json({ error: 'Use 12+ characters with uppercase, lowercase, and a number.' });
    const data = await readPreparedData();
    const user = data.users.find((candidate) => candidate.id === req.params.id);
    if (!user) return res.status(404).json({ error: 'Account not found.' });
    if (user.isDeveloper) return res.status(403).json({ error: 'The developer account cannot be changed here.' });
    if (data.users.some((candidate) => candidate.id !== user.id && getUserLoginName(candidate) === name.toLowerCase())) return res.status(409).json({ error: 'An account already uses that first name.' });
    const oldName = user.name;
    user.name = name;
    if (password) {
      const { salt, hash } = hashPassword(password);
      user.salt = salt;
      user.passwordHash = hash;
    }
    if (oldName !== name) {
      data.people = data.people.map((person) => person === oldName ? name : person);
      data.expenses.forEach((expense) => {
        if (expense.paidBy === oldName) expense.paidBy = name;
        if (Array.isArray(expense.splitAmong)) expense.splitAmong = expense.splitAmong.map((person) => person === oldName ? name : person);
      });
      data.settlements.forEach((settlement) => {
        if (settlement.from === oldName) settlement.from = name;
        if (settlement.to === oldName) settlement.to = name;
      });
    }
    await writeData(data);
    res.json({ account: { id: user.id, name: user.name, isDeveloper: false } });
  } catch (error) {
    console.error('PUT /api/developer/accounts error:', error);
    res.status(500).json({ error: 'Could not update account.' });
  }
});

app.delete('/api/developer/accounts/:id', requireAuth, requireDeveloper, async (req, res) => {
  try {
    const data = await readPreparedData();
    const user = data.users.find((candidate) => candidate.id === req.params.id);
    if (!user) return res.status(404).json({ error: 'Account not found.' });
    if (user.isDeveloper) return res.status(403).json({ error: 'The developer account cannot be deleted.' });
    data.users = data.users.filter((candidate) => candidate.id !== user.id);
    data.budgetExpenses = data.budgetExpenses.filter((expense) => expense.ownerId !== user.id);
    data.people = data.people.filter((person) => person !== user.name);
    await writeData(data);
    res.status(204).end();
  } catch (error) {
    console.error('DELETE /api/developer/accounts error:', error);
    res.status(500).json({ error: 'Could not delete account.' });
  }
});

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  try {
    const data = await readPreparedData();
    const user = data.users.find((candidate) => candidate.id === req.userId);
    if (user) {
      user.authSessions = (user.authSessions || []).filter((session) => session.tokenHash !== req.sessionTokenHash);
      await writeData(data);
    }
    res.clearCookie('payme_session', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' });
    res.status(204).end();
  } catch (error) {
    console.error('POST /api/auth/logout error:', error);
    res.status(500).json({ error: 'Could not sign out.' });
  }
});

app.put('/api/auth/password', requireAuth, authRateLimit, async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    const data = await readPreparedData();
    const user = data.users.find((candidate) => candidate.id === req.userId);
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    if (user.isDeveloper) return res.status(403).json({ error: 'Update the developer password through Render environment variables.' });
    if (!validPassword(currentPassword, user)) return res.status(401).json({ error: 'Your current password is not correct.' });
    if (!strongPassword(newPassword)) return res.status(400).json({ error: 'Use 12+ characters with uppercase, lowercase, and a number.' });
    const { salt, hash } = hashPassword(newPassword);
    user.salt = salt;
    user.passwordHash = hash;
    user.authSessions = [];
    const sessionToken = createSession(user, res, false);
    await writeData(data);
    res.json({ sessionToken });
  } catch (error) {
    console.error('PUT /api/auth/password error:', error);
    res.status(500).json({ error: 'Could not update password.' });
  }
});

function receiptMetadata({ image, imageKey, ...metadata }) {
  return metadata;
}

function receiptImageKey(receipt, image) {
  const digest = crypto.createHash('sha256').update(image).digest('hex');
  return `${receipt.id}-${digest}`;
}

async function storeReceiptImage(receipt, image) {
  if (!firebaseDbUrl) return { ...receipt, image };
  const imageKey = receiptImageKey(receipt, image);
  const response = await firebaseFetch(`/receiptImages/${imageKey}.json?print=silent`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(image),
  });
  if (!response.ok) throw new Error(`Receipt image write failed: ${response.status}`);
  return { ...receipt, imageKey };
}

async function readReceiptImage(receipt) {
  if (receipt.image) return receipt.image;
  if (!receipt.imageKey || !firebaseDbUrl) return null;
  const response = await firebaseFetch(`/receiptImages/${encodeURIComponent(receipt.imageKey)}.json`);
  if (!response.ok) throw new Error(`Receipt image read failed: ${response.status}`);
  const image = await response.json();
  if (typeof image !== 'string') throw new Error('Stored receipt image is missing.');
  return image;
}

async function receiptsWithImages(receipts) {
  const result = [];
  for (let offset = 0; offset < receipts.length; offset += 4) {
    const batch = await Promise.all(receipts.slice(offset, offset + 4).map(async (receipt) => {
      const image = await readReceiptImage(receipt);
      return image ? { ...receiptMetadata(receipt), image } : receiptMetadata(receipt);
    }));
    result.push(...batch);
  }
  return result;
}

async function removeReceiptImages(receipts) {
  await Promise.all(receipts.filter((receipt) => receipt.imageKey).map(async ({ imageKey }) => {
    try {
      const response = await firebaseFetch(`/receiptImages/${encodeURIComponent(imageKey)}.json`, { method: 'DELETE' });
      if (!response.ok) throw new Error(`Receipt image deletion failed: ${response.status}`);
    } catch (error) {
      console.error('Could not remove detached receipt image:', error);
    }
  }));
}

app.get('/api/state', requireAuth, async (req, res) => {
  try {
    const data = req.authenticatedData;
    const receipts = data.personalReceipts.filter((receipt) => receipt.ownerId === req.userId);
    res.json({
      people: data.people,
      expenses: data.expenses,
      settlements: data.settlements,
      budgetExpenses: data.budgetExpenses.filter((expense) => expense.ownerId === req.userId),
      personalReceipts: req.query.receiptImages === 'false' ? receipts.map(receiptMetadata) : await receiptsWithImages(receipts),
      ...(req.query.includeUser === 'true' && { user: publicUser(data.users.find((user) => user.id === req.userId)) }),
    });
  } catch (error) {
    console.error('GET /api/state error:', error);
    res.status(500).json({ error: 'Could not read state.' });
  }
});

app.post('/api/backups/run', async (req, res) => {
  if (!backupCronSecret || req.get('x-backup-secret') !== backupCronSecret) return res.status(401).json({ error: 'Unauthorized backup job.' });
  if (!firebaseDbUrl) return res.status(503).json({ error: 'Firebase storage is required for backups.' });
  try {
    const data = await readData();
    const backup = { ...data, personalReceipts: await receiptsWithImages(data.personalReceipts) };
    const backupId = new Date().toISOString().replace(/[:.]/g, '-');
    const response = await firebaseFetch(`/backups/${backupId}.json?print=silent`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(backup),
    });
    if (!response.ok) throw new Error(`Firebase backup failed: ${response.status}`);
    const backupsResponse = await firebaseFetch('/backups.json?shallow=true');
    const backups = backupsResponse.ok ? await backupsResponse.json() : {};
    const expiredBackupIds = Object.keys(backups || {}).sort().slice(0, -30);
    await Promise.all(expiredBackupIds.map((id) => firebaseFetch(`/backups/${id}.json`, { method: 'DELETE' })));
    res.status(201).json({ ok: true, backupId });
  } catch (error) {
    console.error('POST /api/backups/run error:', error);
    res.status(500).json({ error: 'Could not create backup.' });
  }
});

app.put('/api/auth/budget-settings', requireAuth, async (req, res) => {
  try {
    const categories = Array.isArray(req.body?.categories) ? req.body.categories : [];
    const allowed = ['groceries', 'eat-out', 'rent', 'fun', 'other', 'fast-food', 'fuel', 'gas', 'electric', 'internet'];
    const selected = [...new Set(categories.filter((category) => allowed.includes(category)))];
    if (!selected.length) return res.status(400).json({ error: 'Choose at least one graph category.' });

    const data = req.authenticatedData;
    const user = data.users.find((candidate) => candidate.id === req.userId);
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    const saved = await updateAccount(data, user, (current) => {
      current.budgetGraphCategories = selected;
      return { budgetGraphCategories: selected };
    });
    if (!saved) return res.status(409).json({ error: 'Account changed. Refresh and try again.' });
    return res.json(saved);
  } catch (error) {
    console.error('PUT /api/auth/budget-settings error:', error);
    const conflict = error.message === 'Data changed on another device. Refresh and try again.';
    res.status(conflict ? 409 : 500).json({ error: conflict ? error.message : 'Could not save graph settings.' });
  }
});

let receiptScanInProgress = false;
app.post('/api/personal-receipts/scan', requireAuth, async (req, res) => {
  const image = receiptScanImage(req.body?.image);
  if (!image) return res.status(400).json({ error: 'Could not read this photo. Try taking it again or enter the details manually.' });
  if (receiptScanInProgress) return res.status(429).json({ error: 'Another receipt is being scanned. Enter the details manually or try again shortly.' });
  receiptScanInProgress = true;
  try {
    res.json(await scanReceipt(image));
  } catch {
    res.status(422).json({ error: 'Could not scan the receipt. You can still enter the details and save the photo.' });
  } finally {
    receiptScanInProgress = false;
  }
});

app.get('/api/personal-receipts/:id/image', requireAuth, async (req, res) => {
  const receipt = req.authenticatedData.personalReceipts.find((item) => item.id === req.params.id && item.ownerId === req.userId);
  if (!receipt) return res.status(404).json({ error: 'Receipt photo not found.' });
  try {
    const image = await readReceiptImage(receipt);
    if (!image) return res.status(404).json({ error: 'Receipt photo not found.' });
    res.json({ image });
  } catch (error) {
    console.error('Could not read receipt photo:', error);
    res.status(500).json({ error: 'Could not load receipt photo.' });
  }
});

app.post('/api/personal-receipts', requireAuth, async (req, res) => {
  try {
    const data = await readData();
    const user = data.users.find((candidate) => candidate.id === req.userId);
    const store = String(req.body?.store || '').trim();
    const image = String(req.body?.image || '');
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    if (!store || store.length > 60) return res.status(400).json({ error: 'Enter a store name up to 60 characters.' });
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > 2_500_000) return res.status(400).json({ error: 'Upload a readable JPEG, PNG, or WebP receipt under 1.8 MB.' });
    const receipt = await storeReceiptImage({ id: crypto.randomUUID(), ownerId: user.id, store, createdAt: new Date().toISOString() }, image);
    data.personalReceipts.unshift(receipt);
    await writeData(data);
    res.status(201).json({ ...receiptMetadata(receipt), image });
  } catch (error) {
    console.error('POST /api/personal-receipts error:', error);
    res.status(500).json({ error: 'Could not save receipt photo.' });
  }
});

app.delete('/api/personal-receipts/:id', requireAuth, async (req, res) => {
  try {
    const data = await readData();
    const receipt = data.personalReceipts.find((candidate) => candidate.id === req.params.id && candidate.ownerId === req.userId);
    if (!receipt) return res.status(404).json({ error: 'Receipt photo not found.' });
    const removedReceipts = new Set(data.personalReceipts.filter((candidate) => candidate === receipt || (receipt.expenseId && candidate.expenseId === receipt.expenseId && candidate.ownerId === req.userId)));
    data.personalReceipts = data.personalReceipts.filter((candidate) => !removedReceipts.has(candidate));
    if (receipt.expenseId) data.budgetExpenses = data.budgetExpenses.filter((expense) => !(expense.id === receipt.expenseId && expense.ownerId === req.userId));
    await writeData(data);
    await removeReceiptImages([...removedReceipts]);
    res.status(204).end();
  } catch (error) {
    console.error('DELETE /api/personal-receipts error:', error);
    res.status(500).json({ error: 'Could not delete receipt photo.' });
  }
});

app.post('/api/budget-expenses', requireAuth, async (req, res) => {
  try {
    const data = req.authenticatedData;
    const user = data.users.find((candidate) => candidate.id === req.userId);
    const category = String(req.body?.category || '');
    const desc = String(req.body?.desc || '').trim();
    const amount = Number(req.body?.amount);
    const date = String(req.body?.date || '');
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    if (!req.body?.id || !['groceries', 'eat-out', 'rent', 'fun', 'other', 'fast-food', 'fuel'].includes(category)) return res.status(400).json({ error: 'Choose a valid budget category.' });
    if (!desc || desc.length > 60) return res.status(400).json({ error: 'Enter a description up to 60 characters.' });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Enter a valid expense amount.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Choose a valid expense date.' });
    const image = req.body?.receiptImage;
    if (image !== undefined && (typeof image !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > 2_500_000)) return res.status(400).json({ error: 'The receipt photo is too large or unsupported. Please choose a smaller JPEG or PNG.' });
    const existing = data.budgetExpenses.find((item) => item.id === String(req.body.id));
    if (existing) {
      if (existing.ownerId !== user.id || existing.category !== category || existing.desc !== desc || existing.amount !== Math.round(amount * 100) / 100 || existing.date !== date) return res.status(409).json({ error: 'This expense ID is already in use. Refresh before submitting a different expense.' });
      const receipt = data.personalReceipts.find((item) => item.expenseId === existing.id && item.ownerId === user.id);
      if (image !== undefined && (!receipt || (receipt.image !== image && receipt.imageKey !== receiptImageKey(receipt, image)))) return res.status(409).json({ error: 'This expense was already saved with different receipt details. Refresh to review it.' });
      const [savedReceipt] = receipt ? await receiptsWithImages([receipt]) : [];
      return res.json({ ...existing, receipt: savedReceipt || null });
    }
    const expense = { id: String(req.body.id), ownerId: user.id, category, desc, amount: Math.round(amount * 100) / 100, date, createdAt: new Date().toISOString() };
    data.budgetExpenses.unshift(expense);
    const receipt = image === undefined ? null : await storeReceiptImage({
      id: crypto.randomUUID(), ownerId: user.id, expenseId: expense.id, store: desc, createdAt: expense.createdAt,
    }, image);
    if (receipt) data.personalReceipts.unshift(receipt);
    await writeData(data);
    res.status(201).json({ ...expense, receipt: receipt ? { ...receiptMetadata(receipt), image } : null });
  } catch (error) {
    console.error('POST /api/budget-expenses error:', error);
    const conflict = error.message === 'Data changed on another device. Refresh and try again.';
    res.status(conflict ? 409 : 500).json({ error: conflict ? error.message : 'Could not save the expense and receipt. Your form is unchanged; please try again.' });
  }
});

app.delete('/api/budget-expenses/:id', requireAuth, async (req, res) => {
  try {
    const data = await readData();
    const expense = data.budgetExpenses.find((candidate) => candidate.id === req.params.id && candidate.ownerId === req.userId);
    if (!expense) return res.status(404).json({ error: 'Personal expense not found.' });
    data.budgetExpenses = data.budgetExpenses.filter((candidate) => candidate !== expense);
    const removedReceipts = new Set(data.personalReceipts.filter((receipt) => receipt.expenseId === expense.id && receipt.ownerId === req.userId));
    data.personalReceipts = data.personalReceipts.filter((receipt) => !removedReceipts.has(receipt));
    await writeData(data);
    await removeReceiptImages([...removedReceipts]);
    res.status(204).end();
  } catch (error) {
    console.error('DELETE /api/budget-expenses error:', error);
    res.status(500).json({ error: 'Could not delete personal expense.' });
  }
});

app.post('/api/expenses', requireAuth, async (req, res) => {
  try {
    const data = req.authenticatedData;
    const user = data.users.find((candidate) => candidate.id === req.userId);
    const expense = { ...req.body, id: String(req.body?.id || '') };
    if (!expense || !/^[a-z0-9]{6,64}$/i.test(String(expense.id || ''))) {
      return res.status(400).json({ error: 'Invalid expense.' });
    }
    expense.desc = String(expense.desc || '').trim();
    if (!['gas', 'electric', 'internet', 'other'].includes(expense.category) || !Number.isFinite(Number(expense.amount)) || Number(expense.amount) <= 0 || Number(expense.amount) > 100000 || !Array.isArray(expense.splitAmong) || !expense.splitAmong.length || !/^\d{4}-\d{2}-\d{2}$/.test(String(expense.date || ''))) {
      return res.status(400).json({ error: 'Enter a complete valid expense.' });
    }
    if (expense.category === 'other' && (!expense.desc || expense.desc.length >= 24)) {
      return res.status(400).json({ error: 'Enter an expense description shorter than 24 characters.' });
    }
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    if (!user.isDeveloper) expense.paidBy = user.name;
    if (!data.people.includes(expense.paidBy) || expense.splitAmong.some((name) => !data.people.includes(name))) return res.status(400).json({ error: 'Choose valid household members.' });
    expense.amount = Math.round(Number(expense.amount) * 100) / 100;
    expense.createdBy = user.id;
    expense.createdAt = new Date().toISOString();
    delete expense.reminders;
    const result = await updateLedgerList(data, 'expenses', (expenses) => {
      const existing = expenses.find((item) => item?.id === expense.id);
      if (existing) {
        const same = ['createdBy', 'paidBy', 'category', 'amount', 'desc', 'date', 'month']
          .every((key) => existing[key] === expense[key])
          && JSON.stringify(existing.splitAmong) === JSON.stringify(expense.splitAmong);
        if (same) return { status: 200, bill: existing };
        return { status: 409, error: 'This bill ID is already in use. Check expense history.' };
      }
      expenses.unshift(expense);
      return { write: true, status: 201, bill: expense };
    });
    return res.status(result.status).json(result.error ? { error: result.error } : result.bill);
  } catch (error) {
    console.error('POST /api/expenses error:', error);
    res.status(500).json({ error: 'Could not confirm the shared bill. Check expense history before retrying.' });
  }
});

async function updateLedgerList(data, collection, change) {
  // Retry only the affected list. Recheck ownership and duplicate IDs on each attempt.
  const path = `/state/${collection}.json`;
  for (let attempt = 0; attempt < 3; attempt++) {
    let entries = data[collection];
    let etag;
    if (firebaseDbUrl) {
      const read = await firebaseFetch(path, { headers: { 'X-Firebase-ETag': 'true' } });
      etag = read.headers.get('etag');
      if (!read.ok || !etag) throw new Error(`Ledger list read failed: ${read.status}`);
      entries = (await read.json()) ?? [];
      if (!Array.isArray(entries)) throw new Error('Unexpected ledger list format');
    }
    const result = change(entries);
    if (!result.write) return result;
    if (firebaseDbUrl) {
      const write = await firebaseFetch(path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'if-match': etag },
        body: JSON.stringify(entries),
      });
      await write.body?.cancel();
      if (write.status === 412) continue;
      if (!write.ok) throw new Error(`Ledger list write failed: ${write.status}`);
    } else {
      try {
        await writeData(data);
      } catch (error) {
        if (error.message !== 'Data changed on another device. Refresh and try again.') throw error;
        data = await readData();
        continue;
      }
    }
    return result;
  }
  return { status: 409, error: 'The ledger changed. Please try again.' };
}

app.post('/api/settlements', requireAuth, async (req, res) => {
  try {
    const payment = { ...req.body, id: String(req.body?.id || '') };
    if (!payment || !/^[a-z0-9]{6,64}$/i.test(String(payment.id || ''))) {
      return res.status(400).json({ error: 'Invalid payment.' });
    }
    payment.desc = String(payment.desc || '').trim();
    if (!payment.desc || payment.desc.length >= 24 || !Number.isFinite(Number(payment.amount)) || Number(payment.amount) <= 0 || Number(payment.amount) > 100000 || !/^\d{4}-\d{2}-\d{2}$/.test(String(payment.date || ''))) {
      return res.status(400).json({ error: 'Enter a payment description shorter than 24 characters.' });
    }
    payment.amount = Math.round(Number(payment.amount) * 100) / 100;
    if (payment.amount <= 0) return res.status(400).json({ error: 'Enter a payment amount of at least one cent.' });
    payment.createdBy = req.userId;
    payment.createdAt = new Date().toISOString();

    const data = req.authenticatedData;
    const user = data.users.find((candidate) => candidate.id === req.userId);
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    if (!user.isDeveloper) payment.from = user.name;
    const result = await updateLedgerList(data, 'settlements', (payments) => {
      const existing = payments.find((candidate) => candidate && String(candidate.id) === payment.id);
      if (existing) {
        const samePayment = existing.createdBy === payment.createdBy
          && ['from', 'to', 'amount', 'desc', 'date'].every((key) => existing[key] === payment[key]);
        if (samePayment) return { status: 200, payment: existing };
        return { status: 409, error: 'This payment ID is already in use.' };
      }
      if (!data.people.includes(payment.from) || !data.people.includes(payment.to) || payment.from === payment.to) {
        return { status: 400, error: 'Choose valid payment members.' };
      }
      payments.unshift(payment);
      return { write: true, status: 201, payment };
    });
    return res.status(result.status).json(result.error ? { error: result.error } : result.payment);
  } catch (error) {
    console.error('POST /api/settlements error:', error);
    res.status(500).json({ error: 'Could not confirm the payment. Check the payment log before retrying.' });
  }
});

app.post('/api/people', requireAuth, requireDeveloper, async (req, res) => {
  try {
    const data = await readData();
    const { name } = req.body;
    if (!validName(String(name || '').trim())) return res.status(400).json({ error: 'Invalid name.' });
    if (!data.people.includes(name)) {
      data.people.push(name);
      await writeData(data);
    }
    res.status(201).json({ name });
  } catch (error) {
    res.status(500).json({ error: 'Could not save person.' });
  }
});

app.delete('/api/expenses/:id', requireAuth, async (req, res) => {
  try {
    const data = req.authenticatedData;
    const user = data.users.find((candidate) => candidate.id === req.userId);
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    const result = await updateLedgerList(data, 'expenses', (expenses) => {
      const index = expenses.findIndex((bill) => bill && String(bill.id) === req.params.id);
      if (index < 0) return { status: 204 };
      if (!user.isDeveloper && expenses[index].createdBy !== user.id) {
        return { status: 403, error: 'You can only delete expenses you created.' };
      }
      expenses.splice(index, 1);
      return { write: true, status: 204 };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.status(204).end();
  } catch (error) {
    console.error('DELETE /api/expenses error:', error);
    res.status(500).json({ error: 'Could not confirm deletion. Refresh expense history and try again.' });
  }
});

app.delete('/api/settlements/:id', requireAuth, async (req, res) => {
  try {
    const data = req.authenticatedData;
    const user = data.users.find((candidate) => candidate.id === req.userId);
    if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
    const result = await updateLedgerList(data, 'settlements', (payments) => {
      const index = payments.findIndex((payment) => payment && String(payment.id) === req.params.id);
      if (index < 0) return { status: 204 };
      if (!user.isDeveloper && payments[index].createdBy !== user.id) {
        return { status: 403, error: 'You can only delete payments you created.' };
      }
      payments.splice(index, 1);
      return { write: true, status: 204 };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.status(204).end();
  } catch (error) {
    console.error('DELETE /api/settlements error:', error);
    res.status(500).json({ error: 'Could not confirm deletion. Refresh payment history and try again.' });
  }
});

app.delete('/api/people/:name', requireAuth, requireDeveloper, async (req, res) => {
  try {
    const data = await readData();
    const name = decodeURIComponent(req.params.name);
    data.people = data.people.filter((person) => person !== name);
    await writeData(data);
    res.status(204).end();
  } catch (error) {
    res.status(500).json({ error: 'Could not delete person.' });
  }
});

app.listen(port, () => {
  console.log(`PayMe backend running at http://localhost:${port}`);
});
