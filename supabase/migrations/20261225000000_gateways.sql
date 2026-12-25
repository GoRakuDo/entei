-- Gateway directory table for Entei online entry-point announcements
-- (docs/FREENET_SOCIAL_TIMELINE.md §11.8).
--
-- Supabase accepts writes from the publishable anon key and cannot verify an
-- Ed25519 signature, so the client is the real trust boundary: it verifies
-- every row's signature, `ts` freshness (24h), `last_seen`/`ts` consistency
-- and signs only its own `pubkey`. This migration pins the server-side shape
-- and narrows what an anon write can do:
--   * SELECT / INSERT / UPDATE only (never DELETE).
--   * A BEFORE INSERT OR UPDATE trigger enforces the column shapes, stamps
--     `last_seen` from `ts` (so it cannot be forged independently to reorder
--     the list), keeps `pubkey` immutable on UPDATE, and rejects a `ts` that
--     moves backwards while the old row is still fresh (24h) — so an anon
--     attacker cannot bury someone else's fresh row by lowering its ts, while
--     a legitimate announcer whose clock rolled back can still upsert once the
--     old row has aged out — or a `ts` far in the future.

create table if not exists public.gateways (
  pubkey text primary key,
  addr text not null,
  ts bigint not null,
  sig text not null,
  last_seen timestamptz not null default now()
);

create index if not exists gateways_last_seen_idx
  on public.gateways using btree (last_seen desc);

alter table public.gateways enable row level security;

revoke all on public.gateways from public;
revoke all on public.gateways from anon;
revoke all on public.gateways from authenticated;
grant select, insert, update on public.gateways to anon;
grant select, insert, update on public.gateways to authenticated;
-- No DELETE grant and no DELETE policy: rows are only ever replaced in place.

drop policy if exists gateways_select on public.gateways;
create policy gateways_select on public.gateways
  for select to anon, authenticated using (true);

drop policy if exists gateways_insert on public.gateways;
create policy gateways_insert on public.gateways
  for insert to anon, authenticated with check (true);

drop policy if exists gateways_update on public.gateways;
create policy gateways_update on public.gateways
  for update to anon, authenticated using (true) with check (true);

-- Shape + ordering guard. The client still verifies the Ed25519 signature;
-- this keeps `last_seen` honest and stops an anon UPDATE from burying rows.
create or replace function public.gateways_guard() returns trigger
language plpgsql
set search_path = pg_catalog
as $$
declare
  now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
begin
  if new.pubkey is null or new.pubkey !~ '^[0-9a-f]{64}$' then
    raise exception 'gateways: pubkey must be 64 lowercase hex chars';
  end if;
  if new.sig is null or new.sig !~ '^[0-9a-f]{128}$' then
    raise exception 'gateways: sig must be 128 lowercase hex chars';
  end if;
  if new.addr is null or length(new.addr) < 3 or length(new.addr) > 300 then
    raise exception 'gateways: addr must be 3..300 chars';
  end if;
  if new.ts is null or new.ts <= 0 then
    raise exception 'gateways: ts must be a positive epoch-ms value';
  end if;
  if new.ts > now_ms + 300000 then
    raise exception 'gateways: ts is too far in the future';
  end if;
  if tg_op = 'UPDATE' and new.pubkey <> old.pubkey then
    raise exception 'gateways: pubkey cannot change on update';
  end if;
  if tg_op = 'UPDATE' and new.ts < old.ts and old.ts >= now_ms - 86400000 then
    raise exception 'gateways: ts cannot move backwards while old ts is fresh';
  end if;
  new.last_seen := to_timestamp(new.ts / 1000.0);
  return new;
end;
$$;

drop trigger if exists gateways_guard on public.gateways;
create trigger gateways_guard
  before insert or update on public.gateways
  for each row execute function public.gateways_guard();
