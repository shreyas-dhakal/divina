# Microsoft SharePoint connector

Reads documents from one SharePoint Online document library folder with Microsoft Graph v1.0. The connector issues read-only GET requests to `https://graph.microsoft.com` using the access token supplied by the host.

## Permissions

- For a delegated work or school account, use Microsoft Graph `Files.Read` and give the signed-in user access to the target library.
- For an application token, grant the Microsoft Graph `Files.Read.All` application permission with administrator consent.
- The tenant must return file bytes directly from Graph `/content`. For tenants with legacy redirects, a SharePoint administrator can enable Graph URLs for the connector's Entra app using `Set-SPOTenantPreAuthSettings` with `-UseGraphUrlIsEnabled` and `-UseGraphUrlAppsList`. A redirect fails without following or exposing its URL. The credential check reads folder metadata and therefore verifies folder access only. [Microsoft tenant settings](https://learn.microsoft.com/en-us/powershell/module/microsoft.online.sharepoint.powershell/set-spotenantpreauthsettings)

## Configuration

| Key | Value |
| --- | --- |
| `siteId` | Graph site ID, such as `contoso.sharepoint.com,<site-collection-guid>,<site-guid>`. Selects the site's default document library. Supply exactly one of `siteId` and `driveId`. |
| `driveId` | Graph ID of a specific document library. |
| `folderPath` | Decoded path relative to the library root, such as `Legal/Policies`. Omit it or use `/` to read the library root. |
| `extensions` | Optional case-insensitive allowlist of `.txt`, `.md`, and `.docx`, including the leading dots. Defaults to all three. |

## Enumeration and limits

- A full read lists direct children only. It uses `/sites/{siteId}/drive/root:/{path}:/children` for a site path. For a drive path it resolves the folder ID before reading `/drives/{driveId}/items/{id}/children`. Root listings use `/root/children`.
- Given `since`, the connector requests the drive's `/root/delta?token=<ISO timestamp>` and filters live files by direct parent ID and modification date. The cursor carries the original folder ID and time, including when the caller only sends the cursor on resume. Graph can repeat an item in the delta feed. Consumers can upsert by the stable document ID in page order.
- Each call reads one Graph page and follows `@odata.nextLink` on resume. The final `@odata.deltaLink` completes the scan. Filtered pages may be empty. The default limit is 50 and the maximum is 200. If a Graph page exceeds the document limit, the next cursor replays that page and resumes from the last position.
- Downloads use `/items/{id}/content`. A metadata response is limited to 4 MiB, an individual download to 8 MiB, and inflated DOCX XML to 16 MiB. Plain text and Markdown use UTF-8. DOCX support extracts basic body text, paragraphs, tabs, and breaks from `word/document.xml` in stored or deflated ZIP entries. Formatting, embedded content, headers, and footnotes are outside this scope.
- HTTP 429 and 5xx receive up to three attempts. A valid `Retry-After` takes precedence over exponential backoff. Delays greater than 30 seconds are returned to the caller without an early retry.

## API documentation

- [Microsoft Graph folder children](https://learn.microsoft.com/en-us/graph/api/driveitem-list-children?view=graph-rest-1.0)
- [Microsoft Graph drive-item metadata](https://learn.microsoft.com/en-us/graph/api/driveitem-get?view=graph-rest-1.0)
- [Microsoft Graph drive-item delta and timestamp tokens](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0)
- [Microsoft Graph file downloads](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0)
- [Microsoft paging guidance](https://learn.microsoft.com/en-us/graph/paging)
- [Microsoft direct downloads and legacy redirect retirement](https://devblogs.microsoft.com/microsoft365dev/pre-authenticated-tempauth-urls-are-retiring-move-to-microsoft-entra-id-tokens-before-april-1-2027/)

## Unverified

- Fixture tests exercise Graph response shapes. Direct download behavior with the app opt-in, delegated and application consent in a live tenant, and the exact continuation URLs a tenant returns for site and drive requests have not been verified against a live SharePoint tenant.
