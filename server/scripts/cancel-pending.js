// Cancel all pending orders in Firestore (admin-side)
// Pending means status === "pending" or missing/empty

const admin = require("firebase-admin");

function initAdmin() {
  try {
    if (admin.apps && admin.apps.length > 0) return;
    try {
      admin.initializeApp({ credential: admin.credential.applicationDefault() });
    } catch (_) {
      admin.initializeApp();
    }
  } catch (e) {
    console.error("Failed to initialize Firebase Admin:", e?.message || e);
    process.exit(1);
  }
}

function dateIso() {
  return new Date().toISOString();
}

async function cancelRootOrders(firestore) {
  const ordersRef = firestore.collection("orders");
  let cancelled = 0;

  // Status explicitly "pending"
  const q1 = await ordersRef.where("status", "==", "pending").get();
  for (const d of q1.docs) {
    await d.ref.update({ status: "cancelled", cancelled_at: dateIso(), updated_at: dateIso() });
    cancelled++;
  }

  // Status missing or empty string
  const q2 = await ordersRef.where("status", "==", "").get();
  for (const d of q2.docs) {
    await d.ref.update({ status: "cancelled", cancelled_at: dateIso(), updated_at: dateIso() });
    cancelled++;
  }

  // Some documents may not have a status field; scan recent and patch
  const recentSnap = await ordersRef.orderBy("created_at", "desc").limit(500).get().catch(() => ({ docs: [] }));
  for (const d of recentSnap.docs || []) {
    const data = d.data() || {};
    const s = String(data.status ?? "").toLowerCase();
    if (s === "pending" || s === "") {
      await d.ref.update({ status: "cancelled", cancelled_at: dateIso(), updated_at: dateIso() });
      cancelled++;
    }
  }

  return cancelled;
}

async function cancelUserOrderMirrors(firestore) {
  // Best-effort: traverse users/*/orders collection group
  let cancelled = 0;
  try {
    const cg = await firestore.collectionGroup("orders").get();
    for (const d of cg.docs) {
      // Only user mirrors: path contains "/users/"
      const path = d.ref.path;
      if (!path.includes("/users/")) continue;
      const data = d.data() || {};
      const s = String(data.status ?? "").toLowerCase();
      if (s === "pending" || s === "") {
        await d.ref.update({ status: "cancelled", cancelled_at: dateIso(), updated_at: dateIso() });
        cancelled++;
      }
    }
  } catch (e) {
    console.warn("Skipping user order mirrors:", e?.message || e);
  }
  return cancelled;
}

async function main() {
  initAdmin();
  const firestore = admin.firestore();
  console.log("Cancelling all pending orders...");
  const rootCount = await cancelRootOrders(firestore);
  const mirrorCount = await cancelUserOrderMirrors(firestore);
  console.log(`Done. Cancelled ${rootCount} root orders and ${mirrorCount} user-mirror orders.`);
}

main().catch((e) => {
  console.error("Cancel pending orders failed:", e?.message || e);
  process.exit(1);
});