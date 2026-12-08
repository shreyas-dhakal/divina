-- F-05: human sessions. approval_sessions (0030) becomes the one table of server-side human
-- sessions. Existing rows (operator-provisioned) keep working: every new column has a default.
alter table approval_sessions
  add column id uuid not null default gen_random_uuid(),
  add column created_at timestamptz not null default statement_timestamp(),
  add column rotated_at timestamptz,
  add column source text not null default 'operator' check (source in ('operator', 'token', 'oidc')),
  add column issuer_token_id uuid references api_tokens(id),
  add unique (org_id, id);
create index approval_sessions_user on approval_sessions (org_id, user_id) where revoked_at is null;

-- Replay keys identify the calling principal: an API token id or, for a human session, the
-- user id. They are not authorisation, so they no longer reference api_tokens.
do $$
declare c record;
begin
  for c in
    select con.conrelid::regclass as tbl, con.conname
    from pg_constraint con
    join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any (con.conkey)
    where con.contype = 'f' and con.confrelid = 'api_tokens'::regclass
      and a.attname = 'token_id'
      and con.conrelid in ('idempotency_keys'::regclass, 'check_idempotency_keys'::regclass,
        'token_idempotency'::regclass)
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
  end loop;
end $$;

-- Interim token sign-in: an org-wide, unexpired, unrevoked API token with the admin scope may
-- mint one human session. The runtime role cannot write users or memberships, so this is the
-- only way it creates an identity; it runs as the migration owner and re-checks the token.
create function issue_token_session(org uuid, token uuid, hash bytea, ttl_seconds int)
returns table (out_session uuid, out_user uuid, out_expires timestamptz)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  t record;
  uid uuid;
  sid uuid := gen_random_uuid();
  expiry timestamptz;
begin
  if ttl_seconds is null or ttl_seconds < 60 or ttl_seconds > 86400
    or hash is null or octet_length(hash) <> 32 then
    raise exception 'invalid session request' using errcode = '22023';
  end if;
  perform set_config('app.org_id', org::text, true);
  select tk.id, tk.expires_at into t from api_tokens tk
  where tk.org_id = org and tk.id = token and tk.revoked_at is null
    and tk.expires_at > statement_timestamp() and 'admin' = any (tk.scopes) and tk.project_ids is null;
  if not found then
    raise exception 'token cannot sign in' using errcode = '42501';
  end if;
  insert into users (email, name)
  values ('token-' || token || '@operator.invalid', 'Operator (API token sign-in)')
  on conflict (email) do update set name = users.name
  returning id into uid;
  insert into memberships (org_id, user_id, role) values (org, uid, 'admin')
  on conflict (org_id, user_id) do update set role = 'admin';
  expiry := least(statement_timestamp() + make_interval(secs => ttl_seconds), t.expires_at);
  insert into approval_sessions (org_id, user_id, secret_hash, expires_at, id, source, issuer_token_id)
  values (org, uid, hash, expiry, sid, 'token', token);
  return query select sid, uid, expiry;
end $$;
revoke all on function issue_token_session(uuid, uuid, bytea, int) from public;

create function audit_session_change() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  actor text := nullif(current_setting('app.audit_actor', true), '');
  verb text;
begin
  if TG_OP = 'INSERT' then
    verb := 'session.issued';
    actor := coalesce(actor, case when new.issuer_token_id is not null then 'token:' || new.issuer_token_id end,
      'user:' || new.user_id);
  elsif old.revoked_at is null and new.revoked_at is not null then
    verb := 'session.revoked';
  elsif new.secret_hash is distinct from old.secret_hash then
    verb := 'session.rotated';
  else
    return null;
  end if;
  perform append_audit_event(new.org_id, coalesce(actor, 'user:' || new.user_id), verb, 'session', new.id::text,
    jsonb_build_object('userId', new.user_id, 'source', new.source, 'expiresAt', new.expires_at));
  return null;
end $$;
create trigger audit_session_change after insert or update on approval_sessions
  for each row execute function audit_session_change();
