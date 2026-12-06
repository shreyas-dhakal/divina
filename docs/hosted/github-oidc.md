# GitHub Actions OIDC

The Divina Action can exchange a GitHub-issued identity token for a five-minute Divina API token. Set up the project and edit the server configuration before enabling OIDC on the workflow. [Workflow example](../../action/README.md#github-oidc)

## Configure the server

Set both environment variables on every server instance and restart the server. Choose an audience unique to this Divina deployment. Set the same value in the Action's `oidc-audience` input.

```sh
export DIVINA_GITHUB_OIDC_AUDIENCE=https://divina.example.com
export DIVINA_GITHUB_OIDC_MAPPINGS='[
  {
    "repository": "acme/web-app",
    "repositoryId": "123456789",
    "ref": "refs/heads/main",
    "workflowRef": "acme/web-app/.github/workflows/divina.yml@refs/heads/main",
    "eventName": "pull_request_target",
    "orgId": "11111111-1111-4111-8111-111111111111",
    "projectId": "22222222-2222-4222-8222-222222222222",
    "scopes": ["promises:read", "findings:write"]
  }
]'
```

- Use GitHub's numeric repository ID as a string. Get it with `gh api repos/acme/web-app --jq .id`. The repository name must also match the signed claim. This binds the mapping to the repository even if another repository later uses the same name.
- Use the full ref of a protected branch and the exact workflow file ref, including its extension. Direct workflows may use `pull_request_target`, `schedule`, `workflow_dispatch` or `push`. Register each workflow and event identity once. Use separate workflow files for distinct project mappings.
- Substitute the existing Divina org and project UUIDs. The request's org and project slugs must resolve to those UUIDs. A privileged database operator can look up the pair with `select o.id, p.id from orgs o join projects p on p.org_id = o.id where o.slug = 'acme' and p.slug = 'web-app';`
- Always include `promises:read`. Include `findings:write` for reporting or `impact:read` for impact. `findings:read` is also available when the job needs to read findings. Use the smallest set the workflow needs. Administrative, promise and sync writes, and approval creation are outside the allowed scope set.

The server needs outbound HTTPS access to the GitHub Actions OIDC issuer's JWKS endpoint. It caches keys per process and uses the signed repository name and ID, branch, workflow file and event to authorize the exchange. It also checks a job's workflow ref when GitHub includes one. Use a dedicated job for Divina on `pull_request_target`. Check out the trusted base commit and keep PR code and artifacts out of the job. [GitHub OIDC claims](https://docs.github.com/en/actions/reference/security/oidc) · [Using pull_request_target securely](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)

## Exchange protocol

Send `POST /v1/orgs/{org}/projects/{project}/auth/github-oidc` with `Authorization: Bearer <GitHub JWT>`. A successful exchange returns `201 { "token": "dvn_…", "expiresAt": "<ISO timestamp>" }` with `Cache-Control: no-store`. Use that token as the bearer for normal project API calls. The server stores only its hash in credential storage. The route returns `401` when verification fails and `403` when the verified workflow has no matching project mapping.

The GitHub assertion can be exchanged again while valid. Removing a mapping and restarting the server stops new exchanges. Issued tokens expire independently and can be revoked in token settings if needed. The standard API token input remains available for workflows without OIDC and as an explicit fallback during migration.

For `mode: export-pr`, use `workflow_dispatch` or `schedule` as the event in the mapping, grant `id-token: write` alongside the existing GitHub permissions, and use the same OIDC inputs as the review example. Export needs only `promises:read`.
