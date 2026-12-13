-- ============================================================
-- Migration 029: Default target group for every company
--
-- Each account (company) gets a target group named
-- "Целева група по подразбиране" so a new user can start
-- without creating one during setup.
--
-- The trigger covers every insert into companies, including
-- registration and creating an additional company.
-- The backfill covers companies that already exist.
-- ============================================================

CREATE OR REPLACE FUNCTION public.create_default_target_group()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.target_groups (company_id, name)
  VALUES (NEW.id, 'Целева група по подразбиране');
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.create_default_target_group() FROM PUBLIC;

DROP TRIGGER IF EXISTS companies_create_default_target_group ON public.companies;

CREATE TRIGGER companies_create_default_target_group
  AFTER INSERT ON public.companies
  FOR EACH ROW
  EXECUTE FUNCTION public.create_default_target_group();

INSERT INTO public.target_groups (company_id, name)
SELECT c.id, 'Целева група по подразбиране'
FROM public.companies c
WHERE NOT EXISTS (
  SELECT 1
  FROM public.target_groups tg
  WHERE tg.company_id = c.id
    AND tg.name = 'Целева група по подразбиране'
);
