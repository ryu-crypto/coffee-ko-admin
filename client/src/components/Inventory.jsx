import React, { useState, useEffect, useRef, useMemo } from "react";
import {
  collection,
  collectionGroup,
  addDoc,
  deleteDoc,
  doc,
  onSnapshot,
  setDoc,
  updateDoc,
  increment,
  serverTimestamp,
} from "firebase/firestore";
import { db, auth, REALTIME_ENABLED } from "../firebase-config";
import { io } from "socket.io-client";

const DEFAULT_CATEGORIES = [
  "Espresso Blends",
  "Fruit Tea & Non-Coffee Bases",
  "Matcha & Milk Series",
  "Frappe (Blended Series)",
  "Rice Meals",
  "Snacks – Fries",
  "Sandwiches",
  "Others / Add-ons",
];

export default function Inventory() {
  // Hydrate from localStorage immediately to avoid race with listeners
  const [items, setItems] = useState(() => {
    try {
      const saved = localStorage.getItem('inventoryV2Items');
      return saved ? JSON.parse(saved) : [];
    } catch (_) { return []; }
  });
  // Track user-deleted ingredient names (normalized) to prevent resurrection
  const [deletedKeys, setDeletedKeys] = useState(() => {
    try {
      const saved = localStorage.getItem('inventoryV2DeletedNames');
      const arr = saved ? JSON.parse(saved) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_) { return []; }
  });
  const deletedKeysRef = useRef(new Set(Array.isArray(deletedKeys) ? deletedKeys : []));
  useEffect(() => {
    try { deletedKeysRef.current = new Set(Array.isArray(deletedKeys) ? deletedKeys : []); } catch (_) {}
  }, [deletedKeys]);
  const [transactions, setTransactions] = useState([]);
  const [activeTab, setActiveTab] = useState("All Items");
  const [search, setSearch] = useState("");
  const [flash, setFlash] = useState(null);
  const [newItem, setNewItem] = useState("");
  const [newStock, setNewStock] = useState("");
  const [newUnit, setNewUnit] = useState("");
  const [newReorder, setNewReorder] = useState("");
  const [newType, setNewType] = useState("Espresso Blends");
  const [newCost, setNewCost] = useState("");
  const [permError, setPermError] = useState("");
  // Low stock alert notification state
  const prevLowCountRef = useRef(0);
  // Popup modal state for low stock alerts
  const [lowAlert, setLowAlert] = useState({ open: false, items: [] });
  // Configurable alert percent (default 25%)
  const [alertPercent, setAlertPercent] = useState(() => {
    // Fixed policy: LOW only when stock <= 25% of reorder level
    // Keep state for backward compatibility, but default to 25
    try {
      const v = localStorage.getItem('inventoryAlertPercent');
      const num = v ? Number(v) : 25; // default 25%
      if (isNaN(num)) return 25;
      return Math.max(1, Math.min(100, num));
    } catch (_) { return 25; }
  });

  // Track if any deduction has occurred (order-based or explicit stock out)
  const [hasConsumption, setHasConsumption] = useState(() => {
    try { return JSON.parse(localStorage.getItem('inventoryHasConsumption') || 'false'); } catch (_) { return false; }
  });
  const prevStocksRef = useRef(new Map());
  // Track last local stock edits to suppress brief UI flip on remote sync
  const lastLocalEditRef = useRef(new Map());
  // Track local writes awaiting remote confirmation
  const pendingSyncRef = useRef(new Map());

  // Auto-cleanup nameless items from state
  useEffect(() => {
    const valid = items.filter(i => i.name && String(i.name).trim());
    if (valid.length !== items.length) {
      setItems(valid);
      try { localStorage.setItem('inventoryV2Items', JSON.stringify(valid)); } catch (_) {}
    }
  }, [items]);

  // Auto-dismiss flash messages
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 3000);
    return () => clearTimeout(t);
  }, [flash]);

  // Lightweight low-stock notification helper
  const notifyLowStock = (payload) => {
    const arr = Array.isArray(payload) ? payload : [payload].filter(Boolean);
    if (!arr || arr.length === 0) return;
    const names = arr.map((p) => p?.itemName || p?.name).filter(Boolean);
    const uniq = Array.from(new Set(names.filter(Boolean)));
    // Open popup with the list of low stock items
    setLowAlert({ open: true, items: uniq });
    // Also show a lightweight flash as a secondary cue
    const text = uniq.length <= 3
      ? `Low stock: ${uniq.join(', ')}`
      : `Low stock: ${uniq.length} ingredients`;
    setFlash({ type: 'warning', text });
  };
  // Pagination removed per request
  const FRESHNESS_WARN_DAYS = 7;
  const socketRef = useRef(null);
  const SERVER_URL = (() => {
    const envUrl = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_SERVER_URL) ? import.meta.env.VITE_SERVER_URL : null;
    if (envUrl) return envUrl;
    try {
      const proto = window.location.protocol || 'http:';
      const host = window.location.hostname || 'localhost';
      const port = 4001;
      return `${proto}//${host}:${port}`;
    } catch (_) {
      return 'http://localhost:4001';
    }
  })();
  
  const [categories, setCategories] = useState(() => {
    try {
      const saved = localStorage.getItem('inventoryV2Categories');
      return saved ? JSON.parse(saved) : DEFAULT_CATEGORIES;
    } catch (_) {
      return DEFAULT_CATEGORIES;
    }
  });
  const CATEGORIES = categories;
  // Map: category -> array of product names
  const [productsByCategory, setProductsByCategory] = useState(() => {
    try {
      const saved = localStorage.getItem('inventoryV2ProductsByCategory');
      return saved ? JSON.parse(saved) : {};
    } catch (_) { return {}; }
  });
  // Track seeded categories to avoid duplicate insertion
  const [seededCats, setSeededCats] = useState(() => {
    try {
      const saved = localStorage.getItem('inventoryV2SeededCats');
      return saved ? JSON.parse(saved) : [];
    } catch (_) { return []; }
  });
  const [newCategory, setNewCategory] = useState("");
  const INGREDIENT_TYPES = new Set([]);
  const sampleProducts = [];

// Category helpers
// Category helpers removed — category management UI was removed.

// Keep add form in sync with current tab
useEffect(() => {
  // Redirect deprecated alias tab to unified display label
  if (activeTab === 'Snacks – Fries') {
    setActiveTab('Snacks');
    return;
  }
  if (activeTab && activeTab !== 'All Items' && activeTab !== 'Transactions' && activeTab !== 'Low Stock Alerts') {
    setNewType(activeTab);
    // Seed ingredients for selected category if needed
    try { seedIngredientsForCategory(activeTab); } catch (_) {}
  }
}, [activeTab]);

// Ensure active tab remains valid when categories change (remove stale tabs)
  useEffect(() => {
    const validSpecial = new Set(['All Items', 'Transactions', 'Low Stock Alerts']);
    const isValid = validSpecial.has(activeTab) || (categories || []).includes(activeTab);
    if (!isValid) {
      setActiveTab('All Items');
    }
    // Seed newly added categories automatically
    try {
      for (const cat of (categories || [])) {
        if (!validSpecial.has(cat) && !(seededCats || []).includes(cat)) {
          seedIngredientsForCategory(cat);
        }
      }
      // Also purge anything not in categories so view stays clean
      purgeItemsWithoutCategory();
      // Fill missing reorder levels so Restock is automatic
      ensureAllItemsHaveReorderLevels();
    } catch (_) {}
  }, [categories]);

