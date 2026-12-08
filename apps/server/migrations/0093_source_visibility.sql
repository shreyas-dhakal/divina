-- Existing documents and all their derivatives retain their original audience.
alter table source_documents add column visibility jsonb not null default '{"mode":"org-wide"}'
  check ((
    jsonb_typeof(visibility) = 'object'
    and (visibility - array['mode', 'roles', 'groupIds', 'tokenIds']) = '{}'::jsonb
    and case visibility->>'mode'
      when 'org-wide' then visibility = '{"mode":"org-wide"}'::jsonb
      when 'project-only' then project_id is not null and visibility = '{"mode":"project-only"}'::jsonb
      when 'restricted' then
        jsonb_typeof(coalesce(visibility->'roles', '[]')) = 'array'
        and jsonb_typeof(coalesce(visibility->'groupIds', '[]')) = 'array'
        and jsonb_typeof(coalesce(visibility->'tokenIds', '[]')) = 'array'
        and (coalesce(visibility->'roles', '[]') || coalesce(visibility->'groupIds', '[]')
          || coalesce(visibility->'tokenIds', '[]')) <> '[]'::jsonb
      else false
    end
  ) is true);

-- The reader is set by the server after credential validation and is distinct
-- from audit attribution. These invoker functions remain subject to tenant RLS.
create function source_is_visible(tenant uuid, document uuid, project_context uuid)
returns boolean language sql stable set search_path = public, pg_temp as $$
  select exists (
    select from source_documents s
    where s.org_id = tenant and s.id = document and case s.visibility->>'mode'
      when 'org-wide' then true
      when 'project-only' then s.project_id = project_context
      when 'restricted' then
        (split_part(current_setting('app.source_reader', true), ':', 1) = 'token'
          and (s.visibility->'tokenIds') ? split_part(current_setting('app.source_reader', true), ':', 2))
        or exists (
          select from memberships m
          where m.org_id = s.org_id and 'user:' || m.user_id = current_setting('app.source_reader', true)
            and ((s.visibility->'roles') ? m.role or exists (
              select from group_members gm join groups g on g.org_id = gm.org_id and g.id = gm.group_id
              where gm.org_id = m.org_id and gm.user_id = m.user_id
                and (s.visibility->'groupIds') ? gm.group_id::text
            ))
        )
      else false
    end
  )
$$;

-- A new revision can still contain the old text, even without a citation link.
-- Check every linked revision and sourced account scope at the stable promise identity.
create function promise_is_visible(tenant uuid, promise uuid, project_context uuid)
returns boolean language sql stable set search_path = public, pg_temp as $$
  select not exists (
    select from promise_sources ps
    where ps.org_id = tenant and ps.promise_id = promise
      and not source_is_visible(ps.org_id, ps.source_document_id, project_context)
  ) and not exists (
    select from promise_account_scope s
    where s.org_id = tenant and s.promise_id = promise and s.source_document_id is not null
      and not source_is_visible(s.org_id, s.source_document_id, project_context)
  )
$$;

-- A mixed finding's free text and impact snapshot may describe any match.
create function finding_is_visible(tenant uuid, finding uuid, project_context uuid)
returns boolean language sql stable set search_path = public, pg_temp as $$
  select not exists (
    select from finding_matches fm
    where fm.org_id = tenant and fm.finding_id = finding
      and not promise_is_visible(fm.org_id, fm.promise_id, project_context)
  )
$$;

create or replace function approval_exception_active(tenant uuid, project uuid, promise uuid, revision int, pr text)
returns boolean language sql stable set search_path = public, pg_temp as $$
  select exists (select from approvals a
    where a.org_id = tenant and a.project_id = project and a.promise_id = promise and a.promise_rev = revision
      and a.pr_url = pr and a.status = 'approved' and a.outcome = 'exception'
      and a.exception_expires_at > statement_timestamp()
      and promise_is_visible(a.org_id, a.promise_id, project)
      and finding_is_visible(a.org_id, a.finding_id, project))
$$;

create function audit_source_visibility_change() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform append_audit_event(new.org_id,
    coalesce(nullif(current_setting('app.audit_actor', true), ''), 'system:operator'),
    'source.visibility_changed', 'source_document', new.id::text,
    jsonb_build_object('from', old.visibility, 'to', new.visibility));
  return null;
end
$$;

create trigger audit_source_visibility after update of visibility on source_documents
  for each row when (old.visibility is distinct from new.visibility)
  execute function audit_source_visibility_change();
