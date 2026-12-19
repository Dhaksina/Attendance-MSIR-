import crypto from 'node:crypto';
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      out[key] = val;
    }
  }
  return out;
}

function generateStrongTempPassword(length = 14) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*';
  const all = upper + lower + digits + symbols;
  const pick = (chars) => chars[crypto.randomInt(0, chars.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < length) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const superAdminId = String(args.id || 'SA_ROOT').trim().toUpperCase();
  const fullName = String(args.name || 'Platform Super Admin').trim();
  const contactEmail = String(args.email || '').trim();

  if (!/^[A-Z0-9_-]{3,24}$/.test(superAdminId)) {
    throw new Error('Invalid --id. Must be 3-24 uppercase alphanumeric/underscore/hyphen characters.');
  }

  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || 'attendancemsir';
  if (!getApps().length) {
    const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (rawJson && rawJson.trim()) {
      const parsed = JSON.parse(rawJson);
      if (parsed.private_key) parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
      initializeApp({ credential: cert(parsed), projectId });
    } else {
      initializeApp({ credential: applicationDefault(), projectId });
    }
  }

  const db = getFirestore();
  const auth = getAuth();
  const saRef = db.doc(`sys_super_admins/${superAdminId}`);
  const existing = await saRef.get();
  if (existing.exists) {
    throw new Error(`Super Admin "${superAdminId}" already exists. Refusing to overwrite.`);
  }

  const internalAuthEmail = `sa.${superAdminId.toLowerCase()}@auth.atenhr.invalid`;
  const tempPassword = generateStrongTempPassword(14);
  const nowIso = new Date().toISOString();

  const userRecord = await auth.createUser({
    email: internalAuthEmail,
    password: tempPassword,
    displayName: fullName,
  });

  try {
    await auth.setCustomUserClaims(userRecord.uid, {
      role: 'super_admin',
      superAdminId,
      authVersion: 1,
      mustChangePassword: true,
    });

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(saRef);
      if (snap.exists) {
        throw new Error(`Super Admin "${superAdminId}" already exists.`);
      }
      tx.set(saRef, {
        superAdminId,
        fullName,
        email: contactEmail,
        role: 'super_admin',
        status: 'Active',
        authUid: userRecord.uid,
        authVersion: 1,
        internalAuthEmail,
        mustChangePassword: true,
        forcePasswordChange: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const auditRef = db.collection('companies/PLATFORM/audit_logs').doc();
      tx.set(auditRef, {
        companyId: 'PLATFORM',
        actorEmployeeId: 'CLI_BOOTSTRAP',
        actorRole: 'system',
        action: 'SUPER_ADMIN_PROVISIONED',
        targetType: 'super_admin',
        targetId: superAdminId,
        timestamp: FieldValue.serverTimestamp(),
        after: { superAdminId, fullName, status: 'Active', mustChangePassword: true },
      });
    });
  } catch (err) {
    await auth.deleteUser(userRecord.uid).catch(() => {});
    throw err;
  }

  console.log('Super Admin provisioned successfully:');
  console.log(`  Company Code (Login): PLATFORM`);
  console.log(`  Super Admin ID:       ${superAdminId}`);
  console.log(`  One-Time Password:    ${tempPassword}`);
  console.log('  (Displayed once; mustChangePassword=true enforced on first login.)');
}

main().catch((err) => {
  console.error('Failed to provision Super Admin:', err?.message || err);
  process.exit(1);
});
