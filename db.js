const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const BUNDLED_DB_PATH = path.join(__dirname, 'data', 'inventory.db');
const SEED_DB_PATH = fs.existsSync(path.join(__dirname, 'seed_inventory.db'))
  ? path.join(__dirname, 'seed_inventory.db')
  : BUNDLED_DB_PATH;
const VOLUME_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH;

function resolveDbPath() {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  if (VOLUME_DIR) {
    try {
      fs.mkdirSync(VOLUME_DIR, { recursive: true });
      fs.mkdirSync(path.join(VOLUME_DIR, 'backups'), { recursive: true });
      const testFile = path.join(VOLUME_DIR, '.write_test');
      fs.writeFileSync(testFile, 'ok');
      fs.unlinkSync(testFile);
      return path.join(VOLUME_DIR, 'inventory.db');
    } catch (err) {
      console.warn(`[DB] Volume at ${VOLUME_DIR} not writable (${err.message}), falling back to local data directory.`);
    }
  }
  return BUNDLED_DB_PATH;
}

const DB_PATH = resolveDbPath();

// Ensure data and backup directories exist
const dataDir = path.dirname(DB_PATH);
try {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'backups'), { recursive: true });
} catch (err) {
  console.warn('[DB] Directory creation warning:', err.message);
}

// If DB_PATH does not exist yet (or is 0 bytes), seed from SEED_DB_PATH
if (DB_PATH !== SEED_DB_PATH && (!fs.existsSync(DB_PATH) || fs.statSync(DB_PATH).size === 0) && fs.existsSync(SEED_DB_PATH)) {
  try {
    fs.copyFileSync(SEED_DB_PATH, DB_PATH);
    console.log(`[DB] Initialized persistent database at ${DB_PATH} from seed snapshot.`);
  } catch (err) {
    console.error('[DB] Failed to copy seed DB to volume:', err.message);
  }
}

let dbInstance = null;

function getDb() {
  if (!dbInstance) {
    dbInstance = new DatabaseSync(DB_PATH);
    dbInstance.exec('PRAGMA foreign_keys = ON;');
    initSchema(dbInstance);
    // If running on Railway and the volume database was initialized empty (0 items), seed from SEED_DB_PATH
    try {
      const cnt = dbInstance.prepare('SELECT COUNT(*) as c FROM items').get().c;
      if (cnt === 0 && DB_PATH !== SEED_DB_PATH && fs.existsSync(SEED_DB_PATH)) {
        dbInstance.close();
        fs.copyFileSync(SEED_DB_PATH, DB_PATH);
        console.log(`[DB] Re-seeded empty volume database at ${DB_PATH} from seed snapshot.`);
        dbInstance = new DatabaseSync(DB_PATH);
        dbInstance.exec('PRAGMA foreign_keys = ON;');
        initSchema(dbInstance);
      } else if (DB_PATH !== SEED_DB_PATH && fs.existsSync(SEED_DB_PATH)) {
        syncNewFromSeed(dbInstance);
      }
    } catch (err) {
      console.warn('[DB] Auto-seed check warning:', err.message);
    }
  }
  return dbInstance;
}

