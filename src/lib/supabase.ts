// Legacy Supabase client retired in Phase 1 Security Remediation.
// All data persistence runs exclusively on multi-tenant Firebase Firestore.
export const isSupabaseConfigured = (): boolean => false;
export const getSupabaseClient = () => null;
