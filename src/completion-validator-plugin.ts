import type { Inbound } from "./types.js";
import type { AssessmentBackend as ReviewBackend } from "./assessment-backend.js";
import type { CompletionAuthorization, CompletionDiagnostic, CompletionPrompt, ValidatorProvider, ValidatorRequest } from "./validator.js";
import type { PluginModule } from "./plugins.js";

/** Existing LLM judge, now a replaceable concrete provider. No endpoint or model policy. */
export const legacyLLMProvider: ValidatorProvider = {
  apiVersion: 1, name: "legacy-llm", version: 1,
  async assess(request) {
    const { backend, signal, model, promptText } = request;
    const raw = await backend.review(promptText, model, "low", signal);
    // Shared with dispatch decisions: only the completion adapter opts into
    // envelope normalization. Never mine a verdict out of prose or multiple blocks.
    const malformed = (request as ValidatorRequest & { malformed?: (shape: Shape) => void }).malformed;
    if (typeof raw !== "string") return malformed?.("not_text");
    if (raw.length > 8000) return malformed?.("oversize");
    const text = raw.trim();
    if (!text) return malformed?.("empty");
    const fence = malformed && /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(text);
    try { return JSON.parse(fence ? fence[1] : malformed ? text : raw); }
    catch { malformed?.("json_syntax"); return undefined; }
  },
};

export const validatorPlugin: PluginModule = { apiVersion: 1,
  activate(api) {
    api.registerValidatorProvider(legacyLLMProvider);
    // Additive host hook: older Core hosts keep their existing validator behavior.
    (api as typeof api & { registerDispatchDecisionProvider?: (provider: ValidatorProvider) => void })
      .registerDispatchDecisionProvider?.(legacyLLMProvider);
  },
};

/** Additive safe projection: older hosts may accept only the category.
 * Never include exception messages, stacks, URLs, headers, prompts or responses. */
const shapes = ["not_text", "oversize", "empty", "json_syntax", "not_object", "state", "next", "context_preparation"] as const;
type Shape = typeof shapes[number];
interface FailureDetail {
  shape?: Shape;
  cause: "timeout" | "provider_error" | "invalid_shape";
  code?: "ECONNRESET" | "ECONNREFUSED" | "ETIMEDOUT" | "ENOTFOUND" | "EAI_AGAIN" | "UND_ERR_CONNECT_TIMEOUT" | "UND_ERR_SOCKET";
  status?: number;
}
function providerFailure(error: unknown): FailureDetail {
  const detail: FailureDetail = { cause: "provider_error" };
  try {
    const value = error as { code?: unknown; status?: unknown } | undefined;
    const code = value?.code;
    const status = value?.status;
    if (typeof code === "string" && ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(code)) { detail.code = code as FailureDetail["code"]; if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") detail.cause = "timeout"; }
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) detail.status = status;
  } catch { /* exception properties may be hostile getters */ }
  return detail;
}

/** Classifier output is advisory. The caller must recheck cancellation, pause,
 * queue ownership and authorization before committing a continuation.
 */
