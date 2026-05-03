// ═══════════════════════════════════════════════════════════════
//  NairaSwift — Full-Stack Server
//  Serves the frontend HTML + complete REST API
//  Deploy this single file + package.json anywhere
// ═══════════════════════════════════════════════════════════════

require('dotenv').config();

const express = require('express');
const cors    = require('cors');
const helmet  = require('helmet');
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const path    = require('path');
const https   = require('https');

const app  = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'nairaswift_secret_change_in_production';

// ── Middleware ─────────────────────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: true }));

// ── Rate limiting (simple, no extra package) ───────────────────────────────
const rateLimitMap = new Map();
function rateLimit(windowMs, max) {
  return (req, res, next) => {
    const key = req.ip + req.path;
    const now = Date.now();
    const record = rateLimitMap.get(key) || { count: 0, start: now };
    if (now - record.start > windowMs) { record.count = 0; record.start = now; }
    record.count++;
    rateLimitMap.set(key, record);
    if (record.count > max) {
      return res.status(429).json({ success: false, message: 'Too many requests. Please wait and try again.' });
    }
    next();
  };
}

// ══════════════════════════════════════════════════════════════════
//  IN-MEMORY DATABASE
//  (swap with real DB like PostgreSQL/MySQL for production)
// ══════════════════════════════════════════════════════════════════
const DB = { users: [], wallets: [], transactions: [], savings: [], loans: [] };

const newId = () => uuidv4();
const newRef = (prefix) => `NSW-${prefix}-${Date.now()}-${Math.random().toString(36).substr(2,6).toUpperCase()}`;
const toNaira = (kobo) => +(kobo / 100).toFixed(2);
const toKobo  = (naira) => Math.round(naira * 100);

// Users
const Users = {
  create(d) {
    const u = { id: newId(), full_name: d.full_name, email: d.email.toLowerCase(),
      phone: d.phone, password_hash: d.password_hash, bvn: null,
      is_verified: false, created_at: new Date().toISOString() };
    DB.users.push(u);
    Wallets.create(u.id);
    return u;
  },
  byEmail: (e) => DB.users.find(u => u.email === e.toLowerCase()) || null,
  byPhone: (p) => DB.users.find(u => u.phone === p) || null,
  byId:    (i) => DB.users.find(u => u.id === i) || null,
  update:  (id, d) => { const u = DB.users.find(u => u.id === id); if (u) Object.assign(u, d); return u; },
  safe:    (u) => { const { password_hash, ...s } = u; return s; },
};

// Wallets
const Wallets = {
  create(userId) {
    const w = { id: newId(), user_id: userId, balance: 0, currency: 'NGN', created_at: new Date().toISOString() };
    DB.wallets.push(w); return w;
  },
  byUser:  (uid) => DB.wallets.find(w => w.user_id === uid) || null,
  credit:  (uid, kobo) => { const w = Wallets.byUser(uid); if (w) w.balance += kobo; return w; },
  debit:   (uid, kobo) => {
    const w = Wallets.byUser(uid);
    if (!w) return { error: 'Wallet not found' };
    if (w.balance < kobo) return { error: 'Insufficient balance' };
    w.balance -= kobo; return w;
  },
};

