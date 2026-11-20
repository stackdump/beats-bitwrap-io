# Signed tracks: a claim over a stored program (design, not built)

Status: **design only** (2026-11-20). Nothing here is implemented. Read against `origin/main` v2.12.1
(`btwsite/DESIGN.md`, `btwsite/PAIRING.md`, `internal/btwsite/…`) and the wallet core in the public djrust repo
(`crates/djrust-wallet`). Scope follows Matt's notes of 2026-11-20 (relayed through val; the first note, which
added phone signing and "no share without a key", was withdrawn by the second).

## Principles (read first)

- **Signing is always optional.** Nothing waits on a signature: sharing, playing, forking, rendering, compose,
  MCP and the phone work exactly as they do now. No nagging, no badge on unsigned tracks. The backfill offer below
  is one quiet line you can dismiss. Unsigned tracks stay first-class. They just carry no attribution.
- **The server never holds a private key and never signs on anyone's behalf.** It verifies, stores and serves.
- **A signature is a claim, not authorship.** It proves that a key vouched for a CID, under a licence, at a time
  the signer stated. It never proves who wrote the program.
- **Unsigned text is never attribution.** `meta.name`, `credits`, `forked_from` and `author` are self-asserted.
- **Canonical bytes.** Everything signed, stored or served as JSON is RFC 8785 (JCS) canonical.
- **The server's records stay the base.** The site's own record of who uploaded what remains, and stays private.
  A signed claim sits beside that record and adds proof that anyone can check without trusting the site.

## Scope

One claim, produced in the browser, over a program **already in the store** (`-data/programs/<cid>.json`), from
two entry points:

- **Re-share.** A signed-in user presses Share on a program whose CID is stored. That covers programs first
  stored unsigned by MCP `share`/`render`, by compose, by a phone, or by anyone else.
- **Backfill.** A signed-in user opens a stored, unsigned program that the site's records say this account
  uploaded first. The page offers to sign it.

Out of scope: signing at first upload, signing on the phone, signing over MCP or in compose. Original uploads stay
exactly as they are, unsigned.

## What exists today

| piece | where | what it gives this design |
|---|---|---|
| Sign-in identity | `internal/btwsite/auth/auth.go`, `btwsite/web/js/auth.js`, `internal/share/sigverify.go` (`VerifyPersonal`) | Two kinds of key. An **eth wallet** (EIP-191 `personal_sign`) has uid `eip155:0x…`. A **browser Ed25519 key** has uid `ed25519:<hex>`: a WebCrypto key made **non-extractable** and kept in IndexedDB, with small-order keys refused. **The account is the key**: no account has a second key. |
| Phone pairing | `internal/btwsite/server/pair.go`, `PAIRING.md` | The phone has an Ed25519 device key, and `devices.json` (0600) maps device → owner. That mapping is the server's record: the owner's key does not sign it. A phone's request acts as its owner. Not used for signing here. |
| Programs store | `server/store.go`, `api.Meta` in `api/api.go` | `{cid, text, meta}`, written once (the first write wins) and re-hashed on every read. `meta` has license, visibility, name, composed_by, forked_from, credits, prompt_sha256, **author**, created, source. Nothing writes `author`, yet `card/http.go` → `ld/ld.go` emits it as JSON-LD `author` when it is present. That is an unsigned attribution path, and it should close. |
| Share / fetch | `server/shares.go`, DESIGN.md "Short links" | `PUT /api/shares/<cid>` (cookie, bearer or `BtwDevice`; a store that already has the CID answers `200 created:false`), and the public `GET /api/programs/<cid>` → `{cid, text, meta}` (CORS `*`). |
| Wallet core | `djrust/crates/djrust-wallet` (MIT; a workspace member, on `main` in the valoper checkout; a copy also sits in `djrust-beats-studio`) | Identities are `did:pkh` secp256k1. Credentials are W3C VC 2.0 with a `DataIntegrityProof` in the cryptosuite `bitwrap-eip712-jcs-2026`. `typed_data_json()` gives the typed data for `eth_signTypedData_v4`. Statements whose subject is `ipfs://<CID>` already exist (`chart`, `snapshot_share`), as do `BitwrapRevocation` and, in `anchor.rs`, claim batches, Merkle roots, a `SignedRootLog` and commit–reveal ordering. `vectors/wallet.v1.json` is the contract every binding must reproduce. |
| Legacy beats signing | `public/lib/share/sign.js`, `internal/share/sigverify.go` | EIP-191 over the beats share CID. Its Ed25519 key is an **extractable** JWK in localStorage. **Not reused**: the signature lives inside the payload, so it changes the CID. |
| Go crypto | `go.mod` | `decred/dcrd/dcrec/secp256k1/v4` (key recovery) and `crypto/ed25519` already exist. |

