-- ==============================================================
-- DEPRECATED LEGACY SCHEMA (SUPABASE RETIRED IN PHASE 1)
-- Application standardized exclusively on multi-tenant Firebase Firestore
-- enforced by Firebase Auth + Custom Claims + firestore.rules.
-- Public access policies are revoked below to prevent unauthorized access.
-- ==============================================================

DROP POLICY IF EXISTS "Public Access Employees" ON public.employees;
DROP POLICY IF EXISTS "Public Access Attendance" ON public.attendance;
DROP POLICY IF EXISTS "Public Access Leave Requests" ON public.leave_requests;
DROP POLICY IF EXISTS "Public Access Regularizations" ON public.regularization_requests;

ALTER TABLE IF EXISTS public.employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.attendance ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.leave_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.regularization_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Deny Public Employees" ON public.employees FOR ALL USING (false) WITH CHECK (false);
CREATE POLICY "Deny Public Attendance" ON public.attendance FOR ALL USING (false) WITH CHECK (false);
CREATE POLICY "Deny Public Leave Requests" ON public.leave_requests FOR ALL USING (false) WITH CHECK (false);
CREATE POLICY "Deny Public Regularizations" ON public.regularization_requests FOR ALL USING (false) WITH CHECK (false);