export async function assessCompletion(backend: ReviewBackend, input: Inbound, reply: string,
  authorization: CompletionAuthorization | undefined, signal: AbortSignal,
  model: string | undefined = undefined, now = Date.now, promptStrategy?: CompletionPrompt, diagnostic?: (category: CompletionDiagnostic, detail?: FailureDetail) => void, timeoutMs = 10000, provider: ValidatorProvider = legacyLLMProvider, prompt?: string): Promise<NonNullable<Inbound["continuation"]> | undefined> {
  if (!promptStrategy) { diagnostic?.("unavailable"); return; }
  const checkpoint = input.continuation;
  if (input.source === "api" || (input.sessionKey === "improvement:nightly" && authorization?.purpose !== "nightly-closure") ||
      signal.aborted || !authorization ||
      !authorization.task.trim() ||
      (authorization.expiresAt !== undefined && (!Number.isSafeInteger(authorization.expiresAt) || authorization.expiresAt <= now()))) { diagnostic?.("unavailable"); return; }
  const controller = new AbortController();
  const abort = () => controller.abort(); signal.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lifetime = authorization.expiresAt === undefined ? Infinity : Math.max(0, authorization.expiresAt - now());
  const grantLimited = lifetime <= timeoutMs;
  let failure: CompletionDiagnostic = "technical";
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (grantLimited) failure = "unavailable";
      controller.abort();
      reject(Error("Completion assessment timed out"));
    }, Math.min(timeoutMs, lifetime));
  });
  try {
    if (prompt === undefined) { diagnostic?.("unavailable"); return; }
    let reportedFailure: FailureDetail | undefined;
    // Additive trusted-provider observer. Older providers ignore it; copy only
    // the existing bounded public vocabulary and never arbitrary error text.
    const reportFailure = (detail: unknown) => {
      if (!detail || typeof detail !== "object") return;
      const cause = (detail as { cause?: unknown }).cause;
      if (cause !== "timeout" && cause !== "provider_error") return;
      reportedFailure = { ...providerFailure(detail), cause };
    };
    let malformed: Shape | undefined;
    const request = { backend, input, reply, authorization,
      signal: controller.signal, model, now, prompt: promptStrategy, promptText: prompt, reportFailure,
      malformed(shape: Shape) { if (shapes.includes(shape)) malformed = shape; } };
    const result = await Promise.race([provider.assess(request), timeout]);
    if (signal.aborted || controller.signal.aborted || (authorization.expiresAt !== undefined && authorization.expiresAt <= now()) || input.continuation !== checkpoint) return;
    if (reportedFailure) { diagnostic?.("technical", reportedFailure); return; }
    failure = "invalid_response";
    const invalid = (shape: Shape) => diagnostic?.("invalid_response", { cause: "invalid_shape",
      ...(provider.name === "legacy-llm" ? { shape } : {}) });
    if (malformed || !result || typeof result !== "object" || Array.isArray(result)) { invalid(malformed ?? "not_object"); return; }
    const answer = result as Record<string, any>;
    if (answer?.state === "uncertain") { diagnostic?.("inconclusive"); return; }
    const progress = answer?.progress && typeof answer.progress.advanced === "boolean" &&
      typeof answer.progress.fingerprint === "string" && /^[a-zA-Z0-9][a-zA-Z0-9 ._:/-]{0,199}$/.test(answer.progress.fingerprint)
      ? { advanced: answer.progress.advanced, fingerprint: answer.progress.fingerprint } : undefined;
    // Host checks identity, mandate, revision and the full plan before adopting.
    // Ignore malformed optional suggestions without granting them authority.
    const taskPlan = answer.taskPlan && typeof answer.taskPlan === "object" &&
      typeof answer.taskPlan.basisEventId === "string" && answer.taskPlan.basisEventId === input.executionTurnId &&
      Array.isArray(answer.taskPlan.todos) && answer.taskPlan.todos.length <= 48
      ? { basisEventId: answer.taskPlan.basisEventId, todos: answer.taskPlan.todos } : undefined;
    if (["completed", "waiting", "blocked"].includes(answer.state)) return { state: answer.state, ...(progress ? { progress } : {}), ...(taskPlan ? { taskPlan } : {}) };
    if (answer.state !== "continue") { invalid("state"); return; }
    if (typeof answer.next !== "string" || !answer.next.trim() || answer.next.length > 4000) { invalid("next"); return; }
    if (answer.contextPreparation !== undefined && !["compact", "handover"].includes(answer.contextPreparation)) { invalid("context_preparation"); return; }
    return { state: "continue", next: answer.next.trim(), ...(progress ? { progress } : {}), ...(taskPlan ? { taskPlan } : {}), ...(answer.contextPreparation ? { contextPreparation: answer.contextPreparation } : {}), ...(authorization.expiresAt !== undefined ? { expiresAt: authorization.expiresAt } : {}) };
  } catch (error) {
    // Cancellation/expiry is not a provider fault, and never grants follow-up.
    if (signal.aborted || (grantLimited && timedOut) || (authorization.expiresAt !== undefined && authorization.expiresAt <= now())) diagnostic?.("unavailable");
    else diagnostic?.(failure, timedOut ? { cause: "timeout" } : failure === "invalid_response" ? { cause: "invalid_shape" } : providerFailure(error));
    return undefined;
  }
  finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
}
