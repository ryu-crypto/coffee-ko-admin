const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
// Load environment variables from server/.env if present
try { require("dotenv").config({ path: path.join(__dirname, ".env") }); } catch (_) {}
// Firebase Admin SDK for persisting customer orders to Firestore
let admin, firestore, rtdb;
try {
  admin = require("firebase-admin");
  if (!admin.apps.length) {
    const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "coffee-ko";
    const saRaw = process.env.FIREBASE_SERVICE_ACCOUNT || null;
    const saPath = process.env.FIREBASE_CREDENTIALS_PATH || null;
    if (saRaw) {
      const creds = JSON.parse(saRaw);
      const pid = creds.project_id || PROJECT_ID;
      const databaseURL = process.env.FIREBASE_DATABASE_URL || `https://${pid}.firebaseio.com`;
      admin.initializeApp({ credential: admin.credential.cert(creds), projectId: pid, databaseURL });
    } else if (saPath) {
      const creds = JSON.parse(fs.readFileSync(saPath, "utf8"));
      const pid = creds.project_id || PROJECT_ID;
      const databaseURL = process.env.FIREBASE_DATABASE_URL || `https://${pid}.firebaseio.com`;
      admin.initializeApp({ credential: admin.credential.cert(creds), projectId: pid, databaseURL });
    } else {
      // Fallback: try local service-account.json in server directory
      const localSa = path.join(__dirname, "service-account.json");
      if (fs.existsSync(localSa)) {
        const creds = JSON.parse(fs.readFileSync(localSa, "utf8"));
        const pid = creds.project_id || PROJECT_ID;
        const databaseURL = process.env.FIREBASE_DATABASE_URL || `https://${pid}.firebaseio.com`;
        admin.initializeApp({ credential: admin.credential.cert(creds), projectId: pid, databaseURL });
      } else {
        const databaseURL = process.env.FIREBASE_DATABASE_URL || `https://${PROJECT_ID}.firebaseio.com`;
        admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: PROJECT_ID, databaseURL });
      }
    }
  }
  firestore = admin.firestore();
  try { rtdb = admin.database(); } catch (_) { rtdb = null; }
} catch (e) {
  console.warn("Firebase Admin not configured. Orders will not persist to Firestore.");
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// Robust CORS handling including preflight for DELETE/PUT/PATCH
const corsOptions = {
  origin: (origin, callback) => callback(null, true),
  methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
};
app.use(cors(corsOptions));
app.options("*", cors(corsOptions));
app.use(express.json());

// Toggle auto-deduction of ingredients from inventory when orders are processed
// Set environment variable INGREDIENTS_AUTO_DEDUCT to 'false' to disable
const INGREDIENTS_AUTO_DEDUCT = (() => {
  const v = String(process.env.INGREDIENTS_AUTO_DEDUCT || 'true').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
})();
console.log(`[config] Ingredients auto-deduct: ${INGREDIENTS_AUTO_DEDUCT ? 'ON' : 'OFF'}`);

// Simple request logger (method, path, status, duration)
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const ms = Date.now() - start;
    console.log(`${req.method} ${req.originalUrl} -> ${res.statusCode} ${ms}ms`);
  });
  next();
});

// Throttling configuration to avoid Firestore write rate limits during bulk ops
const DELETE_BATCH_SIZE = Number(process.env.DELETE_BATCH_SIZE || 50);
const DELETE_BATCH_DELAY_MS = Number(process.env.DELETE_BATCH_DELAY_MS || 250);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- THIS IS YOUR EXISTING INVENTORY & SALES DATA ---
let inventory = [
  { id: 1, name: "Americano", stock: 50, threshold: 10, freshness: 95 },
  { id: 2, name: "Latte", stock: 30, threshold: 5, freshness: 90 },
  { id: 3, name: "Cappuccino", stock: 15, threshold: 8, freshness: 85 }
];

let salesHistory = [
  { date: "2025-09-01", sales: 20 },
  { date: "2025-09-02", sales: 35 },
  { date: "2025-09-03", sales: 40 }
];

