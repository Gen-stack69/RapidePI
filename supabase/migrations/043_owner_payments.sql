-- 043: a shop's payments and transfer screenshots are for its owner only (December 2026).
--
-- The screenshot of a bank transfer shows the owner's bank name, account and
-- amount. 011 and 012 let every member of the shop (managers, cashiers) read
-- the payments and open the screenshots; the app only ever showed them to the
-- owner. Now the database agrees: the owner, and Rapide admins (who check the
-- payments), and nobody else.

drop policy payments_select on public.payments;
create policy payments_select on public.payments for select to authenticated
  using (public.is_owner(shop_id) or public.is_platform_admin());

-- The storage part only runs where Supabase Storage exists (not in the tests), as in 012.
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage')
     and to_regclass('storage.buckets') is not null then
    execute $p$drop policy if exists payment_proofs_select on storage.objects$p$;
    execute $p$create policy payment_proofs_select on storage.objects for select to authenticated
      using (bucket_id = 'payment-proofs'
             and (public.is_owner(public.proof_shop(name)) or public.is_platform_admin()))$p$;
  end if;
end $$;
