// Seed ingredients from products and menu names into Firestore
// Loads env from server/.env and uses Firebase Admin like server.js
const fs = require("fs");
const path = require("path");
try { require("dotenv").config({ path: path.join(__dirname, "..", ".env") }); } catch (_) {}
let admin, firestore;
try {
  admin = require("firebase-admin");
  if (!admin.apps.length) {
    const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "coffee-ko";
    const saRaw = process.env.FIREBASE_SERVICE_ACCOUNT || null;
    const saPath = process.env.FIREBASE_CREDENTIALS_PATH || null;
    if (saRaw) {
      const creds = JSON.parse(saRaw);
      admin.initializeApp({ credential: admin.credential.cert(creds), projectId: creds.project_id || PROJECT_ID });
    } else if (saPath) {
      const creds = JSON.parse(fs.readFileSync(saPath, "utf8"));
      admin.initializeApp({ credential: admin.credential.cert(creds), projectId: creds.project_id || PROJECT_ID });
    } else {
      const localSa = path.join(__dirname, "..", "service-account.json");
      if (fs.existsSync(localSa)) {
        const creds = JSON.parse(fs.readFileSync(localSa, "utf8"));
        admin.initializeApp({ credential: admin.credential.cert(creds), projectId: creds.project_id || PROJECT_ID });
      } else {
        admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: PROJECT_ID });
      }
    }
  }
  firestore = admin.firestore();
} catch (e) {
  console.error("Firebase Admin not configured:", e && e.message ? e.message : e);
  process.exit(1);
}

function stripOuterQuotes(s) {
  try { let t = String(s || "").trim(); if ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("'") && t.endsWith("'"))) { t = t.substring(1, t.length - 1); } return t; } catch (_) { return String(s || ""); }
}

function deriveIngredientsForProductName(rawName) {
  try {
    const name = stripOuterQuotes(String(rawName || "").trim());
    const t = name.toLowerCase();
    const list = [];
    if (/\bamericano\b/.test(t)) list.push({ name: "Espresso", unit: "shot" }, { name: "Hot Water", unit: "ml" });
    if (/\blatte\b/.test(t)) list.push({ name: "Espresso", unit: "shot" }, { name: "Milk", unit: "ml" });
    if (/\bcappuccino\b/.test(t)) list.push({ name: "Espresso", unit: "shot" }, { name: "Milk", unit: "ml" }, { name: "Milk Foam", unit: "ml" });
    if (/\bmocha\b/.test(t)) list.push({ name: "Espresso", unit: "shot" }, { name: "Chocolate Syrup", unit: "ml" }, { name: "Milk", unit: "ml" });
    if (/\bcaramel\b/.test(t)) list.push({ name: "Caramel Syrup", unit: "ml" });
    if (/\bvanilla\b/.test(t)) list.push({ name: "Vanilla Syrup", unit: "ml" });
    if (/\bhazelnut\b/.test(t)) list.push({ name: "Hazelnut Syrup", unit: "ml" });
    if (/\bmatcha\b/.test(t)) list.push({ name: "Matcha Powder", unit: "g" }, { name: "Milk", unit: "ml" });
    if (/\btea\b/.test(t)) list.push({ name: "Tea Leaves", unit: "g" }, { name: "Hot Water", unit: "ml" });
    const out = []; const seen = new Set();
    for (const ing of list) { const nm = String(ing.name || "").trim(); if (!nm || seen.has(nm)) continue; seen.add(nm); out.push({ name: nm, unit: ing.unit || "unit" }); }
    return out;
  } catch (_) { return []; }
}

async function upsertIngredientDoc(name, options = {}) {
  const stock = Number(options.stock ?? 100);
  const threshold = Number(options.threshold ?? 10);
  const unit = String(options.unit ?? "unit");
  const q = await firestore.collection("ingredients").where("name", "==", name).get();
  if (!q.empty) {
    const ref = q.docs[0].ref;
    await ref.set({ name, unit, stock, threshold, updated_at: new Date().toISOString() }, { merge: true });
    return ref.id;
  } else {
    const ref = await firestore.collection("ingredients").add({ name, unit, stock, threshold, created_at: new Date().toISOString() });
    return ref.id;
  }
}

async function seedFromCollection(colName, defaults) {
  const snap = await firestore.collection(colName).get();
  let processed = 0; let upserted = 0; let updatedDocs = 0;
  for (const d of snap.docs) {
    processed++;
    const data = d.data() || {};
    const name = String(data.name || "").trim();
    if (!name) continue;
    const derived = deriveIngredientsForProductName(name);
    const ingredientNames = [];
    for (const ing of derived) {
      try { await upsertIngredientDoc(ing.name, { unit: ing.unit, stock: defaults.defaultStock, threshold: defaults.defaultThreshold }); ingredientNames.push(ing.name); upserted++; } catch (_) {}
    }
    if (ingredientNames.length > 0) {
      await d.ref.set({ ingredients: ingredientNames }, { merge: true });
      if (colName === "products") { try { await firestore.collection("menu").doc(d.id).set({ ingredients: ingredientNames }, { merge: true }); } catch (_) {} }
      updatedDocs++;
    }
  }
  return { processed, upserted, updatedDocs };
}

(async () => {
  try {
    const defaultStock = Number(process.env.INGREDIENT_DEFAULT_STOCK ?? 200);
    const defaultThreshold = Number(process.env.INGREDIENT_DEFAULT_THRESHOLD ?? 20);
    const defaults = { defaultStock, defaultThreshold };
    const fromProducts = await seedFromCollection("products", defaults);
    const fromMenu = await seedFromCollection("menu", defaults);
    console.log(JSON.stringify({ fromProducts, fromMenu }, null, 2));
    process.exit(0);
  } catch (e) {
    console.error("Seeding failed:", e && e.message ? e.message : e);
    process.exit(1);
  }
})();