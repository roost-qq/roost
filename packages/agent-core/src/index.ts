// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/agent-core — shared stateless helpers for agent modules.
 * Text/Markdown downgrade, reply splitting/truncation, secret redaction,
 * structured reply message construction, segment text extraction and bounded
 * error summaries.
 */
export { toPlainText, splitReply, truncateReply, redactSecrets, buildReplyMessage } from "./output.js";
export { replaceLoneSurrogates, truncateCodePoints } from "./output.js";
export type { ReplyMessageInput } from "./output.js";
export {
  FACE_PLACEHOLDER_FALLBACK,
  FACE_PLACEHOLDER_PREFIX,
  formatFacePlaceholder,
  extractSegmentsText,
} from "./segments.js";
export { summarizeError, ERROR_SUMMARY_LIMIT } from "./error-summary.js";