// Transactions
const Txs = {
  create(d) {
    const t = { id: newId(), reference: d.reference || newRef('TX'),
      user_id: d.user_id, type: d.type, status: d.status || 'success',
      amount: d.amount, cashback: d.cashback || 0, description: d.description,
      metadata: d.metadata || {}, created_at: new Date().toISOString() };
    DB.transactions.push(t); return t;
  },
  byUser: (uid, limit = 20) => DB.transactions
    .filter(t => t.user_id === uid)
    .sort((a,b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, limit),
};

// Savings
const PLAN_CFG = {
  flexi:    { name: 'FlexiSave',         rate: 10,   lock: 0,  min: 1000  },
  lock_3m:  { name: 'LockSave 3 Months', rate: 13,   lock: 3,  min: 5000  },
  lock_6m:  { name: 'LockSave 6 Months', rate: 14.5, lock: 6,  min: 5000  },
  lock_12m: { name: 'LockSave 12M',      rate: 16,   lock: 12, min: 5000  },
  target:   { name: 'Target Savings',    rate: 13,   lock: 0,  min: 1000  },
  ajo:      { name: 'Ajo Group',         rate: 10,   lock: 0,  min: 500   },
};
const Savings = {
  create(d) {
    const p = { id: newId(), user_id: d.user_id, plan_type: d.plan_type,
      plan_name: d.plan_name, balance: 0, interest_rate: d.interest_rate,
      target_amount: d.target_amount || null, maturity_date: d.maturity_date || null,
      status: 'active', created_at: new Date().toISOString() };
    DB.savings.push(p); return p;
  },
  byUser: (uid) => DB.savings.filter(p => p.user_id === uid),
  byId:   (id)  => DB.savings.find(p => p.id === id) || null,
};

// Loans
const LOAN_CFG = {
  nano:     { name: 'Nano Loan',     min: 5000,   max: 50000,  maxM: 1,  rate: 0.05  },
  business: { name: 'Business Loan', min: 100000,  max: 5000000,maxM: 24, rate: 0.025 },
  student:  { name: 'Student Loan',  min: 10000,  max: 500000, maxM: 12, rate: 0.015 },
  rent:     { name: 'Rent Loan',     min: 50000,  max: 2000000,maxM: 12, rate: 0.02  },
};
const Loans = {
  create(d) {
    const cfg = LOAN_CFG[d.loan_type];
    const interest = d.amount * cfg.rate * d.duration_months;
    const l = { id: newId(), user_id: d.user_id, loan_type: d.loan_type,
      loan_name: cfg.name, amount: d.amount, duration_months: d.duration_months,
      monthly_rate: cfg.rate, total_interest: interest,
      total_repayment: d.amount + interest,
      monthly_payment: (d.amount + interest) / d.duration_months,
      purpose: d.purpose, employment_status: d.employment_status,
      monthly_income: d.monthly_income, bvn: d.bvn,
      status: 'pending', paid_so_far: 0,
      disbursed_at: null, due_date: null,
      created_at: new Date().toISOString() };
    DB.loans.push(l); return l;
  },
  byUser: (uid) => DB.loans.filter(l => l.user_id === uid),
  byId:   (id)  => DB.loans.find(l => l.id === id) || null,
  update: (id, d) => { const l = DB.loans.find(l => l.id === id); if (l) Object.assign(l, d); return l; },
};

// ══════════════════════════════════════════════════════════════════
//  HELPERS
// ══════════════════════════════════════════════════════════════════
function signToken(userId) {
  return jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '7d' });
}

function authMiddleware(req, res, next) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'No token. Please login first.' });
  }
  try {
    const decoded = jwt.verify(h.split(' ')[1], JWT_SECRET);
    const user = Users.byId(decoded.id);
    if (!user) return res.status(401).json({ success: false, message: 'User not found.' });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ success: false, message: 'Invalid or expired token. Please login again.' });
  }
}

function validate(fields) {
  return (req, res, next) => {
    const errors = [];
    for (const [field, rules] of Object.entries(fields)) {
      const val = req.body[field];
      if (rules.required && (val === undefined || val === null || val === '')) {
        errors.push({ field, message: rules.message || `${field} is required` });
        continue;
      }
      if (val !== undefined && rules.minLen && String(val).length < rules.minLen)
        errors.push({ field, message: rules.message || `${field} too short` });
      if (val !== undefined && rules.exactLen && String(val).length !== rules.exactLen)
        errors.push({ field, message: rules.message || `${field} must be ${rules.exactLen} characters` });
      if (val !== undefined && rules.min && parseFloat(val) < rules.min)
        errors.push({ field, message: rules.message || `${field} must be at least ${rules.min}` });
      if (val !== undefined && rules.max && parseFloat(val) > rules.max)
        errors.push({ field, message: rules.message || `${field} must be at most ${rules.max}` });
      if (val !== undefined && rules.isEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val))
        errors.push({ field, message: 'Valid email address required' });
      if (val !== undefined && rules.isPhone && !/^0[789][01]\d{8}$/.test(val))
        errors.push({ field, message: 'Valid Nigerian phone number required (e.g. 08012345678)' });
      if (val !== undefined && rules.isIn && !rules.isIn.includes(val))
        errors.push({ field, message: `${field} must be one of: ${rules.isIn.join(', ')}` });
    }
    if (errors.length > 0)
      return res.status(422).json({ success: false, message: 'Validation failed', errors });
    next();
  };
}

// VTPass mock (replace with real calls when you have API keys)
async function vtpassAirtime({ network, phone, amount }) {
  if (process.env.VTPASS_API_KEY && process.env.VTPASS_API_KEY !== 'your_vtpass_api_key') {
    // Real VTPass call — add your implementation here
  }
  // Sandbox simulation
  await new Promise(r => setTimeout(r, 600));
  return { success: true, provider_ref: `VTP-${Date.now()}` };
}

