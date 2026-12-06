# @getdivina/importers

**Private, `AGPL-3.0-only`, not published.** Server-side library that turns source documents into **candidate** promises for a human to confirm. It is the one place in Divina where a model may be used (see `docs/hosted/design.md` sections 4 and 4.3). The open-source core (spec, core, mcp, cli, action, remote-store) never uses a model and does not depend on this package.

It is a pure library with no HTTP server or database. The hosted server calls `extractCandidates` and stores the results as `import_candidates` rows.

## How it fits the design

```
SourceDocument -> chunkDocument -> ModelClient.complete(prompt, schema) -> guards -> ExtractionResult
                                                                                       |
                         human reviews quote beside fields; confirm -> toPromiseRecord -> PromiseRecord
```

- `ExtractionResult.candidates`: proposals. Each has the exact `quote`, `quoteLocation` (character offsets plus a locator such as `§4.2 Refunds`), `confidence`, `rationale`, `status: "proposed"`. `confidence` is the model's own number, not a calibrated probability.
- `ExtractionResult.unconverted`: clauses that read like commitments but could not be made into structured promises, so omissions are visible.
- `ExtractionResult.rejected`: model output the guards dropped (quote not in source, too short, malformed). Kept so hallucinations are visible too.
- `toPromiseRecord(candidate, confirmation)` produces a `PromiseRecord` after review, validated with `validatePromiseRecord`. Only the confirmation can set `enforce`.

## Guarantees (enforced in code, each tested)

1. **Quote guard.** A candidate's `quote` must appear verbatim (exact characters) in the source text, at least 10 characters. Otherwise it is rejected and listed in `rejected`. Offsets are computed by us, never trusted from the model.
2. **Severity.** `block` only for `terms`, `contract` and `compliance` documents, and only with at least one measurable `value`. Anything else is lowered to `review` and noted in `adjustments`.
3. **No `enforce`, no anchors.** Neither field exists on `CandidatePromise`. Anchors come from the coding agent in the repo; `enforce` from a human.
4. **Valid once confirmed.** `toPromiseRecord` output always passes `validatePromiseRecord`.
5. **Restricted documents.** `sensitivity: "restricted"` is only sent to a `ModelClient` with `allowRestricted: true`; otherwise `RestrictedDocumentError` is thrown before any call. `AnthropicModelClient` defaults to `false`.
6. **Prompt injection.** Document text is placed between random-nonce markers and the system prompt says it is data. That is only a mitigation. The guarantee is structural: model output is parsed with a fixed zod schema, unknown fields are discarded (counted in `droppedFields`), and the candidate object is built field by field. Tested with a model that obeys injected instructions completely.

**Known limit:** the quote guard checks that text is in the document, not that it is a real commitment. A sentence in the document, including injected text, can still become a *proposal*, with capped severity. That is why a person confirms every one.

## Account and support exports

Both connectors prepare `SourceDocument` objects for `extractCandidates`. Run each document through the existing proposal and confirmation flow with a model client approved for restricted inputs. The connectors themselves only parse supplied exports and need no network access or credentials.

```typescript
import { readAccountCommitments, readSupportTickets } from "@getdivina/importers";

const accounts = readAccountCommitments(accountCsv, "accounts-2026-11");
const zendesk = readSupportTickets(ticketJson, "zendesk-synthetic", {
  format: "json", recordsKey: "tickets", id: "id", message: "public_reply.body",
});
const intercom = readSupportTickets(conversationCsv, "intercom-synthetic", {
  format: "csv", id: "Conversation ID", message: "Teammate reply",
});
```