**Missing pieces and conflicts** (each is also a phase or an open question below):

1. **No durable per-CID uploader record.** See the next section.
2. **The wallet core is secp256k1 only.** Users who signed in with the browser Ed25519 key, the default for anyone
   without a wallet, cannot produce a `bitwrap-eip712-jcs-2026` proof.
3. **No Go or JS implementation of the wallet core, and no wasm binding.** Today it is Rust only.
4. **The storage / identity ledger service is not in this workspace.** That is the Rust and SQLite service holding
   the identity log, the claim log and the published roots. It is known only from the wallet core's schemas and
   docs, so the Merkle roll-up waits for it.

## The uploader mapping today (the base)

What the site knows about who stored a CID:

| write path | who is known | where it is recorded | kept for | per CID? |
|---|---|---|---|---|
| `PUT /api/shares/<cid>`, cookie or bearer | the account | an access-log line `{method:"PUT", path:"/api/shares/<cid>", status, user}` in `-data/log/access-YYYYMMDD.jsonl` | 30 days (`logKeepDays`) | yes: `201` is the first uploader, `200` a later re-share |
| the same route from a phone (`BtwDevice`) | the device's owner at that moment | the same line, with `user` = owner (the device id is not logged) | 30 days | yes |
| compose (`POST /api/compose`, `/api/device/compose`) | the account | `-data/log/compose-YYYYMMDD.jsonl` (0600) `{user, cid, forked_from, prompt_sha256, …}` | no pruning in code | yes, but only for successful composes: a failed attempt is not stored |
| MCP `share`, `render`, `record` (bearer) | the account, known to mcpsrv for its limits only | **nowhere per CID**: the access log shows path `/mcp` and no user | – | **no** |
| anonymous `PUT /api/programs/<cid>`, or the store write when a render runs from a link | no account (IP hash only) | the access log | 30 days | no account |
| `meta` | – | no uploader field; `meta.author` is never written | – | – |

So the mapping exists for compose (durably) and for shares (for 30 days), but not for anything stored over MCP.

**Proposed (Phase 0): an uploads index**, `-data/uploads.jsonl`, append-only, mode 0600. Each line is
`{"cid","account","via":"share|device:<id>|compose|mcp-share|mcp-render|mcp-record","at"}`, written by every
store path when it **creates** the program (`201`). Only the creating write counts as "the uploader"; later
re-shares are not. It records the owner **at upload time**, so a phone later paired to another account does not
move its uploads. It is never served: an eth address is personal data, and today's `meta` does not expose it. A
one-time backfill reads every compose log and the access logs still on disk (`201` lines only). Programs stored
over MCP before the index existed have no uploader, so they can only receive third-party claims.

The index is the site's private say-so. A claim is public proof. Neither replaces the other.

## The claim: `beatscript-program-claim.v1`

The claim is a wallet-core credential, exactly the shape `credential::seal` builds, under a new statement
modelled on `snapshot_share`:

```json
{
  "@context": ["https://www.w3.org/ns/credentials/v2", "https://bitwrap.io/ns/credentials/v1"],
  "type": ["VerifiableCredential", "BitwrapCredential"],
  "issuer": "did:pkh:eip155:1:0xAbC…",
  "validFrom": "2026-11-20T10:00:00Z",
  "credentialSchema": {"id": "https://bitwrap.io/schema/beatscript-program-claim.v1.schema.json", "type": "JsonSchema"},
  "credentialSubject": {
    "@type": "BeatScriptProgramClaim", "v": 1,
    "id": "ipfs://z4EBG9j…",
    "license": "CC0-1.0",
    "parent": "ipfs://z4EBG9i…"
  },
  "proof": {
    "type": "DataIntegrityProof", "cryptosuite": "bitwrap-eip712-jcs-2026",
    "created": "2026-11-20T10:00:00Z",
    "verificationMethod": "did:pkh:eip155:1:0xAbC…#blockchainAccountId",
    "proofPurpose": "assertionMethod", "disclosureRoot": "0x…", "proofValue": "z…"
  }
}
```

- **`id`** (required) is the program's CID, written as `ipfs://<CID>` as the other statements write theirs. A btw
  CID hashes the canonical *text*, not a JSON document. `ipfs://` is the wallet's convention for "CID-addressed",
  not a promise that the program is on IPFS (STANDARDS.md gap 10).
- **`license`** (required) must equal the stored `meta.license`. The first write sets the licence, so a claim
  cannot change it, and CC0 cannot be taken back anyway.
- **`parent`** (optional) is the signer's own statement of what this program derives from.
- **Signer**: `issuer` plus `proof.verificationMethod`. An eth key signs as `did:pkh:eip155:1:<EIP-55 address>`;
  the browser Ed25519 key would sign as `did:key:z6Mk…` (open question 1).
- **Time**: `validFrom` = `proof.created` is *signed_at*, in the signer's clock and signed. There is no `validUntil`.
- **No nonce.** A claim is a statement, not a request, so submitting it again is a no-op (it has the same credential
  CID). Request freshness is the job of the session cookie or token.
- **Kept out of the signed bytes**: name, credits, uploader, upload time, a "backfilled" flag, the site. The claim
  stays portable (the same bytes are valid on beats.bitwrap.io, on a CDN or in the ledger) and carries only what
  the signer can vouch for. How it relates to the upload is recorded beside it (below).

Like every wallet credential, it is named by its CID: the JCS of the whole credential (proof included), then
SHA-256, then CIDv1 dag-json in base58btc. It is about 1 KB, under the ledger's 1,536-byte blob limit.

### What bytes are signed

**An eth key reuses the wallet core's suite unchanged** (`bitwrap-eip712-jcs-2026`, STANDARDS.md):