async function vtpassData({ network, phone, planCode, amount }) {
  await new Promise(r => setTimeout(r, 700));
  return { success: true, provider_ref: `VTP-DATA-${Date.now()}` };
}

async function vtpassBill({ serviceId, billersCode, amount }) {
  await new Promise(r => setTimeout(r, 800));
  const token = serviceId.includes('electric') ? Math.random().toString().slice(2,22) : null;
  return { success: true, provider_ref: `VTP-BILL-${Date.now()}`, token };
}

// Paystack mock
async function paystackInitialize({ email, amount, reference }) {
  if (process.env.PAYSTACK_SECRET_KEY && !process.env.PAYSTACK_SECRET_KEY.includes('your_')) {
    // Real Paystack call
    return new Promise((resolve, reject) => {
      const data = JSON.stringify({ email, amount: toKobo(amount), reference,
        callback_url: `${process.env.FRONTEND_URL || 'http://localhost:3000'}/verify?ref=${reference}` });
      const options = {
        hostname: 'api.paystack.co', port: 443, path: '/transaction/initialize',
        method: 'POST', headers: {
          'Authorization': `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data)
        }
      };
      const req = https.request(options, res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          const r = JSON.parse(d);
          if (r.status) resolve({ authorization_url: r.data.authorization_url, reference });
          else reject(new Error(r.message));
        });
      });
      req.on('error', reject);
      req.write(data); req.end();
    });
  }
  // Sandbox
  return { authorization_url: `https://paystack.com/pay/sandbox-${reference}`, reference };
}

// ══════════════════════════════════════════════════════════════════
//  API ROUTES
// ══════════════════════════════════════════════════════════════════

// ── AUTH ───────────────────────────────────────────────────────────────────
const authRouter = express.Router();
authRouter.use(rateLimit(15 * 60 * 1000, 20));

authRouter.post('/register',
  validate({
    full_name: { required: true },
    email:     { required: true, isEmail: true },
    phone:     { required: true, isPhone: true },
    password:  { required: true, minLen: 6, message: 'Password must be at least 6 characters' },
  }),
  async (req, res) => {
    try {
      const { full_name, email, phone, password } = req.body;
      if (Users.byEmail(email)) return res.status(409).json({ success: false, message: 'An account with this email already exists.' });
      if (Users.byPhone(phone)) return res.status(409).json({ success: false, message: 'An account with this phone number already exists.' });
      const password_hash = await bcrypt.hash(password, 12);
      const user   = Users.create({ full_name, email, phone, password_hash });
      const wallet = Wallets.byUser(user.id);
      const token  = signToken(user.id);
      res.status(201).json({
        success: true,
        message: `Welcome to NairaSwift, ${full_name.split(' ')[0]}! 🇳🇬`,
        token,
        data: { user: Users.safe(user), wallet: { balance: toNaira(wallet.balance), currency: 'NGN' } },
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

authRouter.post('/login',
  validate({
    email:    { required: true, isEmail: true },
    password: { required: true },
  }),
  async (req, res) => {
    try {
      const { email, password } = req.body;
      const user = Users.byEmail(email);
      if (!user) return res.status(401).json({ success: false, message: 'Invalid email or password.' });
      const ok = await bcrypt.compare(password, user.password_hash);
      if (!ok) return res.status(401).json({ success: false, message: 'Invalid email or password.' });
      const wallet = Wallets.byUser(user.id);
      res.json({
        success: true,
        message: `Welcome back, ${user.full_name.split(' ')[0]}!`,
        token: signToken(user.id),
        data: { user: Users.safe(user), wallet: { balance: toNaira(wallet.balance), currency: 'NGN' } },
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

authRouter.get('/me', authMiddleware, (req, res) => {
  const wallet = Wallets.byUser(req.user.id);
  res.json({
    success: true,
    data: {
      user: Users.safe(req.user),
      wallet: { balance: toNaira(wallet.balance), currency: 'NGN' },
    },
  });
});

// ── WALLET ─────────────────────────────────────────────────────────────────
const walletRouter = express.Router();
walletRouter.use(authMiddleware);

walletRouter.get('/balance', (req, res) => {
  const w = Wallets.byUser(req.user.id);
  res.json({ success: true, data: { balance: toNaira(w.balance), currency: 'NGN' } });
});

walletRouter.post('/fund',
  validate({ amount: { required: true, min: 100, message: 'Minimum funding is ₦100' } }),
  async (req, res) => {
    try {
      const { amount } = req.body;
      const reference = newRef('FUND');
      Txs.create({ user_id: req.user.id, type: 'wallet_fund', status: 'pending',
        amount, description: `Wallet funding ₦${amount}`, reference });
      const payment = await paystackInitialize({ email: req.user.email, amount, reference });
      res.json({
        success: true,
        message: 'Payment ready. Open the authorization_url to complete payment.',
        data: { authorization_url: payment.authorization_url, reference, amount },
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

// Simulate wallet top-up (for testing without Paystack)
walletRouter.post('/topup-test',
  validate({ amount: { required: true, min: 1 } }),
  (req, res) => {
    if (process.env.NODE_ENV === 'production') {
      return res.status(403).json({ success: false, message: 'Not available in production. Use /fund instead.' });
    }
    const { amount } = req.body;
    Wallets.credit(req.user.id, toKobo(amount));
    const w = Wallets.byUser(req.user.id);
    Txs.create({ user_id: req.user.id, type: 'wallet_fund', status: 'success',
      amount, description: 'Test top-up' });
    res.json({ success: true, message: `✅ ₦${amount} added (test mode)`,
      data: { new_balance: toNaira(w.balance) } });
  }
);

walletRouter.get('/transactions', (req, res) => {
  const type = req.query.type;
  let txs = Txs.byUser(req.user.id, 50);
  if (type) txs = txs.filter(t => t.type === type);
  res.json({ success: true, data: { transactions: txs, count: txs.length } });
});

// ── AIRTIME ────────────────────────────────────────────────────────────────
const NETWORKS = ['MTN','Airtel','Glo','9mobile'];
const servicesRouter = express.Router();
servicesRouter.use(authMiddleware, rateLimit(60000, 30));

servicesRouter.post('/airtime',
  validate({
    network: { required: true, isIn: NETWORKS, message: 'Network must be MTN, Airtel, Glo or 9mobile' },
    phone:   { required: true, isPhone: true },
    amount:  { required: true, min: 50, max: 50000, message: 'Amount must be ₦50 – ₦50,000' },
  }),
  async (req, res) => {
    try {
      const { network, phone, amount } = req.body;
      const amountKobo = toKobo(amount);
      const cashback   = +(amount * 0.03).toFixed(2);
      const cashbackK  = toKobo(cashback);
      const reference  = newRef('AIR');

      const debit = Wallets.debit(req.user.id, amountKobo);
      if (debit.error) return res.status(400).json({
        success: false,
        message: `Insufficient balance. You have ₦${toNaira(Wallets.byUser(req.user.id).balance)}. Please fund your wallet first.`,
      });

      let result;
      try {
        result = await vtpassAirtime({ network, phone, amount });
      } catch (e) {
        Wallets.credit(req.user.id, amountKobo);
        return res.status(502).json({ success: false, message: `Airtime purchase failed: ${e.message}` });
      }

      Wallets.credit(req.user.id, cashbackK);
      Txs.create({ user_id: req.user.id, type: 'airtime', status: 'success',
        amount, cashback, description: `${network} airtime → ${phone}`, reference,
        metadata: { network, phone, provider_ref: result.provider_ref } });

      const w = Wallets.byUser(req.user.id);
      res.json({
        success: true,
        message: `✅ ₦${amount} ${network} airtime sent to ${phone}! Cashback of ₦${cashback} credited.`,
        data: { reference, network, phone, amount, cashback, new_balance: toNaira(w.balance) },
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

// ── DATA ───────────────────────────────────────────────────────────────────
const DATA_PLANS = {
  MTN:     [
    { code:'mtn-1gb',   size:'1GB',  validity:'30 Days', price:350  },
    { code:'mtn-2gb',   size:'2GB',  validity:'30 Days', price:600  },
    { code:'mtn-5gb',   size:'5GB',  validity:'30 Days', price:1200 },
    { code:'mtn-10gb',  size:'10GB', validity:'30 Days', price:2500 },
    { code:'mtn-20gb',  size:'20GB', validity:'30 Days', price:5000 },
  ],
  Airtel:  [
    { code:'air-1gb',  size:'1GB',  validity:'30 Days', price:350  },
    { code:'air-2gb',  size:'2GB',  validity:'30 Days', price:600  },
    { code:'air-5gb',  size:'5GB',  validity:'30 Days', price:1200 },
    { code:'air-10gb', size:'10GB', validity:'30 Days', price:2500 },
  ],
  Glo:     [
    { code:'glo-1gb',  size:'1GB',  validity:'30 Days', price:350  },
    { code:'glo-2gb',  size:'2GB',  validity:'30 Days', price:600  },
    { code:'glo-5gb',  size:'5GB',  validity:'30 Days', price:1200 },
    { code:'glo-10gb', size:'10GB', validity:'30 Days', price:2500 },
  ],
  '9mobile':[
    { code:'9m-1gb',  size:'1GB',  validity:'30 Days', price:350  },
    { code:'9m-2gb',  size:'2GB',  validity:'30 Days', price:600  },
    { code:'9m-5gb',  size:'5GB',  validity:'30 Days', price:1200 },
  ],
};

servicesRouter.get('/data-plans', (req, res) => {
  const { network } = req.query;
  const plans = network ? { [network]: DATA_PLANS[network] || [] } : DATA_PLANS;
  res.json({ success: true, data: plans });
});

servicesRouter.post('/data',
  validate({
    network:   { required: true, isIn: NETWORKS },
    phone:     { required: true, isPhone: true },
    plan_code: { required: true },
  }),
  async (req, res) => {
    try {
      const { network, phone, plan_code } = req.body;
      const plans = DATA_PLANS[network] || [];
      const plan  = plans.find(p => p.code === plan_code);
      if (!plan) return res.status(400).json({ success: false, message: 'Invalid data plan for this network.' });

      const amountKobo = toKobo(plan.price);
      const debit = Wallets.debit(req.user.id, amountKobo);
      if (debit.error) return res.status(400).json({
        success: false,
        message: `Insufficient balance. ₦${plan.price} needed. You have ₦${toNaira(Wallets.byUser(req.user.id).balance)}.`,
      });

      let result;
      try {
        result = await vtpassData({ network, phone, planCode: plan_code, amount: plan.price });
      } catch (e) {
        Wallets.credit(req.user.id, amountKobo);
        return res.status(502).json({ success: false, message: `Data purchase failed: ${e.message}` });
      }

      const reference = newRef('DATA');
      Txs.create({ user_id: req.user.id, type: 'data', status: 'success',
        amount: plan.price, description: `${network} ${plan.size} data → ${phone}`, reference,
        metadata: { network, phone, plan_code, plan_size: plan.size } });

      const w = Wallets.byUser(req.user.id);
      res.json({
        success: true,
        message: `✅ ${network} ${plan.size} data activated on ${phone}! Valid for ${plan.validity}.`,
        data: { reference, plan, new_balance: toNaira(w.balance) },
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

// ── BILLS ──────────────────────────────────────────────────────────────────
const BILLERS = {
  electricity: {
    ekedc:  { name:'EKEDC (Eko Electricity)',  sid:'ekedc',          min:1000 },
    ikedc:  { name:'IKEDC (Ikeja Electric)',    sid:'ikeja-electric', min:1000 },
    aedc:   { name:'AEDC (Abuja Electricity)',  sid:'aedc',           min:1000 },
    phedc:  { name:'PHEDC (Port Harcourt)',     sid:'phed',           min:1000 },
    kedco:  { name:'KEDCO (Kano Electricity)',  sid:'kedco',          min:1000 },
    eedc:   { name:'EEDC (Enugu Electricity)',  sid:'enugu-electric', min:1000 },
    ibedc:  { name:'IBEDC (Ibadan Electricity)',sid:'ibadan-electric',min:1000 },
  },
  cable_tv: {
    dstv:      { name:'DSTV',      sid:'dstv',      min:100 },
    gotv:      { name:'GOtv',      sid:'gotv',      min:100 },
    startimes: { name:'StarTimes', sid:'startimes', min:100 },
  },
  education: {
    waec: { name:'WAEC',        sid:'waec', min:100  },
    jamb: { name:'JAMB (UTME)', sid:'jamb', min:3500 },
    neco: { name:'NECO',        sid:'neco', min:100  },
  },
  water: {
    lagos_water: { name:'Lagos Water Corp', sid:'lagos-water', min:500 },
  },
  government: {
    lirs: { name:'Lagos State Revenue (LIRS)', sid:'lirs', min:100 },
    nin:  { name:'NIN Registration',           sid:'nin',  min:100 },
    cac:  { name:'CAC Nigeria',                sid:'cac',  min:100 },
  },
};

const billsRouter = express.Router();
billsRouter.use(authMiddleware);

billsRouter.get('/categories', (req, res) => {
  const cats = Object.entries(BILLERS).map(([cat, billers]) => ({
    id: cat,
    name: cat.replace('_',' ').replace(/\b\w/g, l => l.toUpperCase()),
    billers: Object.entries(billers).map(([id, b]) => ({ id, name: b.name, min_amount: b.min })),
  }));
  res.json({ success: true, data: cats });
});

billsRouter.post('/verify-meter',
  validate({
    category:         { required: true },
    biller_id:        { required: true },
    reference_number: { required: true },
  }),
  async (req, res) => {
    try {
      const { category, biller_id } = req.body;
      const cat    = BILLERS[category];
      if (!cat) return res.status(400).json({ success: false, message: 'Invalid category' });
      const biller = cat[biller_id];
      if (!biller) return res.status(400).json({ success: false, message: 'Invalid biller' });
      // Sandbox simulation
      await new Promise(r => setTimeout(r, 500));
      res.json({ success: true, message: 'Customer verified',
        data: { customer_name: 'Emeka Obi', address: '12 Adeola Odeku, Lagos', meter_number: req.body.reference_number } });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

billsRouter.post('/pay',
  validate({
    category:         { required: true },
    biller_id:        { required: true },
    reference_number: { required: true },
    amount:           { required: true, min: 100 },
    phone:            { required: true, isPhone: true },
  }),
  async (req, res) => {
    try {
      const { category, biller_id, reference_number, amount, phone, variation_code } = req.body;
      const cat    = BILLERS[category];
      if (!cat) return res.status(400).json({ success: false, message: 'Invalid category' });
      const biller = cat[biller_id];
      if (!biller) return res.status(400).json({ success: false, message: 'Invalid biller' });
      if (amount < biller.min) return res.status(400).json({
        success: false, message: `Minimum payment for ${biller.name} is ₦${biller.min}` });

      const amountKobo = toKobo(amount);
      const debit = Wallets.debit(req.user.id, amountKobo);
      if (debit.error) return res.status(400).json({
        success: false,
        message: `Insufficient balance. ₦${amount} needed. You have ₦${toNaira(Wallets.byUser(req.user.id).balance)}.`,
      });

      let result;
      try {
        result = await vtpassBill({ serviceId: biller.sid, billersCode: reference_number, amount });
      } catch (e) {
        Wallets.credit(req.user.id, amountKobo);
        return res.status(502).json({ success: false, message: `Bill payment failed: ${e.message}` });
      }

      const reference = newRef('BILL');
      Txs.create({ user_id: req.user.id, type: 'bill', status: 'success',
        amount, description: `${biller.name} → ${reference_number}`, reference,
        metadata: { category, biller_id, biller_name: biller.name, token: result.token } });

      const w = Wallets.byUser(req.user.id);
      res.json({
        success: true,
        message: `✅ ${biller.name} payment of ₦${amount} successful! SMS receipt sent.`,
        data: { reference, biller: biller.name, amount, token: result.token, new_balance: toNaira(w.balance) },
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

// ── SAVINGS ────────────────────────────────────────────────────────────────
const savingsRouter = express.Router();
savingsRouter.use(authMiddleware);

savingsRouter.get('/plans-info', (req, res) => {
  res.json({ success: true, data: Object.entries(PLAN_CFG).map(([type, c]) => ({ type, ...c })) });
});

savingsRouter.get('/', (req, res) => {
  const plans = Savings.byUser(req.user.id);
  const total = plans.reduce((s, p) => s + p.balance, 0);
  res.json({ success: true, data: { plans, summary: { total_balance: total, active_plans: plans.length } } });
});

savingsRouter.post('/create',
  validate({
    plan_type:      { required: true, isIn: Object.keys(PLAN_CFG) },
    initial_amount: { required: true, min: 500 },
  }),
  (req, res) => {
    try {
      const { plan_type, initial_amount, target_amount } = req.body;
      const cfg = PLAN_CFG[plan_type];
      if (initial_amount < cfg.min) return res.status(400).json({
        success: false, message: `Minimum deposit for ${cfg.name} is ₦${cfg.min}` });

      const amountKobo = toKobo(initial_amount);
      const debit = Wallets.debit(req.user.id, amountKobo);
      if (debit.error) return res.status(400).json({
        success: false, message: `Insufficient balance. ₦${initial_amount} needed.` });

      let maturity_date = null;
      if (cfg.lock > 0) {
        const d = new Date(); d.setMonth(d.getMonth() + cfg.lock);
        maturity_date = d.toISOString();
      }

      const plan = Savings.create({ user_id: req.user.id, plan_type,
        plan_name: cfg.name, interest_rate: cfg.rate, target_amount, maturity_date });
      plan.balance = initial_amount;

      Txs.create({ user_id: req.user.id, type: 'savings', status: 'success',
        amount: initial_amount, description: `${cfg.name} — initial deposit` });

      const w = Wallets.byUser(req.user.id);
      res.status(201).json({
        success: true,
        message: `🏦 ${cfg.name} created! Earning ${cfg.rate}% p.a.${maturity_date ? ' Matures '+new Date(maturity_date).toDateString() : ''}`,
        data: { plan, new_wallet_balance: toNaira(w.balance) },
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

savingsRouter.post('/:id/deposit',
  validate({ amount: { required: true, min: 100 } }),
  (req, res) => {
    try {
      const plan = Savings.byId(req.params.id);
      if (!plan || plan.user_id !== req.user.id)
        return res.status(404).json({ success: false, message: 'Savings plan not found' });

      const { amount } = req.body;
      const debit = Wallets.debit(req.user.id, toKobo(amount));
      if (debit.error) return res.status(400).json({ success: false, message: 'Insufficient balance' });
      plan.balance += amount;
      Txs.create({ user_id: req.user.id, type: 'savings', status: 'success',
        amount, description: `Deposit → ${plan.plan_name}` });
      const w = Wallets.byUser(req.user.id);
      res.json({ success: true, message: `✅ ₦${amount} deposited to ${plan.plan_name}`,
        data: { plan_balance: plan.balance, new_wallet_balance: toNaira(w.balance) } });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

savingsRouter.post('/:id/withdraw',
  validate({ amount: { required: true, min: 100 } }),
  (req, res) => {
    try {
      const plan = Savings.byId(req.params.id);
      if (!plan || plan.user_id !== req.user.id)
        return res.status(404).json({ success: false, message: 'Savings plan not found' });
      if (plan.maturity_date && new Date(plan.maturity_date) > new Date())
        return res.status(400).json({ success: false,
          message: `Plan is locked until ${new Date(plan.maturity_date).toDateString()}` });
      const { amount } = req.body;
      if (plan.balance < amount)
        return res.status(400).json({ success: false, message: 'Insufficient savings balance' });
      plan.balance -= amount;
      Wallets.credit(req.user.id, toKobo(amount));
      const w = Wallets.byUser(req.user.id);
      res.json({ success: true, message: `✅ ₦${amount} withdrawn to your wallet`,
        data: { plan_balance: plan.balance, new_wallet_balance: toNaira(w.balance) } });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

// ── LOANS ──────────────────────────────────────────────────────────────────
const loansRouter = express.Router();
loansRouter.use(authMiddleware);

loansRouter.get('/types', (req, res) => {
  const types = Object.entries(LOAN_CFG).map(([id,c]) => ({
    id, ...c, rate_pct: (c.rate * 100).toFixed(1)+'%' }));
  res.json({ success: true, data: types });
});

loansRouter.post('/calculate',
  validate({
    loan_type:       { required: true, isIn: Object.keys(LOAN_CFG) },
    amount:          { required: true, min: 1000 },
    duration_months: { required: true, min: 1, max: 24 },
  }),
  (req, res) => {
    const { loan_type, amount, duration_months } = req.body;
    const cfg = LOAN_CFG[loan_type];
    const interest = amount * cfg.rate * duration_months;
    res.json({ success: true, data: {
      amount, duration_months,
      monthly_rate_pct: (cfg.rate * 100).toFixed(1)+'%',
      total_interest:   Math.round(interest),
      total_repayment:  Math.round(amount + interest),
      monthly_payment:  Math.round((amount + interest) / duration_months),
    }});
  }
);

loansRouter.get('/', (req, res) => {
  const loans = Loans.byUser(req.user.id);
  res.json({ success: true, data: { loans, count: loans.length } });
});

loansRouter.post('/apply',
  validate({
    loan_type:         { required: true, isIn: Object.keys(LOAN_CFG) },
    amount:            { required: true, min: 1000 },
    duration_months:   { required: true, min: 1, max: 24 },
    purpose:           { required: true },
    employment_status: { required: true, isIn:['employed','self_employed','civil_servant','student','freelancer'] },
    monthly_income:    { required: true, min: 0 },
    bvn:               { required: true, exactLen: 11, message: 'BVN must be exactly 11 digits' },
  }),
  async (req, res) => {
    try {
      const { loan_type, amount, duration_months, purpose, employment_status, monthly_income, bvn } = req.body;
      const cfg = LOAN_CFG[loan_type];

      if (amount < cfg.min) return res.status(400).json({ success: false,
        message: `Minimum ${cfg.name} amount is ₦${cfg.min.toLocaleString()}` });
      if (amount > cfg.max) return res.status(400).json({ success: false,
        message: `Maximum ${cfg.name} amount is ₦${cfg.max.toLocaleString()}` });
      if (duration_months > cfg.maxM) return res.status(400).json({ success: false,
        message: `Maximum duration for ${cfg.name} is ${cfg.maxM} month(s)` });

      const existingLoans = Loans.byUser(req.user.id).filter(l => ['disbursed','repaying'].includes(l.status));
      if (existingLoans.length >= 2)
        return res.status(400).json({ success: false, message: 'You have too many active loans. Repay first.' });

      const loan = Loans.create({ user_id: req.user.id, loan_type, amount, duration_months,
        purpose, employment_status, monthly_income, bvn });

      // Auto-approve for demo (add underwriting logic in production)
      Loans.update(loan.id, { status: 'disbursed', disbursed_at: new Date().toISOString(),
        due_date: (() => { const d = new Date(); d.setMonth(d.getMonth() + duration_months); return d.toISOString(); })() });
      Wallets.credit(req.user.id, toKobo(amount));
      Users.update(req.user.id, { bvn });

      Txs.create({ user_id: req.user.id, type: 'loan_disbursement', status: 'success',
        amount, description: `${cfg.name} disbursement` });

      const w = Wallets.byUser(req.user.id);
      res.json({
        success: true,
        message: `🎉 ${cfg.name} of ₦${amount.toLocaleString()} approved and disbursed!`,
        data: {
          loan_id: loan.id,
          amount,
          monthly_payment: Math.round(loan.monthly_payment),
          duration_months,
          due_date: new Date(loan.due_date).toDateString(),
          new_wallet_balance: toNaira(w.balance),
        },
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

loansRouter.post('/:id/repay',
  validate({ amount: { required: true, min: 100 } }),
  (req, res) => {
    try {
      const loan = Loans.byId(req.params.id);
      if (!loan || loan.user_id !== req.user.id)
        return res.status(404).json({ success: false, message: 'Loan not found' });
      if (!['disbursed','repaying'].includes(loan.status))
        return res.status(400).json({ success: false, message: 'This loan is not active' });

      const { amount } = req.body;
      const debit = Wallets.debit(req.user.id, toKobo(amount));
      if (debit.error) return res.status(400).json({ success: false, message: 'Insufficient balance' });

      loan.paid_so_far += amount;
      const remaining = Math.max(0, loan.total_repayment - loan.paid_so_far);
      loan.status = remaining <= 0 ? 'settled' : 'repaying';

      Txs.create({ user_id: req.user.id, type: 'loan_repayment', status: 'success',
        amount, description: `${loan.loan_name} repayment` });

      const w = Wallets.byUser(req.user.id);
      res.json({
        success: true,
        message: loan.status === 'settled'
          ? '🎉 Loan fully repaid! Great job.'
          : `✅ ₦${amount.toLocaleString()} repaid. ₦${remaining.toLocaleString()} remaining.`,
        data: { paid: amount, remaining, loan_status: loan.status, new_wallet_balance: toNaira(w.balance) },
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  }
);

// ══════════════════════════════════════════════════════════════════
//  MOUNT ALL ROUTES
// ══════════════════════════════════════════════════════════════════
app.use('/api/auth',     authRouter);
app.use('/api/wallet',   walletRouter);
app.use('/api/services', servicesRouter);
app.use('/api/bills',    billsRouter);
app.use('/api/savings',  savingsRouter);
app.use('/api/loans',    loansRouter);

// ── Health check ───────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'NairaSwift API', uptime: Math.round(process.uptime()) + 's',
    users: DB.users.length, transactions: DB.transactions.length });
});

// ── Serve frontend ─────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Global error handler ───────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error(err.message);
  res.status(err.status || 500).json({ success: false, message: err.message || 'Server error' });
});

// ── Start ──────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  🇳🇬  NairaSwift is LIVE');
  console.log(`  🚀  http://localhost:${PORT}`);
  console.log(`  📡  API: http://localhost:${PORT}/api/health`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
});

module.exports = app;
