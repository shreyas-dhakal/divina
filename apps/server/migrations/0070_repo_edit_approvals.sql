-- Sync imports do not identify a PR. All other project approvals still require one.
alter table approvals drop constraint approval_project_details,
  add constraint approval_project_details check (project_id is null
    or (promise_id is not null and promise_rev is not null
      and (kind = 'repo_edit' or pr_url is not null)
      and expires_at is not null and required_decisions in (1, 2)
      and length(summary) between 1 and 2000
      and (outcome is distinct from 'exception' or exception_expires_at is not null)));
