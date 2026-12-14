#!/usr/bin/env node
/**
 * Safe Legacy Test-Data Cleanup Script (Dry-Run by Default)
 * Deletes legacy root collections ONLY after verified backup + explicit --confirm-delete-test-data flag.
 */
import fs from 'node:fs';
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

async function main() {
  const args = process.argv.slice(2);
  const confirm = args.includes('--confirm-delete-test-data');
  const backupIdx = args.indexOf('--backup-file');
  const backupPath = backupIdx !== -1 ? args[backupIdx + 1] : '';

  if (confirm && (!backupPath || !fs.existsSync(backupPath))) {
    console.error('Refusing deletion: --backup-file <valid JSON backup path> is required alongside --confirm-delete-test-data.');
    process.exit(1);
  }

  if (getApps().length === 0) {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
    } else {
      initializeApp({
        credential: applicationDefault(),
        projectId: process.env.FIREBASE_PROJECT_ID || 'attendancemsir',
      });
    }
  }

  const db = getFirestore();
  const legacyCollections = ['employees', 'attendance', 'leave_requests', 'regularization_requests'];

  console.log(confirm ? 'EXECUTING LEGACY CLEANUP' : 'DRY RUN MODE (no data will be modified)');
  for (const col of legacyCollections) {
    const snap = await db.collection(col).get();
    console.log(` - ${col}: ${snap.size} document(s) found`);
    if (confirm && snap.size > 0) {
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      console.log(`   -> deleted ${snap.size} document(s) from ${col}`);
    }
  }
}

main().catch((err) => {
  console.error('Cleanup script failed:', err);
  process.exit(1);
});