- **Account CSV** requires `id`, `plan`, and `commitment` columns. Use one row per account. Put the agreed customer obligation in `commitment`, as a sentence of at least 10 characters. The ID is used only to detect duplicates. IDs and commitments are single-line and limited to 512 UTF-8 bytes each. The plan is a label of up to 64 ASCII letters, digits, spaces, underscores, periods, or hyphens. IDs and plan labels have no surrounding whitespace. Optional columns such as `display_name`, `email`, and `term.*` are ignored. The hosted account upsert stores account attributes used in impact calculations. [Hosted account CSV format](../../apps/server/README.md#csv-format)
- **Support exports** accept one record per ticket or conversation. JSON may be a bare array or an array under `recordsKey`. The ID and message mappings use dotted paths through JSON objects and literal header names in CSV. Ticket IDs are opaque strings of up to 48 ASCII letters, digits, underscores, or hyphens, starting with a letter or digit. Nonnegative safe-integer JSON IDs are converted to strings. Map a field containing the company's customer-facing reply or recorded commitment. Flatten arrays of comments into that field before importing and leave out requester messages and internal notes. Replies may span lines and must contain at least 10 characters and at most 16 KiB of UTF-8 text.
- **Validation and deduplication** apply to both connectors. Files are limited to 1 MiB and 1,000 data records. CSV supports an optional BOM, LF or CRLF, quoted cells, doubled quotes, and up to 64 uniquely named columns. Invalid records produce an `issues` entry with a code and the physical CSV start line or one-based JSON array position. A duplicate reports the first valid row with that exact ID. Invalid headers, malformed CSV/JSON, and export-level limit violations throw. Issues contain no row values.
- **Provenance and privacy** come from the opaque export ID you supply and the CSV row or ticket reference in the document heading and title. Use a new account export ID when the CSV changes, since its references are line numbers. Reuse the same support source ID for subsequent exports from the same ticket system. Unmapped fields are discarded, and common email addresses in mapped text are masked. Review mapped prose for other personal details before import. Quotes and offsets refer to the prepared, redacted document.

For library callers, `await extractCandidates(doc, modelClient)` returns the usual proposed candidates and source IDs. For hosted review, submit each prepared document's `title`, `kind`, `sensitivity`, and `text` to the existing project sources API, then start an import using the returned source UUID. The export reference remains in the title and source text. Confirm or reject the proposals using the existing review endpoints. [Hosted document import](../../apps/server/README.md#document-import-m4)

## Chunking

`chunkDocument(text, { maxChars })` splits plain text or markdown at markdown headings and numbered clause lines (`4.2 ...`, `§4.2`, `Section 4.2`), packs whole sections into chunks, and splits an oversized section at blank lines. Chunks are contiguous with exact offsets. No PDF support yet.

## Model client

`ModelClient { id; allowRestricted?; complete(prompt, schema) }`. Shipped:

- `AnthropicModelClient`: official `@anthropic-ai/sdk`, structured outputs (`output_config.format` JSON schema) re-validated with zod, SDK retries (default 3), 120 s timeout, one extra attempt on invalid output. Model from `DIVINA_IMPORT_MODEL`, default `claude-sonnet-5-5`; key from `ANTHROPIC_API_KEY`. Not set: refusal fallbacks, effort, caching. The prompt is sent to the provider, which is a subprocessor decision still open (design 4.3).
- `RecordedModelClient`: replays canned responses by document id. Used by tests and the fake eval. No network.

## Evaluation

`fixtures/` holds five synthetic documents (terms of service, SLA, DPA, support policy, sales-call transcript) with 23 hand-labelled expected clauses in `labels.json`. A candidate matches a label when their spans overlap by at least half of the shorter one. Recall = labelled clauses found; precision = candidates that matched a distinct label.

```sh
pnpm --filter @getdivina/importers eval                       # fake client, safe in CI
pnpm --filter @getdivina/importers eval -- --out fixtures/results/fake-client.txt
```

**The committed result, `fixtures/results/fake-client.txt`, comes from the FAKE client**, which replays hand-written replies in `fixtures/recorded/recorded.json` that were deliberately made imperfect. It exercises the harness. **It says nothing about how accurate any real model is.** No real-model number has been measured for this package.

To measure a real model (never in CI; the script refuses if `CI` is set; this spends money):

```sh
export ANTHROPIC_API_KEY=...            # never commit it
export DIVINA_IMPORT_MODEL=claude-sonnet-5-5   # optional
pnpm --filter @getdivina/importers eval -- --client anthropic
```

Five short documents are too few for a stable number. Treat the output as a smoke measurement and grow the fixtures before quoting it.

## Not done

PDF/DOCX input and real-model evaluation on approved fixtures remain open. The export connectors are library entry points. Hosted review uses the existing document source route.
