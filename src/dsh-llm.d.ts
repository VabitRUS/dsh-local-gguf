/**
 * Local ambient shim for `@deepseek-ai/dsh-llm`.
 *
 * The package itself is not installed into this project: it is resolved at
 * runtime from the DSH profile's own `node_modules`, exactly like the shipped
 * adapters do. Keeping a minimal declaration here lets `tsc` compile the
 * adapter surface we actually use without vendoring the whole SDK.
 */
declare module '@deepseek-ai/dsh-llm' {
  export type ToolCallId = string

  export interface TokenUsage {
    inputTokens: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    outputTokens: number
    reasoningTokens?: number
    totalTokens: number
  }

  export interface LlmFailure {
    message: string
    code?: string
  }

  export type FinishReason =
    | { kind: 'stop' }
    | { kind: 'tool-calls' }
    | { kind: 'max-tokens' }
    | { kind: 'aborted'; failure: LlmFailure }
    | { kind: 'error'; failure: LlmFailure }

  export interface TextBlock {
    type: 'text'
    text: string
  }

  export interface ReasoningBlock {
    type: 'reasoning'
    text: string
  }

  export interface ToolCallBlock {
    type: 'tool-call'
    id: ToolCallId
    name: string
    arguments: string
  }

  export type ContentBlockType = string

  export type ContentBlock =
    | TextBlock
    | ReasoningBlock
    | ToolCallBlock
    | { type: string; [key: string]: unknown }

  export type StreamChunk =
    | { type: 'block-start'; index: number; blockType: ContentBlockType }
    | { type: 'text-delta'; index: number; text: string }
    | { type: 'reasoning-delta'; index: number; text: string }
    | {
        type: 'tool-call-delta'
        index: number
        id: ToolCallId
        name?: string
        argumentsDelta: string
      }
    | { type: 'block-end'; index: number; block: ContentBlock }
    | { type: 'usage'; usage: TokenUsage }
    | { type: 'finish'; reason: FinishReason; replayState?: unknown }

  export interface ToolSchema {
    deferLoading?: true
    name: string
    description: string
    parameters: Record<string, unknown>
  }

  export interface GenerateOptions {
    provider: string
    model: string
    messages: readonly unknown[]
    system?: unknown
    tools?: readonly ToolSchema[]
    toolHistory?: unknown
    temperature?: number
    maxTokens?: number
    stop?: readonly string[]
    signal?: AbortSignal
    sessionId?: string
    purpose?: string
    /** Выбранный пользователем уровень «размышлений» из `LlmResolvedModelInfo.reasoning`. */
    reasoningEffort?: string
  }

  export interface LlmModelInfo {
    provider: string
    id: string
    name: string
    description?: string
    inputModalities?: readonly string[]
    badge?: unknown
  }

  export interface LlmResolvedModelInfo extends LlmModelInfo {
    context?: { contextWindow?: number }
    defaultMaxTokens?: number
    /** Доступные уровни reasoning: `off` выключает «размышления» полностью. */
    reasoning?: {
      efforts: { id: string; name: string }[]
      defaultEffort?: string
    }
  }

  export interface LlmProviderInfo {
    id: string
    name: string
    [key: string]: unknown
  }

  export abstract class LlmAdapter {
    stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      throw new Error('not implemented')
    }
    providerInfo(provider: string): LlmProviderInfo {
      return { id: provider, name: provider }
    }
    listModels(provider: string): Promise<LlmModelInfo[]> {
      return Promise.resolve([])
    }
    resolveModel(
      provider: string,
      model: string,
    ): Promise<LlmResolvedModelInfo | undefined> {
      return Promise.resolve(undefined)
    }
    prepareCall(...args: unknown[]): unknown {
      return args[0]
    }
  }
}