function syncNewFromSeed(db) {
  let seedDb;
  try {
    seedDb = new DatabaseSync(SEED_DB_PATH, { readOnly: true });
  } catch (err) {
    console.warn('[DB] Could not open seed DB for sync:', err.message);
    return;
  }

  try {
    const existingRows = db.prepare('SELECT id, sku, bay_location FROM items').all();
    const skuToId = new Map();
    const existingBays = new Set();
    for (const r of existingRows) {
      if (r.sku) skuToId.set(r.sku, r.id);
      if (r.bay_location) existingBays.add(r.bay_location);
    }

    const dbCols = new Set(db.prepare('PRAGMA table_info(items)').all().map(c => c.name));
    const seedCols = seedDb.prepare('PRAGMA table_info(items)').all().map(c => c.name);
    const sharedCols = seedCols.filter(c => c !== 'id' && dbCols.has(c));

    const colList = sharedCols.join(', ');
    const paramList = sharedCols.map(c => `@${c}`).join(', ');
    const insertItem = db.prepare(`INSERT INTO items (${colList}) VALUES (${paramList})`);
    const insertPhoto = db.prepare(
      'INSERT INTO photos (item_id, file_path, url_path, caption, is_primary, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const countPhotos = db.prepare('SELECT COUNT(*) as c FROM photos WHERE item_id = ?');

    const seedItems = seedDb.prepare('SELECT * FROM items').all();
    const seedPhotosByItemId = new Map();
    for (const p of seedDb.prepare('SELECT * FROM photos').all()) {
      if (!seedPhotosByItemId.has(p.item_id)) seedPhotosByItemId.set(p.item_id, []);
      seedPhotosByItemId.get(p.item_id).push(p);
    }

    let itemsAdded = 0;
    let photosAdded = 0;

    db.exec('BEGIN');
    try {
      for (const item of seedItems) {
        let targetId = skuToId.get(item.sku);
        if (!targetId && (!item.bay_location || !existingBays.has(item.bay_location))) {
          const params = {};
          for (const c of sharedCols) params[c] = item[c];
          const res = insertItem.run(params);
          targetId = Number(res.lastInsertRowid);
          if (item.sku) skuToId.set(item.sku, targetId);
          if (item.bay_location) existingBays.add(item.bay_location);
          itemsAdded++;
        }

        if (targetId && seedPhotosByItemId.has(item.id)) {
          const existingPhotoCount = countPhotos.get(targetId).c;
          if (existingPhotoCount === 0) {
            for (const p of seedPhotosByItemId.get(item.id)) {
              insertPhoto.run(
                targetId,
                p.file_path,
                p.url_path,
                p.caption,
                p.is_primary,
                p.created_at || new Date().toISOString()
              );
              photosAdded++;
            }
          }
        }
      }
      db.prepare("UPDATE items SET bay_location = '02-09', status = 'Needs Review', updated_at = datetime('now') WHERE sku = 'FLR-FM-PIN-0028' AND bay_location = '02-09 (Stack 09)'").run();
      db.prepare("UPDATE items SET bay_location = '02-10', status = 'Needs Review', updated_at = datetime('now') WHERE sku = 'TIM-FM-PIN-0029' AND bay_location = '02-10 (Stack 10)'").run();
      db.prepare("UPDATE items SET bay_location = TRIM(SUBSTR(bay_location, 5)), updated_at = datetime('now') WHERE bay_location LIKE 'Bay %'").run();
      const bayNormRows = db.prepare("SELECT id, bay_location, description FROM items WHERE bay_location GLOB '[0-9]*' OR bay_location LIKE 'B-%' OR bay_location LIKE 'BB%' OR (bay_location LIKE 'BR%' AND bay_location NOT LIKE 'BR-%') OR (bay_location LIKE 'BM%' AND bay_location NOT LIKE 'BM-%') OR description LIKE '%Bay%'").all();
      const bayNormUpd = db.prepare("UPDATE items SET bay_location = ?, description = ?, updated_at = datetime('now') WHERE id = ?");
      for (const r of bayNormRows) {
        let nextBay = (r.bay_location || '')
          .replace(/^BB(\d+)/i, 'BB-$1')
          .replace(/^B-(\d+)/i, 'BB-$1')
          .replace(/^BR(\d+)/i, 'BR-$1')
          .replace(/^BM(\d+)/i, 'BM-$1');
        if (/^\d/.test(nextBay)) nextBay = `M-${nextBay}`;
        const nextDesc = (r.description || '')
          .replace(/Back Right Bay\s*(\d+)\s*-\s*Stack\s*(\d+)/gi, 'BR-$1-$2')
          .replace(/Back Middle Bay\s*(\d+)\s*-\s*Bundle\s*(\d+)/gi, 'BM-$1-$2')
          .replace(/Back Bay\s*(\d+)\s*-\s*Stack\s*(\d+)/gi, 'B-$1-$2')
          .replace(/\bBay\s*(\d+)\s*-\s*(Bunk|Stack)\s*(\d+)/gi, '$1-$3');
        bayNormUpd.run(nextBay, nextDesc, r.id);
      }
      db.exec('COMMIT');
    } catch (txErr) {
      db.exec('ROLLBACK');
      throw txErr;
    }

    if (itemsAdded > 0 || photosAdded > 0) {
      console.log(`[DB] Synced ${itemsAdded} new items and ${photosAdded} photos from seed snapshot.`);
    }
  } finally {
    seedDb.close();
  }
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      unit_type TEXT DEFAULT 'pieces'
    );

    CREATE TABLE IF NOT EXISTS species (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      type TEXT DEFAULT 'Hardwood',
      density_lbs_per_cuft REAL DEFAULT 45,
      historical_notes TEXT
    );

    CREATE TABLE IF NOT EXISTS locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      type TEXT DEFAULT 'Yard',
      description TEXT
    );

    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT UNIQUE NOT NULL,
      category_code TEXT NOT NULL,
      name TEXT NOT NULL,
      species_material TEXT,
      dimensions_display TEXT,
      thickness_in REAL,
      width_in REAL,
      length_ft REAL,
      pieces INTEGER DEFAULT 1,
      board_feet REAL DEFAULT 0,
      square_feet REAL DEFAULT 0,
      linear_feet REAL DEFAULT 0,
      weight_lbs REAL DEFAULT 0,
      description TEXT,
      provenance_origin TEXT,
      year_built TEXT,
      historical_notes TEXT,
      condition TEXT,
      processing_needs TEXT,
      acquisition_cost REAL DEFAULT 0,
      price_per_unit REAL DEFAULT 0,
      price_unit_type TEXT DEFAULT 'BF',
      target_price REAL DEFAULT 0,
      target_buyer TEXT DEFAULT 'B2B / B2C',
      yard_location TEXT,
      status TEXT DEFAULT 'Available',
      bundle_ref TEXT,
      bay_location TEXT,
      lot_number INTEGER,
      flag_notes TEXT,
      verified_by TEXT,
      verified_date TEXT,
      cloud_photo_link TEXT,
      primary_photo TEXT,
      chairish_ready INTEGER DEFAULT 0,
      marketplace_ready INTEGER DEFAULT 0,
      website_featured INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      file_path TEXT,
      url_path TEXT NOT NULL,
      caption TEXT,
      is_primary INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS mill_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_number TEXT UNIQUE NOT NULL,
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      service_type TEXT NOT NULL,
      miller TEXT DEFAULT 'Rey Florez · Florez Millwork',
      date_sent TEXT,
      estimated_completion TEXT,
      completed_date TEXT,
      status TEXT DEFAULT 'Queued',
      input_qty REAL,
      output_yield TEXT,
      cost REAL DEFAULT 0,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS inventory_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER,
      action TEXT NOT NULL,
      details TEXT,
      user_name TEXT DEFAULT 'Jim Morgan / Erin',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  try {
    db.exec('ALTER TABLE items ADD COLUMN bay_location TEXT;');
  } catch (err) {
    // Column already exists, safe to ignore
  }

  // Ensure Siding & Paneling (SID) and Review (REV) categories exist, and normalize !!_REVIEW -> REV
  try {
    db.exec(`
      INSERT OR IGNORE INTO categories (code, name, description, unit_type)
      VALUES 
        ('SID', 'Siding & Paneling', 'Reclaimed barn siding, skin paneling, and weathered wall cladding', 'sq_ft'),
        ('REV', 'Needs Review (REV)', 'Flagged or uncounted lots pending manual verification', 'pieces');
      UPDATE items SET category_code = 'REV' WHERE category_code = '!!_REVIEW';
      DELETE FROM categories WHERE code = '!!_REVIEW';
    `);
  } catch (err) {
    // Ignore if error
  }
}

function backupDatabase() {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(__dirname, 'data', 'backups', `inventory-${timestamp}.db`);
  try {
    fs.copyFileSync(DB_PATH, backupFile);
    return backupFile;
  } catch (err) {
    console.error('Backup error:', err);
    return null;
  }
}

module.exports = {
  getDb,
  backupDatabase,
  DB_PATH
};
