#!/usr/bin/env node
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { FieldPath, FieldValue, getFirestore } = require('firebase-admin/firestore');

const DEFAULT_PAGE_SIZE = 250;
const MAX_PAGE_SIZE = 450;
const COLLECTION = 'amasushi_searches';

function parseArgs(argv) {
  const options = { apply: false, pageSize: DEFAULT_PAGE_SIZE, project: null, maxDocs: Infinity };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--dry-run') options.apply = false;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--page-size') options.pageSize = Number(argv[++index]);
    else if (arg === '--project') options.project = argv[++index];
    else if (arg === '--max-docs') options.maxDocs = Number(argv[++index]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > MAX_PAGE_SIZE) {
    throw new Error(`--page-size must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  if (!(options.maxDocs === Infinity || (Number.isInteger(options.maxDocs) && options.maxDocs > 0))) {
    throw new Error('--max-docs must be a positive integer');
  }
  if (options.apply && !options.project) {
    throw new Error('--apply requires --project <firebase-project-id> as an additional confirmation');
  }
  return options;
}

function printHelp() {
  console.log(`Redact the legacy query field from ${COLLECTION} in pages.

Usage:
  node scripts/redact-search-queries.js [--dry-run] [--page-size N] [--max-docs N]
  node scripts/redact-search-queries.js --apply --project <firebase-project-id> [--page-size N] [--max-docs N]

Dry-run is the default. The script prints counts only and never prints stored query text.
Applying requires both --apply and an exact --project match with FIREBASE_CREDENTIALS.project_id.
`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return printHelp();

  const rawCredentials = process.env.FIREBASE_CREDENTIALS;
  if (!rawCredentials) throw new Error('FIREBASE_CREDENTIALS is required; no default project credentials are used');
  const credentials = JSON.parse(rawCredentials);
  if (options.apply && options.project !== credentials.project_id) {
    throw new Error(`Project confirmation mismatch: credentials target ${credentials.project_id || '(unknown)'}`);
  }

  const app = getApps().length ? getApps()[0] : initializeApp({ credential: cert(credentials) });
  const db = getFirestore(app);
  const collection = db.collection(COLLECTION);
  let cursor = null;
  let scanned = 0;
  let matches = 0;
  let pages = 0;

  console.log(`${options.apply ? 'APPLY' : 'DRY RUN'} project=${credentials.project_id || '(unknown)'} collection=${COLLECTION}`);
  while (scanned < options.maxDocs) {
    const remaining = options.maxDocs - scanned;
    const pageSize = Math.min(options.pageSize, remaining);
    let query = collection.orderBy(FieldPath.documentId()).limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const snapshot = await query.get();
    if (snapshot.empty) break;

    pages++;
    scanned += snapshot.size;
    cursor = snapshot.docs[snapshot.docs.length - 1];
    const matchesInPage = snapshot.docs.filter(document =>
      Object.prototype.hasOwnProperty.call(document.data() || {}, 'query')
    );
    matches += matchesInPage.length;

    if (options.apply && matchesInPage.length) {
      const batch = db.batch();
      for (const document of matchesInPage) {
        batch.update(document.ref, { query: FieldValue.delete() });
      }
      await batch.commit();
    }

    console.log(`page=${pages} scanned=${scanned} ${options.apply ? 'redacted' : 'would_redact'}=${matches}`);
    if (snapshot.size < pageSize) break;
  }

  console.log(`Complete: scanned=${scanned}, ${options.apply ? 'redacted' : 'would_redact'}=${matches}, pages=${pages}`);
}

main().catch(error => {
  console.error(`Redaction stopped: ${error.message}`);
  process.exitCode = 1;
});