// Whenever products per category change, ensure ingredients are present
useEffect(() => {
  try {
    const keys = Object.keys(productsByCategory || {});
    for (const cat of keys) {
      if (cat && cat !== 'All Items' && cat !== 'Transactions' && cat !== 'Low Stock Alerts') {
        seedIngredientsForCategory(cat);
      }
    }
    // After seeding, ensure reorder levels are set
    ensureAllItemsHaveReorderLevels();
  } catch (_) {}
}, [productsByCategory]);

  // Ensure any newly added or edited items always have a reorder level
  useEffect(() => {
    try {
      setTimeout(() => { try { ensureAllItemsHaveReorderLevels(); } catch (_) {} }, 0);
    } catch (_) {}
  }, [items]);

  // ===== Espresso ingredients catalog (for seeding & recipes) =====
  const ESPRESSO_INGREDIENTS = [
    { name: "Espresso beans / ground coffee", unit: "g", reorderLevel: 250, type: "Espresso Blends" },
    { name: "Water", unit: "ml", reorderLevel: 1000, type: "Espresso Blends" },
    { name: "Fresh milk (full cream or whole milk)", unit: "ml", reorderLevel: 1000, type: "Espresso Blends" },
    { name: "Condensed milk", unit: "ml", reorderLevel: 500, type: "Espresso Blends" },
    { name: "Milk foam", unit: "ml", reorderLevel: 500, type: "Espresso Blends" },
    { name: "Sugar / brown sugar syrup", unit: "ml", reorderLevel: 500, type: "Espresso Blends" },
    { name: "Vanilla syrup", unit: "ml", reorderLevel: 500, type: "Espresso Blends" },
    { name: "Hazelnut syrup", unit: "ml", reorderLevel: 500, type: "Espresso Blends" },
    { name: "Caramel syrup / sauce", unit: "ml", reorderLevel: 500, type: "Espresso Blends" },
    { name: "Chocolate syrup / cocoa powder", unit: "g", reorderLevel: 500, type: "Espresso Blends" },
    { name: "Matcha powder", unit: "g", reorderLevel: 300, type: "Espresso Blends" },
    { name: "Whipped cream", unit: "ml", reorderLevel: 500, type: "Espresso Blends" },
  ];


  // ===== Additional ingredient catalogs (deduped on seed) =====
  const FRUIT_TEA_INGREDIENTS = [
    { name: "Brewed black tea", unit: "ml", reorderLevel: 1000, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Brewed green tea", unit: "ml", reorderLevel: 1000, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Peach syrup", unit: "ml", reorderLevel: 500, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Lychee syrup", unit: "ml", reorderLevel: 500, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Green apple syrup", unit: "ml", reorderLevel: 500, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Blueberry syrup", unit: "ml", reorderLevel: 500, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Strawberry syrup", unit: "ml", reorderLevel: 500, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Sugar syrup", unit: "ml", reorderLevel: 500, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Carbonated water (for soda variant)", unit: "ml", reorderLevel: 1000, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Ice cubes", unit: "pcs", reorderLevel: 200, type: "Fruit Tea & Non-Coffee Bases" },
    { name: "Water", unit: "ml", reorderLevel: 1000, type: "Fruit Tea & Non-Coffee Bases" },
  ];

  const MATCHA_MILK_INGREDIENTS = [
    { name: "Matcha powder", unit: "g", reorderLevel: 300, type: "Matcha & Milk Series" },
    { name: "Fresh milk", unit: "ml", reorderLevel: 1000, type: "Matcha & Milk Series" },
    { name: "Ice cubes", unit: "pcs", reorderLevel: 200, type: "Matcha & Milk Series" },
    { name: "Sugar syrup", unit: "ml", reorderLevel: 500, type: "Matcha & Milk Series" },
    { name: "Chocolate syrup", unit: "ml", reorderLevel: 500, type: "Matcha & Milk Series" },
    { name: "Caramel syrup", unit: "ml", reorderLevel: 500, type: "Matcha & Milk Series" },
    { name: "Strawberry syrup", unit: "ml", reorderLevel: 500, type: "Matcha & Milk Series" },
    { name: "Mango syrup / puree", unit: "ml", reorderLevel: 500, type: "Matcha & Milk Series" },
    { name: "Blueberry syrup", unit: "ml", reorderLevel: 500, type: "Matcha & Milk Series" },
    { name: "Oreo crumbs / crushed cookies", unit: "g", reorderLevel: 200, type: "Matcha & Milk Series" },
  ];

  const FRAPPE_INGREDIENTS = [
    { name: "Crushed ice", unit: "pcs", reorderLevel: 200, type: "Frappe (Blended Series)" },
    { name: "Fresh milk / cream base", unit: "ml", reorderLevel: 1000, type: "Frappe (Blended Series)" },
    { name: "Whipped cream", unit: "ml", reorderLevel: 500, type: "Frappe (Blended Series)" },
    { name: "Chocolate syrup", unit: "ml", reorderLevel: 500, type: "Frappe (Blended Series)" },
    { name: "Caramel syrup", unit: "ml", reorderLevel: 500, type: "Frappe (Blended Series)" },
    { name: "Strawberry syrup", unit: "ml", reorderLevel: 500, type: "Frappe (Blended Series)" },
    { name: "Blueberry syrup", unit: "ml", reorderLevel: 500, type: "Frappe (Blended Series)" },
    { name: "Honeydew syrup / flavoring", unit: "ml", reorderLevel: 500, type: "Frappe (Blended Series)" },
    { name: "Java chips (choco chips or cookie bits)", unit: "g", reorderLevel: 200, type: "Frappe (Blended Series)" },
    { name: "Oreo crumbs", unit: "g", reorderLevel: 200, type: "Frappe (Blended Series)" },
    { name: "Sugar syrup / sweetener", unit: "ml", reorderLevel: 500, type: "Frappe (Blended Series)" },
    { name: "Coffee powder or espresso", unit: "g", reorderLevel: 250, type: "Frappe (Blended Series)" },
  ];

  const RICE_MEALS_INGREDIENTS = [
    { name: "Cooked white rice", unit: "g", reorderLevel: 1000, type: "Rice Meals" },
    { name: "Hotdog", unit: "pcs", reorderLevel: 100, type: "Rice Meals" },
    { name: "Hungarian sausage", unit: "pcs", reorderLevel: 100, type: "Rice Meals" },
    { name: "Cooking oil", unit: "ml", reorderLevel: 1000, type: "Rice Meals" },
    { name: "Butter", unit: "g", reorderLevel: 500, type: "Rice Meals" },
    { name: "Ketchup", unit: "ml", reorderLevel: 500, type: "Rice Meals" },
    { name: "Mayonnaise", unit: "ml", reorderLevel: 500, type: "Rice Meals" },
    { name: "Mustard", unit: "ml", reorderLevel: 500, type: "Rice Meals" },
  ];

  const SNACKS_FRIES_INGREDIENTS = [
    { name: "Frozen potato fries", unit: "g", reorderLevel: 1000, type: "Snacks – Fries" },
    { name: "Cooking oil", unit: "ml", reorderLevel: 1000, type: "Snacks – Fries" },
    { name: "Cheese powder", unit: "g", reorderLevel: 500, type: "Snacks – Fries" },
    { name: "BBQ powder", unit: "g", reorderLevel: 500, type: "Snacks – Fries" },
    { name: "Sour cream powder", unit: "g", reorderLevel: 500, type: "Snacks – Fries" },
    { name: "Salt", unit: "g", reorderLevel: 500, type: "Snacks – Fries" },
  ];

  const SANDWICHES_INGREDIENTS = [
    { name: "Hotdog", unit: "pcs", reorderLevel: 100, type: "Sandwiches" },
    { name: "Hungarian sausage", unit: "pcs", reorderLevel: 100, type: "Sandwiches" },
    { name: "Siomai (fried or steamed)", unit: "pcs", reorderLevel: 200, type: "Sandwiches" },
    { name: "Sandwich bun / hotdog bun", unit: "pcs", reorderLevel: 200, type: "Sandwiches" },
    { name: "Lettuce", unit: "g", reorderLevel: 300, type: "Sandwiches" },
    { name: "Ketchup", unit: "ml", reorderLevel: 500, type: "Sandwiches" },
    { name: "Mayonnaise", unit: "ml", reorderLevel: 500, type: "Sandwiches" },
    { name: "Butter / margarine", unit: "g", reorderLevel: 500, type: "Sandwiches" },
  ];

  const OTHERS_ADDONS_INGREDIENTS = [
    { name: "Ice cubes", unit: "pcs", reorderLevel: 200, type: "Others / Add-ons" },
    { name: "Drinking water", unit: "ml", reorderLevel: 1000, type: "Others / Add-ons" },
    { name: "Paper cups / plastic cups", unit: "pcs", reorderLevel: 200, type: "Others / Add-ons" },
    { name: "Straws / lids", unit: "pcs", reorderLevel: 200, type: "Others / Add-ons" },
    { name: "Spoon", unit: "pcs", reorderLevel: 200, type: "Others / Add-ons" },
    { name: "Napkins", unit: "pcs", reorderLevel: 200, type: "Others / Add-ons" },
  ];

  // Catalog lookup per category (for defaults) — placed after all arrays
  const CATEGORY_CATALOGS = {
    "Espresso Blends": ESPRESSO_INGREDIENTS,
    "Fruit Tea & Non-Coffee Bases": FRUIT_TEA_INGREDIENTS,
    "Matcha & Milk Series": MATCHA_MILK_INGREDIENTS,
    "Frappe (Blended Series)": FRAPPE_INGREDIENTS,
    "Rice Meals": RICE_MEALS_INGREDIENTS,
    "Snacks – Fries": SNACKS_FRIES_INGREDIENTS,
    "Sandwiches": SANDWICHES_INGREDIENTS,
    "Others / Add-ons": OTHERS_ADDONS_INGREDIENTS,
  };

  // Map common variants to canonical names to avoid duplicates
  const CANON_ALIASES = {
    "fresh milk": "Fresh milk (full cream or whole milk)",
    "fresh milk / cream base": "Fresh milk (full cream or whole milk)",
    "coffee powder or espresso": "Espresso beans / ground coffee",
    "ice cubes": "Ice",
    "crushed ice": "Ice",
    "drinking water": "Water",
    "sugar syrup": "Sugar / brown sugar syrup",
    "caramel syrup": "Caramel syrup / sauce",
    "chocolate syrup": "Chocolate syrup / cocoa powder",
    "oreo crumbs": "Oreo crumbs / crushed cookies",
  };

  const canonicalizeName = (raw) => {
    const t = normalizeName(raw);
    for (const [k, v] of Object.entries(CANON_ALIASES)) {
      if (t === normalizeName(k)) return v;
    }
    return raw;
  };

  // Resolve product display name robustly
  const resolveProductName = (it) => {
    try {
      const candidates = [
        it?.name,
        it?.product?.name,
        it?.title,
        it?.itemName,
        it?.productName,
        it?.menuName,
        it?.label,
        it?.drink,
        it?.item,
        it?.product_title,
        it?.menu_item,
        it?.variantName,
      ].map((v) => String(v || "").trim());
      const found = candidates.find((v) => v.length > 0);
      return found || "Unknown";
    } catch (_) { return "Unknown"; }
  };

  // Map product name -> list of ingredients with portions
  const getEspressoRecipe = (rawName) => {
    const name = String(rawName || "").trim();
    const t = normalizeName(name);
    const list = [];

    const push = (nm, unit, amount) => list.push({ name: nm, unit, amount });

    // ===== Espresso & Coffee Series =====
    if (/\bespresso\b/.test(t)) push("Espresso beans / ground coffee", "g", 18);
    if (/\bamericano\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Water", "ml", 180); }
    if (/\blatte\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Fresh milk (full cream or whole milk)", "ml", 180); push("Milk foam", "ml", 30); }
    if (/\bspanish\s*latte\b/.test(t)) { push("Condensed milk", "ml", 30); }
    if (/\bvanilla\b/.test(t)) push("Vanilla syrup", "ml", 15);
    if (/\bhazelnut\b/.test(t)) push("Hazelnut syrup", "ml", 15);
    if (/\bcaramel\b/.test(t)) push("Caramel syrup / sauce", "ml", 15);
    if (/\bmocha\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Fresh milk (full cream or whole milk)", "ml", 180); push("Chocolate syrup / cocoa powder", "ml", 30); push("Whipped cream", "ml", 30); }
    if (/\bcappuccino\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Fresh milk (full cream or whole milk)", "ml", 120); push("Milk foam", "ml", 60); }
    if (/\bflat\s*white\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Fresh milk (full cream or whole milk)", "ml", 150); }
    if (/\bcold\s*brew\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Water", "ml", 180); }
    if (list.length === 0 && /\bcoffee|espresso\b/.test(t)) push("Espresso beans / ground coffee", "g", 18);

    // ===== Matcha & Milk Series =====
    if (/\bmatcha\b/.test(t)) { push("Matcha powder", "g", 3); push("Fresh milk", "ml", 180); push("Ice cubes", "pcs", 6); push("Sugar syrup", "ml", 15); }

    // ===== Fruit Tea & Non-Coffee Bases =====
    if (/\bfruit\s*tea\b/.test(t) || /\btea\b/.test(t)) {
      // default to brewed black tea; switch to green tea when specified
      if (/\bgreen\s*tea\b/.test(t)) push("Brewed green tea", "ml", 200); else push("Brewed black tea", "ml", 200);
      push("Sugar syrup", "ml", 15); push("Ice cubes", "pcs", 6); push("Water", "ml", 50);
    }
    if (/\bpeach\b/.test(t)) push("Peach syrup", "ml", 20);
    if (/\blychee\b/.test(t)) push("Lychee syrup", "ml", 20);
    if (/\bgreen\s*apple\b/.test(t)) push("Green apple syrup", "ml", 20);
    if (/\bblueberry\b/.test(t)) push("Blueberry syrup", "ml", 20);
    if (/\bstrawberry\b/.test(t)) push("Strawberry syrup", "ml", 20);
    if (/\bsoda\b|\bcarbonated\b/.test(t)) push("Carbonated water (for soda variant)", "ml", 200);

    // ===== Frappe (Blended Series) =====
    if (/\bfrappe\b/.test(t) || /\bblended\b/.test(t)) {
      push("Crushed ice", "pcs", 8); push("Fresh milk / cream base", "ml", 150); push("Sugar syrup / sweetener", "ml", 20); push("Whipped cream", "ml", 30);
      if (/\bchoco|chocolate\b/.test(t)) push("Chocolate syrup", "ml", 30);
      if (/\bcaramel\b/.test(t)) push("Caramel syrup", "ml", 30);
      if (/\bstrawberry\b/.test(t)) push("Strawberry syrup", "ml", 30);
      if (/\bblueberry\b/.test(t)) push("Blueberry syrup", "ml", 30);
      if (/\bhoneydew\b/.test(t)) push("Honeydew syrup / flavoring", "ml", 20);
      if (/\bjava\b|\bchips\b/.test(t)) push("Java chips (choco chips or cookie bits)", "g", 20);
      if (/\boreo\b/.test(t)) push("Oreo crumbs", "g", 20);
      if (/\bcoffee\b/.test(t)) push("Coffee powder or espresso", "g", 18);
    }

    // ===== Rice Meals =====
    if (/\brice\b/.test(t)) push("Cooked white rice", "g", 200);
    if (/\bhotdog\b/.test(t)) push("Hotdog", "pcs", 1);
    if (/\bhungarian\b|\bsausage\b/.test(t)) push("Hungarian sausage", "pcs", 1);
    if (/\brice\b|\bhotdog\b|\bhungarian\b|\bsausage\b/.test(t)) {
      push("Cooking oil", "ml", 10); push("Butter", "g", 5);
      if (/\bketchup\b/.test(t)) push("Ketchup", "ml", 10);
      if (/\bmayonnaise\b|\bmayo\b/.test(t)) push("Mayonnaise", "ml", 10);
      if (/\bmustard\b/.test(t)) push("Mustard", "ml", 10);
    }

    // ===== Snacks – Fries =====
    if (/\bfries\b|\bfrench\s*fries\b/.test(t)) {
      push("Frozen potato fries", "g", 150); push("Cooking oil", "ml", 20);
      if (/\bcheese\b/.test(t)) push("Cheese powder", "g", 5);
      if (/\bbbq\b/.test(t)) push("BBQ powder", "g", 5);
      if (/\bsour\s*cream\b/.test(t)) push("Sour cream powder", "g", 5);
      push("Salt", "g", 2);
    }

    // ===== Sandwiches =====
    if (/\bsandwich\b/.test(t) || /\bhotdog\s*sandwich\b/.test(t) || /\bhungarian\s*sandwich\b/.test(t)) {
      push("Sandwich bun / hotdog bun", "pcs", 1);
      if (/\bhotdog\b/.test(t)) push("Hotdog", "pcs", 1);
      if (/\bhungarian\b/.test(t)) push("Hungarian sausage", "pcs", 1);
      if (/\bsiomai\b/.test(t)) push("Siomai (fried or steamed)", "pcs", 3);
      push("Lettuce", "g", 20); push("Ketchup", "ml", 10); push("Mayonnaise", "ml", 10); push("Butter / margarine", "g", 5);
    }

    // ===== Others / Add-ons =====
    if (/\bice\b/.test(t)) push("Ice cubes", "pcs", 6);

    // Deduplicate by name and sum amounts
    const byName = new Map();
    for (const ing of list) {
      const key = normalizeName(ing.name);
      const prev = byName.get(key);
      if (prev) byName.set(key, { name: ing.name, unit: ing.unit || prev.unit, amount: Number(prev.amount || 0) + Number(ing.amount || 0) });
      else byName.set(key, { name: ing.name, unit: ing.unit, amount: Number(ing.amount || 0) });
    }
    return Array.from(byName.values());
  };

  // Apply aggregated ingredient consumption for a single order
  const consumeIngredientsForOrder = async (order) => {
    try {
      // Safety: only process consumption when a completed order signal exists
      if (!hasConsumption) {
        try { console.warn('Consumption blocked: no completed orders yet'); } catch (_) {}
        return;
      }
      const orderItems = Array.isArray(order?.items) ? order.items : [];
      const agg = {};
      for (const it of orderItems) {
        const qty = Number(it?.count ?? it?.quantity ?? 1);
        const pname = resolveProductName(it);
        const recipe = getEspressoRecipe(pname);
        for (const ing of recipe) {
          const unit = String(ing.unit || '').toLowerCase();
          if (unit !== 'ml' && unit !== 'g') continue;
          const key = normalizeName(ing.name);
          agg[key] = (agg[key] || { name: ing.name, unit: ing.unit, amount: 0 });
          agg[key].amount = Number(agg[key].amount || 0) + (Number(ing.amount || 0) * qty);
        }
      }
      // For each ingredient, decrement stock
      for (const entry of Object.values(agg)) {
        const unit = String(entry.unit || '').toLowerCase();
        if (unit !== 'ml' && unit !== 'g') continue;
        const ingName = entry.name;
        const qty = Number(entry.amount || 0);
        // find matching inventory item (case-insensitive, normalized)
        const idx = findBestMatchIndex(ingName, items);
        if (idx >= 0) {
          const target = items[idx];
          // Mark as consumption to respect completed-order gating
          await adjustStock(target.id, -qty, "consume");
          await recordTransaction({ itemId: target.id, itemName: target.name, categoryType: target.type || "Espresso Blends", type: "consume", quantity: qty, note: `Consumed for orders` });
        } else {
          // optionally create locally so it appears in the list
          const payload = { name: ingName, stock: 0, unit: entry.unit || (ESPRESSO_INGREDIENTS.find(i => normalizeName(i.name)===normalizeName(ingName))?.unit || undefined), reorderLevel: (ESPRESSO_INGREDIENTS.find(i => normalizeName(i.name)===normalizeName(ingName))?.reorderLevel || undefined), type: "Espresso Blends", createdAt: new Date().toISOString() };
          try {
            const created = await addDoc(collection(db, "inventory"), payload);
            setItems((prev) => { const updated = [...prev, { id: created.id, ...payload }]; try { localStorage.setItem('inventoryV2Items', JSON.stringify(updated)); } catch (_) {} return updated; });
          } catch (_) {
            const localId = `local_${Date.now()}`;
            setItems((prev) => { const updated = [...prev, { id: localId, ...payload }]; try { localStorage.setItem('inventoryV2Items', JSON.stringify(updated)); } catch (_) {} return updated; });
          }
        }
      }
    } catch (e) {
      console.warn("Failed to consume ingredients for order:", e?.message || e);
    }
  };
  
  // 🔹 Load items from localStorage on component mount
  useEffect(() => {
    try {
      const savedItems = localStorage.getItem('inventoryV2Items');
      if (savedItems) { setItems(JSON.parse(savedItems)); }
      const savedTx = localStorage.getItem('inventoryV2Transactions');
      if (savedTx) { setTransactions(JSON.parse(savedTx)); }
    } catch (_) {}

    let unsub = null;
    let txUnsub = null;
    let productsUnsub = null;
    let ordersUnsub = null;
    let invUnsub = null;
    let pollId = null;
    const API_BASE = SERVER_URL;
    const startServerPolling = () => {
      if (pollId) return;
      const fetchInventory = async () => {
        // Disabled: keep local ingredients stable; do not auto-merge server inventory
        return;
      };
      const fetchMenuCategories = async () => {
        try {
          const bases = [API_BASE, 'http://localhost:4001', 'http://127.0.0.1:4001'];
          let data = null;
          for (const base of bases) {
            try {
              const res = await fetch(`${base}/api/menu`, { mode: 'cors', cache: 'no-store' });
              if (!res.ok) continue;
              data = await res.json();
              break;
            } catch (_) { /* try next */ }
          }
          if (!data) return;
          const baseline = ["Espresso Blends"]; // defaults
          const itemsArr = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
          const menuCats = new Set();
          const byCat = {};
          for (const it of itemsArr) {
            const cat = String(it?.category || it?.type || '').trim();
            const name = String(it?.name || it?.title || it?.productName || it?.menuName || '').trim();
            if (cat) menuCats.add(cat);
            if (cat && name) {
              if (!byCat[cat]) byCat[cat] = [];
              byCat[cat].push(name);
            }
          }
          const updated = Array.from(new Set([...baseline, ...Array.from(menuCats)]));
          // Expand with aliases so inventory filters match UI categories
          const aliasExpanded = (() => {
            const out = new Set(updated);
            const map = {
              'Snacks': 'Snacks – Fries',
              'Combo Drink + Snack': 'Snacks – Fries',
              'Combo Drink - Snacks': 'Snacks – Fries',
            };
            for (const c of updated) {
              const m = map[c]; if (m) out.add(m);
            }
            return Array.from(out);
          })();
          setCategories(aliasExpanded);
          setProductsByCategory((prev) => {
            const merged = { ...prev };
            for (const k of Object.keys(byCat)) {
              const ak = resolveCategoryAlias(k);
              const list = Array.from(new Set([...(prev[ak] || []), ...byCat[k]]));
              merged[ak] = list;
            }
            try { localStorage.setItem('inventoryV2ProductsByCategory', JSON.stringify(merged)); } catch (_) {}
            return merged;
          });
          try { localStorage.setItem('inventoryV2Categories', JSON.stringify(aliasExpanded)); } catch (_) {}
        } catch (_) { /* silent */ }
      };
      // Initial fetch and then poll every 3s
      fetchInventory();
      fetchMenuCategories();
      pollId = setInterval(() => { fetchInventory(); fetchMenuCategories(); }, 3000);
    };
    const startSocket = () => {
      if (!SERVER_URL) return;
      try {
        if (socketRef.current) { try { socketRef.current.disconnect(); } catch (_) {} }
        socketRef.current = io(SERVER_URL, { transports: ['websocket', 'polling'] });
        
        socketRef.current.on('inventory-update', (updates) => {
           if (!Array.isArray(updates)) return;
           setItems((prev) => {
             const map = new Map(prev.map(i => [i.id, i]));
             let changed = false;
             updates.forEach(u => {
               if (map.has(u.id)) {
                 const existing = map.get(u.id);
                 // Only update if stock actually changed to avoid render thrashing
                 if (existing.stock !== u.stock) {
                   map.set(u.id, { ...existing, stock: u.stock });
                   changed = true;
                 }
               }
             });
             if (changed) {
               const updated = Array.from(map.values());
               try { localStorage.setItem('inventoryV2Items', JSON.stringify(updated)); } catch (_) {}
               return updated;
             }
             return prev;
           });
        });
      } catch (e) {
        console.warn("Socket init failed", e);
      }
    };
    // Listen to Orders and flag consumption only when an order is completed
    const startOrdersListener = () => {
      if (!REALTIME_ENABLED) return; // skip Firestore listeners when disabled
      try {
        const refs = [
          collection(db, "orders"),
          collection(db, "Orders"),
          collectionGroup(db, "orders"),
          collectionGroup(db, "Orders"),
        ];
        const unsubs = refs.map((ref) => onSnapshot(ref, (snap) => {
          try {
            let anyCompleted = false;
            snap.docChanges().forEach((change) => {
              const data = change.doc.data() || {};
              const status = String(data.status || "").toLowerCase();
              // Gate consumption only when an existing order is MODIFIED to completed
              if (change.type === 'modified' && status === 'completed') anyCompleted = true;
            });
            if (anyCompleted) {
              setHasConsumption(true);
              try { localStorage.setItem('inventoryHasConsumption', 'true'); } catch (_) {}
            }
          } catch (_) {}
        }, (err) => {
          console.warn("Orders listener error:", err?.message || err);
        }));
        ordersUnsub = () => { unsubs.forEach((u) => { try { u(); } catch (_) {} }); };
      } catch (e) {
        console.warn("Failed to start Orders listener:", e?.message || e);
      }
    };
    const startListener = () => {
      if (unsub) {
        unsub();
        unsub = null;
      }
      if (txUnsub) {
        txUnsub();
        txUnsub = null;
      }
      if (invUnsub) {
        try { invUnsub(); } catch (_) {}
        invUnsub = null;
      }
      // Disable Firestore real-time tracking for items; use server events/polling instead
      startServerPolling();
      // Keep listening to transactions in Firestore (optional, best effort)
      if (REALTIME_ENABLED) {
        try {
          txUnsub = onSnapshot(
            collection(db, "transactions"),
            (txSnap) => {
              const list = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
              setTransactions(list);
              try { localStorage.setItem('inventoryV2Transactions', JSON.stringify(list)); } catch (_) {}
              // Trigger low-stock notifications for newly added remote alerts
              try {
                if (hasConsumption) {
                  txSnap.docChanges().forEach((change) => {
                    try {
                      if (change.type !== 'added') return;
                      const doc = change.doc;
                      const data = doc.data() || {};
                      const t = String(data.type || '').toLowerCase();
                      if (t !== 'low_stock_alert') return;
                      // Skip local pending writes to avoid duplicate notifications
                      const pending = (doc.metadata && doc.metadata.hasPendingWrites) ? true : false;
                      if (pending) return;
                      const tx = { id: doc.id, ...data, timestamp: data.timestamp || new Date().toISOString() };
                      notifyLowStock(tx);
                    } catch (_) {}
                  });
                }
              } catch (_) {}
            },
            (err) => {
              console.warn("Transactions listener error:", err?.message || err);
            }
          );
        } catch (_) {}
      }

      // Sync Inventory tab with Firestore inventory updates (override local stock for accuracy)
      if (REALTIME_ENABLED) {
        try {
          invUnsub = onSnapshot(collection(db, "inventory"), (invSnap) => {
          const remoteList = invSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }))
            .filter(d => d.name && String(d.name).trim());
          // Collapse remote duplicates by normalized name BEFORE merging
          const byNameRemote = new Map();
          const chooseRemoteWinner = (a, b) => {
            try {
              const aRL = Number(a?.reorderLevel || 0);
              const bRL = Number(b?.reorderLevel || 0);
              if (aRL !== bRL) return aRL > bRL ? a : b;
              const aStock = Number(a?.stock || 0);
              const bStock = Number(b?.stock || 0);
              if (aStock !== bStock) return aStock >= bStock ? a : b;
            } catch (_) {}
            // Default to first
            return a;
          };
          for (const r of remoteList) {
            const nameKey = normalizeName(r?.name || '');
            // Skip any remote items the user explicitly deleted (tombstoned)
            if (deletedKeysRef.current && deletedKeysRef.current.has(nameKey)) continue;
            const cur = byNameRemote.get(nameKey);
            if (!cur) byNameRemote.set(nameKey, r); else byNameRemote.set(nameKey, chooseRemoteWinner(cur, r));
          }
          const collapsedRemote = Array.from(byNameRemote.values());
          setItems((prev) => {
            const byId = new Map(prev.map((it) => [it.id, it]));
            const byNameLocal = new Map(prev.map((it) => [normalizeName(it?.name || ''), it]));
            let changed = false;
            for (const r of collapsedRemote) {
              const rStock = Number(r.stock || 0);
              const nameKey = normalizeName(r?.name || '');
              // Try to read server timestamp
              let remoteUpdatedMs = 0;
              try {
                const u = r.updatedAt;
                if (u && typeof u.toMillis === 'function') remoteUpdatedMs = u.toMillis();
                else if (u && typeof u === 'number') remoteUpdatedMs = Number(u) || 0;
              } catch (_) {}
              const localItem = byNameLocal.get(nameKey);
              if (localItem) {
                // If we have a local edit and remote is older or missing timestamp, keep local stock
                let keepLocalStock = false;
                try {
                  const localEditMs = (lastLocalEditRef.current && lastLocalEditRef.current.get(localItem.id)) || (pendingSyncRef.current && pendingSyncRef.current.get(localItem.id)?.ts);
                  if (localEditMs) {
                    if (!(remoteUpdatedMs && remoteUpdatedMs >= Number(localEditMs))) keepLocalStock = true;
                  }
                } catch (_) {}
                const merged = {
                  ...localItem,
                  name: r.name ?? localItem.name,
                  unit: r.unit ?? localItem.unit,
                  reorderLevel: r.reorderLevel ?? localItem.reorderLevel,
                  type: r.type ?? localItem.type,
                  cost: r.cost ?? localItem.cost,
                  stock: keepLocalStock ? Number(localItem.stock || 0) : rStock,
                };

                // FIX: Adopt remote ID if local item is currently local-only (local_*)
                // This ensures future edits write to Firestore instead of being local-only.
                if (String(localItem.id).startsWith('local_') && r.id && !String(r.id).startsWith('local_')) {
                  merged.id = r.id;
                  // Migrate concurrency locks to the new ID so we don't lose local edit protection
                  try {
                    if (pendingSyncRef.current.has(localItem.id)) {
                      const val = pendingSyncRef.current.get(localItem.id);
                      pendingSyncRef.current.delete(localItem.id);
                      pendingSyncRef.current.set(r.id, val);
                    }
                    if (lastLocalEditRef.current.has(localItem.id)) {
                      const val = lastLocalEditRef.current.get(localItem.id);
                      lastLocalEditRef.current.delete(localItem.id);
                      lastLocalEditRef.current.set(r.id, val);
                    }
                  } catch (_) {}
                  // Replace entry in the map
                  byId.delete(localItem.id);
                  byId.set(merged.id, merged);
                  changed = true;
                } else {
                  const metaChanged = (
                    (merged.name !== localItem.name) ||
                    (merged.unit !== localItem.unit) ||
                    (merged.reorderLevel !== localItem.reorderLevel) ||
                    (merged.type !== localItem.type) ||
                    (merged.cost !== localItem.cost) ||
                    (merged.stock !== localItem.stock)
                  );
                  if (metaChanged) { byId.set(localItem.id, merged); changed = true; }
                }
                try {
                  // Check lock on the final ID (merged.id)
                  const pend = pendingSyncRef.current && pendingSyncRef.current.get(merged.id);
                  if (pend) {
                    if ((remoteUpdatedMs && remoteUpdatedMs >= Number(pend.ts)) || (Number(rStock) === Number(pend.stock))) {
                      pendingSyncRef.current.delete(merged.id);
                      lastLocalEditRef.current.delete(merged.id);
                    }
                  }
                } catch (_) {}
              } else {
                // No local item with this name; add remote as new
                byId.set(r.id, {
                  id: r.id,
                  name: r.name || '',
                  stock: rStock,
                  unit: r.unit,
                  reorderLevel: r.reorderLevel,
                  type: r.type || newType,
                  cost: r.cost,
                });
                changed = true;
              }
            }
            if (changed) {
              const updated = Array.from(byId.values());
              // As a safety, dedupe by normalized name locally before emit
              const seen = new Set();
              const unique = [];
              for (const it of updated) {
                const k = normalizeName(it?.name || '');
                if (deletedKeysRef.current && deletedKeysRef.current.has(k)) continue; // never re-add tombstoned locally
                if (seen.has(k)) continue; seen.add(k); unique.push(it);
              }
              try { localStorage.setItem('inventoryV2Items', JSON.stringify(unique)); } catch (_) {}
              try { window.dispatchEvent(new Event('inventoryV2:items-updated')); } catch (_) {}
              return unique;
            }
            return prev;
          });
          }, (err) => {
            console.warn("Inventory listener error:", err?.message || err);
          });
        } catch (_) { /* ignore */ }
      }

      // Mirror Menu/Product categories into Inventory categories (real-time)
      try {
        if (!REALTIME_ENABLED) {
          productsUnsub = null;
        } else {
        productsUnsub = onSnapshot(collection(db, 'products'), (psnap) => {
          const baseline = ["Espresso Blends"]; // defaults
          const productCats = new Set();
          const byCat = {};
          psnap.docs.forEach((d) => {
            const pdata = d.data() || {};
            const cat = String(pdata.category || pdata.type || '').trim();
            const name = String(pdata.name || pdata.title || pdata.productName || pdata.menuName || '').trim();
            if (cat) productCats.add(cat);
            if (cat && name) {
              if (!byCat[cat]) byCat[cat] = [];
              byCat[cat].push(name);
            }
          });
          const updatedCats = Array.from(new Set([...baseline, ...Array.from(productCats)]));
          // Include aliased inventory categories so filters work consistently
          const aliasExpanded = (() => {
            const out = new Set(updatedCats);
            const map = {
              'Snacks': 'Snacks – Fries',
              'Combo Drink + Snack': 'Snacks – Fries',
              'Combo Drink - Snacks': 'Snacks – Fries',
            };
            for (const c of updatedCats) {
              const m = map[c]; if (m) out.add(m);
            }
            return Array.from(out);
          })();
          setCategories(aliasExpanded);
          setProductsByCategory((prev) => {
            const merged = { ...prev };
            for (const k of Object.keys(byCat)) {
              const list = Array.from(new Set([...(prev[k] || []), ...byCat[k]]));
              merged[k] = list;
            }
            try { localStorage.setItem('inventoryV2ProductsByCategory', JSON.stringify(merged)); } catch (_) {}
            return merged;
          });
          try { localStorage.setItem('inventoryV2Categories', JSON.stringify(aliasExpanded)); } catch (_) {}
        });
        }
      } catch (_) { /* ignore */ }
    };

    // Sockets enabled: listen for real-time stock updates
    startListener();
    startSocket();
    // Purge non-categorized items once initial categories are known
    setTimeout(() => { try { purgeItemsWithoutCategory(); } catch (_) {} }, 0);
    // Ensure all items have Reorder levels for auto-restock
    setTimeout(() => { try { ensureAllItemsHaveReorderLevels(); } catch (_) {} }, 50);
    startOrdersListener();

    const authUnsub = auth.onAuthStateChanged(() => {
      if (auth.currentUser) {
        startListener();
      } else if (unsub) {
        if (unsub) { unsub(); unsub = null; }
        if (txUnsub) { txUnsub(); txUnsub = null; }
        // Keep local inventory only; no server banner
        startServerPolling();
      }
    });

  return () => {
      if (unsub) unsub();
      if (txUnsub) txUnsub();
      if (productsUnsub) productsUnsub();
      if (ordersUnsub) ordersUnsub();
      if (authUnsub) authUnsub();
      if (pollId) clearInterval(pollId);
      if (socketRef.current) { try { socketRef.current.disconnect(); } catch (_) {} socketRef.current = null; }
    };
  }, []);

  // 🔹 Live-sync from Orders: reload local items when inventory changes
  useEffect(() => {
    const reloadFromLocal = () => {
      try {
        const savedItems = localStorage.getItem('inventoryV2Items');
        if (savedItems) { setItems(JSON.parse(savedItems)); }
      } catch (_) {}
    };
    try {
      window.addEventListener('inventoryV2:items-updated', reloadFromLocal);
      window.addEventListener('inventoryV2:items-reload', reloadFromLocal);
    } catch (_) {}
    return () => {
      try {
        window.removeEventListener('inventoryV2:items-updated', reloadFromLocal);
        window.removeEventListener('inventoryV2:items-reload', reloadFromLocal);
      } catch (_) {}
    };
  }, []);

  // 🔹 Add Item (using localStorage with Firebase fallback)
  const addItem = async () => {
    if (!newItem.trim() || !newStock || isNaN(newStock)) {
      alert("Please enter a valid item name and stock amount!");
      return;
    }

    // Uniqueness check: do not allow duplicate names (normalized)
    try {
      const key = normalizeName(newItem.trim());
      
      // If it was previously deleted, remove from deletedKeys so we can sync it again
      if (deletedKeysRef.current.has(key)) {
        const next = new Set(deletedKeysRef.current);
        next.delete(key);
        deletedKeysRef.current = next;
        setDeletedKeys(Array.from(next));
        try { localStorage.setItem('inventoryV2DeletedNames', JSON.stringify(Array.from(next))); } catch (_) {}
      }

      const effType = resolveCategoryAlias(newType);
      const exists = (items || []).some((it) => normalizeName(it?.name || '') === key && resolveCategoryAlias(it?.type || '') === effType);
      if (exists) {
        setFlash({ type: 'warning', text: `Ingredient already exists: ${newItem.trim()}` });
        setTimeout(() => setFlash(null), 2500);
        return; // block duplicate add
      }
    } catch (_) {}

    const payload = {
      name: newItem.trim(),
      stock: parseInt(newStock),
      unit: (newUnit || "").trim() || undefined,
      reorderLevel: newReorder ? parseInt(newReorder) : undefined,
      type: resolveCategoryAlias(newType),
      cost: newCost ? parseFloat(newCost) : undefined,
      createdAt: new Date().toISOString(),
    };

    try {
      let newItemObj = null;
      let savedRemotely = false;
      // Try create in Firestore with auto ID first
      try {
        const created = await addDoc(collection(db, "inventory"), payload);
        newItemObj = { id: created.id, ...payload };
        savedRemotely = true;
      } catch (firebaseError) {
        // Fallback: save locally when Firestore write fails
        console.error("Firebase save failed, saving locally:", firebaseError);
        newItemObj = { id: `local_${Date.now()}`, ...payload };
        // Inform user this item is local-only due to permission/rules
        setFlash({ type: 'warning', text: 'Saved locally only (no DB permission). See Settings → Auth.' });
        setTimeout(() => setFlash(null), 3000);
      }

      // Update local state & localStorage (merged)
      const updatedItems = [...items, newItemObj];
      setItems(updatedItems);
      localStorage.setItem('inventoryV2Items', JSON.stringify(updatedItems));
      // If this name was previously deleted, clear its tombstone so it can exist again
      try {
        const key = normalizeName(payload.name);
        setDeletedKeys((prev) => {
          const next = (prev || []).filter((k) => k !== key);
          try { localStorage.setItem('inventoryV2DeletedNames', JSON.stringify(next)); } catch (_) {}
          return next;
        });
      } catch (_) {}

      // Reset form
      setNewItem("");
      setNewStock("");
      setNewUnit("");
      setNewReorder("");
      setNewType(payload.type);
      setNewCost("");
      // Keep ingredients list stable; do not auto-switch category
      setSearch("");
      setFlash({ type: savedRemotely ? 'success' : 'warning', text: savedRemotely ? `Item added: ${payload.name}` : `Item added locally: ${payload.name}` });
      setTimeout(() => setFlash(null), 2500);
      // Optionally scroll to list
      try { setTimeout(() => { const el = document.getElementById('inventory-list'); el && el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 0); } catch(_){}
    } catch (error) {
      console.error("Error adding item:", error);
      setFlash({ type: 'error', text: 'Failed to add item. Local mode only.' });
      setTimeout(() => setFlash(null), 3000);
    }
  };

  // --- Auto-decrement helpers ---
  const normalizeName = (s) => {
    try {
      return String(s || "")
        .toLowerCase()
        .replace(/\b(\d+)\s*oz\b/g, "")
        .replace(/\b(hot|iced|cold)\b/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
    } catch (_) { return String(s || "").toLowerCase(); }
  };

  const similarity = (a, b) => {
    const aT = normalizeName(a).split(/\s+/).filter(Boolean);
    const bT = normalizeName(b).split(/\s+/).filter(Boolean);
    const setA = new Set(aT);
    const setB = new Set(bT);
    let inter = 0;
    setA.forEach((t) => { if (setB.has(t)) inter++; });
    const union = new Set([...setA, ...setB]).size || 1;
    return inter / union;
  };

  const findBestMatchIndex = (orderName, currentItems) => {
    const nOrder = normalizeName(orderName);
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < currentItems.length; i++) {
      const it = currentItems[i];
      const nProd = normalizeName(it?.name || "");
      let score = 0;
      if (nOrder === nProd) score = 1;
      else if (nOrder.includes(nProd) || nProd.includes(nOrder)) score = 0.9;
      else score = similarity(nOrder, nProd);
      if (score > bestScore) { bestScore = score; bestIdx = i; }
    }
    return bestScore >= 0.5 ? bestIdx : -1; // threshold to avoid wrong matches
  };

  const applyOrderToLocal = (orderItems, currentItems) => {
    let updated = [...currentItems];
    for (const oi of orderItems) {
      const name = String(oi?.name || oi?.product?.name || "");
      const qty = Number(oi?.quantity || 1);
      if (!name || qty <= 0) continue;
      const idx = findBestMatchIndex(name, updated);
      if (idx >= 0) {
        const cur = Number(updated[idx].stock || 0);
        updated[idx] = { ...updated[idx], stock: Math.max(0, cur - qty) };
      }
    }
    return updated;
  };

  // Merge server inventory updates into local items by normalized name
  const mergeServerInventory = (serverInv) => {
    try {
      const current = Array.isArray(items) ? items : [];
      const byName = new Map(current.map((it) => [normalizeName(it.name), it]));
      const updated = [...current];
      const pushOrUpdate = (sv) => {
        const name = String(sv?.name || sv?.itemName || '').trim();
        if (!name) return;
        const stock = Number(sv?.stock ?? sv?.quantity ?? sv?.qty ?? 0);
        const unit = sv?.unit || undefined;
        const key = normalizeName(name);
        // Skip any server inventory that matches a tombstoned ingredient
        if (deletedKeysRef.current && deletedKeysRef.current.has(key)) return;
        if (byName.has(key)) {
          const idx = updated.findIndex((u) => normalizeName(u.name) === key);
          if (idx >= 0) {
            updated[idx] = { ...updated[idx], stock, unit: updated[idx].unit ?? unit };
          }
        } else {
          const id = `server_${key}`;
          const payload = { id, name, stock, unit, type: sv?.type || 'Espresso Blends' };
          updated.push(payload);
        }
      };
      const arr = Array.isArray(serverInv) ? serverInv : [];
      arr.forEach(pushOrUpdate);
      setItems(updated);
      try { localStorage.setItem('inventoryV2Items', JSON.stringify(updated)); } catch (_) {}
    } catch (e) {
      console.warn('Failed to merge server inventory:', e?.message || e);
    }
  };

  const persistDecrementsToFirestore = async (orderItems, updatedItems) => {
    try {
      for (const oi of orderItems) {
        const name = String(oi?.name || oi?.product?.name || "");
        const qty = Number(oi?.quantity || 1);
        if (!name || qty <= 0) continue;
        const idx = findBestMatchIndex(name, updatedItems);
        if (idx >= 0) {
          const matched = updatedItems[idx];
          if (matched?.id) {
            try {
              await updateDoc(doc(db, "inventory", String(matched.id)), { stock: increment(-qty) });
            } catch (_) { /* ignore permission errors */ }
          }
        }
      }
    } catch (_) {}
  };

  // 🔹 Purge items that do not belong to any known category
  const purgeItemsWithoutCategory = async () => {
    // Disabled to prevent flicker and accidental removal during category updates
    return;
  };

  // 🔹 Remove duplicates by normalized name (across categories) and keep one winner
  const deduplicateInventory = async () => {
    try {
      const arr = Array.isArray(items) ? items : [];
      const byKey = new Map();
      const duplicates = [];
      const chooseWinner = (a, b) => {
        // Prefer the item with the most recent known edit/update
        const getRecencyMs = (it) => {
          let ms = 0;
          try {
            const pend = pendingSyncRef.current && pendingSyncRef.current.get(String(it?.id || ''));
            if (pend && pend.ts) ms = Math.max(ms, Number(pend.ts) || 0);
          } catch (_) {}
          try {
            const loc = lastLocalEditRef.current && lastLocalEditRef.current.get(String(it?.id || ''));
            if (loc) ms = Math.max(ms, Number(loc) || 0);
          } catch (_) {}
          try {
            const u = it?.updatedAt;
            if (u && typeof u.toMillis === 'function') ms = Math.max(ms, u.toMillis());
            else if (typeof u === 'number') ms = Math.max(ms, Number(u) || 0);
          } catch (_) {}
          try {
            const c = new Date(it?.createdAt || 0).getTime();
            if (!isNaN(c)) ms = Math.max(ms, c);
          } catch (_) {}
          return ms;
        };
        const aRec = getRecencyMs(a);
        const bRec = getRecencyMs(b);
        if (aRec !== bRec) return aRec >= bRec ? a : b;

        const aRL = Number(a?.reorderLevel || 0);
        const bRL = Number(b?.reorderLevel || 0);
        if (aRL !== bRL) return aRL > bRL ? a : b;

        const aStock = Number(a?.stock || 0);
        const bStock = Number(b?.stock || 0);
        if (aStock !== bStock) return aStock >= bStock ? a : b;

        // Prefer remote only as a final tiebreaker; treat server_* as local
        const aRemote = (!String(a?.id || '').startsWith('local_') && !String(a?.id || '').startsWith('server_'));
        const bRemote = (!String(b?.id || '').startsWith('local_') && !String(b?.id || '').startsWith('server_'));
        if (aRemote !== bRemote) return aRemote ? a : b;

        const aCreated = new Date(a?.createdAt || 0).getTime();
        const bCreated = new Date(b?.createdAt || 0).getTime();
        return (isNaN(aCreated) || isNaN(bCreated) || aCreated <= bCreated) ? a : b;
      };
      for (const it of arr) {
        const nameKey = normalizeName(it?.name || '');
        // Deduplicate purely by name so cross-category duplicates are removed
        const comboKey = nameKey;
        const cur = byKey.get(comboKey);
        if (!cur) byKey.set(comboKey, it);
        else {
          const win = chooseWinner(cur, it);
          const lose = win === cur ? it : cur;
          byKey.set(comboKey, win);
          duplicates.push(lose);
        }
      }
      if (duplicates.length > 0) {
        const unique = Array.from(byKey.values());
        setItems(unique);
        try { localStorage.setItem('inventoryV2Items', JSON.stringify(unique)); } catch (_) {}
        // Best-effort delete duplicate docs from Firestore
        for (const it of duplicates) {
          try { if (!String(it?.id || '').startsWith('local_')) await deleteDoc(doc(db, 'inventory', String(it.id))); } catch (_) {}
        }
      }
    } catch (e) {
      console.warn('Deduplication failed:', e?.message || e);
    }
  };

  // Auto-deduplicate when duplicates are detected, but throttle to avoid UI flicker
  const __dedupCooldownRef = useRef(0);
  useEffect(() => {
    try {
      const seen = new Set();
      let dupCount = 0;
      for (const it of (items || [])) {
        const nameKey = normalizeName(it?.name || '');
        if (seen.has(nameKey)) dupCount++; else seen.add(nameKey);
      }
      const now = Date.now();
      const canRun = now - (__dedupCooldownRef.current || 0) > 10000; // 10s cooldown
      if (dupCount > 0 && canRun) {
        __dedupCooldownRef.current = now;
        deduplicateInventory();
      }
    } catch (_) {}
  }, [items]);

  // 🔹 Seed ingredients for a category based on products
  const resolveCategoryAlias = (cat) => {
    const key = String(cat || '').trim();
    const map = {
      'Snacks': 'Snacks – Fries',
      'Combo Drink + Snack': 'Snacks – Fries',
      'Combo Drink - Snacks': 'Snacks – Fries',
    };
    return map[key] || key;
  };

  const lookupDefaultFor = (ingName, cat) => {
    try {
      const arr = CATEGORY_CATALOGS[resolveCategoryAlias(cat)] || [];
      const key = normalizeName(canonicalizeName(ingName));
      const found = arr.find((i) => normalizeName(i.name) === key);
      return { unit: found?.unit, reorderLevel: found?.reorderLevel };
    } catch (_) { return { unit: undefined, reorderLevel: undefined }; }
  };

  const seedIngredientsForCategory = (cat) => {
    if (!cat || cat === 'All Items' || cat === 'Transactions' || cat === 'Low Stock Alerts') return;
    const effCat = resolveCategoryAlias(cat);
    const productNames = productsByCategory?.[cat] || productsByCategory?.[effCat] || [];
    const agg = new Map();
    for (const pname of productNames) {
      const recipe = getEspressoRecipe(pname) || [];
      for (const ing of recipe) {
        const key = normalizeName(canonicalizeName(ing.name));
        if (!agg.has(key)) {
          agg.set(key, { name: canonicalizeName(ing.name), unit: ing.unit });
        }
      }
    }
    const candidates = agg.size > 0 ? Array.from(agg.values()) : (CATEGORY_CATALOGS[effCat] || []);
    // Category-specific existence check: allow same ingredient across different categories
    const existingKeysInCat = new Set((items || [])
      .filter((i) => resolveCategoryAlias(i?.type || '') === effCat)
      .map((i) => normalizeName(i.name)));
    const deletedKeysInCat = new Set((items || [])
      .filter((i) => resolveCategoryAlias(i?.type || '') === effCat && i?.deleted)
      .map((i) => normalizeName(i.name)));
    const created = [];
    for (const ing of candidates) {
      const key = normalizeName(canonicalizeName(ing.name));
      // Skip if already present in this category or tombstoned here
      if (existingKeysInCat.has(key)) continue;
      if (deletedKeysInCat.has(key)) continue;
      const defaults = lookupDefaultFor(ing.name, effCat);
      const payload = {
        id: `local_${Date.now()}_${Math.random().toString(36).slice(2)}`,
        name: canonicalizeName(ing.name),
        stock: 0,
        unit: ing.unit || defaults.unit,
        reorderLevel: defaults.reorderLevel,
        type: effCat,
        createdAt: new Date().toISOString(),
      };
      created.push(payload);
    }
    if (created.length > 0) {
      const updated = [...items, ...created];
      setItems(updated);
      try { localStorage.setItem('inventoryV2Items', JSON.stringify(updated)); } catch (_) {}
    }
    const nextSeeded = Array.from(new Set([...(seededCats || []), cat]));
    setSeededCats(nextSeeded);
    try { localStorage.setItem('inventoryV2SeededCats', JSON.stringify(nextSeeded)); } catch (_) {}
  };

  // 🔹 Ensure every ingredient has a Reorder level
  const computeDefaultReorder = (name, unit, cat) => {
    try {
      const catalog = CATEGORY_CATALOGS[cat] || [];
      const key = normalizeName(canonicalizeName(name));
      const match = catalog.find((i) => normalizeName(i.name) === key);
      if (match?.reorderLevel && Number(match.reorderLevel) > 0) return Number(match.reorderLevel);
    } catch (_) {}
    const u = String(unit || '').toLowerCase();
    if (u === 'ml') return 500;
    if (u === 'g') return 250;
    if (u === 'pcs') return 100;
    return 100;
  };

  const ensureAllItemsHaveReorderLevels = async () => {
    try {
      let changed = false;
      const updated = (items || []).map((it) => {
        const has = Number(it?.reorderLevel || 0) > 0;
        if (has) return it;
        const def = computeDefaultReorder(it?.name, it?.unit, it?.type);
        changed = true;
        return { ...it, reorderLevel: def };
      });
      if (changed) {
        setItems(updated);
        try { localStorage.setItem('inventoryV2Items', JSON.stringify(updated)); } catch (_) {}
        // Best-effort persist
        for (const it of updated) {
          try { await setDoc(doc(db, 'inventory', String(it.id)), { reorderLevel: it.reorderLevel }, { merge: true }); } catch (_) {}
        }
      }
    } catch (_) {}
  };

  // 🔹 Seed Inventory with sample products

  const seedInventory = async () => {
    try {
      const existing = new Map(items.map((it) => [normalizeName(it.name), it]));
      const created = [];
      for (const ing of ESPRESSO_INGREDIENTS) {
        const key = normalizeName(ing.name);
        if (existing.has(key)) continue;
        const payload = { name: ing.name, stock: 50, unit: ing.unit, reorderLevel: ing.reorderLevel, type: "Espresso Blends", createdAt: new Date().toISOString() };
        try {
          const ref = await addDoc(collection(db, "inventory"), payload);
          created.push({ id: ref.id, ...payload });
        } catch (_) {
          created.push({ id: `local_${Date.now()}`, ...payload });
        }
      }
      if (created.length > 0) {
        const updated = [...items, ...created];
        setItems(updated);
        try { localStorage.setItem('inventoryV2Items', JSON.stringify(updated)); } catch (_) {}
        setFlash({ type: 'success', text: `Added ${created.length} espresso ingredients` });
        setTimeout(() => setFlash(null), 2500);
        setActiveTab('Espresso Blends');
      } else {
        setFlash({ type: 'warning', text: 'Espresso ingredients already present' });
        setTimeout(() => setFlash(null), 2000);
      }
    } catch (e) {
      setFlash({ type: 'error', text: 'Failed to seed ingredients' });
      setTimeout(() => setFlash(null), 2500);
    }
  };

  // 🔹 Seed all provided ingredient lists (deduplicated)
  const seedAllProvidedIngredients = async () => {
    try {
      const ensureCats = [
        "Espresso Blends",
        "Fruit Tea & Non-Coffee Bases",
        "Matcha & Milk Series",
        "Frappe (Blended Series)",
        "Rice Meals",
        "Snacks – Fries",
        "Sandwiches",
        "Others / Add-ons",
      ];
      // Ensure categories exist and persist
      const catUpdated = Array.from(new Set([...(categories || []), ...ensureCats]));
      setCategories(catUpdated);
      try { localStorage.setItem('inventoryV2Categories', JSON.stringify(catUpdated)); } catch (_) {}

      const existing = new Map(items.map((it) => [normalizeName(it.name), it]));
      const all = [
        ...ESPRESSO_INGREDIENTS,
        ...FRUIT_TEA_INGREDIENTS,
        ...MATCHA_MILK_INGREDIENTS,
        ...FRAPPE_INGREDIENTS,
        ...RICE_MEALS_INGREDIENTS,
        ...SNACKS_FRIES_INGREDIENTS,
        ...SANDWICHES_INGREDIENTS,
        ...OTHERS_ADDONS_INGREDIENTS,
      ];
      const byName = new Map();
      for (const ing of all) {
        const canonical = canonicalizeName(ing.name);
        const key = normalizeName(canonical);
        if (!byName.has(key)) {
          byName.set(key, { ...ing, name: canonical });
        }
      }
      const candidates = Array.from(byName.values());
      const created = [];
      for (const ing of candidates) {
        const key = normalizeName(ing.name);
        if (existing.has(key)) continue;
        const payload = {
          name: ing.name,
          stock: 50,
          unit: ing.unit,
          reorderLevel: ing.reorderLevel,
          type: ing.type,
          createdAt: new Date().toISOString(),
        };
        try {
          const ref = await addDoc(collection(db, "inventory"), payload);
          created.push({ id: ref.id, ...payload });
        } catch (_) {
          created.push({ id: `local_${Date.now()}_${Math.random().toString(36).slice(2)}`, ...payload });
        }
      }
      if (created.length > 0) {
        const updated = [...items, ...created];
        setItems(updated);
        try { localStorage.setItem('inventoryV2Items', JSON.stringify(updated)); } catch (_) {}
        setFlash({ type: 'success', text: `Added ${created.length} unique ingredients` });
        setTimeout(() => setFlash(null), 2500);
        setActiveTab('All Items');
      } else {
        setFlash({ type: 'warning', text: 'All provided ingredients already exist' });
        setTimeout(() => setFlash(null), 2000);
      }
    } catch (e) {
      console.error('Seed-all failed:', e);
      setFlash({ type: 'error', text: 'Failed to seed all ingredients' });
      setTimeout(() => setFlash(null), 2500);
    }
  };

  // 🔹 Remove Item (with localStorage sync)
  const removeItem = async (id) => {
    if (window.confirm("Are you sure you want to delete this item?")) {
      try {
        // Mark tombstone by normalized name so listeners/seeding won't re-add it
        try {
          const target = (items || []).find((it) => it.id === id);
          if (target && target.name) {
            const key = normalizeName(target.name);
            setDeletedKeys((prev) => {
              const next = Array.from(new Set([...(prev || []), key]));
              try { localStorage.setItem('inventoryV2DeletedNames', JSON.stringify(next)); } catch (_) {}
              return next;
            });
          }
        } catch (_) {}
        // Remove from local state
        const updatedItems = items.filter(item => item.id !== id);
        setItems(updatedItems);
        
        // Update localStorage
        localStorage.setItem('inventoryV2Items', JSON.stringify(updatedItems));
        
        // Try to remove from Firebase (but don't block on it)
        try {
          await deleteDoc(doc(db, "inventory", id));
        } catch (firebaseError) {
          console.error("Firebase delete failed, but item removed locally:", firebaseError);
        }
      } catch (error) {
        console.error("Error deleting item:", error);
        alert("Error deleting item. Please try again.");
      }
    }
  };

  // 🔹 Record transaction (best-effort Firestore)
  const recordTransaction = async (tx) => {
    const txWithMeta = { ...tx, timestamp: new Date().toISOString() };
    setTransactions((prev) => {
      const updated = [txWithMeta, ...prev];
      try { localStorage.setItem('inventoryV2Transactions', JSON.stringify(updated)); } catch (_) {}
      return updated;
    });
    // Trigger low-stock notification for newly recorded alerts
    try {
      // Gate notifications: only when an order has been completed
      if (String(tx?.type) === 'low_stock_alert' && hasConsumption) {
        // Avoid duplicate popups when the auto-detection already opened one
        if (!lowAlert?.open) notifyLowStock(txWithMeta);
      }
    } catch (_) {}
    try { await addDoc(collection(db, "transactions"), txWithMeta); } catch (_) {}
  };

  // Auto-open low stock popup when the number of depleted (zero) items increases
  useEffect(() => {
    try {
      const prev = Number(prevLowCountRef.current || 0);
      const curr = items.filter((it) => Number(it.stock || 0) <= 0).length;
      if (curr > 0 && curr > prev) {
        const list = items.filter((it) => Number(it.stock || 0) <= 0).map((it) => ({
          itemId: it.id,
          itemName: it.name,
          categoryType: it.type,
          type: 'low_stock_alert',
          quantity: Number(it.stock || 0),
          timestamp: new Date().toISOString(),
        }));
        // Always show popup notification, but never auto-deduct
        notifyLowStock(list);
        // Optionally record transactions for audit only when a completed order has been observed
        if (hasConsumption) {
          for (const tx of list) { try { recordTransaction(tx); } catch (_) {} }
        }
      }
      prevLowCountRef.current = curr;
    } catch (_) {}
  }, [items, hasConsumption]);

  // Keep Low Stock popup in sync when stocks improve (e.g., Stock In / Restock)
  useEffect(() => {
    try {
      if (!lowAlert?.open) return;
      const stillLowNames = items
        .filter((it) => Number(it.stock || 0) <= 0)
        .map((it) => String(it?.name || ''))
        .filter(Boolean);
      const uniq = Array.from(new Set(stillLowNames));
      if (uniq.length === 0) {
        setLowAlert({ open: false, items: [] });
        return;
      }
      // Only update if changed to avoid unnecessary re-renders
      const prevItems = Array.isArray(lowAlert?.items) ? lowAlert.items : [];
      const prevSet = new Set(prevItems);
      const changed = uniq.length !== prevItems.length || uniq.some((n) => !prevSet.has(n));
      if (changed) setLowAlert({ open: true, items: uniq });
    } catch (_) {}
  }, [items, lowAlert?.open]);

  const editItem = async (id) => {
    const target = items.find((it) => it.id === id);
    if (!target) return;
    const name = prompt("Item Name", target.name || "");
    if (name === null) return; // canceled
    const unit = prompt("Unit (e.g., kg, pcs, ml)", target.unit || "");
    if (unit === null) return;
    const reorderLevelStr = prompt("Reorder Level (number)", String(target.reorderLevel ?? ""));
    if (reorderLevelStr === null) return;
    const type = prompt(`Type (Available: ${CATEGORIES.join(', ')})`, target.type || newType) || target.type || newType;
    const costStr = prompt("Cost per unit (optional)", String(target.cost ?? ""));

    const reorderLevel = reorderLevelStr ? parseInt(reorderLevelStr) : undefined;
    const cost = costStr ? parseFloat(costStr) : undefined;

    const updatedItem = { ...target, name, unit, reorderLevel, type, cost };
    setItems((prev) => {
      const oldKey = normalizeName(target.name || '');
      const newKey = normalizeName(name || '');
      // Propagate edits across all items that share the same name
      const updated = prev.map((it) => {
        const k = normalizeName(it.name || '');
        if (k === oldKey) {
          // Keep each item's id; apply new fields uniformly
          return { ...it, name, unit, reorderLevel, type, cost };
        }
        return it;
      });
      try { localStorage.setItem('inventoryV2Items', JSON.stringify(updated)); } catch (_) {}
      return updated;
    });
    try { await setDoc(doc(db, "inventory", id), updatedItem, { merge: true }); }
    catch (e) {
      console.warn('Edit not saved to Firestore; local-only:', e?.message || e);
      setFlash({ type: 'warning', text: 'Edit saved locally only (no DB permission).' });
      setTimeout(() => setFlash(null), 2500);
    }
    await recordTransaction({ itemId: id, itemName: name, categoryType: updatedItem.type, type: "adjust", quantity: 0, note: "Updated item details" });
    try { deduplicateInventory(); } catch (_) {}
  };

  // 🔹 Adjust stock for an item (Stock In/Out/Adjust)
  const adjustStock = async (id, delta, txType = undefined) => {
    // Block automatic consumption deductions unless at least one order is completed
    if (delta < 0 && txType === 'consume' && !hasConsumption) {
      try { console.warn('Auto-consumption blocked: no completed orders yet'); } catch (_) {}
      return; // do not change local or remote stocks
    }
    // Update local state immediately (offline-first) and capture the new absolute quantity
    let newQty = null;
    let targetName = "";
    let catType = newType;
    let reorderValue = 0;
    setItems((prev) => {
      // Find the clicked item first to compute absolute next quantity
      const target = prev.find((it) => it.id === id);
      if (!target) return prev;
      const targetKey = normalizeName(target.name || '');
      const next = Math.max(0, Number(target.stock || 0) + Number(delta));
      newQty = next;
      targetName = target.name || "";
      catType = target.type || newType;
      reorderValue = Number(target.reorderLevel || 0);
      // Propagate the same absolute quantity to any duplicate items with the same name
      const updated = prev.map((item) => {
        const nameKey = normalizeName(item.name || '');
        if (nameKey === targetKey) {
          return { ...item, stock: next };
        }
        return item;
      });
      try { localStorage.setItem("inventoryV2Items", JSON.stringify(updated)); } catch (_) {}
      return updated;
    });

    // Mark last local edit time to avoid brief UI flip during remote sync
    try {
      lastLocalEditRef.current.set(id, Date.now());
      // Mark as pending until remote confirms with a newer updatedAt
      pendingSyncRef.current.set(id, { stock: Number(newQty ?? 0), ts: Date.now() });
    } catch (_) {}

    // Best-effort Firestore sync (no alert on failure; keep local change)
    try {
      // Avoid creating remote docs for local-only items
      if (!String(id).startsWith("local_")) {
        // Write absolute stock to prevent drift when other sessions/apply increments
        await setDoc(
          doc(db, "inventory", id),
          {
            stock: Number(newQty ?? 0),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
    } catch (err2) {
      console.error("Firestore sync failed; stock adjusted locally:", err2);
      setFlash({ type: 'warning', text: 'Stock adjusted locally only (no DB permission).' });
      setTimeout(() => setFlash(null), 2500);
    }

    // Actively collapse any lingering duplicates by name so all tabs stay in sync
    try { deduplicateInventory(); } catch (_) {}

    // After update, record transaction and check low-stock (only on deductions)
    try {
      const inferredType = txType || (delta >= 0 ? "in" : "out");
      await recordTransaction({ itemId: id, itemName: targetName, categoryType: catType, type: inferredType, quantity: Math.abs(delta) });
      // Do not toggle consumption flag on manual stock adjustments
      // Low stock alerts: fire only when item is depleted (stock == 0)
      if (hasConsumption && (inferredType === 'out' || inferredType === 'consume' || delta < 0)) {
        const qtyNow = Number(newQty || 0);
        if (qtyNow <= 0) {
          await recordTransaction({ itemId: id, itemName: targetName, categoryType: catType, type: "low_stock_alert", quantity: qtyNow, note: `Stock depleted (0)` });
        }
      }
    } catch (_) {}
  };

  const filterByTab = (list) => {
    const special = new Set(['Transactions', 'Low Stock Alerts']);
    // Normalize known category aliases (UI vs inventory type labels)
    const resolveCat = (cat) => {
      const key = String(cat || '').trim();
      const map = {
        'Snacks': 'Snacks – Fries',
        'Combo Drink + Snack': 'Snacks – Fries',
        'Combo Drink - Snacks': 'Snacks – Fries',
      };
      return map[key] || key;
    };
    if (activeTab === 'All Items') {
      // Show all items regardless of categories to prevent flicker during category updates
      return list;
    }
    if (special.has(activeTab)) {
      // For special tabs, keep item list constrained to known categories
      return list.filter((it) => (categories || []).includes(String(it?.type || '').trim()));
    }
    // Normal category tab
    const eff = resolveCat(activeTab);
    // Build a set of ingredients required by products in this category
    const productNames = (productsByCategory?.[activeTab] || productsByCategory?.[eff] || []);
    const derivedSet = new Set();
    for (const pname of productNames) {
      const recipe = getEspressoRecipe(pname) || [];
      for (const ing of recipe) {
        const key = normalizeName(canonicalizeName(ing.name));
        derivedSet.add(key);
      }
    }
    return list.filter((it) => {
      const t = String(it?.type || '').trim();
      if (t === eff || t === activeTab) return true;
      // Also include any ingredient names that are required by products in this category
      const nameKey = normalizeName(canonicalizeName(it?.name || ''));
      return derivedSet.has(nameKey);
    });
  };
  // Sort helpers
  const sortByNameAZ = (a, b) => String(a?.name || '').localeCompare(String(b?.name || ''), undefined, { sensitivity: 'base' });
  const sortCatAZ = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base' });
  // UI categories: hide internal alias "Snacks – Fries" and show as "Snacks"
  const uiCategories = useMemo(() => {
    try {
      const base = new Set((categories || []).filter(Boolean).map((s) => String(s).trim()));
      const hasSnacksFries = base.has('Snacks – Fries');
      base.delete('Snacks – Fries');
      if (hasSnacksFries) base.add('Snacks');
      return Array.from(base).sort(sortCatAZ);
    } catch (_) { return Array.from(new Set(categories || [])).sort(sortCatAZ); }
  }, [categories]);
  // Low stock list is driven by zero quantity
  // - LOW when stock <= 0
  const lowStockList = items
    .filter((it) => {
      const stock = Number(it.stock || 0);
      const reorder = Number(it.reorderLevel || 0);
      const type = String(it?.type || '').trim();
      const isIngredientType = (categories || []).includes(type);
      if (!isIngredientType) return false;
      // When viewing a specific category tab, show low-stock alerts only for that category
      const isCategoryTab = !['All Items', 'Transactions', 'Low Stock Alerts'].includes(activeTab);
      const resolveCat = (cat) => {
        const key = String(cat || '').trim();
        const map = {
          'Snacks': 'Snacks – Fries',
          'Combo Drink + Snack': 'Snacks – Fries',
          'Combo Drink - Snacks': 'Snacks – Fries',
        };
        return map[key] || key;
      };
      const eff = resolveCat(activeTab);
      if (isCategoryTab && !(type === eff || type === activeTab)) return false;
      return stock <= 0;
    })
    .sort(sortByNameAZ);
  const allFilteredItems = [...items]
    .sort(sortByNameAZ)
    .filter((it) => String(it?.name || '').toLowerCase().includes(search.toLowerCase()));
  const totalInTab = activeTab === 'Transactions' ? transactions.length : items.length;

  // 🔹 Restock all items to their reorder level (or default when missing)
  const restockAllItems = async () => {
    try {
      let affected = 0;
      for (const it of items) {
        const current = Number(it.stock || 0);
        const reorder = Number(it.reorderLevel || 0);
        let qty = 0;
        if (reorder > 0 && current < reorder) {
          qty = reorder - current;
        } else if (reorder <= 0 && current <= 0) {
          // Default baseline when no reorder level
          qty = 100;
        }
        if (qty > 0) {
          await adjustStock(it.id, qty, 'restock_all');
          affected++;
        }
      }
      setFlash({ type: 'success', text: `Restocked ${affected} item(s)` });
      setTimeout(() => setFlash(null), 2500);
    } catch (e) {
      console.error('Restock all failed:', e?.message || e);
      setFlash({ type: 'error', text: 'Restock all failed' });
      setTimeout(() => setFlash(null), 2500);
    }
  };

  // 🔹 Restock only items with zero stock
  const restockZeroStockItems = async () => {
    try {
      const zeroItems = items.filter((it) => Number(it.stock || 0) <= 0);
      let affected = 0;
      for (const it of zeroItems) {
        const current = Number(it.stock || 0);
        const reorder = Number(it.reorderLevel || 0);
        let qty = 0;
        if (reorder > 0) {
          qty = Math.max(0, reorder - current);
        } else {
          qty = 100; // sensible default when no reorder level
        }
        if (qty > 0) {
          await adjustStock(it.id, qty, 'restock_zero');
          affected++;
        }
      }
      setFlash({ type: 'success', text: `Restocked ${affected} zero-stock item(s)` });
      setTimeout(() => setFlash(null), 2500);
    } catch (e) {
      console.error('Restock zero-stock failed:', e?.message || e);
      setFlash({ type: 'error', text: 'Restock zero-stock failed' });
      setTimeout(() => setFlash(null), 2500);
    }
  };

  // 🔹 Restock a single low-stock item up to its reorder level (or sensible default)
  const restockItem = async (it) => {
    try {
      const current = Number(it?.stock || 0);
      let target = Number(it?.reorderLevel || 0);
      if (!(target > 0)) {
        target = computeDefaultReorder(it?.name, it?.unit, it?.type);
      }
      const qty = Math.max(0, Number(target || 0) - current);
      if (qty <= 0) {
        setFlash({ type: 'warning', text: 'Item already at or above reorder level' });
        setTimeout(() => setFlash(null), 2000);
        return;
      }
      await adjustStock(it.id, qty, 'restock');
      setFlash({ type: 'success', text: `Restocked ${it.name} by ${qty}` });
      setTimeout(() => setFlash(null), 2000);
    } catch (e) {
      console.error('Restock item failed:', e?.message || e);
      setFlash({ type: 'error', text: 'Restock failed for item' });
      setTimeout(() => setFlash(null), 2500);
    }
  };

  // Removed pagination reset effect

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100 p-4 font-sans">
      {/* Overlay toast for alerts to avoid layout shift */}
      {flash && (
        <div style={{ position: 'fixed', top: 16, right: 16, zIndex: 1000, pointerEvents: 'none' }}>
          <div
            className={`alert ${flash.type === 'success' ? 'alert-success' : flash.type === 'error' ? 'alert-error' : 'alert-warning'}`}
            style={{ pointerEvents: 'auto', minWidth: 280, boxShadow: '0 6px 20px rgba(0,0,0,0.18)', borderRadius: 12 }}
          >
            {flash.text}
          </div>
        </div>
      )}
      <div className="max-w-6xl mx-auto space-y-4">
        <h1 className="text-2xl font-bold text-gray-900">📦 Inventory</h1>

        {/* Low stock modal removed in favor of simple notifications */}


        {/* Server status banner removed per request; inventory view stays stable */}

        {/* Category Tabs */}
        <div className="flex" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {["All Items", ...(uiCategories || [])].map((cat) => (
            <button
              key={cat}
              onClick={() => setActiveTab(cat)}
              className={`btn ${activeTab === cat ? 'btn-primary' : 'btn-outline'} btn-sm`}
            >
              {cat}
            </button>
          ))}
        </div>

        {/* KPI cards and search toolbar removed per request */}

        {/* Low Stock Alert Settings removed per request */}

        {/* Manage Categories removed per request */}

        {/* Add Item Form removed per request */}

        {/* Split View: Ingredients | Low Stock */}
        {/* Quick actions removed to prevent mass automatic changes */}
        {/* Split view: Ingredients (left) + Low Stock (right) */}
        <div className="grid" style={{ display: 'grid', gridTemplateColumns: '1.6fr 1fr', gap: 16 }}>
          {/* Left: Ingredients */}
          <div id="inventory-list" className="bg-white shadow-md rounded-xl p-6 border border-gray-200">
            <div className="flex" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
              <h2 className="text-lg font-semibold text-gray-800">Ingredients</h2>
              <button
                className="btn btn-outline btn-sm"
                onClick={async () => {
                  try {
                    await deduplicateInventory();
                    setFlash({ type: 'success', text: 'Removed duplicate ingredients' });
                    setTimeout(() => setFlash(null), 2000);
                  } catch (_) {
                    setFlash({ type: 'error', text: 'Failed to remove duplicates' });
                    setTimeout(() => setFlash(null), 2500);
                  }
                }}
                title="Remove duplicate ingredients"
              >Remove Duplicates</button>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Stock</th>
                  <th>Unit</th>
                  <th>Reorder</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filterByTab(allFilteredItems).map((item) => {
                  const stock = Number(item.stock || 0);
                  const isLow = stock <= 0;
                  return (
                    <tr key={item.id} style={{ cursor: 'default' }}>
                      <td className="font-medium">{item.name}</td>
                      <td>
                        {item.stock} {item.unit || ''}
                        {isLow ? <span className="pill pill-low" style={{ marginLeft: 8 }}>LOW</span> : <span className="pill pill-ok" style={{ marginLeft: 8 }}>OK</span>}
                      </td>
                      <td>{item.unit || '—'}</td>
                      <td>{item.reorderLevel ?? '—'}</td>
                      <td className="row-actions">
                        <button onClick={() => {
                          const qtyStr = prompt('Stock In quantity', '1');
                          if (qtyStr === null) return; const qty = parseInt(qtyStr); if (isNaN(qty) || qty <= 0) return;
                          adjustStock(item.id, qty, 'in');
                        }} className="btn btn-primary btn-sm">Stock In</button>
                        <button onClick={() => {
                          const qtyStr = prompt('Stock Out quantity', '1');
                          if (qtyStr === null) return; const qty = parseInt(qtyStr); if (isNaN(qty) || qty <= 0) return;
                          adjustStock(item.id, -qty, 'out');
                        }} className="btn btn-outline btn-sm">Stock Out</button>
                        <button onClick={() => {
                          const qtyStr = prompt('Adjustment (+/- number)', '0');
                          if (qtyStr === null) return; const qty = parseInt(qtyStr); if (isNaN(qty) || qty === 0) return;
                          adjustStock(item.id, qty, 'adjust');
                        }} className="btn btn-outline btn-sm">Adjust</button>
                        <button onClick={() => editItem(item.id)} className="btn btn-outline btn-tiny" title="Edit">✎</button>
                        <button onClick={() => removeItem(item.id)} className="btn btn-danger-soft btn-tiny" title="Delete">🗑</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Right: Low Stock */}
          <div className="bg-white shadow-md rounded-xl p-6 border border-gray-200">
            <h2 className="text-lg font-semibold mb-4 text-gray-800">Low Stock</h2>
            <table className="table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Stock</th>
                  <th>Reorder</th>
                  <th>Category</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {lowStockList.map((it) => (
                  <tr key={it.id}>
                    <td className="font-medium">{it.name}</td>
                    <td>
                      {it.stock} {it.unit || ''}
                      <span className="pill pill-low" style={{ marginLeft: 8 }}>LOW</span>
                    </td>
                    <td>{it.reorderLevel}</td>
                    <td>{it.type}</td>
                    <td className="row-actions">
                      <button
                        onClick={() => restockItem(it)}
                        className="btn btn-primary btn-sm"
                        title="Restock to reorder level"
                      >
                        Restock
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      {/* Low Stock Popup (informational only; no deductions) */}
      {lowAlert?.open && (
        <div style={{ position: 'fixed', top: 16, right: 16, zIndex: 9999 }}>
          <div className="shadow-lg rounded-lg" style={{ background: '#fff', border: '1px solid #e5e7eb', padding: 16, minWidth: 280 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <strong style={{ color: '#b45309' }}>Low Stock</strong>
              <button className="btn btn-outline btn-tiny" onClick={() => setLowAlert({ open: false, items: [] })} title="Dismiss">×</button>
            </div>
            <div style={{ marginTop: 8 }}>
              {Array.isArray(lowAlert.items) && lowAlert.items.length > 0 ? (
                <ul style={{ margin: 0, paddingLeft: 16 }}>
                  {lowAlert.items.slice(0, 6).map((nm) => (
                    <li key={nm} style={{ lineHeight: '1.5' }}>• {nm}</li>
                  ))}
                </ul>
              ) : (
                <div>No items.</div>
              )}
            </div>
            <div style={{ marginTop: 12, display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button className="btn btn-outline btn-sm" onClick={() => setLowAlert({ open: false, items: [] })}>Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Category helpers removed — category management UI was removed.
