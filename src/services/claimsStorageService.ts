import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { getFirebaseStorage } from '../lib/firebase';
import { ReceiptAttachment } from '../types/claims';
import {
  abortStorageReservationApi,
  commitStorageReservationApi,
  deleteTenantStorageObjectApi,
  reserveStorageQuotaApi,
} from './authApi';

export const MAX_RECEIPT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

export const ALLOWED_RECEIPT_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

const ALLOWED_RECEIPT_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.pdf']);

export function validateReceiptFile(file: {
  name: string;
  type: string;
  size: number;
}): { valid: boolean; error?: string } {
  if (!file || !file.name) {
    return { valid: false, error: 'Select a valid receipt file to upload.' };
  }
  const normalizedType = (file.type || '').trim().toLowerCase();
  const dotIdx = file.name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : '';

  if (!ALLOWED_RECEIPT_MIME_TYPES.has(normalizedType)) {
    return {
      valid: false,
      error: `Unsupported receipt file type "${file.type || 'unknown'}". Allowed formats: JPEG, PNG, WebP, and PDF only.`,
    };
  }
  if (!ALLOWED_RECEIPT_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      error: `Unsupported file extension "${ext || 'none'}". Allowed extensions: .jpg, .jpeg, .png, .webp, .pdf.`,
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { valid: false, error: 'Receipt file cannot be empty (0 bytes).' };
  }
  if (file.size > MAX_RECEIPT_FILE_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(2);
    return {
      valid: false,
      error: `"${file.name}" (${mb} MB) exceeds the maximum allowed 5 MB receipt size.`,
    };
  }
  return { valid: true };
}

export interface UploadReceiptResult {
  attachment: ReceiptAttachment;
  usedFallbackStorage: boolean;
  notice?: string;
}

export const MAX_AVATAR_FILE_BYTES = 2 * 1024 * 1024; // 2 MB
export const ALLOWED_AVATAR_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);
const ALLOWED_AVATAR_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

export function validateAvatarFile(file: {
  name: string;
  type: string;
  size: number;
}): { valid: boolean; error?: string } {
  if (!file || !file.name) {
    return { valid: false, error: 'Select a valid image file.' };
  }
  const normalizedType = (file.type || '').trim().toLowerCase();
  const dotIdx = file.name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : '';
  if (!ALLOWED_AVATAR_MIME_TYPES.has(normalizedType) || !ALLOWED_AVATAR_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      error: 'Please select a valid PNG, JPG, or WEBP image file.',
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { valid: false, error: 'Image file cannot be empty.' };
  }
  if (file.size > MAX_AVATAR_FILE_BYTES) {
    return {
      valid: false,
      error: 'Image file size exceeds 2MB. Please choose a smaller photo.',
    };
  }
  return { valid: true };
}

export const uploadProfileAvatarFile = async (params: {
  companyId: string;
  employeeId: string;
  file: File;
}): Promise<string> => {
  const { companyId, employeeId, file } = params;
  const check = validateAvatarFile(file);
  if (!check.valid) {
    throw new Error(check.error || 'Invalid avatar image file.');
  }

  const storage = getFirebaseStorage();
  if (!storage) {
    throw new Error('Firebase Storage is unavailable or not configured.');
  }

  const dotIdx = file.name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : '.png';
  const storagePath = `companies/${companyId}/avatars/${employeeId}/avatar_${Date.now()}${ext}`;
  const storageRef = ref(storage, storagePath);

  const reservation = await reserveStorageQuotaApi({
    category: 'avatars',
    storagePath,
    fileSizeBytes: file.size,
  });

  try {
    const uploadPromise = uploadBytes(storageRef, file, { contentType: file.type }).then(() =>
      getDownloadURL(storageRef)
    );
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Avatar upload timed out.')), 12000)
    );

    const downloadUrl = await Promise.race([uploadPromise, timeoutPromise]);
    await commitStorageReservationApi({
      reservationId: reservation.reservationId,
      storagePath,
    });
    return downloadUrl;
  } catch (err) {
    await abortStorageReservationApi(reservation.reservationId).catch((cleanupErr: any) => {
      console.warn('Claims storage reservation abort failed:', cleanupErr?.status || 'unknown');
    });
    throw err;
  }
};

export const uploadClaimReceiptFile = async (params: {
  companyId: string;
  employeeId: string;
  claimId: string;
  expenseId: string;
  file: File;
  uploadedBy: string;
  claimsEnabled: boolean;
}): Promise<UploadReceiptResult> => {
  const { companyId, employeeId, claimId, expenseId, file, uploadedBy, claimsEnabled } = params;

  if (!claimsEnabled) {
    throw new Error('Claims module is disabled for this company. Receipt uploads are locked.');
  }

  const check = validateReceiptFile(file);
  if (!check.valid) {
    throw new Error(check.error || 'Invalid receipt file.');
  }

  const storage = getFirebaseStorage();
  if (!storage) {
    throw new Error(
      'Firebase Storage is unavailable or not configured. Receipt cannot be stored securely.'
    );
  }

  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const receiptId = `REC-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const storagePath = `companies/${companyId}/claims/${employeeId}/${claimId}/${expenseId}/${receiptId}_${safeName}`;
  const uploadedAt = new Date().toISOString();

  const reservation = await reserveStorageQuotaApi({
    category: 'claims',
    storagePath,
    fileSizeBytes: file.size,
  });

  const storageRef = ref(storage, storagePath);
  let downloadUrl: string;
  try {
    const uploadPromise = uploadBytes(storageRef, file, { contentType: file.type }).then(() =>
      getDownloadURL(storageRef)
    );
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Firebase Storage upload timed out.')), 12000)
    );

    downloadUrl = await Promise.race([uploadPromise, timeoutPromise]);
    await commitStorageReservationApi({
      reservationId: reservation.reservationId,
      storagePath,
    });
  } catch (err) {
    await abortStorageReservationApi(reservation.reservationId).catch((cleanupErr: any) => {
      console.warn('Claims storage reservation abort failed:', cleanupErr?.status || 'unknown');
    });
    throw err;
  }

  const warningNotice =
    reservation.warningLevel === 'warning_90'
      ? `Warning: Company storage is at ${reservation.usagePercent}% of quota.`
      : reservation.warningLevel === 'warning_80'
      ? `Notice: Company storage is at ${reservation.usagePercent}% of quota.`
      : undefined;

  return {
    attachment: {
      id: receiptId,
      fileName: file.name,
      fileType: file.type,
      fileSizeBytes: file.size,
      storagePath,
      downloadUrl,
      uploadedAt,
      uploadedBy,
    },
    usedFallbackStorage: false,
    ...(warningNotice ? { notice: warningNotice } : {}),
  };
};

export const deleteClaimReceiptFile = async (storagePath?: string | null): Promise<void> => {
  if (!storagePath || !storagePath.startsWith('companies/')) return;
  await deleteTenantStorageObjectApi(storagePath);
};
