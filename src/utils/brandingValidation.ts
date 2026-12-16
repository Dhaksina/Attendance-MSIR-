import { getDownloadURL, ref } from 'firebase/storage';
import { getFirebaseStorage } from '../lib/firebase';

export const MAX_COMPANY_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB

export const ALLOWED_COMPANY_LOGO_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

export const ALLOWED_COMPANY_LOGO_EXTENSIONS = /\.(png|jpe?g|webp)$/i;

export interface CompanyBrandingInfo {
  companyId: string;
  displayName: string;
  logoPath: string | null;
  logoUrl: string | null;
  logoVersion: number;
}

export function validateCompanyLogoFile(file: File): { valid: true } | { valid: false; error: string } {
  if (!file) {
    return { valid: false, error: 'Please select an image file.' };
  }
  const type = (file.type || '').toLowerCase();
  const name = (file.name || '').toLowerCase();

  if (type === 'image/svg+xml' || name.endsWith('.svg')) {
    return { valid: false, error: 'SVG files are not allowed. Upload a PNG, JPG, or WebP image.' };
  }
  if (!ALLOWED_COMPANY_LOGO_TYPES.has(type) || !ALLOWED_COMPANY_LOGO_EXTENSIONS.test(name)) {
    return { valid: false, error: 'Unsupported format. Allowed formats: PNG, JPG/JPEG, WebP.' };
  }
  if (file.size <= 0) {
    return { valid: false, error: 'The selected image file is empty.' };
  }
  if (file.size > MAX_COMPANY_LOGO_BYTES) {
    return { valid: false, error: 'Logo file exceeds the 2 MB maximum size limit.' };
  }
  return { valid: true };
}

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('Failed to encode image file.'));
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.readAsDataURL(file);
  });
}

export async function resolveCompanyLogoDownloadUrl(logoPath?: string | null): Promise<string | null> {
  if (!logoPath || !logoPath.startsWith('company-branding/')) {
    return null;
  }
  const storage = getFirebaseStorage();
  if (!storage) return null;
  try {
    return await getDownloadURL(ref(storage, logoPath));
  } catch {
    return null;
  }
}
