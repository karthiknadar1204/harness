import type {
  GenerationEvent,
  GenerationRequest,
  GenerationStatus,
} from "@repo/contracts/generations";
import type { OperationKey } from "@repo/contracts/operations";

type Provider = {
  stream(request: GenerationRequest, signal: AbortSignal): AsyncIterable<GenerationEvent>;
  status(
    callId: OperationKey,
    signal: AbortSignal,
    digest?: string,
  ): Promise<GenerationStatus | null>;
  usage(signal: AbortSignal): Promise<GenerationStatus[]>;
};

export type ManagedProvider = Provider & {
  kind: "managed";
  reattach(
    callId: OperationKey,
    afterSeq: number,
    signal: AbortSignal,
    digest?: string,
  ): AsyncIterable<GenerationEvent>;
};

export type ModelProvider = ManagedProvider | (Provider & { kind: "direct" | "local" });

export { directProvider } from "./adapters/direct.ts";
export { localProvider } from "./adapters/local.ts";
export { managedProvider } from "./adapters/managed.ts";