1. `proofConfig` = SHA-256(JCS(proof without `proofValue`, with the document's `@context`)).
2. `document` = SHA-256(JCS(the credential without `proof`)).
3. `digest` = the EIP-712 hash of `DataIntegrity(bytes32 proofConfig, bytes32 document)` in the domain
   `{name: "bitwrap.io", version: "1", chainId: 1}`.
4. secp256k1 ECDSA with RFC 6979 and low-S; `proofValue` = `z` + base58btc(`r|s|v`). The page calls
   `eth_signTypedData_v4` with `typed_data_json()`.

**Why EIP-712 rather than a bare canonical-JSON digest.** It is the wallet core's one scheme, already pinned by
vectors and shared with chart claims, invites and revocations. A browser wallet cannot sign a bare 32-byte digest:
`personal_sign` adds a prefix and `eth_sign` is disabled. Steps 1 and 2 are JCS, so the canonical-JSON
requirement holds. The cost is that the wallet shows two hashes rather than the CID. The page therefore shows the
claim in plain words before it asks (see "Abuse cases").

**The browser Ed25519 key (recommended, open question 1)** would use W3C `eddsa-jcs-2022` (Data Integrity EdDSA
Cryptosuites v1.0, a W3C Recommendation). Steps 1 and 2 are the same. The signature is Ed25519 over
`proofConfig ‖ document` (64 bytes), `proofValue` = `z` + base58btc(signature), and the issuer is `did:key:z6Mk…`
(multicodec `0xed01` + the key). The non-extractable WebCrypto key signs it as it is. This means a second suite in
djrust-wallet: the route STANDARDS.md gap 1 already names, and the only standard one that keeps a non-extractable
browser key. Without it, Ed25519 users cannot sign. They lose nothing else.

## Browser flows

**Re-share.**
1. A signed-in user opens Share on a program that `GET /api/programs/<cid>` answers with `200`.
2. The Share panel is unchanged, apart from one row: **Sign as `0xAb…12`** (or `ed25519 ab12 cd34`), unticked by
   default. The browser remembers the choice.
3. If it is ticked, the page builds the claim. The licence comes from the stored meta. `parent` is filled from
   `meta.forked_from` and can be cleared. The page then says in words what is being signed: "program z…, licence
   CC0-1.0, derived from z…. This says you vouch for it. It does not say you wrote it." Then it asks the key: the
   wallet prompt for an eth key, or WebCrypto after the click for an Ed25519 key.
4. `POST /api/programs/<cid>/claims` with the credential as the body.
5. The share link is the same either way. A wallet refusal or a verification failure leaves one line of text, and
   nothing else changes.

**Backfill.**
1. A stored program loads (`/p/<cid>` or `#<cid>`) for a signed-in user, and it has no uploader-signed claim.
2. The page calls `GET /api/programs/<cid>/uploader-match` (cookie or bearer) → `{match: true|false}`. The answer
   only ever concerns the asking account, and it never says who the uploader is.
3. On a match, one dismissible line appears under the title: *"You shared this on 2 Nov. Sign it? · Sign ·
   Not now"*. "Not now" hides it for that CID in this browser for good (localStorage). There is no modal, no
   repeat and no badge. With no match, nothing is shown: a third-party signature is still possible from the
   Share panel.
4. Sign builds the same claim and makes the same POST.

## Server role

`POST /api/programs/<cid>/claims`. A cookie or bearer token is required. The body is the credential, at most 2 KiB,
as strict JSON. The checks, in order:

1. **auth** → **the program exists** in the store (`404` otherwise; examples are refused with `422`).
2. **The credential verifies**: a known suite, the exact members the wallet core writes, the signature, and
   `validFrom ≤ now + 300 s` with no `validUntil`. Small-order Ed25519 keys (the `auth.go` list) and high-S ECDSA
   are refused.
3. **The subject matches**: `id` is the path's CID; `license` equals `meta.license` (`422 license_mismatch`);
   `parent` is a well-formed CID (it does not have to be stored here).
4. **The issuer is the session's account** (`403 issuer_mismatch`): `eip155:0x…` ↔ the `did:pkh`, and
   `ed25519:<hex>` ↔ the `did:key`. This stops a page from attaching someone else's credential under your session,
   and it keeps the claim beside the account mapping.
5. **Classification**: the role is `uploader` when the uploads index has this CID with this account as its
   creating write. Otherwise it is `third_party`. A non-matching key is never the uploader, however valid its
   signature.
6. **Storage**: claims are idempotent by credential CID. Each issuer gets one claim per CID: a different second
   claim answers `409 already_claimed` with the first, so there are no edits and no backdating. There are at most
   32 claims per CID. Rate limits are the per-account `-share-hour` plus the per-address ceiling.

Each claim is stored beside the program, in `-data/claims/<cid>/<credential CID>.json`, with the signed part kept
verbatim and the site's record outside it:

```json
{"credential": {"…": "exactly as signed"},
 "credential_cid": "z…",
 "role": "uploader",
 "uploaded_at": "2026-11-02T08:13:00Z",
 "received_at": "2026-11-20T10:00:04Z",
 "backfilled": true}
```

*signed_at* is `credential.validFrom`, the signer's clock. *uploaded_at* is `meta.created`, the site's clock at
the first write. `backfilled` is true when the program was stored before the claim arrived, which in this design is
every claim. `role`, `uploaded_at` and `received_at` are the site's statements, not the signer's.

It is served publicly at `GET /api/programs/<cid>/claims` → `{cid, claims: [record…]}` (CORS `*`) and at
`GET /api/claims/<credential CID>`. `GET /api/programs/<cid>` gains a small additive `claims` summary
`{count, uploader_signed}`, kept outside `meta`. The credentials are served verbatim, so every client can verify
them again. The site never builds, completes or signs a credential, and never stores one that fails to verify.

**A key that changed since the upload.** On this site the account *is* the key, so a key cannot change inside an
account: a new key is a new account. A user who cleared site data (and so lost the browser key) or switched
wallets gets no uploader match for older uploads, and any claim they sign is stored as `third_party`. The site
never re-maps an upload to a new key on request, because that is precisely the takeover path. The only fix would
be a key-link statement signed by **both** the old key and the new one, which does not exist yet.

## Lineage

Parent edges come from three places, and each is labelled differently:

- a signed `parent` in a claim (the signer's statement);
- `meta.forked_from` (the uploader's unsigned text);
- compose's `base_cid` (the site saw the base program passed to the model: the site's record, so it relies on
  trusting the site).

To verify a chain, walk the signed `parent` edges. A link counts as verified only when its claim verifies, and
then it proves who asserted the edge, never that the music really derives from the parent. A parent need not be
stored here ("not on this site"). Because claims are not part of a CID, cycles are possible, so the walk keeps a
visited set and stops at depth 32. The page shows *"derived from z… (signed by 0xAb…12)"* next to *"forked from
z… (unverified note)"*.

## Roll-up into the identity tree's Merkle roots (Phase 3)

Program claims are feature blobs, like chart claims: they may refer to the identity tree, but they are never
leaves of it.

- **Batching.** The leaf is the credential CID, in the wallet core's tagged keccak tree. Claims are batched into
  claim-log roots (`anchor.rs` `ClaimRegistry`). Each root is published through `SignedRootLog`: operator-signed,
  hash-chained, with an EVM anchor optional.
- **Inclusion proofs.** Once a claim is in a batch, its inclusion proof is stored beside it
  (`anchor: {ref, inclusion}`).
- **Who signed first** is decided by the anchored batch position plus the leaf index, never by `validFrom` or
  `received_at`.
- **Revocation.** A `BitwrapRevocation` takes effect at its position in the log. Claims anchored before it stand;
  later ones show as "revoked key".
- **Membership.** A signer who is a member of the identity tree may add a `member` reference (an identity-log row,
  as chart claims do). It is left out of v1: the btw site has no member records, the ledger is not in this
  workspace, and a `did:key` signer is not a member.
- **Trust.** The operator of the root log is the site's operator. Anchoring makes withholding or reordering
  claims detectable by anyone mirroring the log; it does not make them impossible.

## What the UI may show

1. **"Signed by …" appears only after this page has verified the credential itself.** The page never relies on a
   server flag. Server-rendered surfaces (`/c/<cid>`, the `/p/<cid>` card, og tags, JSON-LD) may show it because
   the server verified at write time and the record does not change.
2. **"…" is the key, shortened**: `0xAbCd…1234` (EIP-55) or `ed25519 ab12 cd34` (the fingerprint form pairing
   already uses). No handle is shown, because no handle is verified. A did:web profile name may be shown later,
   only when `check_web_document` accepts it.
3. **An uploader claim** reads *"Signed by 0xAb…12 · the site's records show this key shared it first"*. The
   second half is plainly the site's record. **A third-party claim** reads *"Also signed by 0xCd…34"*. Neither
   ever says "by", "author" or "made by".
4. **An unsigned program has no attribution line.** `meta.name` is shown as the title only, never with "by".
   `credits` and `forked_from` appear only on the page, under *"Notes from the uploader (not verified)"*, and never
   on cards, in og tags or in JSON-LD.
5. **JSON-LD** (`ld.go`, `card/http.go`) stops emitting `author` from `meta.Author`. A verified claim becomes a link
   to its credential (a `claims` term in the btw context), never `author` or `creator`.
6. **Unsigned tracks get no badge, warning or prompt** beyond the single backfill line.

## Abuse cases

- **Signing a CID you didn't write.** This is allowed. It is stored as `third_party`, with the signer's time and the
  site's received time, and shown as "also signed by". Being first to sign is not authorship. Even an uploader
  claim shows only that the account that first stored the program vouches for it: they may have pasted it from
  somewhere else.
- **Racing to sign popular CIDs.** The uploader role comes from the uploads index, not from speed. Order among
  third parties comes from anchoring.
- **Replays.** The same credential has the same CID, so a resubmission is a no-op. Using it on another host or in
  the ledger is intended: it is a public statement. It cannot be pointed at another program, because the subject is
  signed. The issuer-equals-session rule stops anyone filing your leaked claim under *their* account; the claim
  still names you as its signer.
- **Backdating or future-dating.** `validFrom` is self-asserted. Anything later than now + 300 s is refused, and
  `validFrom` is never used for ordering.
- **A lost key.** Its claims stay valid. The user simply cannot sign as that identity again.
- **A stolen key.** It is revoked with `BitwrapRevocation` (Phase 3). Until anchoring exists, a stolen key's new
  claims cannot be told apart by time, which is why Phase 3 matters.
- **Free identities.** Spam is bounded by the per-account and per-address limits, one claim per issuer per CID and
  32 per CID. The page collapses third-party signers after the first three.
- **XSS.** A non-extractable key cannot be copied out of the browser, but script injected into the page could
  still sign claims while it is open. The existing strict CSP is the guard. The stakes are low, since a claim moves
  no money and grants nothing.
- **Blind wallet signing.** The wallet shows the two hashes. A hostile page could ask you to sign anything. The
  page's plain-words preview is the mitigation. A claim-specific EIP-712 struct with a visible `cid` string would
  depart from the core's single suite, so it is not proposed.
- **A dishonest server** can withhold claims or mislabel `role`, but it cannot forge a signature. After signing,
  the user can download their credential. Mirrors of the root log detect forks.
- **The uploader-match oracle** answers only the asking account about itself, and it is rate-limited like `check`.

## Phases

- **Phase 0 (server only, no crypto).** The uploads index and its one-time backfill from the logs. JSON-LD no longer
  emits `author` from `meta`, and the UI copy for unsigned meta changes.
- **Phase 1 (verify and store).** In djrust-wallet: the `beatscript-program-claim.v1` schema, a statement module and
  vectors, plus `eddsa-jcs-2022` if question 1 is a yes. Check that `cid::is_valid` accepts btw program CIDs (a
  hash of text, not of dag-json); if it does not, the module needs its own check. On the site: the Go verifier,
  pinned by the vectors, then `POST`/`GET …/claims`, storage, and the uploader classification.
- **Phase 2 (browser).** Build, sign and verify in the browser, the Share-panel row, the backfill line, and the
  "signed by" display on the page, the card and the og tags.
- **Phase 3 (anchor).** Batch claims into claim-log roots, store inclusion proofs beside them, then add revocation
  and the optional `member` reference.

## Open questions for Matt

1. **The browser Ed25519 key.** Should djrust-wallet gain W3C `eddsa-jcs-2022` (`did:key`), or should signing be
   for eth wallets only for now? Recommend adding it.
2. **Where verification runs.** Option A is a Go port pinned by `wallet.v1.json` plus a wasm build of djrust-wallet
   for the browser. Option B is a `btwd` subcommand on the server with vendored `@noble/curves` (MIT) in the
   browser. Recommend A: in the browser, the code that signs and verifies is the core itself.
3. **The schema's home.** `bitwrap.io/schema/` beside the others, or `beatscript.app/schema/`?
4. **The uploads index.** Is it acceptable to keep the uploading account per CID (server-private, 0600) and to
   backfill it from the compose logs and the 30 days of access logs? Programs stored over MCP before the index will
   have no uploader.
5. **The ledger.** Where is the Rust storage and identity service? Does the site submit claims to it, or does it
   run its own root log?
