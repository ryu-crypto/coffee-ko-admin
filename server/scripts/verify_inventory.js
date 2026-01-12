const fs = require("fs");
const path = require("path");
try { require("dotenv").config({ path: path.join(__dirname, "..", ".env") }); } catch (_) {}
let admin, firestore;
try {
  admin = require("firebase-admin");
  if (!admin.apps.length) {
    const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "coffee-ko";
    const localSa = path.join(__dirname, "..", "service-account.json");
    if (fs.existsSync(localSa)) {
      const creds = JSON.parse(fs.readFileSync(localSa, "utf8"));
      admin.initializeApp({ credential: admin.credential.cert(creds), projectId: creds.project_id || PROJECT_ID });
    } else {
      admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: PROJECT_ID });
    }
  }
  firestore = admin.firestore();
} catch (e) {
  console.error("Firebase Admin not configured:", e);
  process.exit(1);
}

async function run() {
  console.log("--- INVENTORY Collection ---");
  const invSnap = await firestore.collection("inventory").get();
  if (invSnap.empty) console.log("  (empty)");
  invSnap.forEach(d => {
    const data = d.data();
    console.log(`  ${d.id}: ${data.name} (Stock: ${data.stock}, Unit: ${data.unit})`);
  });

  console.log("\n--- INGREDIENTS Collection ---");
  const ingSnap = await firestore.collection("ingredients").get();
  if (ingSnap.empty) console.log("  (empty)");
  ingSnap.forEach(d => {
    const data = d.data();
    console.log(`  ${d.id}: ${data.name} (Stock: ${data.stock}, Unit: ${data.unit})`);
  });
}

run().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
