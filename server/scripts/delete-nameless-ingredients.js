const admin = require('firebase-admin');
const path = require('path');
const fs = require('fs');
const serviceAccountPath = path.resolve(__dirname, '../service-account.json');

if (!fs.existsSync(serviceAccountPath)) {
  console.error(`Service account file not found at ${serviceAccountPath}`);
  process.exit(1);
}

const serviceAccount = require(serviceAccountPath);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

async function deleteNamelessIngredients() {
  console.log("Searching for ingredients with missing or empty names...");
  
  const collectionRef = db.collection('inventory');
  const snapshot = await collectionRef.get();
  
  if (snapshot.empty) {
    console.log("No items found in 'inventory' collection.");
    return;
  }
  
  let deletedCount = 0;
  const batch = db.batch();
  
  snapshot.forEach(doc => {
    const data = doc.data();
    const name = data.name;
    
    // Check if name is missing, null, or an empty string (trimmed)
    if (!name || (typeof name === 'string' && name.trim() === '')) {
      console.log(`Marking document ${doc.id} for deletion (name: '${name}')`);
      batch.delete(doc.ref);
      deletedCount++;
    }
  });
  
  if (deletedCount > 0) {
    await batch.commit();
    console.log(`Successfully deleted ${deletedCount} nameless ingredient(s).`);
  } else {
    console.log("No nameless ingredients found.");
  }
}

deleteNamelessIngredients().then(() => {
  console.log("Done.");
  process.exit(0);
}).catch(err => {
  console.error("Error:", err);
  process.exit(1);
});
