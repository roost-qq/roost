// SPDX-License-Identifier: MPL-2.0
/**
 * QQ official outbound payload helpers, re-exported from `@roost/qq-media`
 * (canonical `【表情: 名称】` marks are stripped in plain-text mode — never
 * encoded as `0x14`; face marks are inlined into a single `msg_type:2`
 * markdown message by the adapter sender).
 */
export {
  QQ_OFFICIAL_CAPABILITIES,
  buildQQMarkdownPayload,
  replaceLoneSurrogates,
  toQQPayload,
  truncateWellFormed,
  type QQMarkdownPayload,
  type QQOutboundOptions,
  type QQOutboundPayload,
} from "@roost/qq-media";
