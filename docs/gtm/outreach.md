# Outreach

Honest and short. No hype, no invented numbers or customers, describe the local pilot and refer to the [current status](../../README.md) when asked about hosted features. Send from a real person to a person who plausibly owns the problem (head of engineering, CTO, or a product/compliance lead). One follow-up at most.

Fill `<...>` with specifics you actually know. If you cannot name a real reason you chose them, do not send.

## Variant A: engineering lead (short)

> Subject: A question about promises and AI-written code
>
> Hi <name>,
>
> I'm building an open-source tool called Divina. It checks a code change against promises the company has made to customers (a refund window, a retention period, an SLA timer) and tells the developer or their coding agent which promise the change touches. The detector runs on your machine or CI runner.
>
> For the pilot, we write promises in a `PROMISES.md` file and build the checker from source. It flags changes that match those promises.
>
> I'm looking for 3 to 5 teams who use a coding agent and have customer commitments that map to code, for a free four-week pilot. I'd do the setup with you. In return I'd ask for 30 minutes a week and honest feedback, including "this isn't useful".
>
> Before that, could I ask you a few questions about how your team keeps track of this today? 30 minutes, nothing to buy.
>
> <your name>

## Variant B: product, compliance or customer-success lead

> Subject: How do you know a code change keeps a promise to a customer?
>
> Hi <name>,
>
> When a team changes how <a thing you saw on their public site, e.g. refunds or data retention> works, how does anyone check it against what the company has promised in the terms, contracts or on calls? I'm trying to understand how companies handle this now that AI agents write a lot of the code.
>
> I'm building Divina, an open-source checker that reads a list of promises and flags code changes that touch one. The pilot is engineer-facing, with a catalogue we can show to the people who own those commitments.
>
> I'd value 30 minutes to hear how it works at <company>, especially a time it went wrong or nearly did. I'm not selling anything and wouldn't ask for any contract or customer data.
>
> <your name>

## One-page overview

Attach or link after someone replies. Keep it to this page.

### What Divina is

An open-source format (`PROMISES.md`) and a local checker. You list what your software has committed to: the statement, the value, who it applies to, the source (for example "Terms §4.2"), a severity, an owner, and the code it lives in (file paths, symbols, config keys, literal values). When a change is made, Divina reports which promises the change touches and why, with the source and owner, so the developer, the coding agent or the reviewer can decide.

It works in three places today: a CLI (`divina check`), an MCP server your coding agent calls before and after editing, and a GitHub Action that comments on pull requests.

When a change conflicts with a promise on purpose (a new pricing decision against an old contract), the agent is told not to "fix" it, but to stop and name the owner.

### Pilot scope

The deterministic checker surfaces a match and its source. A person or coding agent decides whether the change breaks the promise. The pilot starts in flag-only mode and uses hand-drafted promises. Installation is from source. The repository also contains the hosted API, a web catalogue and token management with interim sign-in, and an optional document importer. Deployment, real-model import evaluation and weekly reporting remain open. [Current status](../../README.md)

### Where your data goes

The local pilot keeps the detector on your machine or CI runner. If you enable the Action, it reads the PR diff from GitHub and posts the review comment there. [Data handling](data-handling.md)

### What a pilot is

Four weeks, free, 3 to 5 teams. We write the first promises with you from your public documents, set it up with you, and ask for 30 minutes a week and honest labels on every flag ("useful" or "noise"). No contracts or customer data needed, no obligation to buy, no price offered. Plan: [pilot-plan.md](pilot-plan.md).

### Known weaknesses

The detector matches anchors, so a promise with weak anchors gives false alarms and a promise with no anchor in the code is never flagged. A change that breaks a promise in a place no anchor points to is missed. Learning how often that happens is a main purpose of the pilot.
