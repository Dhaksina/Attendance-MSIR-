import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { getFirebaseStorage } from '../lib/firebase';
import { ReceiptAttachment } from '../types/claims';

const MAX_FALLBACK_BYTES = 350 * 1024; // 350KB Firestore-safe fallback cap

const readFileAsDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read receipt file.'));
    reader.readAsDataURL(file);
  });

export interface UploadReceiptResult {
  attachment: ReceiptAttachment;
  usedFallbackStorage: boolean;
  notice?: string;
}

export const uploadClaimReceiptFile = async (params: {
  companyId: string;
  employeeId: string;
  claimId: string;
  expenseId: string;
  file: File;
  uploadedBy: string;
}): Promise<UploadReceiptResult> => {
  const { companyId, employeeId, claimId, expenseId, file, uploadedBy } = params;
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const receiptId = `REC-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const storagePath = `companies/${companyId}/claims/${employeeId}/${claimId}/${expenseId}/${receiptId}_${safeName}`;
  const uploadedAt = new Date().toISOString();

  // 1. Primary: Firebase Storage (with timeout guard in case Storage bucket isn't activated on Firebase plan)
  const storage = getFirebaseStorage();
  if (storage) {
    try {
      const storageRef = ref(storage, storagePath);
      const uploadPromise = uploadBytes(storageRef, file).then(() => getDownloadURL(storageRef));
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Firebase Storage upload timed out')), 9000)
      );

      const downloadUrl = await Promise.race([uploadPromise, timeoutPromise]);
      return {
        attachment: {
          id: receiptId,
          fileName: file.name,
          fileType: file.type || 'application/octet-stream',
          fileSizeBytes: file.size,
          storagePath,
          downloadUrl,
          uploadedAt,
          uploadedBy,
        },
        usedFallbackStorage: false,
      };
    } catch (err) {
      console.warn('Firebase Storage receipt upload unavailable, using inline fallback:', err);
    }
  }

  // 2. Fallback: inline base64 data URL (kept small so Firestore 1MB doc limit stays safe)
  if (file.size > MAX_FALLBACK_BYTES) {
    throw new Error(
      `Firebase Storage is not activated on this project yet, and "${file.name}" (${Math.round(file.size / 1024)} KB) exceeds the 350 KB fallback limit. Please upload a smaller image/PDF or enable Firebase Storage.`
    );
  }

  const dataUrl = await readFileAsDataUrl(file);
  return {
    attachment: {
      id: receiptId,
      fileName: file.name,
      fileType: file.type || 'application/octet-stream',
      fileSizeBytes: file.size,
      storagePath: `inline-fallback/${storagePath}`,
      downloadUrl: dataUrl,
      uploadedAt,
      uploadedBy,
    },
    usedFallbackStorage: true,
    notice:
      'Receipt stored via inline fallback because Firebase Storage bucket is not active on this Firebase plan.',
  };
};
