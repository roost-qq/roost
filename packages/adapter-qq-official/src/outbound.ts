// SPDX-License-Identifier: MPL-2.0
/**
 * QQ official outbound payload helpers, re-exported from `@roost/qq-media`
 * (canonical `【表情: 名称】` marks are stripped — never encoded as `0x14`;
 * face images are sent as `msg_type:7` media messages by the adapter sender).
 */
export {
  QQ_OFFICIAL_CAPABILITIES,
  replaceLoneSurrogates,
  toQQPayload,
  truncateWellFormed,
  type QQOutboundOptions,
  type QQOutboundPayload,
} from "@roost/qq-media";
