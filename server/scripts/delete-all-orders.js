// Delete all orders to reset totals to zero.
// This removes documents in root collections "orders" and "Orders",
// and best-effort deletes mirrors under users/{uid}/orders.

const admin = require("firebase-admin");

function initAdmin() {
  try {
    if (admin.apps && admin.apps.length > 0) return;
    try {
      admin.initializeApp({ credential: admin.credential.applicationDefault() });
    } catch (_) {
      // Fallback to local service account bundled in repo
      try {
        const sa = require("../service-account.json");
        admin.initializeApp({ credential: admin.credential.cert(sa) });
      } catch (e2) {
        // Final fallback (environment-based);
        admin.initializeApp();
      }
    }
  } catch (e) {
    console.error("Failed to initialize Firebase Admin:", e?.message || e);
    process.exit(1);
  }
}

async function batchDeleteRefs(firestore, refs, label) {
  let count = 0;
  const CHUNK = 400;
  for (let i = 0; i < refs.length; i += CHUNK) {
    const slice = refs.slice(i, i + CHUNK);
    const batch = firestore.batch();
    slice.forEach((ref) => batch.delete(ref));
    await batch.commit();
    count += slice.length;
    console.log(`Deleted ${slice.length} from ${label} (running total: ${count})`);
  }
  return count;
}

async function deleteRootOrders(firestore) {
  // Lowercase
  const lowerRefs = await firestore.collection("orders").listDocuments();
  const lowerDeleted = await batchDeleteRefs(firestore, lowerRefs, "root orders");

  // Uppercase
  const upperRefs = await firestore.collection("Orders").listDocuments();
  const upperDeleted = await batchDeleteRefs(firestore, upperRefs, "root Orders");

  return lowerDeleted + upperDeleted;
}

async function deleteUserMirrors(firestore) {
  let refs = [];
  try {
    const snap = await firestore.collectionGroup("orders").get();
    refs = (snap.docs || [])
      .filter((d) => d.ref.path.includes("/users/"))
      .map((d) => d.ref);
  } catch (e) {
    console.warn("collectionGroup lookup failed:", e?.message || e);
  }
  return await batchDeleteRefs(firestore, refs, "users/*/orders");
}

async function deleteAllCollectionGroupOrders(firestore) {
  // Delete every document found in collectionGroup("orders") across any parent (users, customers, etc.)
  let total = 0;
  try {
    const snap = await firestore.collectionGroup("orders").get();
    const refs = (snap.docs || []).map((d) => d.ref);
    total += await batchDeleteRefs(firestore, refs, "collectionGroup:orders");
  } catch (e) {
    console.warn("collectionGroup('orders') delete failed:", e?.message || e);
  }

  // Also try uppercase variant
  try {
    const snap2 = await firestore.collectionGroup("Orders").get();
    const refs2 = (snap2.docs || []).map((d) => d.ref);
    total += await batchDeleteRefs(firestore, refs2, "collectionGroup:Orders");
  } catch (e) {
    // Many projects won't have this; log quietly
  }
  return total;
}

async function main() {
  initAdmin();
  const firestore = admin.firestore();
  console.log("Starting delete of ALL orders (root and mirrors)...");
  const rootCount = await deleteRootOrders(firestore);
  const mirrorCount = await deleteUserMirrors(firestore);
  const groupCount = await deleteAllCollectionGroupOrders(firestore);
  console.log(`Done. Deleted ${rootCount} root orders, ${mirrorCount} user-mirror orders, and ${groupCount} from collectionGroups.`);
}

main().catch((e) => {
  console.error("Delete-all-orders failed:", e?.message || e);
  process.exit(1);
});