// --- Helper functions and cached product index for robust stock matching ---
const normalizeName = (s) => {
  try { return String(s || "").trim().toLowerCase(); } catch (_) { return ""; }
};
const stripAccents = (s) => {
  try { return String(s || "").normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (_) { return String(s || ""); }
};
const sanitizeName = (s) => {
  try {
    let x = stripAccents(String(s || "").toLowerCase());
    x = x.replace(/\b(\d{1,3})\s*(oz|ml)\b/g, '');
    x = x.replace(/\b(oz|ml)\b/g, '');
    x = x.replace(/\b(hot|iced|cold|large|small|regular|double|single)\b/g, '');
    x = x.replace(/\s+/g, ' ').trim();
    return x;
  } catch (_) { return String(s || "").toLowerCase(); }
};

// Remove outer quotes from text fields (e.g., 'Egg Sandwich' -> Egg Sandwich)
function stripOuterQuotes(s) {
  try {
    let t = String(s || "").trim();
    const startsWithQuote = t.startsWith("'") || t.startsWith('"');
    const endsWithQuote = t.endsWith("'") || t.endsWith('"');
    if (startsWithQuote && endsWithQuote && t.length >= 2) {
      t = t.slice(1, -1).trim();
    }
    return t;
  } catch (_) { return String(s || "").trim(); }
}

// Cached product index: maps normalized and sanitized names to Firestore doc references
let productIndex = new Map();
let productIndexLoadedAt = 0;
const PRODUCT_INDEX_TTL_MS = 5 * 60 * 1000; // rebuild every 5 minutes

async function refreshProductIndex() {
  if (!firestore) return;
  try {
    const snap = await firestore.collection("products").get();
    const next = new Map();
    for (const d of snap.docs) {
      const data = d.data() || {};
      const name = String(data.name || "").trim();
      const n = normalizeName(name);
      const sn = sanitizeName(n);
      const stock = Number(data.stock || 0);
      const entry = { id: d.id, ref: d.ref, name, stock };
      if (n) { if (!next.has(n)) next.set(n, entry); }
      if (sn) { if (!next.has(sn)) next.set(sn, entry); }
    }
    productIndex = next;
    productIndexLoadedAt = Date.now();
    console.log(`Product index refreshed: ${productIndex.size} keys`);
  } catch (e) {
    console.warn("Failed to refresh product index:", e?.message || e);
  }
}

async function ensureProductIndex() {
  const stale = Date.now() - productIndexLoadedAt > PRODUCT_INDEX_TTL_MS;
  if (productIndex.size === 0 || stale) await refreshProductIndex();
}


// --- THESE ARE YOUR EXISTING API ENDPOINTS ---
app.get("/api/inventory", (req, res) => {
  res.json(inventory);
});

// List products for admin UI menu fallback
app.get("/api/menu", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("products").get();
    const list = (snap.docs || []).map((d) => ({ id: d.id, ...(d.data() || {}) }));
    return res.json(list);
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.warn("List products failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Firestore inventory listing for verification
app.get("/api/inventory/firestore", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("inventory").get();
    const list = (snap.docs || []).map((d) => ({ id: d.id, ...(d.data() || {}) }));
    return res.json(list);
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("List Firestore inventory failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

app.get("/api/forecast", (req, res) => {
  const avg = Math.round(
    salesHistory.reduce((sum, d) => sum + d.sales, 0) / salesHistory.length
  );
  res.json({ forecast: avg + 5 });
});

// List Firebase Auth users (for admin UI to show identifier email)
app.get("/api/auth-users", async (req, res) => {
  try {
    if (!admin || !admin.auth) {
      return res.status(503).json({ error: "Firebase Admin not available" });
    }
    // List up to 1000 users; for more, client can paginate later
    const result = await admin.auth().listUsers(1000);
    const users = (result.users || []).map((u) => ({
      uid: u.uid,
      email: u.email || "",
      displayName: u.displayName || "",
      phoneNumber: u.phoneNumber || "",
    }));
    return res.json(users);
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.warn("List auth users failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// List Firestore users (from 'users' collection) to provide fullName/name/displayName mapping
app.get("/api/users", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("users").get();
    const users = snap.docs.map((d) => {
      const data = d.data() || {};
      const uid = String(data.uid || d.id || "").trim();
      const email = String(data.email || "").trim();
      const name = [
        data.fullName,
        data.name,
        data.displayName,
        [data.firstName, data.lastName].filter(Boolean).join(" "),
        [data.firstname, data.lastname].filter(Boolean).join(" "),
      ].map((v) => String(v || "").trim()).find((v) => v.length > 0) || "";
      return { uid, email, name };
    });
    return res.json(users);
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.warn("List Firestore users failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// List Firestore customers (from 'customers' collection) to provide fallback mapping
app.get("/api/customers", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("customers").get();
    const customers = snap.docs.map((d) => {
      const data = d.data() || {};
      const uid = String(data.uid || d.id || "").trim();
      const email = String(data.email || "").trim();
      const name = String(data.name || data.fullName || data.displayName || "").trim();
      return { uid, email, name };
    });
    return res.json(customers);
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.warn("List Firestore customers failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Create a product (admin-level via server)
app.post("/api/products", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const data = req.body || {};
    const providedUserId = String((data.userId || req.headers['x-user-id'] || "")).trim();
    const payload = {
      name: stripOuterQuotes(String(data.name || "").trim()),
      stock: Number(data.stock || 0),
    };
    // Add price and imageUrl if provided
    if (data.price != null) payload.price = Number(data.price);
    if (data.imageUrl && String(data.imageUrl).trim()) payload.imageUrl = String(data.imageUrl).trim();
    if (!payload.name) return res.status(400).json({ error: "Missing product name" });
    if (data.category && String(data.category).trim()) payload.category = stripOuterQuotes(String(data.category).trim());
    if (data.sizes && typeof data.sizes === 'object') payload.sizes = data.sizes;
    if (data.costs && typeof data.costs === 'object') payload.costs = data.costs;

    if (data.price8oz != null || data.price16oz != null) {
      const sizesObj = { ...(payload.sizes || {}) };
      if (data.price8oz != null) sizesObj["8oz"] = Number(data.price8oz);
      if (data.price16oz != null) sizesObj["16oz"] = Number(data.price16oz);
      payload.sizes = sizesObj;
    }

    const ref = await firestore.collection("products").add(payload);
    // Root menu doc gets a synthetic uid and creator user id (if provided)
    try {
      const creator = providedUserId || "system";
      await firestore.collection("menu").doc(ref.id).set({ ...payload, uid: "root", userID: creator, userId: creator }, { merge: true });
    } catch (_) {}
    // Mirror create to all users/{uid}/menu/{productId} (best-effort, batched)
    try {
      const snapUsers = await firestore.collection("users").get();
      let batch = firestore.batch();
      let ops = 0;
      const MAX_OPS = 450; // safe margin under Firestore batch limit
      for (const u of (snapUsers.docs || [])) {
        const ud = u.data() || {};
        const uid = String(ud.uid || u.id || "").trim();
        if (!uid) continue;
        const mRef = firestore.collection("users").doc(uid).collection("menu").doc(ref.id);
        batch.set(mRef, { ...payload, uid, userID: uid, userId: uid }, { merge: true });
        ops++;
        if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
      }
      if (ops > 0) await batch.commit();
    } catch (_) {}

    // Automatically derive and upsert ingredient entries for this product
    try {
      let derived = deriveIngredientsForProductName(payload.name) || [];
      if ((!derived || derived.length === 0) && payload.category) {
        derived = deriveDefaultIngredientsForCategory(payload.category) || [];
      }
      // Fallback: if still empty, create a self-ingredient using the product name
      if (!derived || derived.length === 0) {
        const selfName = stripOuterQuotes(String(payload.name || '').trim());
        if (selfName) {
          derived = [{ name: selfName, unit: 'pcs' }];
        }
      }
      const ingredientNames = [];

      const defaultStockByUnit = (unit) => {
        const u = String(unit || '').toLowerCase();
        if (u.includes('ml')) return 500;
        if (u.includes('g')) return 300;
        if (u.includes('pcs')) return 200;
        return 100;
      };
      const defaultReorderByUnit = (unit) => {
        const u = String(unit || '').toLowerCase();
        if (u.includes('ml')) return 1000;
        if (u.includes('g')) return 500;
        if (u.includes('pcs')) return 200;
        return 100;
      };

      // Upsert into base ingredients collection and collect names
      for (const ing of derived) {
        try {
          await upsertIngredientDoc(ing.name, { unit: ing.unit, stock: defaultStockByUnit(ing.unit), threshold: 10 });
          ingredientNames.push(ing.name);
        } catch (_) {}
      }

      // Persist ingredients list on product and menu docs
      try { await ref.set({ ingredients: ingredientNames }, { merge: true }); } catch (_) {}
      try { await firestore.collection('menu').doc(ref.id).set({ ingredients: ingredientNames }, { merge: true }); } catch (_) {}

      // Upsert documents in Firestore 'inventory' used by admin UI
      const type = String(payload.category || '').trim() || 'Uncategorized';
      const snapInv = await firestore.collection('inventory').get();
      const invByName = new Map();
      for (const d of (snapInv.docs || [])) {
        const data = d.data() || {};
        const nm = String(data.name || '').trim();
        if (nm) invByName.set(nm.toLowerCase(), d.ref);
      }
      let batchInv = firestore.batch();
      let opsInv = 0;
      const MAX_OPS_INV = 450;
      for (const ing of derived) {
        const nmKey = String(ing.name || '').trim().toLowerCase();
        const unit = ing.unit || 'unit';
        const stock = defaultStockByUnit(unit);
        const reorderLevel = defaultReorderByUnit(unit);
        const insert = { name: ing.name, unit, stock, reorderLevel, type, createdAt: new Date().toISOString() };
        const existing = invByName.get(nmKey);
        if (existing) {
          batchInv.set(existing, insert, { merge: true });
        } else {
          const newRef = firestore.collection('inventory').doc();
          batchInv.set(newRef, insert, { merge: true });
        }
        opsInv++;
        if (opsInv >= MAX_OPS_INV) { await batchInv.commit(); batchInv = firestore.batch(); opsInv = 0; }
      }
      if (opsInv > 0) await batchInv.commit();
    } catch (autoErr) {
      console.warn('Auto-derive ingredients on create failed:', autoErr?.message || autoErr);
    }
    return res.status(201).json({ id: ref.id });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Create product failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Update a product by id (merge fields). Supports categoryDelete flag to remove category.
app.put("/api/products/:id", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing product id" });
    const data = req.body || {};
    const update = {};
    if (data.name != null) update.name = stripOuterQuotes(String(data.name).trim());
    if (data.stock != null) update.stock = Number(data.stock);
    if (data.categoryDelete === true) update.category = admin.firestore.FieldValue.delete();
    else if (data.category && String(data.category).trim()) update.category = stripOuterQuotes(String(data.category).trim());
    if (data.sizes && typeof data.sizes === 'object') update.sizes = data.sizes;
    if (data.costs && typeof data.costs === 'object') update.costs = data.costs;
    if (typeof data.recommended === 'boolean') update.recommended = data.recommended;
    // Include price and imageUrl when provided
    if (data.price != null) update.price = Number(data.price);
    if (data.imageUrl != null && String(data.imageUrl).trim()) update.imageUrl = String(data.imageUrl).trim();

     if (data.price8oz != null) update["sizes.8oz"] = Number(data.price8oz);
     if (data.price16oz != null) update["sizes.16oz"] = Number(data.price16oz);

    await firestore.collection("products").doc(id).set(update, { merge: true });
    try {
      const creator = String((req.body && req.body.userId) || req.headers['x-user-id'] || "").trim() || "system";
      await firestore.collection("menu").doc(id).set({ ...update, uid: "root", userID: creator, userId: creator }, { merge: true });
    } catch (_) {}
    // Mirror update to all users/{uid}/menu/{id} (best-effort, batched)
    try {
      const snapUsers = await firestore.collection("users").get();
      let batch = firestore.batch();
      let ops = 0;
      const MAX_OPS = DELETE_BATCH_SIZE;
      for (const u of (snapUsers.docs || [])) {
        const ud = u.data() || {};
        const uid = String(ud.uid || u.id || "").trim();
        if (!uid) continue;
        const mRef = firestore.collection("users").doc(uid).collection("menu").doc(id);
        batch.set(mRef, { ...update, uid, userID: uid, userId: uid }, { merge: true });
        ops++;
        if (ops >= MAX_OPS) { await batch.commit(); await sleep(DELETE_BATCH_DELAY_MS); batch = firestore.batch(); ops = 0; }
      }
      if (ops > 0) { await batch.commit(); await sleep(DELETE_BATCH_DELAY_MS); }
    } catch (_) {}
    // Re-derive and upsert ingredients when product is updated (name/category changes)
    try {
      // Load current product to know final name/category after merge
      let final = {};
      try {
        const pSnap = await firestore.collection('products').doc(id).get();
        if (pSnap.exists) final = pSnap.data() || {};
      } catch (_) {}
      const prodName = String((update.name ?? final.name ?? '')).trim();
      const prodCategory = String((update.category ?? final.category ?? '')).trim() || 'Uncategorized';
      if (prodName) {
        let derived = deriveIngredientsForProductName(prodName) || [];
        if ((!derived || derived.length === 0) && prodCategory) {
          derived = deriveDefaultIngredientsForCategory(prodCategory) || [];
        }
        // Fallback: ensure at least a self-ingredient when nothing is derived
        if (!derived || derived.length === 0) {
          const selfName = stripOuterQuotes(String(prodName || '').trim());
          if (selfName) {
            derived = [{ name: selfName, unit: 'pcs' }];
          }
        }
        const ingredientNames = [];
        const defaultStockByUnit = (unit) => {
          const u = String(unit || '').toLowerCase();
          if (u.includes('ml')) return 500;
          if (u.includes('g')) return 300;
          if (u.includes('pcs')) return 200;
          return 100;
        };
        const defaultReorderByUnit = (unit) => {
          const u = String(unit || '').toLowerCase();
          if (u.includes('ml')) return 1000;
          if (u.includes('g')) return 500;
          if (u.includes('pcs')) return 200;
          return 100;
        };
        for (const ing of derived) {
          try {
            await upsertIngredientDoc(ing.name, { unit: ing.unit, stock: defaultStockByUnit(ing.unit), threshold: 10 });
            ingredientNames.push(ing.name);
          } catch (_) {}
        }
        // Persist ingredients list on product and menu docs
        try { await firestore.collection('products').doc(id).set({ ingredients: ingredientNames }, { merge: true }); } catch (_) {}
        try { await firestore.collection('menu').doc(id).set({ ingredients: ingredientNames }, { merge: true }); } catch (_) {}

        // Upsert in 'inventory' collection tied to category
        const snapInv = await firestore.collection('inventory').get();
        const invByName = new Map();
        for (const d of (snapInv.docs || [])) {
          const data = d.data() || {};
          const nm = String(data.name || '').trim();
          if (nm) invByName.set(nm.toLowerCase(), d.ref);
        }
        let batchInv = firestore.batch();
        let opsInv = 0;
        const MAX_OPS_INV = 450;
        for (const ing of derived) {
          const nmKey = String(ing.name || '').trim().toLowerCase();
          const unit = ing.unit || 'unit';
          const stock = defaultStockByUnit(unit);
          const reorderLevel = defaultReorderByUnit(unit);
          const insert = { name: ing.name, unit, stock, reorderLevel, type: prodCategory, updatedAt: new Date().toISOString() };
          const existing = invByName.get(nmKey);
          if (existing) {
            batchInv.set(existing, insert, { merge: true });
          } else {
            const newRef = firestore.collection('inventory').doc();
            batchInv.set(newRef, insert, { merge: true });
          }
          opsInv++;
          if (opsInv >= MAX_OPS_INV) { await batchInv.commit(); batchInv = firestore.batch(); opsInv = 0; }
        }
        if (opsInv > 0) await batchInv.commit();
      }
    } catch (autoErr) {
      console.warn('Auto-derive ingredients on update failed:', autoErr?.message || autoErr);
    }
    return res.json({ id });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Update product failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Mirror a single menu item to all users' menu subcollections
app.post("/api/menu/mirror/:id", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing product/menu id" });

    // Load source data from products, fallback to menu
    let source = null;
    try {
      const pSnap = await firestore.collection("products").doc(id).get();
      if (pSnap.exists) source = pSnap.data() || {};
    } catch (_) {}
    if (!source) {
      try {
        const mSnap = await firestore.collection("menu").doc(id).get();
        if (mSnap.exists) source = mSnap.data() || {};
      } catch (_) {}
    }
    if (!source) return res.status(404).json({ error: "Item not found in products or menu" });

    // Sanitize and build payload
    const payload = {
      name: stripOuterQuotes(String(source.name || "").trim()),
      stock: Number(source.stock || 0),
    };
    if (source.category != null && String(source.category).trim()) {
      payload.category = stripOuterQuotes(String(source.category).trim());
    }
    if (source.sizes && typeof source.sizes === "object") payload.sizes = source.sizes;
    if (source.costs && typeof source.costs === "object") payload.costs = source.costs;
    // Also mirror price and imageUrl when present
    if (source.price != null) payload.price = Number(source.price);
    if (source.imageUrl && String(source.imageUrl).trim()) payload.imageUrl = String(source.imageUrl).trim();


    // Ensure root menu doc exists/updated
    try {
      const sourceUserId = String((source.userID || source.userId || "").trim());
      const creator = sourceUserId || "system";
      await firestore.collection("menu").doc(id).set({ ...payload, uid: "root", userID: creator, userId: creator }, { merge: true });
    } catch (_) {}

    // Mirror to all users/{uid}/menu/{id}
    let mirroredUsers = 0;
    try {
      const snapUsers = await firestore.collection("users").get();
      let batch = firestore.batch();
      let ops = 0;
      const MAX_OPS = 450;
      for (const u of (snapUsers.docs || [])) {
        const ud = u.data() || {};
        const uid = String(ud.uid || u.id || "").trim();
        if (!uid) continue;
        const mRef = firestore.collection("users").doc(uid).collection("menu").doc(id);
        batch.set(mRef, { ...payload, uid, userID: uid, userId: uid }, { merge: true });
        ops++; mirroredUsers++;
        if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
      }
      if (ops > 0) await batch.commit();
    } catch (_) {}

    return res.json({ id, mirroredUsers });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Mirror menu to users failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// NEW: Mirror ALL products into the root menu (best-effort). Optional user mirroring via ?users=true.
app.post("/api/menu/mirror-all", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const mirrorUsers = String(req.query.users || "").toLowerCase() === "true";

    const pSnap = await firestore.collection("products").get();
    const pDocs = pSnap.docs || [];
    let batch = firestore.batch();
    let ops = 0;
    const MAX_OPS = 450;
    let mirroredRoot = 0;
    let mirroredUserDocs = 0;

    // Prepare user list up-front if needed
    let userIds = [];
    if (mirrorUsers) {
      try {
        const uSnap = await firestore.collection("users").get();
        userIds = (uSnap.docs || []).map((u) => {
          const ud = u.data() || {};
          return String(ud.uid || u.id || "").trim();
        }).filter(Boolean);
      } catch (_) {}
    }

    for (const d of pDocs) {
      const data = d.data() || {};
      const id = d.id;
      const payload = {
        name: stripOuterQuotes(String(data.name || "").trim()),
        stock: Number(data.stock || 0),
      };
      // Add price and imageUrl support
      if (data.price != null) payload.price = Number(data.price);
      if (data.imageUrl && String(data.imageUrl).trim()) payload.imageUrl = String(data.imageUrl).trim();
      if (data.category != null && String(data.category).trim()) {
        payload.category = stripOuterQuotes(String(data.category).trim());
      }
      if (data.sizes && typeof data.sizes === "object") payload.sizes = data.sizes;
      if (data.costs && typeof data.costs === "object") payload.costs = data.costs;


      const sourceUserId = String((data.userID || data.userId || "").trim());
      const creator = sourceUserId || "system";
      const mRefRoot = firestore.collection("menu").doc(id);
      batch.set(mRefRoot, { ...payload, uid: "root", userID: creator, userId: creator }, { merge: true });
      ops++; mirroredRoot++;
      if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }

      if (mirrorUsers && userIds.length > 0) {
        let b = firestore.batch();
        let c = 0;
        for (const uid of userIds) {
          const mRef = firestore.collection("users").doc(uid).collection("menu").doc(id);
          b.set(mRef, { ...payload, uid, userID: uid, userId: uid }, { merge: true });
          c++; mirroredUserDocs++;
          if (c >= MAX_OPS) { await b.commit(); b = firestore.batch(); c = 0; }
        }
        if (c > 0) await b.commit();
      }
    }
    if (ops > 0) await batch.commit();

    return res.json({ mirroredRoot, mirroredUserDocs, productsProcessed: pDocs.length });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Mirror-all failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// NEW: List root menu documents for verification
app.get("/api/menu", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("menu").get();
    const list = (snap.docs || []).map((d) => ({ id: d.id, ...(d.data() || {}) }));
    return res.json(list);
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("List menu failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Special Offers API
// Simple health check for emulator/device connectivity
app.get("/api/health", (req, res) => {
  return res.json({ ok: true, host: HOST, port: PORT, ts: Date.now() });
});

app.get("/api/offers", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("special_offers").get();
    const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
    // Sort by createdAt descending if present
    list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    return res.json(list);
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("List offers failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

app.get("/api/offers/:id", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing offer id" });
    const docSnap = await firestore.collection("special_offers").doc(id).get();
    if (!docSnap.exists) return res.status(404).json({ error: "Offer not found" });
    return res.json({ id, ...(docSnap.data() || {}) });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Get offer failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

app.post("/api/offers", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const title = String((req.body?.title || "")).trim();
    const description = String((req.body?.description || "")).trim();
    if (!title) return res.status(400).json({ error: "Missing offer title" });
    // Optional structured promo targeting by category and percent
    let percent = Number(req.body?.percent);
    if (!Number.isFinite(percent)) percent = undefined;
    if (typeof percent === "number") {
      percent = Math.max(1, Math.min(90, Math.round(percent)));
    }
    const category = (() => {
      const c = req.body?.category;
      if (c == null) return undefined;
      const s = String(c).trim();
      return s ? s : undefined;
    })();

    const payload = {
      title,
      description: description || undefined,
      active: typeof req.body?.active === "boolean" ? !!req.body.active : true,
      createdAt: new Date().toISOString(),
      // Include structured fields when provided
      percent,
      category,
    };
    const ref = await firestore.collection("special_offers").add(payload);
    return res.json({ id: ref.id });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Create offer failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

app.put("/api/offers/:id", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing offer id" });
    const data = req.body || {};
    const update = {};
    if (typeof data.active === "boolean") update.active = !!data.active;
    if (data.title != null) update.title = String(data.title).trim();
    if (data.description != null) update.description = String(data.description).trim();
    // Allow updating structured fields for category-based discounts
    if (data.percent != null) {
      let pct = Number(data.percent);
      if (Number.isFinite(pct)) update.percent = Math.max(1, Math.min(90, Math.round(pct)));
      else update.percent = undefined;
    }
    if (data.category != null) {
      const s = String(data.category).trim();
      update.category = s ? s : undefined;
    }
    await firestore.collection("special_offers").doc(id).set(update, { merge: true });
    return res.json({ id });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Update offer failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

app.delete("/api/offers/:id", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing offer id" });
    await firestore.collection("special_offers").doc(id).delete();
    return res.json({ id });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Delete offer failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Seed sample special offers
app.post("/api/offers/seed", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const items = Array.isArray(req.body?.items) ? req.body.items : [
      { title: "Buy 1 Take 1 Americano", description: "Limited time: second Americano free", category: "Americano", percent: 50 },
      { title: "20% Off Latte", description: "Classic Latte discount", category: "Latte", percent: 20 },
      { title: "Free Upsize Cappuccino", description: "Upgrade to 16oz for free", category: "Cappuccino", percent: 15 },
      { title: "Happy Hour Iced Drinks", description: "3–5 PM: 30% off iced drinks", category: "Iced", percent: 30 },
    ];

    let added = 0, updated = 0;
    for (const item of items) {
      const title = String(item.title || "").trim();
      if (!title) continue;
      const description = String(item.description || "").trim();
      let percent = Number(item.percent);
      percent = Number.isFinite(percent) ? Math.max(1, Math.min(90, Math.round(percent))) : undefined;
      const category = (() => {
        const c = item.category;
        if (c == null) return undefined;
        const s = String(c).trim();
        return s ? s : undefined;
      })();

      // Upsert by title to avoid duplicates
      const q = await firestore.collection("special_offers").where("title", "==", title).get();
      const payload = {
        title,
        description: description || undefined,
        active: true,
        createdAt: new Date().toISOString(),
        percent,
        category,
      };
      if (!q.empty) {
        for (const d of q.docs) {
          await d.ref.set(payload, { merge: true });
          updated++;
        }
      } else {
        await firestore.collection("special_offers").add(payload);
        added++;
      }
    }
    return res.json({ added, updated, total: added + updated });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Seed offers failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Delete a product by id (and its mirrored menu doc)
app.delete("/api/products/:id", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing product id" });
    const ref = firestore.collection("products").doc(id);
    await ref.delete();
    try { await firestore.collection("menu").doc(id).delete(); } catch (_) {}
    // Mirror delete to all users/{uid}/menu/{id} (best-effort, batched)
    try {
      const snapUsers = await firestore.collection("users").get();
      let batch = firestore.batch();
      let ops = 0;
      const MAX_OPS = 450;
      for (const u of (snapUsers.docs || [])) {
        const ud = u.data() || {};
        const uid = String(ud.uid || u.id || "").trim();
        if (!uid) continue;
        const mRef = firestore.collection("users").doc(uid).collection("menu").doc(id);
        batch.delete(mRef);
        ops++;
        if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
      }
      if (ops > 0) await batch.commit();
    } catch (_) {}
    return res.json({ id, deleted: true });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Delete product failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Delete all products by category (and their mirrored menu docs)
app.delete("/api/categories/:category", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    let category = String(req.params.category || "").trim();
    category = stripOuterQuotes(category);
    if (!category) return res.status(400).json({ error: "Missing category" });
    // We only delete explicit category matches; "Uncategorized" (missing field) is not supported
    if (category.toLowerCase() === "uncategorized") {
      return res.status(400).json({ error: "Deleting 'Uncategorized' (missing category field) is not supported" });
    }

    const snap = await firestore.collection("products").where("category", "==", category).get();
    const docs = snap.docs || [];
    if (docs.length === 0) return res.json({ category, deletedProducts: 0, deletedMenuDocs: 0, deletedUserMenuDocs: 0 });

    // Delete product docs and root menu mirrors in batches (throttled)
    const MAX_OPS = DELETE_BATCH_SIZE;
    let batch = firestore.batch();
    let ops = 0;
    let deletedProducts = 0;
    let deletedMenuDocs = 0;
    for (const d of docs) {
      batch.delete(d.ref);
      ops++; deletedProducts++;
      const mRef = firestore.collection("menu").doc(d.id);
      batch.delete(mRef);
      ops++; deletedMenuDocs++;
      if (ops >= MAX_OPS) { await batch.commit(); await sleep(DELETE_BATCH_DELAY_MS); batch = firestore.batch(); ops = 0; }
    }
    if (ops > 0) { await batch.commit(); await sleep(DELETE_BATCH_DELAY_MS); }

    // Delete inventory items tied to this category
    let deletedInventoryDocs = 0;
    try {
      const snapInv = await firestore.collection("inventory").where("type", "==", category).get();
      const invDocs = snapInv.docs || [];
      if (invDocs.length > 0) {
        let bInv = firestore.batch();
        let cInv = 0;
        for (const d of invDocs) {
          bInv.delete(d.ref);
          cInv++; deletedInventoryDocs++;
          if (cInv >= MAX_OPS) { await bInv.commit(); await sleep(DELETE_BATCH_DELAY_MS); bInv = firestore.batch(); cInv = 0; }
        }
        if (cInv > 0) { await bInv.commit(); await sleep(DELETE_BATCH_DELAY_MS); }
      }
    } catch (e) {
      console.warn("Inventory delete for category failed:", e?.message || e);
    }

    // Mirror deletes to all users/{uid}/menu/{id} (best-effort, batched)
    let deletedUserMenuDocs = 0;
    try {
      const snapUsers = await firestore.collection("users").get();
      const userDocs = snapUsers.docs || [];
      let b = firestore.batch();
      let c = 0;
      for (const u of userDocs) {
        const ud = u.data() || {};
        const uid = String(ud.uid || u.id || "").trim();
        if (!uid) continue;
        for (const d of docs) {
          const mRef = firestore.collection("users").doc(uid).collection("menu").doc(d.id);
          b.delete(mRef);
          c++; deletedUserMenuDocs++;
          if (c >= MAX_OPS) { await b.commit(); await sleep(DELETE_BATCH_DELAY_MS); b = firestore.batch(); c = 0; }
        }
      }
      if (c > 0) { await b.commit(); await sleep(DELETE_BATCH_DELAY_MS); }
    } catch (_) {}

    return res.json({ category, deletedProducts, deletedMenuDocs, deletedInventoryDocs, deletedUserMenuDocs });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Delete category failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Seed products in bulk: upsert by name
app.post("/api/products/seed", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: "No items to seed" });
    let added = 0, updated = 0;
    for (const item of items) {
      const name = String(item.name || "").trim();
      if (!name) continue;
      const stock = Number(item.stock || 0);
      const sizes = item.sizes && typeof item.sizes === 'object' ? item.sizes : undefined;
      const category = item.category && String(item.category).trim() ? String(item.category).trim() : undefined;
      const data = { name, stock }; if (sizes) data.sizes = sizes; if (category) data.category = category;
      const q = await firestore.collection("products").where("name", "==", name).get();
      if (!q.empty) {
        for (const d of q.docs) {
          await d.ref.set(data, { merge: true });
          try { await firestore.collection("menu").doc(d.id).set({ ...data, uid: "root", userID: "system", userId: "system" }, { merge: true }); } catch (_) {}
          updated++;
        }
      } else {
        const ref = await firestore.collection("products").add(data);
        try { await firestore.collection("menu").doc(ref.id).set({ ...data, uid: "root", userID: "system", userId: "system" }); } catch (_) {}
        added++;
      }
    }
    return res.json({ added, updated });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Seed products failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Bulk delete all products (and mirrored menu docs) using Admin SDK
app.post("/api/products/delete-all", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("products").get();
    const docs = snap.docs || [];
    const total = docs.length;
    // Use chunked batched writes to stay under Firestore limits (500 ops per batch)
    let batch = firestore.batch();
    let ops = 0;
    const MAX_OPS = 450; // keep safe margin
    for (const d of docs) {
      batch.delete(d.ref); ops++;
      const menuRef = firestore.collection("menu").doc(d.id);
      batch.delete(menuRef); ops++;
      if (ops >= MAX_OPS) {
        await batch.commit();
        batch = firestore.batch();
        ops = 0;
      }
    }
    if (ops > 0) await batch.commit();
    return res.json({ deletedProducts: total });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Bulk delete products failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Deduplicate products by name+category: merge stock into one, delete extras
app.post("/api/products/deduplicate", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("products").get();
    const docs = snap.docs || [];
    const groupsMap = new Map();
    for (const docSnap of docs) {
      const data = docSnap.data() || {};
      const name = String(data.name || "").trim();
      if (!name) continue;
      const categoryRaw = data.category != null ? String(data.category) : "Uncategorized";
      const category = categoryRaw.trim() || "Uncategorized";
      const key = `${name.toLowerCase()}|${category.toLowerCase()}`;
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push({ id: docSnap.id, ref: docSnap.ref, data });
    }
    const groups = Array.from(groupsMap.values()).filter(g => g.length > 1);
    if (!groups.length) return res.json({ groups: 0, updatedKeeps: 0, deletedDocs: 0 });

    const MAX_OPS = 450; // batch safety margin
    let batch = firestore.batch();
    let ops = 0;
    let updatedKeeps = 0;
    let deletedDocs = 0;

    for (const list of groups) {
      // Choose the doc with highest stock to keep
      const sorted = [...list].sort((a, b) => Number(b.data.stock || 0) - Number(a.data.stock || 0));
      const keep = sorted[0];
      const toRemove = sorted.slice(1);
      const mergedStock = list.reduce((acc, it) => acc + Number(it.data.stock || 0), 0);

      // Update keep with merged stock
      batch.update(keep.ref, { stock: mergedStock }); ops++;
      const menuKeepRef = firestore.collection("menu").doc(keep.id);
      batch.set(menuKeepRef, { stock: mergedStock }, { merge: true }); ops++;
      updatedKeeps++;

      // Delete duplicates and mirrored menu docs
      for (const dup of toRemove) {
        batch.delete(dup.ref); ops++;
        const menuDupRef = firestore.collection("menu").doc(dup.id);
        batch.delete(menuDupRef); ops++;
        deletedDocs++;
        if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
      }
    }
    if (ops > 0) await batch.commit();
    return res.json({ groups: groups.length, updatedKeeps, deletedDocs });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Deduplicate products failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Bulk sanitize: remove outer quotes from name/category in products, menu, and users/{uid}/menu
app.post("/api/products/sanitize", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("products").get();
    const docs = snap.docs || [];
    let updated = 0;
    const MAX_OPS = 450;
    let batch = firestore.batch();
    let ops = 0;
    for (const d of docs) {
      const data = d.data() || {};
      const name = stripOuterQuotes(String(data.name || "").trim());
      const category = data.category != null ? stripOuterQuotes(String(data.category || "").trim()) : undefined;
      const updates = {};
      let changed = false;
      if (name && name !== String(data.name || "").trim()) { updates.name = name; changed = true; }
      if (category != null && category !== String(data.category || "").trim()) { updates.category = category; changed = true; }
      if (!changed) continue;
      batch.set(d.ref, updates, { merge: true }); ops++;
      const menuRef = firestore.collection("menu").doc(d.id);
      batch.set(menuRef, updates, { merge: true }); ops++;
      updated++;
      if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
    }
    if (ops > 0) await batch.commit();

    // Mirror sanitized product changes to users/{uid}/menu (best-effort)
    try {
      const snapUsers = await firestore.collection("users").get();
      const userDocs = snapUsers.docs || [];
      for (const d of docs) {
        const data = d.data() || {};
        const name = stripOuterQuotes(String(data.name || "").trim());
        const category = data.category != null ? stripOuterQuotes(String(data.category || "").trim()) : undefined;
        const updates = {};
        let changed = false;
        if (name && name !== String(data.name || "").trim()) { updates.name = name; changed = true; }
        if (category != null && category !== String(data.category || "").trim()) { updates.category = category; changed = true; }
        if (!changed) continue;
        let b = firestore.batch();
        let c = 0;
        for (const u of userDocs) {
          const ud = u.data() || {};
          const uid = String(ud.uid || u.id || "").trim();
          if (!uid) continue;
          const mRef = firestore.collection("users").doc(uid).collection("menu").doc(d.id);
          b.set(mRef, updates, { merge: true });
          c++;
          if (c >= MAX_OPS) { await b.commit(); b = firestore.batch(); c = 0; }
        }
        if (c > 0) await b.commit();
      }
    } catch (_) {}

    // Explicitly sanitize menu collection even if product docs were clean
    let sanitizedMenu = 0;
    try {
      const snapMenu = await firestore.collection("menu").get();
      const menuDocs = snapMenu.docs || [];
      let b = firestore.batch();
      let c = 0;
      for (const md of menuDocs) {
        const data = md.data() || {};
        const currentName = String(data.name || "").trim();
        const currentCategory = data.category != null ? String(data.category || "").trim() : undefined;
        const name = stripOuterQuotes(currentName);
        const category = currentCategory != null ? stripOuterQuotes(currentCategory) : undefined;
        const updates = {};
        let changed = false;
        if (name && name !== currentName) { updates.name = name; changed = true; }
        if (category != null && category !== currentCategory) { updates.category = category; changed = true; }
        if (!changed) continue;
        b.set(md.ref, updates, { merge: true });
        c++;
        sanitizedMenu++;
        if (c >= MAX_OPS) { await b.commit(); b = firestore.batch(); c = 0; }
      }
      if (c > 0) await b.commit();
    } catch (_) {}

    // Mirror sanitized menu changes to users/{uid}/menu (best-effort)
    let sanitizedUserMenus = 0;
    try {
      const snapUsers = await firestore.collection("users").get();
      const userDocs = snapUsers.docs || [];
      const snapMenu = await firestore.collection("menu").get();
      const menuDocs = snapMenu.docs || [];
      for (const md of menuDocs) {
        const data = md.data() || {};
        const currentName = String(data.name || "").trim();
        const currentCategory = data.category != null ? String(data.category || "").trim() : undefined;
        const name = stripOuterQuotes(currentName);
        const category = currentCategory != null ? stripOuterQuotes(currentCategory) : undefined;
        const updates = {};
        let changed = false;
        if (name && name !== currentName) { updates.name = name; changed = true; }
        if (category != null && category !== currentCategory) { updates.category = category; changed = true; }
        if (!changed) continue;
        let b = firestore.batch();
        let c = 0;
        for (const u of userDocs) {
          const ud = u.data() || {};
          const uid = String(ud.uid || u.id || "").trim();
          if (!uid) continue;
          const mRef = firestore.collection("users").doc(uid).collection("menu").doc(md.id);
          b.set(mRef, updates, { merge: true });
          c++;
          if (c >= MAX_OPS) { await b.commit(); b = firestore.batch(); c = 0; }
        }
        if (c > 0) await b.commit();
        sanitizedUserMenus++;
      }
    } catch (_) {}

    return res.json({ sanitizedProducts: updated, sanitizedMenu, sanitizedUserMenus });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Bulk sanitize failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Ingredients inventory endpoints and helpers

// Default portions per canonical ingredient key
// These act as sensible fallbacks when a specific recipe override is not provided.
const DEFAULT_INGREDIENT_PORTIONS = (() => {
  const norm = (s) => sanitizeName(normalizeName(String(s || "").trim()));
  const map = new Map();
  map.set(norm("Espresso beans / ground coffee"), { unit: "g", amount: 18 });
  map.set(norm("Water"), { unit: "ml", amount: 180 });
  map.set(norm("Fresh milk (full cream or whole milk)"), { unit: "ml", amount: 180 });
  map.set(norm("Milk foam"), { unit: "ml", amount: 30 });
  map.set(norm("Sugar / brown sugar syrup"), { unit: "ml", amount: 15 });
  map.set(norm("Sugar syrup"), { unit: "ml", amount: 15 });
  map.set(norm("Vanilla syrup"), { unit: "ml", amount: 15 });
  map.set(norm("Caramel syrup / sauce"), { unit: "ml", amount: 15 });
  map.set(norm("Hazelnut syrup"), { unit: "ml", amount: 15 });
  map.set(norm("Chocolate syrup / cocoa powder"), { unit: "ml", amount: 30 });
  map.set(norm("Matcha powder"), { unit: "g", amount: 3 });
  map.set(norm("Brewed black tea"), { unit: "ml", amount: 200 });
  map.set(norm("Brewed green tea"), { unit: "ml", amount: 200 });
  map.set(norm("Ice cubes"), { unit: "pcs", amount: 6 });
  map.set(norm("Crushed ice"), { unit: "pcs", amount: 8 });
  map.set(norm("Fresh milk / cream base"), { unit: "ml", amount: 150 });
  map.set(norm("Sugar syrup / sweetener"), { unit: "ml", amount: 20 });
  map.set(norm("Whipped cream"), { unit: "ml", amount: 30 });
  map.set(norm("Condensed milk"), { unit: "ml", amount: 30 });
  map.set(norm("Coffee powder or espresso"), { unit: "g", amount: 18 });
  map.set(norm("Cooked white rice"), { unit: "g", amount: 200 });
  map.set(norm("Hotdog"), { unit: "pcs", amount: 1 });
  map.set(norm("Hungarian sausage"), { unit: "pcs", amount: 1 });
  map.set(norm("Cooking oil"), { unit: "ml", amount: 10 });
  map.set(norm("Butter"), { unit: "g", amount: 5 });
  map.set(norm("Butter / margarine"), { unit: "g", amount: 5 });
  map.set(norm("Ketchup"), { unit: "ml", amount: 10 });
  map.set(norm("Mayonnaise"), { unit: "ml", amount: 10 });
  map.set(norm("Mustard"), { unit: "ml", amount: 10 });
  map.set(norm("Frozen potato fries"), { unit: "g", amount: 150 });
  map.set(norm("Cheese powder"), { unit: "g", amount: 5 });
  map.set(norm("BBQ powder"), { unit: "g", amount: 5 });
  map.set(norm("Sour cream powder"), { unit: "g", amount: 5 });
  map.set(norm("Salt"), { unit: "g", amount: 2 });
  map.set(norm("Sandwich bun / hotdog bun"), { unit: "pcs", amount: 1 });
  map.set(norm("Lettuce"), { unit: "g", amount: 20 });
  map.set(norm("Chocolate syrup"), { unit: "ml", amount: 30 });
  map.set(norm("Carbonated water (for soda variant)"), { unit: "ml", amount: 200 });
  map.set(norm("Biscoff syrup / spread"), { unit: "ml", amount: 20 });
  map.set(norm("Crushed biscuits (biscoff/oreo)"), { unit: "g", amount: 10 });
  map.set(norm("Java chips (choco chips or cookie bits)"), { unit: "g", amount: 20 });
  map.set(norm("Oreo crumbs"), { unit: "g", amount: 20 });
  map.set(norm("Peach syrup"), { unit: "ml", amount: 20 });
  map.set(norm("Lychee syrup"), { unit: "ml", amount: 20 });
  map.set(norm("Green apple syrup"), { unit: "ml", amount: 20 });
  map.set(norm("Blueberry syrup"), { unit: "ml", amount: 20 });
  map.set(norm("Strawberry syrup"), { unit: "ml", amount: 20 });
  map.set(norm("Honeydew syrup / flavoring"), { unit: "ml", amount: 20 });
  // Snacks / Others
  map.set(norm("Siomai (fried or steamed)"), { unit: "pcs", amount: 3 });
  return map;
})();

// Atomic recipe-based ingredient deduction helpers
function stableStringify(obj) {
  try {
    const replacer = (key, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const sorted = {};
        for (const k of Object.keys(value).sort()) sorted[k] = value[k];
        return sorted;
      }
      return value;
    };
    return JSON.stringify(obj, replacer);
  } catch (_) {
    return JSON.stringify(obj);
  }
}

function buildAliasGroups() {
  return [
    ["espresso beans / ground coffee", "espresso", "espresso beans", "ground coffee", "coffee"],
    ["water", "hot water", "cold water", "ice water"],
    ["fresh milk (full cream or whole milk)", "milk", "fresh milk", "whole milk"],
    ["condensed milk", "condensed milk", "sweetened condensed milk"],
    ["milk foam", "milk foam", "foam"],
    ["whipped cream", "whipped cream", "cream", "whipped"],
    ["sugar / brown sugar syrup", "sugar", "brown sugar", "brown sugar syrup", "sugar syrup"],
    ["vanilla syrup", "vanilla syrup", "vanila syrup", "vanilla"],
    ["caramel syrup / sauce", "caramel syrup", "caramel sauce", "caramel"],
    ["hazelnut syrup", "hazelnut syrup", "hazelnut"],
    ["chocolate syrup / cocoa powder", "chocolate syrup", "cocoa powder", "chocolate"],
    ["matcha powder", "matcha powder", "matcha"],
    ["tea leaves", "tea leaves", "tea", "black tea", "brewed black tea", "brewed green tea"],
    // --- Savory items & sandwiches ---
    ["hotdog", "hotdog", "hot dog", "hotdogs", "hot dogs"],
    ["hungarian sausage", "hungarian sausage", "hungarian sausages", "hungarian", "hungarian hotdog", "hungarian hot dog"],
    ["sandwich bun / hotdog bun", "sandwich bun", "hotdog bun", "hot dog bun", "bun"],
    ["siomai (fried or steamed)", "siomai", "shumai", "shaomai"],
    ["ice cubes", "ice", "ice cube", "ice cubes"],
    ["crushed ice", "crushed ice", "shaved ice"],
  ];
}

async function buildIngredientAndInventoryMaps() {
  const norm = (s) => sanitizeName(normalizeName(String(s || '').trim()));
  const ingByNorm = new Map();
  const invByNorm = new Map();
  try {
    const snapIngs = await firestore.collection('ingredients').get();
    for (const d of (snapIngs.docs || [])) {
      const data = d.data() || {};
      const nm = String(data.name || '').trim();
      if (!nm) continue;
      ingByNorm.set(norm(nm), d.ref);
    }
  } catch (_) {}
  try {
    const snapInv = await firestore.collection('inventory').get();
    for (const d of (snapInv.docs || [])) {
      const data = d.data() || {};
      const nm = String(data.name || '').trim();
      if (!nm) continue;
      invByNorm.set(norm(nm), d.ref);
    }
  } catch (_) {}
  return { ingByNorm, invByNorm, aliasGroups: buildAliasGroups() };
}

function resolveRefByKey(targetKey, byNorm, aliasGroups) {
  const direct = byNorm.get(targetKey);
  if (direct) return direct;
  for (const g of aliasGroups) {
    const set = new Set(g.map((x) => sanitizeName(normalizeName(x))));
    if (set.has(targetKey)) {
      for (const alias of g) {
        const r = byNorm.get(sanitizeName(normalizeName(alias)));
        if (r) return r;
      }
    }
  }
  return null;
}

async function getRecipeForProduct({ name, productId }) {
  if (!firestore) return null;
  const tryDocs = [];
  try {
    if (productId) {
      let qs = await firestore.collection('recipes').where('productId', '==', productId).get();
      if (!qs.empty) tryDocs.push(...qs.docs);
      if (tryDocs.length === 0) {
        qs = await firestore.collection('recipes').where('product_id', '==', productId).get();
        if (!qs.empty) tryDocs.push(...qs.docs);
      }
    }
  } catch (_) {}
  try {
    if (!productId && name) {
      let qs = await firestore.collection('recipes').where('productName', '==', name).get();
      if (!qs.empty) tryDocs.push(...qs.docs);
      if (tryDocs.length === 0) {
        qs = await firestore.collection('recipes').where('name', '==', name).get();
        if (!qs.empty) tryDocs.push(...qs.docs);
      }
    }
  } catch (_) {}
  // Fallback: if no recipe document is found, derive a sensible recipe
  // from product/menu ingredients or name-based defaults so completion
  // still deducts inventory using DEFAULT_INGREDIENT_PORTIONS.
  if (tryDocs.length === 0) {
    let ingredientsList = [];
    const pickNames = (arr) => {
      const out = [];
      for (const it of Array.isArray(arr) ? arr : []) {
        if (typeof it === 'string') {
          const nm = String(it).trim();
          if (nm) out.push({ name: nm });
        } else if (it && typeof it === 'object') {
          const nm = String(it.name || '').trim();
          if (nm) out.push({ name: nm });
        }
      }
      return out;
    };
    try {
      if (productId) {
        const pRef = firestore.collection('products').doc(String(productId));
        const pSnap = await pRef.get();
        if (pSnap.exists) {
          const pdata = pSnap.data() || {};
          ingredientsList = pickNames(pdata.ingredients);
          if (!ingredientsList.length) {
            const nm = String(pdata.name || '').trim();
            if (nm) ingredientsList = pickNames(deriveIngredientsForProductName(nm));
          }
        }
        if (!ingredientsList.length) {
          const mRef = firestore.collection('menu').doc(String(productId));
          const mSnap = await mRef.get();
          if (mSnap.exists) {
            const mdata = mSnap.data() || {};
            ingredientsList = pickNames(mdata.ingredients);
          }
        }
      }
    } catch (_) {}
    try {
      if (!ingredientsList.length && name) {
        let qs = await firestore.collection('products').where('name', '==', String(name)).get();
        if (!qs.empty) {
          const d = qs.docs[0];
          const pdata = d.data() || {};
          ingredientsList = pickNames(pdata.ingredients);
          if (!ingredientsList.length) {
            const nm = String(pdata.name || name || '').trim();
            if (nm) ingredientsList = pickNames(deriveIngredientsForProductName(nm));
          }
        }
        if (!ingredientsList.length) {
          qs = await firestore.collection('menu').where('name', '==', String(name)).get();
          if (!qs.empty) {
            const d = qs.docs[0];
            const mdata = d.data() || {};
            ingredientsList = pickNames(mdata.ingredients);
          }
        }
      }
    } catch (_) {}
    if (!ingredientsList.length) {
      ingredientsList = pickNames(deriveIngredientsForProductName(name));
    }
    const data = {
      productId: productId || '',
      productName: name || '',
      ingredients: ingredientsList,
    };
    return { ref: null, data };
  }
  const d = tryDocs[0];
  const data = d.data() || {};
  const ingredients = Array.isArray(data.ingredients) ? data.ingredients : [];
  return { ref: d.ref, data: { productId: productId || data.productId || data.product_id || '', productName: name || data.productName || data.name || '', ingredients } };
}

function normalizeRecipeIngredients(rawIngredients) {
  const out = [];
  const norm = (s) => sanitizeName(normalizeName(String(s || '').trim()));
  for (const ing of (rawIngredients || [])) {
    if (typeof ing === 'string') {
      const key = norm(canonicalIngredientKey(ing));
      const def = DEFAULT_INGREDIENT_PORTIONS.get(key) || { unit: 'unit', amount: 1 };
      out.push({ key, name: canonicalIngredientPrettyName(key), unit: def.unit, amount: Number(def.amount || 1) });
      continue;
    }
    if (ing && typeof ing === 'object') {
      const pretty = String(ing.name || '').trim();
      if (!pretty) continue;
      const key = norm(canonicalIngredientKey(pretty));
      const unit = String(ing.unit || (DEFAULT_INGREDIENT_PORTIONS.get(key)?.unit || 'unit'));
      const amount = Number(ing.amount ?? ing.quantity ?? DEFAULT_INGREDIENT_PORTIONS.get(key)?.amount ?? 1);
      out.push({ key, name: canonicalIngredientPrettyName(key), unit, amount });
    }
  }
  return out;
}

async function computeRecipeDeductionPlan(items) {
  const norm = (s) => sanitizeName(normalizeName(String(s || '').trim()));
  const plan = new Map(); // key -> { name, unit, total }
  for (const it of (Array.isArray(items) ? items : [])) {
    const qty = Number(it && (it.quantity || 1));
    const name = String((it && (it.name || it.productName || (it.product && it.product.name))) || '').trim();
    const pid = String((it && (it.productId || it.product_id || (it.product && (it.product.id || it.product.docId)) || it.menuId || it.id)) || '').trim();
    if ((!name && !pid) || qty <= 0) continue;
    const recipe = await getRecipeForProduct({ name, productId: pid });
    if (!recipe || !recipe.data || !Array.isArray(recipe.data.ingredients) || recipe.data.ingredients.length === 0) {
      // Only deduct for items that have recipes in the Recipes table
      continue;
    }
    const normalized = normalizeRecipeIngredients(recipe.data.ingredients);
    for (const part of normalized) {
      // Only count measurable common units
      const unit = String(part.unit || '').toLowerCase();
      if (!['ml', 'g', 'pcs'].includes(unit)) continue;
      const add = Number(part.amount || 0) * qty;
      if (add <= 0) continue;
      const prev = plan.get(part.key);
      if (prev) plan.set(part.key, { name: part.name, unit: unit, total: Number(prev.total || 0) + add });
      else plan.set(part.key, { name: part.name, unit: unit, total: add });
    }
  }
  return plan;
}

async function applyDeductionPlanAtomic(orderRef, orderId, userId, newPlanMap) {
  const { ingByNorm, invByNorm, aliasGroups } = await buildIngredientAndInventoryMaps();
  const FieldValue = admin && admin.firestore ? admin.firestore.FieldValue : null;
  const planObj = {};
  for (const [k, v] of newPlanMap.entries()) planObj[k] = { name: v.name, unit: v.unit, total: v.total };
  const signature = stableStringify(planObj);
  const warnings = [];
  
  // Capture updates to emit via Socket.IO after transaction
  let updatesToEmit = [];

  await firestore.runTransaction(async (tx) => {
    updatesToEmit = []; // Reset on retry
    const snap = await tx.get(orderRef);
    const data = snap.exists ? (snap.data() || {}) : {};
    const prevObj = data.recipe_deduction_plan || {};
    const prevSig = String(data.recipe_deduction_signature || '');
    const prevMap = new Map(Object.entries(prevObj || {}).map(([k, v]) => [k, { name: String(v.name || ''), unit: String(v.unit || 'unit'), total: Number(v.total || 0) }]));

    // Compute delta = new - prev per key
    const allKeys = new Set([ ...Array.from(prevMap.keys()), ...Array.from(newPlanMap.keys()) ]);
    const deltas = new Map(); // key -> delta (positive means deduct; negative means credit back)
    for (const key of allKeys) {
      const next = Number((newPlanMap.get(key) || {}).total || 0);
      const prev = Number((prevMap.get(key) || {}).total || 0);
      const delta = next - prev;
      if (delta !== 0) deltas.set(key, delta);
    }

    // Apply deltas across ingredients and inventory docs atomically
    for (const [key, delta] of deltas.entries()) {
      const ingRef = resolveRefByKey(key, ingByNorm, aliasGroups);
      const invRef = resolveRefByKey(key, invByNorm, aliasGroups);
      if (!ingRef && !invRef) continue;
      const applyOne = async (ref) => {
        if (!ref) return;
        const ds = await tx.get(ref);
        const dd = ds.exists ? (ds.data() || {}) : {};
        const cur = Number(dd.stock || 0);
        const next = delta >= 0 ? Math.max(0, cur - delta) : cur + Math.abs(delta);
        tx.update(ref, { stock: next });

        updatesToEmit.push({
          id: ref.id,
          name: dd.name || planObj[key]?.name || key,
          stock: next,
          unit: dd.unit
        });

        const thr = Number(dd.threshold || 0);
        if (next === 0) warnings.push(`${String(dd.name || planObj[key]?.name || key)} is out of stock.`);
        else if (thr > 0 && next <= thr) warnings.push(`${String(dd.name || planObj[key]?.name || key)} is running low (${next} <= ${thr}).`);
      };
      if (ingRef) await applyOne(ingRef);
      if (invRef && (!ingRef || invRef.path !== ingRef.path)) await applyOne(invRef);
    }

    // Update order doc with new plan and signature; mark deduction applied if any delta
    const didChange = deltas.size > 0;
    const updatePayload = {
      recipe_deduction_plan: planObj,
      recipe_deduction_signature: signature,
      ingredients_deducted: didChange ? true : (snap.exists ? !!data.ingredients_deducted : false),
      deduction_checked_at: new Date().toISOString(),
    };
    tx.set(orderRef, updatePayload, { merge: true });
    if (userId) {
      try {
        const userOrderRef = firestore.collection('users').doc(String(userId)).collection('orders').doc(String(orderId));
        tx.set(userOrderRef, updatePayload, { merge: true });
      } catch (_) {}
    }
  });

  // Emit updates via Socket.IO
  if (updatesToEmit.length > 0 && typeof io !== 'undefined') {
    try {
      io.emit('inventory-update', updatesToEmit);
    } catch (e) {
      console.warn("Failed to emit inventory update:", e);
    }
  }

  // Mirror updated ingredient stocks to RTDB after transaction (best-effort, non-atomic)
  try {
    if (rtdb) {
      for (const [key, v] of newPlanMap.entries()) {
        const ingRef = resolveRefByKey(key, ingByNorm, aliasGroups);
        if (!ingRef) continue;
        const ds = await ingRef.get();
        const ddata = ds.exists ? (ds.data() || {}) : {};
        const nm2 = String(ddata.name || v.name || '').trim();
        const clean = {
          id: ingRef.id,
          name: nm2,
          unit: String(ddata.unit || v.unit || 'unit'),
          stock: Number(ddata.stock ?? 0),
          threshold: Number(ddata.threshold ?? 0),
          updated_at: new Date().toISOString(),
        };
        const key2 = sanitizeName(normalizeName(nm2));
        await rtdb.ref(`ingredients/${ingRef.id}`).set(clean);
        await rtdb.ref(`ingredients_by_name/${key2}`).set(clean);
      }
    }
  } catch (_) {}

  return { signature, warnings };
}

async function applyRecipeDeductionsFromOrder(orderRef, orderData) {
  const items = Array.isArray(orderData?.items) ? orderData.items : [];
  const userId = String(orderData?.userId || '').trim();
  const orderId = orderRef.id;
  const plan = await computeRecipeDeductionPlan(items);
  const { warnings } = await applyDeductionPlanAtomic(orderRef, orderId, userId, plan);
  if (warnings.length) {
    try {
      await orderRef.set({ deduction_warnings: warnings, last_warning_at: new Date().toISOString() }, { merge: true });
      if (userId) {
        await firestore.collection('users').doc(String(userId)).collection('orders').doc(String(orderId)).set({ deduction_warnings: warnings, last_warning_at: new Date().toISOString() }, { merge: true });
      }
    } catch (_) {}
  }
}

function deriveIngredientsForProductName(rawName) {
  try {
    const name = String(rawName || "").trim();
    const t = sanitizeName(normalizeName(name));
    const list = [];
    // Use ingredient names aligned with admin UI
    if (/\bamericano\b/.test(t)) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" }, { name: "Water", unit: "ml" });
    }
    if (/\blatte\b/.test(t)) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" }, { name: "Fresh milk (full cream or whole milk)", unit: "ml" }, { name: "Milk foam", unit: "ml" });
    }
    if (/\bcappuccino\b/.test(t)) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" }, { name: "Fresh milk (full cream or whole milk)", unit: "ml" }, { name: "Milk foam", unit: "ml" });
    }
    if (/\bmocha\b/.test(t)) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" }, { name: "Fresh milk (full cream or whole milk)", unit: "ml" }, { name: "Chocolate syrup / cocoa powder", unit: "ml" });
    }
    if (/\bespresso\b/.test(t)) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" });
    }
    if (/\bcold\s*brew\b/.test(t)) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" }, { name: "Water", unit: "ml" });
    }
    if (/\bflat\s*white\b/.test(t)) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" }, { name: "Fresh milk (full cream or whole milk)", unit: "ml" });
    }
    if (/\bmacchiato\b/.test(t)) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" }, { name: "Milk foam", unit: "ml" });
    }
    // Flavor syrups and additions
    if (/\bcaramel\b/.test(t)) list.push({ name: "Caramel syrup / sauce", unit: "ml" });
    if (/\bvanilla\b/.test(t)) list.push({ name: "Vanilla syrup", unit: "ml" });
    if (/\bhazelnut\b/.test(t)) list.push({ name: "Hazelnut syrup", unit: "ml" });
    if (/\bmatcha\b/.test(t)) list.push({ name: "Matcha powder", unit: "g" }, { name: "Fresh milk", unit: "ml" }, { name: "Ice cubes", unit: "pcs" }, { name: "Sugar syrup", unit: "ml" });
    if (/\btea\b/.test(t)) list.push({ name: "Water", unit: "ml" });
    if (/\bwhipped\b/.test(t) || /\bcream\b/.test(t)) list.push({ name: "Whipped cream", unit: "ml" });
    if (/\bsugar\b/.test(t)) list.push({ name: "Sugar / brown sugar syrup", unit: "ml" });

    // ===== Fruit Tea & Non-Coffee Bases =====
    if (/\bfruit\s*tea\b/.test(t) || /\btea\b/.test(t)) {
      if (/\bgreen\s*tea\b/.test(t)) list.push({ name: "Brewed green tea", unit: "ml" }); else list.push({ name: "Brewed black tea", unit: "ml" });
      list.push({ name: "Sugar syrup", unit: "ml" }, { name: "Ice cubes", unit: "pcs" }, { name: "Water", unit: "ml" });
    }
    if (/\bpeach\b/.test(t)) list.push({ name: "Peach syrup", unit: "ml" });
    if (/\blychee\b/.test(t)) list.push({ name: "Lychee syrup", unit: "ml" });
    if (/\bgreen\s*apple\b/.test(t)) list.push({ name: "Green apple syrup", unit: "ml" });
    if (/\bblueberry\b/.test(t)) list.push({ name: "Blueberry syrup", unit: "ml" });
    if (/\bstrawberry\b/.test(t)) list.push({ name: "Strawberry syrup", unit: "ml" });
    if (/\bsoda\b|\bcarbonated\b/.test(t)) list.push({ name: "Carbonated water (for soda variant)", unit: "ml" });

    // ===== Frappe (Blended Series) =====
    if (/\bfrappe\b/.test(t) || /\bblended\b/.test(t)) {
      list.push({ name: "Crushed ice", unit: "pcs" }, { name: "Fresh milk / cream base", unit: "ml" }, { name: "Sugar syrup / sweetener", unit: "ml" }, { name: "Whipped cream", unit: "ml" });
      if (/\bchoco|chocolate\b/.test(t)) list.push({ name: "Chocolate syrup", unit: "ml" });
      if (/\bcaramel\b/.test(t)) list.push({ name: "Caramel syrup", unit: "ml" });
      if (/\bstrawberry\b/.test(t)) list.push({ name: "Strawberry syrup", unit: "ml" });
      if (/\bblueberry\b/.test(t)) list.push({ name: "Blueberry syrup", unit: "ml" });
      if (/\bhoneydew\b/.test(t)) list.push({ name: "Honeydew syrup / flavoring", unit: "ml" });
      if (/\bjava\b|\bchips\b/.test(t)) list.push({ name: "Java chips (choco chips or cookie bits)", unit: "g" });
      if (/\boreo\b/.test(t)) list.push({ name: "Oreo crumbs", unit: "g" });
      if (/\bcoffee\b/.test(t)) list.push({ name: "Coffee powder or espresso", unit: "g" });
    }

    // ===== Rice Meals =====
    if (/\brice\b/.test(t)) list.push({ name: "Cooked white rice", unit: "g" });
    if (/\bhotdog\b/.test(t)) list.push({ name: "Hotdog", unit: "pcs" });
    if (/\bhungarian\b|\bsausage\b/.test(t)) list.push({ name: "Hungarian sausage", unit: "pcs" });
    if (/\brice\b|\bhotdog\b|\bhungarian\b|\bsausage\b/.test(t)) {
      list.push({ name: "Cooking oil", unit: "ml" }, { name: "Butter", unit: "g" });
      if (/\bketchup\b/.test(t)) list.push({ name: "Ketchup", unit: "ml" });
      if (/\bmayonnaise\b|\bmayo\b/.test(t)) list.push({ name: "Mayonnaise", unit: "ml" });
      if (/\bmustard\b/.test(t)) list.push({ name: "Mustard", unit: "ml" });
    }

    // ===== Snacks – Fries =====
    if (/\bfries\b|\bfrench\s*fries\b/.test(t)) {
      list.push({ name: "Frozen potato fries", unit: "g" }, { name: "Cooking oil", unit: "ml" });
      if (/\bcheese\b/.test(t)) list.push({ name: "Cheese powder", unit: "g" });
      if (/\bbbq\b/.test(t)) list.push({ name: "BBQ powder", unit: "g" });
      if (/\bsour\s*cream\b/.test(t)) list.push({ name: "Sour cream powder", unit: "g" });
      list.push({ name: "Salt", unit: "g" });
    }

    // ===== Sandwiches =====
    if (/\bsandwich\b/.test(t) || /\bhotdog\s*sandwich\b/.test(t) || /\bhungarian\s*sandwich\b/.test(t)) {
      list.push({ name: "Sandwich bun / hotdog bun", unit: "pcs" });
      if (/\bhotdog\b/.test(t)) list.push({ name: "Hotdog", unit: "pcs" });
      if (/\bhungarian\b/.test(t)) list.push({ name: "Hungarian sausage", unit: "pcs" });
      if (/\bsiomai\b/.test(t)) list.push({ name: "Siomai (fried or steamed)", unit: "pcs" });
      list.push({ name: "Lettuce", unit: "g" }, { name: "Ketchup", unit: "ml" }, { name: "Mayonnaise", unit: "ml" }, { name: "Butter / margarine", unit: "g" });
    }

    // ===== Snacks – Siomai =====
    // Ensure standalone siomai orders deduct siomai pieces
    if (/\bsiomai\b/.test(t)) {
      list.push({ name: "Siomai (fried or steamed)", unit: "pcs" });
    }

    // ===== Others / Add-ons =====
    if (/\bice\b/.test(t)) list.push({ name: "Ice cubes", unit: "pcs" });
    if (/\bmacchiato\b/.test(t)) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" }, { name: "Milk foam", unit: "ml" });
    }
    // Flavor syrups and additions
    if (/\bcaramel\b/.test(t)) list.push({ name: "Caramel syrup / sauce", unit: "ml" });
    if (/\bvanilla\b/.test(t)) list.push({ name: "Vanilla syrup", unit: "ml" });
    if (/\bhazelnut\b/.test(t)) list.push({ name: "Hazelnut syrup", unit: "ml" });
    if (/\bmatcha\b/.test(t)) list.push({ name: "Matcha powder", unit: "g" }, { name: "Fresh milk (full cream or whole milk)", unit: "ml" });
    if (/\btea\b/.test(t)) list.push({ name: "Water", unit: "ml" });
    if (/\bwhipped\b/.test(t) || /\bcream\b/.test(t)) list.push({ name: "Whipped cream", unit: "ml" });
    if (/\bsugar\b/.test(t)) list.push({ name: "Sugar / brown sugar syrup", unit: "ml" });

    // Deduplicate by name and apply recipe-specific portions
    const byName = new Map();
    const norm = (s) => sanitizeName(normalizeName(String(s || "").trim()));

    // Recipe overrides per product type
    const recipePortions = (() => {
      const m = new Map();
      if (/\bamericano\b/.test(t)) {
        m.set(norm("Espresso beans / ground coffee"), { unit: "g", amount: 18 });
        m.set(norm("Water"), { unit: "ml", amount: 180 });
      }
      if (/\blatte\b/.test(t)) {
        m.set(norm("Espresso beans / ground coffee"), { unit: "g", amount: 18 });
        m.set(norm("Fresh milk (full cream or whole milk)"), { unit: "ml", amount: 180 });
        m.set(norm("Milk foam"), { unit: "ml", amount: 30 });
      }
      if (/\bcappuccino\b/.test(t)) {
        m.set(norm("Espresso beans / ground coffee"), { unit: "g", amount: 18 });
        m.set(norm("Fresh milk (full cream or whole milk)"), { unit: "ml", amount: 120 });
        m.set(norm("Milk foam"), { unit: "ml", amount: 60 });
      }
      if (/\bmocha\b/.test(t)) {
        m.set(norm("Espresso beans / ground coffee"), { unit: "g", amount: 18 });
        m.set(norm("Fresh milk (full cream or whole milk)"), { unit: "ml", amount: 180 });
        m.set(norm("Chocolate syrup / cocoa powder"), { unit: "ml", amount: 30 });
      }
      if (/\bespresso\b/.test(t)) {
        m.set(norm("Espresso beans / ground coffee"), { unit: "g", amount: 18 });
      }
      if (/\bflat\s*white\b/.test(t)) {
        m.set(norm("Espresso beans / ground coffee"), { unit: "g", amount: 18 });
        m.set(norm("Fresh milk (full cream or whole milk)"), { unit: "ml", amount: 150 });
      }
      if (/\bmacchiato\b/.test(t)) {
        m.set(norm("Espresso beans / ground coffee"), { unit: "g", amount: 18 });
        m.set(norm("Milk foam"), { unit: "ml", amount: 30 });
      }
      if (/\bspanish\s*latte\b/.test(t)) {
        m.set(norm("Espresso beans / ground coffee"), { unit: "g", amount: 18 });
        m.set(norm("Fresh milk (full cream or whole milk)"), { unit: "ml", amount: 150 });
        m.set(norm("Condensed milk"), { unit: "ml", amount: 30 });
      }
      if (/\bmatcha\b/.test(t)) {
        m.set(norm("Matcha powder"), { unit: "g", amount: 3 });
        m.set(norm("Fresh milk (full cream or whole milk)"), { unit: "ml", amount: 180 });
        m.set(norm("Sugar syrup"), { unit: "ml", amount: 15 });
        m.set(norm("Ice cubes"), { unit: "pcs", amount: 6 });
      }
      if (/\bfruit\s*tea\b/.test(t) || /\btea\b/.test(t)) {
        const teaKey = /\bgreen\s*tea\b/.test(t) ? norm("Brewed green tea") : norm("Brewed black tea");
        m.set(teaKey, { unit: "ml", amount: 200 });
        m.set(norm("Sugar syrup"), { unit: "ml", amount: 15 });
        m.set(norm("Ice cubes"), { unit: "pcs", amount: 6 });
        m.set(norm("Water"), { unit: "ml", amount: 50 });
      }
      if (/\bfrappe\b/.test(t) || /\bblended\b/.test(t)) {
        m.set(norm("Crushed ice"), { unit: "pcs", amount: 8 });
        m.set(norm("Fresh milk / cream base"), { unit: "ml", amount: 150 });
        m.set(norm("Sugar syrup / sweetener"), { unit: "ml", amount: 20 });
        m.set(norm("Whipped cream"), { unit: "ml", amount: 30 });
        if (/\bchoco|chocolate\b/.test(t)) m.set(norm("Chocolate syrup"), { unit: "ml", amount: 30 });
        if (/\bcaramel\b/.test(t)) m.set(norm("Caramel syrup / sauce"), { unit: "ml", amount: 30 });
        if (/\bstrawberry\b/.test(t)) m.set(norm("Strawberry syrup"), { unit: "ml", amount: 30 });
        if (/\bblueberry\b/.test(t)) m.set(norm("Blueberry syrup"), { unit: "ml", amount: 30 });
        if (/\bhoneydew\b/.test(t)) m.set(norm("Honeydew syrup / flavoring"), { unit: "ml", amount: 20 });
        if (/\bjava\b|\bchips\b/.test(t)) m.set(norm("Java chips (choco chips or cookie bits)"), { unit: "g", amount: 20 });
        if (/\boreo\b/.test(t)) m.set(norm("Oreo crumbs"), { unit: "g", amount: 20 });
        if (/\bcoffee\b/.test(t)) m.set(norm("Coffee powder or espresso"), { unit: "g", amount: 18 });
      }
      if (/\brice\b/.test(t) || /\bhotdog\b/.test(t) || /\bhungarian\b/.test(t) || /\bsausage\b/.test(t)) {
        if (/\brice\b/.test(t)) m.set(norm("Cooked white rice"), { unit: "g", amount: 200 });
        if (/\bhotdog\b/.test(t)) m.set(norm("Hotdog"), { unit: "pcs", amount: 1 });
        if (/\bhungarian\b|\bsausage\b/.test(t)) m.set(norm("Hungarian sausage"), { unit: "pcs", amount: 1 });
        m.set(norm("Cooking oil"), { unit: "ml", amount: 10 });
        m.set(norm("Butter"), { unit: "g", amount: 5 });
        if (/\bketchup\b/.test(t)) m.set(norm("Ketchup"), { unit: "ml", amount: 10 });
        if (/\bmayonnaise\b|\bmayo\b/.test(t)) m.set(norm("Mayonnaise"), { unit: "ml", amount: 10 });
        if (/\bmustard\b/.test(t)) m.set(norm("Mustard"), { unit: "ml", amount: 10 });
      }
      if (/\bfries\b|\bfrench\s*fries\b/.test(t)) {
        m.set(norm("Frozen potato fries"), { unit: "g", amount: 150 });
        m.set(norm("Cooking oil"), { unit: "ml", amount: 20 });
        if (/\bcheese\b/.test(t)) m.set(norm("Cheese powder"), { unit: "g", amount: 5 });
        if (/\bbbq\b/.test(t)) m.set(norm("BBQ powder"), { unit: "g", amount: 5 });
        if (/\bsour\s*cream\b/.test(t)) m.set(norm("Sour cream powder"), { unit: "g", amount: 5 });
        m.set(norm("Salt"), { unit: "g", amount: 2 });
      }
      if (/\bsandwich\b/.test(t) || /\bhotdog\s*sandwich\b/.test(t) || /\bhungarian\s*sandwich\b/.test(t)) {
        m.set(norm("Sandwich bun / hotdog bun"), { unit: "pcs", amount: 1 });
        if (/\bhotdog\b/.test(t)) m.set(norm("Hotdog"), { unit: "pcs", amount: 1 });
        if (/\bhungarian\b/.test(t)) m.set(norm("Hungarian sausage"), { unit: "pcs", amount: 1 });
        if (/\bsiomai\b/.test(t)) m.set(norm("Siomai (fried or steamed)"), { unit: "pcs", amount: 3 });
        m.set(norm("Lettuce"), { unit: "g", amount: 20 });
        m.set(norm("Ketchup"), { unit: "ml", amount: 10 });
        m.set(norm("Mayonnaise"), { unit: "ml", amount: 10 });
        m.set(norm("Butter / margarine"), { unit: "g", amount: 5 });
      }
      // Standalone siomai
      if (/\bsiomai\b/.test(t)) {
        m.set(norm("Siomai (fried or steamed)"), { unit: "pcs", amount: 3 });
      }
      if (/\bsoda\b|\bcarbonated\b/.test(t)) {
        m.set(norm("Carbonated water (for soda variant)"), { unit: "ml", amount: 200 });
      }
      return m;
    })();

    for (const ing of list) {
      const nm = String(ing.name || "").trim();
      if (!nm) continue;
      const key = norm(nm);
      const unit = ing.unit || (DEFAULT_INGREDIENT_PORTIONS.get(key)?.unit || "unit");
      const override = recipePortions.get(key);
      const fallback = DEFAULT_INGREDIENT_PORTIONS.get(key);
      const amount = Number((override?.amount ?? fallback?.amount ?? 1));
      const prev = byName.get(key);
      if (prev) {
        byName.set(key, { name: nm, unit: unit, amount: Number(prev.amount || 0) + amount });
      } else {
        byName.set(key, { name: nm, unit: unit, amount });
      }
    }
    return Array.from(byName.values());
  } catch (_) {
    return [];
  }
}

function deriveDefaultIngredientsForCategory(rawCategory) {
  try {
    const cat = String(rawCategory || "").trim().toLowerCase();
    const list = [];
    if (!cat) return list;
    // Category-driven defaults
    if (cat.includes('milk series') || cat.includes('matcha & milk series')) {
      list.push({ name: "Fresh milk (full cream or whole milk)", unit: "ml" }, { name: "Sugar syrup", unit: "ml" }, { name: "Ice cubes", unit: "pcs" });
    }
    if (cat.includes('espresso') || cat.includes('hot coffees')) {
      list.push({ name: "Espresso beans / ground coffee", unit: "g" });
    }
    if (cat.includes('fruit tea') || cat.includes('non-coffee') || cat.includes('fruit soda')) {
      list.push({ name: "Brewed black tea", unit: "ml" }, { name: "Sugar syrup", unit: "ml" }, { name: "Ice cubes", unit: "pcs" }, { name: "Water", unit: "ml" });
      if (cat.includes('soda')) list.push({ name: "Carbonated water (for soda variant)", unit: "ml" });
    }
    if (cat.includes('frappe') || cat.includes('blended')) {
      list.push({ name: "Crushed ice", unit: "pcs" }, { name: "Fresh milk / cream base", unit: "ml" }, { name: "Sugar syrup / sweetener", unit: "ml" }, { name: "Whipped cream", unit: "ml" });
    }
    if (cat.includes('matcha')) {
      list.push({ name: "Matcha powder", unit: "g" }, { name: "Fresh milk", unit: "ml" }, { name: "Sugar syrup", unit: "ml" }, { name: "Ice cubes", unit: "pcs" });
    }
    if (cat.includes('biscoff')) {
      list.push({ name: "Biscoff syrup / spread", unit: "ml" }, { name: "Fresh milk (full cream or whole milk)", unit: "ml" }, { name: "Sugar syrup", unit: "ml" }, { name: "Whipped cream", unit: "ml" }, { name: "Crushed biscuits (biscoff/oreo)", unit: "g" });
    }
    return list;
  } catch (_) {
    return [];
  }
}

// Canonical ingredient key mapping to merge synonyms
function canonicalIngredientKey(rawName) {
  const norm = (s) => sanitizeName(normalizeName(String(s || "").trim()));
  const t = norm(rawName);
  if (!t) return t;
  if (/\bespresso\b/.test(t)) return norm("Espresso beans / ground coffee");
  if ((/\bmilk\b/.test(t) || /\bfresh\s*milk\b/.test(t)) && !/\bfoam\b/.test(t)) return norm("Fresh milk (full cream or whole milk)");
  if (/\bfoam\b/.test(t)) return norm("Milk foam");
  if (/\bcaramel\b/.test(t)) return norm("Caramel syrup / sauce");
  if (/\bvanilla\b/.test(t)) return norm("Vanilla syrup");
  if (/\bhazelnut\b/.test(t)) return norm("Hazelnut syrup");
  if (/\b(chocolate|cocoa)\b/.test(t)) return norm("Chocolate syrup / cocoa powder");
  if (/\bwater\b/.test(t)) return norm("Water");
  return t;
}

function canonicalIngredientPrettyName(canonicalKey) {
  const norm = (s) => sanitizeName(normalizeName(String(s || "").trim()));
  const map = new Map([
    [norm("Espresso beans / ground coffee"), "Espresso beans / ground coffee"],
    [norm("Fresh milk (full cream or whole milk)"), "Fresh milk (full cream or whole milk)"],
    [norm("Milk foam"), "Milk foam"],
    [norm("Caramel syrup / sauce"), "Caramel syrup / sauce"],
    [norm("Vanilla syrup"), "Vanilla syrup"],
    [norm("Hazelnut syrup"), "Hazelnut syrup"],
    [norm("Chocolate syrup / cocoa powder"), "Chocolate syrup / cocoa powder"],
    [norm("Water"), "Water"],
  ]);
  return map.get(canonicalKey) || canonicalKey;
}

async function upsertIngredientDoc(name, options = {}) {
  if (!firestore) throw new Error("Firestore not initialized");
  const stock = Number(options.stock ?? 100);
  const threshold = Number(options.threshold ?? 10);
  const unit = String(options.unit ?? "unit");
  const q = await firestore.collection("ingredients").where("name", "==", name).get();
  if (!q.empty) {
    const ref = q.docs[0].ref;
    await ref.set({ name, unit, stock, threshold, updated_at: new Date().toISOString() }, { merge: true });
    // Mirror to RTDB by doc id and normalized name
    try {
      const clean = { id: ref.id, name, unit: unit || 'unit', stock: Number(stock || 0), threshold: Number(threshold || 0), updated_at: new Date().toISOString() };
      if (rtdb) {
        const key = sanitizeName(normalizeName(name));
        await rtdb.ref(`ingredients/${ref.id}`).set(clean);
        await rtdb.ref(`ingredients_by_name/${key}`).set(clean);
      }
    } catch (_) {}
    return ref.id;
  } else {
    const ref = await firestore.collection("ingredients").add({ name, unit, stock, threshold, created_at: new Date().toISOString() });
    // Mirror to RTDB by doc id and normalized name
    try {
      const clean = { id: ref.id, name, unit: unit || 'unit', stock: Number(stock || 0), threshold: Number(threshold || 0), updated_at: new Date().toISOString() };
      if (rtdb) {
        const key = sanitizeName(normalizeName(name));
        await rtdb.ref(`ingredients/${ref.id}`).set(clean);
        await rtdb.ref(`ingredients_by_name/${key}`).set(clean);
      }
    } catch (_) {}
    return ref.id;
  }
}

app.get("/api/ingredients", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("ingredients").get();
    const items = snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
    return res.json(items);
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

app.post("/api/ingredients", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const data = req.body || {};
    const name = String(data.name || "").trim();
    if (!name) return res.status(400).json({ error: "Missing ingredient name" });
    const id = await upsertIngredientDoc(name, { unit: data.unit, stock: data.stock, threshold: data.threshold });
    return res.status(201).json({ message: "Ingredient upserted", id });
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

// Ensure defaults for a category are present in ingredients and inventory
// Accepts: { category: string, ingredients?: [{ name, unit }] }
// Seeds base ingredients and the admin 'inventory' collection with type = category
app.post("/api/categories/ensure-inventory", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const raw = req.body?.category;
    const category = String(raw || "").trim();
    if (!category) return res.status(400).json({ error: "Missing category" });

    const input = Array.isArray(req.body?.ingredients) ? req.body.ingredients : [];
    let derived = input.length > 0 ? input : deriveDefaultIngredientsForCategory(category);
    if (!derived || derived.length === 0) {
      return res.status(200).json({ category, seeded: 0, ingredients: [], message: "No defaults mapped for category" });
    }

    const defaultStockByUnit = (unit) => {
      const u = String(unit || '').toLowerCase();
      if (u.includes('ml')) return 1000;
      if (u.includes('g')) return 500;
      if (u.includes('pcs')) return 200;
      return 100;
    };
    const defaultReorderByUnit = (unit) => {
      const u = String(unit || '').toLowerCase();
      if (u.includes('ml')) return 200;
      if (u.includes('g')) return 100;
      if (u.includes('pcs')) return 40;
      return 20;
    };

    // Upsert into base ingredients collection and collect names
    const ingredientNames = [];
    for (const ing of derived) {
      try {
        await upsertIngredientDoc(ing.name, { unit: ing.unit, stock: defaultStockByUnit(ing.unit), threshold: 10 });
        ingredientNames.push(ing.name);
      } catch (_) {}
    }

    // Upsert into 'inventory' with type = category
    const snapInv = await firestore.collection('inventory').get();
    const invByName = new Map();
    for (const d of (snapInv.docs || [])) {
      const data = d.data() || {};
      const nm = String(data.name || '').trim();
      if (nm) invByName.set(nm.toLowerCase(), d.ref);
    }
    let batchInv = firestore.batch();
    let opsInv = 0;
    const MAX_OPS_INV = 450;
    for (const ing of derived) {
      const nmKey = String(ing.name || '').trim().toLowerCase();
      const unit = ing.unit || 'unit';
      const stock = defaultStockByUnit(unit);
      const reorderLevel = defaultReorderByUnit(unit);
      const insert = { name: ing.name, unit, stock, reorderLevel, type: category, updatedAt: new Date().toISOString() };
      const existing = invByName.get(nmKey);
      if (existing) {
        batchInv.set(existing, insert, { merge: true });
      } else {
        const newRef = firestore.collection('inventory').doc();
        batchInv.set(newRef, insert, { merge: true });
      }
      opsInv++;
      if (opsInv >= MAX_OPS_INV) { await batchInv.commit(); batchInv = firestore.batch(); opsInv = 0; }
    }
    if (opsInv > 0) await batchInv.commit();

    return res.json({ category, seeded: ingredientNames.length, ingredients: ingredientNames });
  } catch (e) {
    const msg = e?.message || String(e);
    console.error("Ensure category inventory failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

app.put("/api/ingredients/:id", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing id" });
    const payload = req.body || {};
    await firestore.collection("ingredients").doc(id).set(payload, { merge: true });
    // Mirror to RTDB
    try {
      if (rtdb) {
        const snap = await firestore.collection("ingredients").doc(id).get();
        const data = snap.exists ? (snap.data() || {}) : {};
        const clean = { id, name: String(data.name || payload.name || '').trim(), unit: String(data.unit || payload.unit || 'unit'), stock: Number(data.stock ?? payload.stock ?? 0), threshold: Number(data.threshold ?? payload.threshold ?? 0), updated_at: new Date().toISOString() };
        const key = sanitizeName(normalizeName(clean.name));
        await rtdb.ref(`ingredients/${id}`).set(clean);
        await rtdb.ref(`ingredients_by_name/${key}`).set(clean);
      }
    } catch (_) {}
    return res.json({ message: "Ingredient updated", id });
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

app.post("/api/ingredients/seed-from-menu", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const defaultStock = Number((req.body && req.body.defaultStock) ?? 100);
    const defaultThreshold = Number((req.body && req.body.defaultThreshold) ?? 10);
    const snap = await firestore.collection("products").get();
    let processed = 0;
    let upserted = 0;
    for (const d of snap.docs) {
      processed++;
      const data = d.data() || {};
      const name = String(data.name || "").trim();
      if (!name) continue;
      const derived = deriveIngredientsForProductName(name);
      const ingredientNames = [];
      for (const ing of derived) {
        try {
          await upsertIngredientDoc(ing.name, { unit: ing.unit, stock: defaultStock, threshold: defaultThreshold });
          ingredientNames.push(ing.name);
          upserted++;
        } catch (_) {}
      }
      if (ingredientNames.length > 0) {
        try {
          await d.ref.set({ ingredients: ingredientNames }, { merge: true });
          try { await firestore.collection("menu").doc(d.id).set({ ingredients: ingredientNames }, { merge: true }); } catch (_) {}
        } catch (_) {}
      }
    }
    return res.json({ processed, upserted });
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

// Deduplicate ingredients by normalized name and merge stock
app.post("/api/ingredients/dedupe", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const snap = await firestore.collection("ingredients").get();
    const docs = snap.docs || [];
    const groups = new Map(); // key: canonical normalized name -> array of doc refs & data

    for (const d of docs) {
      const data = d.data() || {};
      const name = String(data.name || "").trim();
      if (!name) continue;
      const key = canonicalIngredientKey(name);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ ref: d.ref, id: d.id, data, originalName: name });
    }

    let mergedGroups = 0;
    let deletedDocs = 0;
    let updatedKeeps = 0;
    const MAX_OPS = 450;
    let batch = firestore.batch();
    let ops = 0;

    for (const [key, arr] of groups.entries()) {
      if (!Array.isArray(arr) || arr.length <= 1) continue; // only process duplicates
      mergedGroups++;
      // Choose a keep doc: prefer the one with highest stock, else first
      let keepIdx = 0;
      let maxStock = -1;
      for (let i = 0; i < arr.length; i++) {
        const s = Number((arr[i].data || {}).stock || 0);
        if (s > maxStock) { maxStock = s; keepIdx = i; }
      }
      const keep = arr[keepIdx];

      // Sum stocks and choose threshold/unit
      let sumStock = 0;
      let maxThreshold = Number((keep.data || {}).threshold || 0);
      const unit = String((keep.data || {}).unit || "unit");
      const keepName = canonicalIngredientPrettyName(key);
      for (const item of arr) {
        const st = Number((item.data || {}).stock || 0);
        sumStock += isFinite(st) ? st : 0;
        const th = Number((item.data || {}).threshold || 0);
        if (isFinite(th) && th > maxThreshold) maxThreshold = th;
      }

      // Update the keep doc with merged values
      try {
        batch.set(keep.ref, { name: keepName, unit, stock: sumStock, threshold: maxThreshold, dedup_key: key, updated_at: new Date().toISOString() }, { merge: true });
        updatedKeeps++; ops++;
      } catch (_) {}

      // Delete the other duplicates
      for (let i = 0; i < arr.length; i++) {
        if (i === keepIdx) continue;
        try {
          batch.delete(arr[i].ref); deletedDocs++; ops++;
        } catch (_) {}
        if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
      }
    }

    if (ops > 0) await batch.commit();

    return res.json({ groups: groups.size, mergedGroups, updatedKeeps, deletedDocs });
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

// Ensure default ingredient documents exist with sensible units/stocks
app.post("/api/ingredients/ensure-defaults", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });

    const defaults = [
      { name: "Espresso beans / ground coffee", unit: "g", stock: 500, threshold: 50 },
      { name: "Water", unit: "ml", stock: 500, threshold: 50 },
      { name: "Fresh milk (full cream or whole milk)", unit: "ml", stock: 500, threshold: 50 },
      { name: "Condensed milk", unit: "ml", stock: 500, threshold: 50 },
      { name: "Milk foam", unit: "ml", stock: 500, threshold: 50 },
      { name: "Sugar / brown sugar syrup", unit: "ml", stock: 500, threshold: 50 },
      { name: "Vanilla syrup", unit: "ml", stock: 500, threshold: 50 },
      { name: "Hazelnut syrup", unit: "ml", stock: 500, threshold: 50 },
      { name: "Caramel syrup / sauce", unit: "ml", stock: 500, threshold: 50 },
      { name: "Chocolate syrup / cocoa powder", unit: "g", stock: 500, threshold: 50 },
      { name: "Matcha powder", unit: "g", stock: 500, threshold: 50 },
      { name: "Whipped cream", unit: "ml", stock: 500, threshold: 50 },
      { name: "Tea leaves", unit: "g", stock: 500, threshold: 50 },
    ];

    const o = req.body || {};
    const defStock = o.defaultStock != null ? Number(o.defaultStock) : 500;
    const defThreshold = o.defaultThreshold != null ? Number(o.defaultThreshold) : 50;

    let upserted = 0;
    for (const def of defaults) {
      const payload = {
        unit: def.unit,
        stock: def.stock != null ? Number(def.stock) : defStock,
        threshold: def.threshold != null ? Number(def.threshold) : defThreshold,
      };
      try {
        await upsertIngredientDoc(def.name, payload);
        upserted++;
      } catch (_) {}
    }

    return res.json({ upserted });
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

// --- *** THIS IS THE MISSING PIECE THE MOBILE APP NEEDS *** ---
// This endpoint receives the order from your Android app
app.post("/api/orders", async (req, res) => {
  const order = req.body || {};
  console.log("--- NEW ORDER RECEIVED FROM MOBILE APP ---");
  console.log(JSON.stringify(order, null, 2));

  // Defer socket emit until after persistence so we can include orderId

  // Normalize order payload to ensure customer name and totals exist
  const nowIso = new Date().toISOString();
  const userId = order.userId || order.uid || order.user || null;
  // Try to resolve real customer name if not provided by client
  async function resolveCustomerNameFallback(uid, emailFromOrder) {
    const safe = (v) => String(v || "").trim();
    let byUid = safe(uid);
    let byEmail = safe(emailFromOrder);
    // 1) Firebase Auth displayName
    try {
      if (admin && admin.auth && byUid) {
        const u = await admin.auth().getUser(byUid);
        const dn = safe(u.displayName);
        if (dn) return dn;
        if (!byEmail) byEmail = safe(u.email);
      }
    } catch (_) {}
    // 2) Firestore users collection common fields
    try {
      if (firestore && byUid) {
        const doc = await firestore.collection("users").doc(byUid).get();
        if (doc.exists) {
          const d = doc.data() || {};
          const candidates = [
            d.fullName,
            d.name,
            d.displayName,
            [d.firstName, d.lastName].filter(Boolean).join(" "),
            [d.firstname, d.lastname].filter(Boolean).join(" "),
          ].map((x) => safe(x)).filter(Boolean);
          if (candidates.length > 0) return candidates[0];
          if (!byEmail) byEmail = safe(d.email);
        }
      }
    } catch (_) {}
    // 3) Firestore customers collection fallback (by uid or email)
    try {
      if (firestore) {
        if (byUid) {
          const doc = await firestore.collection("customers").doc(byUid).get();
          if (doc.exists) {
            const d = doc.data() || {};
            const nm = safe(d.name || d.fullName || d.displayName);
            if (nm) return nm;
          }
        }
        if (byEmail) {
          const q = await firestore.collection("customers").where("email", "==", byEmail).limit(1).get();
          if (!q.empty) {
            const d = q.docs[0].data() || {};
            const nm = safe(d.name || d.fullName || d.displayName);
            if (nm) return nm;
          }
        }
      }
    } catch (_) {}
    // 4) Fallback to local-part of email
    if (byEmail) {
      try { return byEmail.split("@")[0]; } catch (_) {}
    }
    return "Unknown";
  }
  const customerName = order.customerName || order.customer || order.name || await resolveCustomerNameFallback(userId, order.email || order.userEmail);
  const items = Array.isArray(order.items) ? order.items : [];
  const total = items.reduce((sum, it) => sum + Number(it.price || it.unit_price || 0) * Number(it.quantity || 1), 0);
  const normalized = {
    customerName,
    userId,
    status: order.status || "pending",
    created_at: order.created_at || nowIso,
    items,
    total_price: order.total_price || total,
    // Add server-generated timestamp for reliable ordering in clients
    timestamp: admin && admin.firestore ? admin.firestore.FieldValue.serverTimestamp() : nowIso,
  };

  // Do NOT decrement inventory on order creation; deductions happen on completion only

  // Persist to Firestore (root orders; and mirror under users/{uid}/orders if userId is present)
  let orderId = String(Date.now());
  try {
    if (!firestore) throw new Error("Firestore not initialized");
    const ref = await firestore.collection("orders").add(normalized);
    orderId = ref.id;
    if (normalized.userId) {
      await firestore.collection("users").doc(String(normalized.userId)).collection("orders").doc(orderId).set(normalized);
    }
    // Mirror to RTDB (best-effort)
    try {
      if (rtdb) {
        const orderForRtdb = {
          id: orderId,
          customerName,
          userId: normalized.userId || "",
          items,
          total_price: Number(normalized.total_price || total),
          status: String(normalized.status || "pending"),
          created_at: normalized.created_at || nowIso,
          updated_at: nowIso,
          timestamp_ms: Date.now(),
        };
        await rtdb.ref(`orders/${orderId}`).set(orderForRtdb);
        if (normalized.userId) {
          await rtdb.ref(`users/${String(normalized.userId)}/orders/${orderId}`).set(orderForRtdb);
        }
      }
    } catch (_) {}
    // Emit to admin dashboard with assigned id
    try { io.emit("new-order", { id: orderId, ...normalized }); } catch (_) {}
    // Creation path: never deduct inventory/ingredients here
    res.status(201).json({ message: "Order created successfully!", orderId });
    return;
  } catch (err) {
    console.error("Failed to persist order to Firestore:", err?.message || err);
    // Even if Firestore fails, try to mirror to RTDB so mobile can see it
    try {
      if (rtdb) {
        const orderForRtdb = {
          id: orderId,
          customerName,
          userId: normalized.userId || "",
          items,
          total_price: Number(normalized.total_price || total),
          status: String(normalized.status || "pending"),
          created_at: normalized.created_at || nowIso,
          updated_at: nowIso,
          timestamp_ms: Date.now(),
        };
        await rtdb.ref(`orders/${orderId}`).set(orderForRtdb);
        if (normalized.userId) {
          await rtdb.ref(`users/${String(normalized.userId)}/orders/${orderId}`).set(orderForRtdb);
        }
      }
    } catch (_) {}
    // Emit to admin dashboard even if Firestore failed, using RTDB id
    try { io.emit("new-order", { id: orderId, ...normalized }); } catch (_) {}
    // Return success for the mobile app, but inform that Firestore persistence is not enabled
    res.status(201).json({ message: "Order received (saved to RTDB; Firestore missing)", orderId });
  }
});
// --- *** END OF THE MISSING PIECE *** ---

// Mark order completed and deduct inventory/ingredients
app.post("/api/orders/:id/complete", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ error: "Missing order id" });
    let ref = firestore.collection("orders").doc(id);
    let snap = await ref.get();
    let data = {};
    let userId = '';
    if (!snap.exists) {
      // Fallback: search in users/*/orders collection group by document ID
      try {
        const FieldPath = admin.firestore.FieldPath;
        const cg = await firestore.collectionGroup('orders').where(FieldPath.documentId(), '==', id).get();
        if (!cg.empty) {
          const d = cg.docs[0];
          const altRef = d.ref;
          const parentUser = altRef.parent && altRef.parent.parent ? String(altRef.parent.parent.id || '') : '';
          // Switch to found reference
          ref = altRef;
          data = d.data() || {};
          userId = parentUser;
        } else {
          return res.status(404).json({ error: "Order not found in top-level or user subcollections" });
        }
      } catch (e) {
        return res.status(500).json({ error: `Order lookup failed: ${e?.message || e}` });
      }
    } else {
      data = snap.data() || {};
      userId = String(data.userId || '').trim();
    }
    const prevStatus = String(data.status || '').toLowerCase();
    const already = data.stock_deducted === true || data.ingredients_deducted === true;
    let items = Array.isArray(data.items) ? data.items : [];
    // NEW: If Firestore order doc has no items, try RTDB mirror for fallback
    if ((!items || items.length === 0) && typeof rtdb !== 'undefined' && rtdb) {
      try {
        const rsnap = await rtdb.ref(`orders/${id}`).get();
        const rdata = rsnap && rsnap.exists() ? (rsnap.val() || {}) : {};
        const ritems = Array.isArray(rdata.items) ? rdata.items : [];
        if (ritems.length > 0) items = ritems;
      } catch (_) {}
    }

    // Enforce: deduct ONLY when transitioning from a non-completed status to completed
    if (prevStatus === 'completed') {
      // Report whether ingredients were already deducted so client can decide fallback
      try {
        const fresh = await ref.get();
        const cur = fresh.exists ? (fresh.data() || {}) : {};
        const ingDed = cur.ingredients_deducted === true;
        return res.json({ message: "Order already completed; no deduction", orderId: id, ingredientsDeducted: ingDed });
      } catch (_) {
        return res.json({ message: "Order already completed; no deduction", orderId: id, ingredientsDeducted: !!data.ingredients_deducted });
      }
    }

    await ref.set({ status: "completed", completed_at: new Date().toISOString() }, { merge: true });
    if (userId) {
      try { await firestore.collection("users").doc(userId).collection("orders").doc(id).set({ status: "completed", completed_at: new Date().toISOString() }, { merge: true }); } catch (_) {}
    }
    // Mirror status to RTDB (best-effort)
    try {
      if (rtdb) {
        const payload = { status: "completed", completed_at: new Date().toISOString(), updated_at: new Date().toISOString() };
        await rtdb.ref(`orders/${id}`).update(payload).catch(() => {});
        if (userId) {
          await rtdb.ref(`users/${userId}/orders/${id}`).update(payload).catch(() => {});
        }
      }
    } catch (_) {}
    // If already deducted previously, do not deduct again
    if (already) {
      return res.json({ message: "Order already deducted", orderId: id, ingredientsDeducted: true });
    }

    // Conditionally run atomic recipe-based ingredient deduction based on config
    let warningsOnDeduction = [];
    let didDeductIngredients = false;
    if (INGREDIENTS_AUTO_DEDUCT) {
      try {
        // Attempt atomic recipe-based deductions (with RTDB items fallback included above)
        await applyRecipeDeductionsFromOrder(ref, { ...data, items });
        didDeductIngredients = true;
        // Fetch warnings set by deduction step (best-effort)
        try {
          const freshWarn = await ref.get();
          const curWarn = freshWarn.exists ? (freshWarn.data() || {}) : {};
          warningsOnDeduction = Array.isArray(curWarn.deduction_warnings) ? curWarn.deduction_warnings : [];
        } catch (_) {}
      } catch (e) {
        console.warn("Atomic recipe-deduction on completion failed:", e?.message || e);
      }
    }

    const FieldValue = admin.firestore.FieldValue;
    // Disable product stock deduction: iterate over empty list
    for (const it of []) {
      try {
        const name = String((it && (it.name || it.productName || (it.product && it.product.name) || "")) || "").trim();
        const qty = Number(it && (it.quantity || 1));
        const pid = String((it && (it.productId || it.product_id || (it.product && (it.product.id || it.product.docId)) || it.menuId || it.id)) || "").trim();
        if ((!name && !pid) || qty <= 0) continue;

        let targetDocRefs = [];
        if (pid) {
          const pRef = firestore.collection("products").doc(pid);
          const pSnap = await pRef.get();
          if (pSnap.exists) targetDocRefs.push(pRef);
        }
        if (targetDocRefs.length === 0 && name) {
          const qSnap = await firestore.collection("products").where("name", "==", name).get();
          if (!qSnap.empty) targetDocRefs.push(...qSnap.docs.map((d) => d.ref));
        }
        if (targetDocRefs.length === 0 && name) {
          await ensureProductIndex();
          const n = normalizeName(name);
          const sn = sanitizeName(n);
          const entry = productIndex.get(n) || productIndex.get(sn);
          if (entry && entry.ref) targetDocRefs.push(entry.ref);
        }
        for (const dref of targetDocRefs) {
          try {
            await dref.update({ stock: FieldValue.increment(-qty) });
            try { await firestore.collection("menu").doc(dref.id).update({ stock: FieldValue.increment(-qty) }); } catch (_) {}
          } catch (e1) {
            await firestore.runTransaction(async (tx) => {
              const fresh = await tx.get(dref);
              const current = Number((fresh.data() || {}).stock || 0);
              const next = Math.max(0, current - qty);
              tx.update(dref, { stock: next });
              try { tx.set(firestore.collection("menu").doc(dref.id), { stock: next }, { merge: true }); } catch (_) {}
            });
          }
        }

        // Ingredient deductions handled by atomic recipe-deduction; disable legacy path
        if (false && INGREDIENTS_AUTO_DEDUCT) {
          try {
            const norm = (s) => sanitizeName(normalizeName(String(s || '').trim()));
            // Build aggregated ingredient amounts for this item
            const usageByKey = new Map(); // key -> { name, unit, amount }

          // Ingredients attached to the product document (fallback to defaults)
          for (const dref of targetDocRefs) {
            try {
              const dsnap = await dref.get();
              const ddata = dsnap.exists ? (dsnap.data() || {}) : {};
              const arr = Array.isArray(ddata.ingredients) ? ddata.ingredients : [];
              for (const nm of arr) {
                const pretty = String(nm || '').trim();
                if (!pretty) continue;
                const key = norm(canonicalIngredientKey(pretty));
                const def = DEFAULT_INGREDIENT_PORTIONS.get(key) || { unit: 'unit', amount: 1 };
                const prev = usageByKey.get(key);
                const nextAmount = Number(def.amount || 1);
                if (prev) usageByKey.set(key, { name: canonicalIngredientPrettyName(key), unit: def.unit || prev.unit || 'unit', amount: Number(prev.amount || 0) + nextAmount });
                else usageByKey.set(key, { name: canonicalIngredientPrettyName(key), unit: def.unit || 'unit', amount: nextAmount });
              }
            } catch (_) {}
          }

          // Derived recipe from product name (with per-ingredient portions)
          if (name) {
            const derived = deriveIngredientsForProductName(name);
            for (const ing of derived) {
              const pretty = String(ing?.name || '').trim();
              if (!pretty) continue;
              const key = norm(canonicalIngredientKey(pretty));
              const unit = ing.unit || (DEFAULT_INGREDIENT_PORTIONS.get(key)?.unit || 'unit');
              const amount = Number(ing.amount ?? DEFAULT_INGREDIENT_PORTIONS.get(key)?.amount ?? 1);
              const prev = usageByKey.get(key);
              if (prev) usageByKey.set(key, { name: canonicalIngredientPrettyName(key), unit, amount: Number(prev.amount || 0) + amount });
              else usageByKey.set(key, { name: canonicalIngredientPrettyName(key), unit, amount });
            }
          }

          // Resolve ingredient references from Firestore
          const snapAllIngs = await firestore.collection("ingredients").get();
          const docs = snapAllIngs.docs || [];
          const byNorm = new Map();
          const byOrig = new Map();
          for (const d of docs) { const data = d.data() || {}; const nm = String(data.name || '').trim(); if (!nm) continue; byOrig.set(nm, d.ref); byNorm.set(norm(nm), d.ref); }
          // Build inventory refs map for client-visible mirroring
          const snapInv = await firestore.collection("inventory").get();
          const invByNorm = new Map();
          for (const d of snapInv.docs) { const data = d.data() || {}; const nm = String(data.name || '').trim(); if (!nm) continue; invByNorm.set(norm(nm), d.ref); }
          const aliasGroups = [
            ["espresso beans / ground coffee", "espresso", "espresso beans", "ground coffee", "coffee"],
            ["water", "hot water", "cold water", "ice water"],
            ["fresh milk (full cream or whole milk)", "milk", "fresh milk", "whole milk"],
            ["condensed milk", "condensed milk", "sweetened condensed milk"],
            ["milk foam", "milk foam", "foam"],
            ["whipped cream", "whipped cream", "cream", "whipped"],
            ["sugar / brown sugar syrup", "sugar", "brown sugar", "brown sugar syrup", "sugar syrup"],
            ["vanilla syrup", "vanilla syrup", "vanila syrup", "vanilla"],
            ["caramel syrup / sauce", "caramel syrup", "caramel sauce", "caramel"],
            ["hazelnut syrup", "hazelnut syrup", "hazelnut"],
            ["chocolate syrup / cocoa powder", "chocolate syrup", "cocoa powder", "chocolate"],
            ["matcha powder", "matcha powder", "matcha"],
            ["tea leaves", "tea leaves", "tea", "black tea", "brewed black tea", "brewed green tea"],
          ];
          const resolveRef = (targetKey) => {
            const direct = byNorm.get(targetKey);
            if (direct) return direct;
            for (const g of aliasGroups) {
              const set = new Set(g.map((x) => norm(x)));
              if (set.has(targetKey)) {
                for (const alias of g) {
                  const r = byNorm.get(norm(alias));
                  if (r) return r;
                }
              }
            }
            return null;
          };
          const resolveInvRef = (targetKey) => {
            const direct = invByNorm.get(targetKey);
            if (direct) return direct;
            for (const g of aliasGroups) {
              const set = new Set(g.map((x) => norm(x)));
              if (set.has(targetKey)) {
                for (const alias of g) {
                  const r = invByNorm.get(norm(alias));
                  if (r) return r;
                }
              }
            }
            return null;
          };

          // Apply deductions scaled by item quantity
          for (const [key, usage] of usageByKey.entries()) {
            // Only deduct measurable liquid/weight units (ml or g)
            const unit = String(usage.unit || '').toLowerCase();
            // Support piece-based ingredients (e.g., hotdog) in addition to ml/g
            if (!['ml', 'g', 'pcs'].includes(unit)) continue;
            const totalAmount = Number(usage.amount || 0) * qty;
            if (totalAmount <= 0) continue;
            const ingRef = resolveRef(key) || byOrig.get(usage.name) || null;
            if (ingRef) {
              try { await ingRef.update({ stock: FieldValue.increment(-totalAmount) }); }
              catch (_) { await firestore.runTransaction(async (tx) => { const fresh = await tx.get(ingRef); const current = Number((fresh.data() || {}).stock || 0); const next = Math.max(0, current - totalAmount); tx.update(ingRef, { stock: next }); }); }
              // Mirror updated ingredient stock to RTDB
              try {
                if (rtdb) {
                  const ds = await ingRef.get();
                  const dd = ds.exists ? (ds.data() || {}) : {};
                  const nm2 = String(dd.name || usage.name || '').trim();
                  const clean = {
                    id: ingRef.id,
                    name: nm2,
                    unit: String(dd.unit || usage.unit || 'unit'),
                    stock: Number(dd.stock ?? 0),
                    threshold: Number(dd.threshold ?? 0),
                    updated_at: new Date().toISOString(),
                  };
                  const key2 = sanitizeName(normalizeName(nm2));
                  await rtdb.ref(`ingredients/${ingRef.id}`).set(clean);
                  await rtdb.ref(`ingredients_by_name/${key2}`).set(clean);
                }
              } catch (_) {}
            }

            // Mirror deduction into client-visible 'inventory' collection by normalized name/aliases
            try {
              const invRef = resolveInvRef(key);
              if (invRef) {
                try { await invRef.update({ stock: FieldValue.increment(-totalAmount) }); }
                catch (_) {
                  await firestore.runTransaction(async (tx) => {
                    const fresh = await tx.get(invRef);
                    const current = Number((fresh.data() || {}).stock || 0);
                    const next = Math.max(0, current - totalAmount);
                    tx.update(invRef, { stock: next });
                  });
                }
              } else {
                // Fallback: direct name equality query
                const qSnap = await firestore.collection('inventory').where('name', '==', usage.name).get();
                if (!qSnap.empty) {
                  for (const d of qSnap.docs) {
                    try { await d.ref.update({ stock: FieldValue.increment(-totalAmount) }); }
                    catch (_) {
                      await firestore.runTransaction(async (tx) => {
                        const fresh = await tx.get(d.ref);
                        const current = Number((fresh.data() || {}).stock || 0);
                        const next = Math.max(0, current - totalAmount);
                        tx.update(d.ref, { stock: next });
                      });
                    }
                  }
                }
              }
            } catch (_) { /* ignore */ }
          }
        } catch (_) {}
    } else {
      console.log("[ingredients] auto-deduct disabled; skipping legacy deduction path (atomic path still runs).");
    }
  } catch (_) {}
  }
  // After deduction attempt, report whether ingredients were deducted so client can fallback if needed
  try {
    const fresh = await ref.get();
    const cur = fresh.exists ? (fresh.data() || {}) : {};
    const ingDed = cur.ingredients_deducted === true;
    // Do not mark stock_deducted when only ingredients are deducted
    return res.json({ message: "Order marked completed", orderId: id, ingredientsDeducted: ingDed, warnings: warningsOnDeduction });
  } catch (_) {
    return res.json({ message: "Order marked completed", orderId: id, ingredientsDeducted: !!data.ingredients_deducted });
  }
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

// Bulk restock all inventory items and mirror to ingredients
app.post('/api/inventory/restock-all', async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: 'Firestore not available' });
    const body = req.body || {};
    const explicitStock = Number(body.stock ?? NaN);
    const factor = Number(body.factor ?? 2); // multiply reorder level by factor
    const minBase = Number(body.min ?? 500); // minimum stock to use when reorderLevel missing

    const invSnap = await firestore.collection('inventory').get();
    const onlyLow = Boolean(body.onlyLow ?? true);
    const limit = Number(body.limit ?? 50);
    let updated = 0;
    for (const d of invSnap.docs) {
      const data = d.data() || {};
      const name = String(data.name || '').trim();
      const unit = String(data.unit || 'unit');
      const reorder = Number(data.reorderLevel ?? data.threshold ?? 0);
      const current = Number(data.stock ?? 0);
      if (onlyLow && !(current <= 0 || (reorder > 0 && current <= reorder))) {
        continue;
      }
      const base = isNaN(explicitStock) ? (reorder > 0 ? Math.max(Math.ceil(reorder * factor), reorder + 1) : minBase) : explicitStock;
      const target = Math.max(base, 0);

      try {
        await d.ref.set({ stock: target, updated_at: new Date().toISOString() }, { merge: true });
        try { await firestore.collection('menu').doc(d.id).set({ stock: target }, { merge: true }); } catch (_) {}
        // Ensure ingredient exists and mirror stock
        if (name) {
          const threshold = reorder > 0 ? reorder : Math.max(Math.round(target / 10), 10);
          try { await upsertIngredientDoc(name, { unit, stock: target, threshold }); } catch (_) {}
        }
        updated++;
        if (updated >= limit) break;
      } catch (_) {}
    }
    return res.json({ updatedInventory: updated, stockLevel: isNaN(explicitStock) ? 'derived' : explicitStock, factor, minBase, onlyLow, limit });
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

// Cancel an order and revert product stock (if previously deducted)
app.post("/api/orders/:id/cancel", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ error: "Missing order id" });
    let ref = firestore.collection("orders").doc(id);
    let snap = await ref.get();
    let data = {};
    let userId = '';
    if (!snap.exists) {
      try {
        const FieldPath = admin.firestore.FieldPath;
        const cg = await firestore.collectionGroup('orders').where(FieldPath.documentId(), '==', id).get();
        if (!cg.empty) {
          const d = cg.docs[0];
          ref = d.ref;
          data = d.data() || {};
          userId = d.ref.parent && d.ref.parent.parent ? String(d.ref.parent.parent.id || '') : '';
        } else {
          return res.status(404).json({ error: "Order not found" });
        }
      } catch (e) {
        return res.status(500).json({ error: `Order lookup failed: ${e?.message || e}` });
      }
    } else {
      data = snap.data() || {};
      userId = String(data.userId || '').trim();
    }
    // Mark cancelled
    await ref.set({ status: "cancelled", cancelled_at: new Date().toISOString() }, { merge: true });
    if (userId) {
      try { await firestore.collection("users").doc(userId).collection("orders").doc(id).set({ status: "cancelled", cancelled_at: new Date().toISOString() }, { merge: true }); } catch (_) {}
    }
    // Mirror status to RTDB (best-effort)
    try {
      if (rtdb) {
        const payload = { status: "cancelled", cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() };
        await rtdb.ref(`orders/${id}`).update(payload).catch(() => {});
        if (userId) {
          await rtdb.ref(`users/${userId}/orders/${id}`).update(payload).catch(() => {});
        }
      }
    } catch (_) {}

    const wasDeducted = data.stock_deducted === true || data.ingredients_deducted === true;
    const items = Array.isArray(data.items) ? data.items : [];
    if (!wasDeducted) return res.json({ message: "Order cancelled. No prior stock deduction to revert.", orderId: id });

    const FieldValue = admin.firestore.FieldValue;
    const shouldRevertProducts = data.stock_deducted === true;
    let reverted = 0;
    for (const it of items) {
      try {
        const name = String((it && (it.name || it.productName || (it.product && it.product.name) || "")) || "").trim();
        const qty = Number(it && (it.quantity || 1));
        const pid = String((it && (it.productId || it.product_id || (it.product && (it.product.id || it.product.docId)) || it.menuId || it.id)) || "").trim();
        if ((!name && !pid) || qty <= 0) continue;

        // Prefer inventory collection; only revert products if product stock was deducted
        let targetDocRefs = [];
        if (pid) {
          const invRef = firestore.collection("inventory").doc(pid);
          const invSnap = await invRef.get();
          if (invSnap.exists) targetDocRefs.push(invRef);
          if (shouldRevertProducts) {
            const pRef = firestore.collection("products").doc(pid);
            const pSnap = await pRef.get();
            if (pSnap.exists) targetDocRefs.push(pRef);
          }
        }
        if (targetDocRefs.length === 0 && name) {
          const invQ = await firestore.collection("inventory").where("name", "==", name).get();
          if (!invQ.empty) targetDocRefs.push(...invQ.docs.map((d) => d.ref));
          if (shouldRevertProducts) {
            const pQ = await firestore.collection("products").where("name", "==", name).get();
            if (!pQ.empty) targetDocRefs.push(...pQ.docs.map((d) => d.ref));
          }
        }
        for (const dref of targetDocRefs) {
          try {
            await dref.update({ stock: FieldValue.increment(qty) });
            try { await firestore.collection("menu").doc(dref.id).update({ stock: FieldValue.increment(qty) }); } catch (_) {}
          } catch (e1) {
            await firestore.runTransaction(async (tx) => {
              const fresh = await tx.get(dref);
              const current = Number((fresh.data() || {}).stock || 0);
              const next = Math.max(0, current + qty);
              tx.update(dref, { stock: next });
            });
          }
          // Emit real-time reversed sale event with latest stock value
          try {
            const latest = await dref.get();
            const payload = { id: dref.id, ...(latest.data() || {}) };
            io.emit('sale-reversed', payload);
          } catch (_) {}
          reverted++;
        }
      } catch (e) {
        console.warn('Revert stock for item failed:', e?.message || e);
      }
    }

    try { io.emit('inventorySnapshot', inventory); } catch (_) {}
    return res.json({ message: "Order cancelled and stock reverted", orderId: id, reverted });
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

// Refund an order (same as cancel for stock reversion)
app.post("/api/orders/:id/refund", async (req, res) => {
  try {
    req.params = req.params || {};
    return app._router.handle({ ...req, url: `/api/orders/${req.params.id}/cancel`, method: 'POST' }, res, () => {});
  } catch (e) {
    const msg = e?.message || String(e);
    return res.status(500).json({ error: msg });
  }
});

// --- THIS IS YOUR EXISTING WEBSOCKET LOGIC ---
io.on("connection", (socket) => {
  console.log("Admin connected");

  // Send snapshot
  socket.emit("inventorySnapshot", inventory);

  // Simulate sale event every 10s
  setInterval(() => {
    const idx = Math.floor(Math.random() * inventory.length);
    if (inventory[idx].stock > 0) {
      inventory[idx].stock -= 1;
      salesHistory.push({ date: new Date().toISOString(), sales: 1 });
      io.emit("sale", inventory[idx]);
    }

    if (inventory[idx].stock <= inventory[idx].threshold) {
      io.emit("lowStock", inventory[idx]);
    }

    if (inventory[idx].stock <= 0) {
      inventory[idx].stock = 50;
      io.emit("restocked", inventory[idx]);
    }

    inventory.forEach((item) => {
      item.freshness -= 0.5;
      if (item.freshness < 70) {
        io.emit("freshnessAlert", item);
      }
    });
  }, 10000);
});


// --- Server start ---
// Support both SERVER_PORT and PORT, defaulting to 4001 to match clients
const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 4001);
const HOST = process.env.SERVER_HOST || '0.0.0.0';
server.listen(PORT, HOST, () => {
    console.log(`Server is running on http://${HOST}:${PORT}. Mobile app can post to /api/orders`);
});

// Add uid field to all existing menu docs in root and users/{uid}/menu
app.post("/api/menu/add-uid", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const MAX_OPS = 450;
    let updatedMenu = 0;
    let updatedUserMenus = 0;

    // Root menu docs: set uid = "root"
    try {
      const snapMenu = await firestore.collection("menu").get();
      let batch = firestore.batch();
      let ops = 0;
      for (const d of (snapMenu.docs || [])) {
        const data = d.data() || {};
        const current = String(data.uid || "").trim();
        if (current === "root") continue;
        batch.set(d.ref, { uid: "root" }, { merge: true });
        ops++; updatedMenu++;
        if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
      }
      if (ops > 0) await batch.commit();
    } catch (e) {
      console.warn("add-uid: root menu update failed:", e?.message || e);
    }

    // User menus: set uid = user's uid
    try {
      const snapUsers = await firestore.collection("users").get();
      for (const u of (snapUsers.docs || [])) {
        const ud = u.data() || {};
        const uid = String(ud.uid || u.id || "").trim();
        if (!uid) continue;
        const mSnap = await firestore.collection("users").doc(uid).collection("menu").get();
        let batch = firestore.batch();
        let ops = 0;
        for (const md of (mSnap.docs || [])) {
          const data = md.data() || {};
          const current = String(data.uid || "").trim();
          if (current === uid) continue;
          batch.set(md.ref, { uid }, { merge: true });
          ops++; updatedUserMenus++;
          if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
        }
        if (ops > 0) await batch.commit();
      }
    } catch (e) {
      console.warn("add-uid: user menu update failed:", e?.message || e);
  }
  
  return res.json({ updatedMenu, updatedUserMenus });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Add uid to menu failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Backfill userID field to all existing menu docs in root and users/{uid}/menu
app.post("/api/menu/add-userid", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const MAX_OPS = 450;
    let updatedMenu = 0;
    let updatedUserMenus = 0;

    // Root menu docs: set userID = "root"
    try {
      const snapMenu = await firestore.collection("menu").get();
      let batch = firestore.batch();
      let ops = 0;
      for (const d of (snapMenu.docs || [])) {
        const data = d.data() || {};
        const current = String(data.userID || "").trim();
        if (current === "root") continue;
        batch.set(d.ref, { userID: "root" }, { merge: true });
        ops++; updatedMenu++;
        if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
      }
      if (ops > 0) await batch.commit();
    } catch (e) {
      console.warn("add-userid: root menu update failed:", e?.message || e);
    }

    // User menus: set userID = user's uid
    try {
      const snapUsers = await firestore.collection("users").get();
      for (const u of (snapUsers.docs || [])) {
        const ud = u.data() || {};
        const uid = String(ud.uid || u.id || "").trim();
        if (!uid) continue;
        const mSnap = await firestore.collection("users").doc(uid).collection("menu").get();
        let batch = firestore.batch();
        let ops = 0;
        for (const md of (mSnap.docs || [])) {
          const data = md.data() || {};
          const current = String(data.userID || "").trim();
          if (current === uid) continue;
          batch.set(md.ref, { userID: uid }, { merge: true });
          ops++; updatedUserMenus++;
          if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
        }
        if (ops > 0) await batch.commit();
      }
    } catch (e) {
      console.warn("add-userid: user menu update failed:", e?.message || e);
    }

    return res.json({ updatedMenu, updatedUserMenus });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Add userID to menu failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Bulk-set reorderLevel to a percentage of current levels (or stock) for all items
app.post("/api/inventory/reorder/set-percent", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const percentRaw = (req.body && (req.body.percent ?? req.body.percentage)) ?? 25;
    const percent = Math.max(1, Math.min(100, Number(percentRaw)));
    const basis = String((req.body && req.body.basis) || 'reorder').toLowerCase(); // 'reorder' or 'stock'

    const snap = await firestore.collection("inventory").get();
    let updated = 0;
    const toUpdate = [];
    for (const d of (snap.docs || [])) {
      const data = d.data() || {};
      const name = String(data.name || d.id || "").trim();
      const stock = Number(data.stock || 0);
      const currentReorder = Number(data.reorderLevel || 0);
      const base = basis === 'stock' ? stock : (currentReorder > 0 ? currentReorder : stock);
      if (base <= 0) continue;
      const next = Math.max(1, Math.round(base * (percent / 100)));
      toUpdate.push({ ref: d.ref, next, name });
    }

    // Use batched writes to respect Firestore limits
    let batch = firestore.batch();
    let ops = 0;
    const MAX_OPS = 450; // safe margin
    for (const u of toUpdate) {
      batch.set(u.ref, { reorderLevel: u.next }, { merge: true });
      ops++; updated++;
      if (ops >= MAX_OPS) { await batch.commit(); batch = firestore.batch(); ops = 0; }
    }
    if (ops > 0) await batch.commit();

    // Broadcast a summary event (optional for connected UIs)
    try { io.emit('inventory-reorder-updated', { percent, basis, updated }); } catch (_) {}

    return res.json({ percent, basis, updated });
  } catch (e) {
    const msg = e && (e.message || e.errorInfo?.message) ? (e.message || e.errorInfo.message) : String(e);
    console.error("Set reorder percent failed:", msg);
    return res.status(500).json({ error: msg });
  }
});

// Update order quantities/items and recompute recipe deductions atomically
app.put("/api/orders/:id", async (req, res) => {
  try {
    if (!firestore) return res.status(503).json({ error: "Firestore not available" });
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ error: "Missing order id" });
    const payload = req.body || {};
    const items = Array.isArray(payload.items) ? payload.items : undefined;
    const status = typeof payload.status === 'string' ? String(payload.status).trim() : undefined;
    let ref = firestore.collection('orders').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const cur = snap.data() || {};
    const userId = String(cur.userId || '').trim();

    // Update order doc with new items/status
    const updatePayload = {};
    if (items) updatePayload.items = items;
    if (status) updatePayload.status = status;
    updatePayload.updated_at = new Date().toISOString();
    await ref.set(updatePayload, { merge: true });
    if (userId) {
      try { await firestore.collection('users').doc(userId).collection('orders').doc(id).set(updatePayload, { merge: true }); } catch (_) {}
    }
    // Mirror updates to RTDB (best-effort)
    try {
      if (rtdb) {
        await rtdb.ref(`orders/${id}`).update(updatePayload).catch(() => {});
        if (userId) {
          await rtdb.ref(`users/${userId}/orders/${id}`).update(updatePayload).catch(() => {});
        }
      }
    } catch (_) {}

    // Never deduct via generic updates; only the manual complete endpoint deducts
    return res.json({
      message: 'Order updated; no ingredient deductions (only on manual completion)',
      orderId: id,
    });
  } catch (e) {
    return res.status(500).json({ error: e?.message || String(e) });
  }
});
