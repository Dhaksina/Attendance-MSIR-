#!/usr/bin/env node
/**
 * Platform Operator Script: Provision a New Multi-Tenant Company & Initial Admin ('admin')
 * Usage (requires FIREBASE_SERVICE_ACCOUNT_JSON or GOOGLE_APPLICATION_CREDENTIALS or emulator env):
 *   node scripts/provision-company.mjs --companyId MSIR --name "MSIR India Calibration" --package "HRMS + Claims"
 */
import crypto from 'node:crypto';
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    if (args[i]?.startsWith('--')) {
      out[args[i].slice(2)] = args[i + 1];
    }
  }
  return out;
}

function generatePassword(length = 16) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#$!%&*';
  return Array.from({ length }, () => chars[crypto.randomInt(chars.length)]).join('');
}

async function main() {
  const args = parseArgs();
  const companyId = (args.companyId || '').trim().toUpperCase();
  const companyName = (args.name || '').trim();
  const packageType = args.package === 'HRMS + Claims' ? 'HRMS + Claims' : 'HRMS Standard';
  const adminPassword = args.adminPassword || generatePassword(16);

  if (!companyId || !companyName) {
    console.error('Usage: node scripts/provision-company.mjs --companyId MSIR --name "Company Name" [--package "HRMS Standard"|"HRMS + Claims"]');
    process.exit(1);
  }

  if (getApps().length === 0) {
    if (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST) {
      initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'attendancemsir' });
    } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
    } else {
      initializeApp({
        credential: applicationDefault(),
        projectId: process.env.FIREBASE_PROJECT_ID || 'attendancemsir',
      });
    }
  }

  const db = getFirestore();
  const auth = getAuth();

  const existingAdminMap = await db.doc(`sys_auth_directory/${companyId}__ADMIN`).get();
  if (existingAdminMap.exists) {
    console.error(`Company ${companyId} ADMIN account is already provisioned.`);
    process.exit(1);
  }

  const internalAuthEmail = `u.${crypto.randomUUID()}@auth.atenhr.invalid`;
  const authUser = await auth.createUser({
    email: internalAuthEmail,
    password: adminPassword,
    displayName: `${companyId} Administrator`,
    disabled: false,
  });

  const claims = {
    companyId,
    employeeId: 'ADMIN',
    role: 'admin',
    authVersion: 1,
  };
  await auth.setCustomUserClaims(authUser.uid, claims);

  const nowIso = new Date().toISOString();
  const batch = db.batch();

  batch.set(db.doc(`companies/${companyId}`), {
    companyId,
    companyCode: companyId,
    companyName,
    packageType,
    claimsEnabled: packageType === 'HRMS + Claims',
    status: 'Active',
    createdAt: nowIso,
    updatedAt: nowIso,
    updatedBy: 'Platform Provisioner',
  });

  batch.set(db.doc(`companies/${companyId}/settings/attendance`), {
    shiftStart: '09:00',
    shiftEnd: '17:30',
    graceCutoffMinutes: 9 * 60 + 10,
    officeLatitude: 12.9516,
    officeLongitude: 80.141,
    geofenceRadiusMeters: 2000,
    updatedAt: nowIso,
  });

  batch.set(db.doc(`sys_auth_directory/${companyId}__ADMIN`), {
    companyId,
    loginId: 'ADMIN',
    employeeId: 'ADMIN',
    authUid: authUser.uid,
    internalAuthEmail,
    role: 'admin',
    authVersion: 1,
    mustChangePassword: true,
    createdAt: FieldValue.serverTimestamp(),
  });

  batch.set(db.doc(`companies/${companyId}/employees/ADMIN`), {
    id: 'ADMIN',
    companyId,
    employeeId: 'ADMIN',
    authUid: authUser.uid,
    role: 'admin',
    isManager: false,
    fullName: `${companyId} Administrator`,
    email: '',
    phone: '',
    department: 'Administration',
    designation: 'Company Administrator',
    joiningDate: nowIso.slice(0, 10),
    managerEmployeeId: null,
    manager: 'Executive Management',
    status: 'Active',
    geofenceEnabled: false,
    assignedGeofence: 'Exempted / Admin',
    avatarUrl: `https://ui-avatars.com/api/?name=${encodeURIComponent(companyId + ' Admin')}&background=123B66&color=fff`,
    todayStatus: 'Present',
    mustChangePassword: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  await batch.commit();

  console.log('====================================================');
  console.log(`Provisioned Company: ${companyName} (${companyId})`);
  console.log(`Package Entitlement: ${packageType}`);
  console.log(`Admin Login ID:      admin`);
  console.log(`Initial Password:    ${adminPassword}`);
  console.log('(Record once; admin must rotate on first login. Zero passwords stored in Firestore.)');
  console.log('====================================================');
}

main().catch((err) => {
  console.error('Provisioning failed:', err);
  process.exit(1);
});
