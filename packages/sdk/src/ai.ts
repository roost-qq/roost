// SPDX-License-Identifier: MPL-2.0
/**
 * Chat model contracts for `ai.chat@1`.
 */
export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: ChatRole;
  content: string;
  name?: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  signal?: AbortSignal;
  extra?: Record<string, unknown>;
}

export interface ChatUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatResponse {
  content: string;
  finishReason?: string;
  model?: string;
  usage?: ChatUsage;
}

export interface AiChatService {
  chat(request: ChatRequest): Promise<ChatResponse>;
  chatStream(request: ChatRequest, onDelta: (delta: string) => void): Promise<ChatResponse>;
}
