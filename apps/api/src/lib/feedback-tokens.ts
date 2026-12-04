import { feedbackSignatureMatches, type ParsedFeedbackToken } from "@ironside/shared";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { isMachineCredentialRevocationPending } from "./machine-credentials.js";

// Bounds the HMACs one request can cost. Prefixes are 4 hex characters, so
// a real instance rarely has more than one active credential per prefix.
const MAX_SIGNER_CANDIDATES = 20;

export interface FeedbackSigner {
  credentialId: string;
  projectId: string;
}

interface SignerRow {
  id: string;
  project_id: string;
  token_hash: string;
}

/**
 * Finds the credential that signed a feedback token (spec/feedback-v1.md):
 * active, holding `ingest`, with the token's prefix, and whose stored hash
 * verifies the signature. Its project is the only project the feedback can
 * reach. Null means refuse.
 */
export async function findFeedbackSigner(
  pool: Pool,
  redis: Redis,
  token: ParsedFeedbackToken
): Promise<FeedbackSigner | null> {
  const result = await pool.query<SignerRow>(
    `select id, project_id, token_hash
       from machine_credentials
      where token_prefix = $1 and revoked_at is null
        and (expires_at is null or expires_at > now())
        and 'ingest' = any(capabilities)
      order by id
      limit ${MAX_SIGNER_CANDIDATES}`,
    [token.claims.kp]
  );
  for (const row of result.rows) {
    if (!feedbackSignatureMatches(token, row.token_hash)) continue;
    if (await isMachineCredentialRevocationPending(redis, row.token_hash)) return null;
    return { credentialId: row.id, projectId: row.project_id };
  }
  return null;
}
