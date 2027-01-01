import { getBlob, ref, uploadBytes } from 'firebase/storage';
import { getFirebaseStorage } from '../lib/firebase';
import {
  abortStorageReservationApi,
  commitStorageReservationApi,
  deleteTenantStorageObjectApi,
  reserveStorageQuotaApi,
} from './authApi';

export const MAX_LEAVE_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB

export const ALLOWED_LEAVE_ATTACHMENT_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

export const ALLOWED_LEAVE_ATTACHMENT_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.pdf',
]);

export function validateLeaveAttachmentFile(file: {
  name: string;
  type: string;
  size: number;
}): { valid: boolean; error?: string } {
  if (!file || !file.name) {
    return { valid: false, error: 'Select a valid attachment file.' };
  }
  const normalizedType = (file.type || '').trim().toLowerCase();
  const dotIdx = file.name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : '';

  if (!ALLOWED_LEAVE_ATTACHMENT_MIME_TYPES.has(normalizedType)) {
    return {
      valid: false,
      error: `Unsupported file type "${file.type || 'unknown'}". Allowed formats: PNG, JPG, WebP, and PDF only.`,
    };
  }
  if (!ALLOWED_LEAVE_ATTACHMENT_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      error: `Unsupported file extension "${ext || 'none'}". Allowed extensions: .png, .jpg, .jpeg, .webp, .pdf.`,
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { valid: false, error: 'Attachment file cannot be empty (0 bytes).' };
  }
  if (file.size > MAX_LEAVE_ATTACHMENT_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(2);
    return {
      valid: false,
      error: `"${file.name}" (${mb} MB) exceeds the maximum allowed 5 MB attachment size.`,
    };
  }
  return { valid: true };
}

export interface UploadedLeaveAttachment {
  attachmentName: string;
  attachmentPath: string;
  attachmentContentType: string;
  attachmentSizeBytes: number;
  notice?: string;
}

/**
 * Validates, reserves tenant storage quota, uploads an employee leave attachment
 * to `companies/{companyId}/leaves/{employeeId}/{leaveId}/{fileName}`, and commits quota.
 * Never generates or stores an unrestricted public download URL.
 */
export async function uploadLeaveAttachmentFile(params: {
  companyId: string;
  employeeId: string;
  leaveId: string;
  file: File;
}): Promise<UploadedLeaveAttachment> {
  const { companyId, employeeId, leaveId, file } = params;
  const check = validateLeaveAttachmentFile(file);
  if (!check.valid) {
    throw new Error(check.error || 'Invalid leave attachment file.');
  }

  const storage = getFirebaseStorage();
  if (!storage) {
    throw new Error('Firebase Storage is unavailable or not configured.');
  }

  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const storagePath = `companies/${companyId}/leaves/${employeeId}/${leaveId}/${Date.now()}_${safeName}`;
  const reservation = await reserveStorageQuotaApi({
    category: 'leaves',
    storagePath,
    fileSizeBytes: file.size,
  });

  const storageRef = ref(storage, storagePath);
  try {
    const uploadPromise = uploadBytes(storageRef, file, { contentType: file.type });
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Leave attachment upload timed out.')), 12000)
    );
    await Promise.race([uploadPromise, timeoutPromise]);
    await commitStorageReservationApi({
      reservationId: reservation.reservationId,
      storagePath,
    });
  } catch (err) {
    await abortStorageReservationApi(reservation.reservationId).catch((cleanupErr: any) => {
      console.warn('Leave storage reservation abort failed:', cleanupErr?.status || 'unknown');
    });
    await deleteTenantStorageObjectApi(storagePath).catch((cleanupErr: any) => {
      console.warn('Leave storage object cleanup failed:', cleanupErr?.code || 'unknown');
    });
    throw err;
  }

  const notice =
    reservation.warningLevel === 'warning_90'
      ? `Warning: Company storage is at ${reservation.usagePercent}% of quota.`
      : reservation.warningLevel === 'warning_80'
        ? `Notice: Company storage is at ${reservation.usagePercent}% of quota.`
        : undefined;

  return {
    attachmentName: file.name,
    attachmentPath: storagePath,
    attachmentContentType: file.type,
    attachmentSizeBytes: file.size,
    ...(notice ? { notice } : {}),
  };
}

/**
 * Fetches an authenticated blob via Firebase Storage Security Rules
 * (isOwnerOrAssignedManager) and opens it locally without exposing a public token URL.
 */
export async function openLeaveAttachmentFile(attachmentPath: string): Promise<void> {
  if (!attachmentPath || !attachmentPath.startsWith('companies/')) {
    throw new Error('Invalid attachment storage path.');
  }
  const storage = getFirebaseStorage();
  if (!storage) {
    throw new Error('Firebase Storage is unavailable or not configured.');
  }
  const blob = await getBlob(ref(storage, attachmentPath));
  const objectUrl = URL.createObjectURL(blob);
  window.open(objectUrl, '_blank', 'noopener,noreferrer');
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

export async function deleteLeaveAttachmentFile(storagePath?: string | null): Promise<void> {
  if (!storagePath || !storagePath.startsWith('companies/')) return;
  await deleteTenantStorageObjectApi(storagePath);
}
