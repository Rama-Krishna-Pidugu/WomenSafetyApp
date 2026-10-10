-- Gender is no longer collected during onboarding; remove the column.
-- (The enum type behind it is left in place; drop it separately once confirmed unused.)
ALTER TABLE public.users DROP COLUMN IF EXISTS gender;
