import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
// @ts-expect-error Bundled static WebAssembly.Module provided by Vite/workerd.
import wasmModule from "../node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm";
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  shouldInterruptAfterDeadline,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";

export type EvalOutcome = {
  result?: unknown;
  error?: string;
  logs?: string[];
};

export interface EvalHost {
  call(name: unknown, args: unknown): Promise<unknown>;
}

const MEMORY_LIMIT = 16 * 1024 * 1024;
const STACK_LIMIT = 512 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_LOGS = 200;
const MAX_LOG_LINE = 2_000;
const MAX_LOG_CHARS = 32_000;
const MAX_CALLS = 40;

let modPromise: Promise<QuickJSWASMModule> | undefined;
const getQuickJS = () =>
  (modPromise ??= newQuickJSWASMModuleFromVariant(
    newVariant(RELEASE_SYNC, { wasmModule: wasmModule as WebAssembly.Module }),
  ));

function formatError(dumped: unknown): string {
  if (typeof dumped === "string") return dumped;
  if (dumped && typeof dumped === "object" && "message" in dumped) {
    const msg = (dumped as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(dumped);
}

/**
 * Bounded QuickJS WASM sandbox running in an isolated zero-binding Worker.
 * Exposes only `ietf.call(name, args)` (via RPC back to the host) and `console`.
 */
export async function executeQuickJS(
  code: string,
  callHost: (name: unknown, args: unknown) => Promise<unknown>,
): Promise<EvalOutcome> {
  const qjs = await getQuickJS();
  const deadline = Date.now() + TIMEOUT_MS;
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT);
  runtime.setMaxStackSize(STACK_LIMIT);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));

  const vm = runtime.newContext();
  const logs: string[] = [];
  let logChars = 0;
  let callCount = 0;
  const deferreds = new Set<QuickJSDeferredPromise>();
  const inflight = new Set<Promise<void>>();
  const owned: QuickJSHandle[] = [];
  let disposed = false;

  const track = <T extends QuickJSHandle>(h: T): T => {
    owned.push(h);
    return h;
  };

  try {
    const jsonParse = track(vm.unwrapResult(vm.evalCode("JSON.parse")));

    const consoleObj = track(vm.newObject());
    for (const level of ["log", "warn", "error"] as const) {
      const fn = track(
        vm.newFunction(level, (...args) => {
          if (logs.length >= MAX_LOGS || logChars >= MAX_LOG_CHARS) return;
          const raw = args
            .map((h) => {
              try {
                const v = vm.dump(h);
                return typeof v === "string" ? v : JSON.stringify(v);
              } catch {
                return "[unserializable]";
              }
            })
            .join(" ");
          const prefixed = level === "log" ? raw : `[${level}] ${raw}`;
          const line = prefixed.slice(0, Math.min(MAX_LOG_LINE, MAX_LOG_CHARS - logChars));
          logChars += line.length;
          logs.push(line);
        }),
      );
      vm.setProp(consoleObj, level, fn);
    }
    vm.setProp(vm.global, "console", consoleObj);

    const ietfObj = track(vm.newObject());
    const callFn = track(
      vm.newFunction("call", (nameHandle, argsHandle) => {
        const deferred = vm.newPromise();
        deferreds.add(deferred);
        if (++callCount > MAX_CALLS) {
          const errHandle = vm.newError("Host call budget exhausted");
          deferred.reject(errHandle);
          errHandle.dispose();
          return deferred.handle;
        }
        const name = nameHandle ? vm.dump(nameHandle) : undefined;
        const args = argsHandle ? vm.dump(argsHandle) : {};
        const task = Promise.resolve()
          .then(() => callHost(name, args))
          .then(
            (value) => {
              if (disposed || !deferred.alive) return;
              try {
                const str = vm.newString(JSON.stringify(value ?? null));
                const parsed = vm.callFunction(jsonParse, vm.undefined, str);
                str.dispose();
                if (parsed.error) {
                  deferred.reject(parsed.error);
                  parsed.error.dispose();
                } else {
                  deferred.resolve(parsed.value);
                  parsed.value.dispose();
                }
              } catch (err) {
                if (disposed || !deferred.alive) return;
                const errHandle = vm.newError(err instanceof Error ? err.message : String(err));
                deferred.reject(errHandle);
                errHandle.dispose();
              }
            },
            (err) => {
              if (disposed || !deferred.alive) return;
              const msg = err instanceof Error ? err.message : String(err);
              const errHandle = vm.newError(msg);
              deferred.reject(errHandle);
              errHandle.dispose();
            },
          )
          .finally(() => {
            if (!disposed && deferred.alive) deferred.dispose();
            deferreds.delete(deferred);
            inflight.delete(task);
          });
        inflight.add(task);
        return deferred.handle;
      }),
    );
    vm.setProp(ietfObj, "call", callFn);
    vm.setProp(vm.global, "ietf", ietfObj);

    // Match DynamicWorkerExecutor: accept async arrow/function, expression, or bare statements.
    const wrapped = `(async () => { const __fn = (${code}); return typeof __fn === "function" ? await __fn() : await __fn; })()`;
    let evalRes = vm.evalCode(wrapped, "execute.js");
    if (evalRes.error) {
      const errObj = vm.dump(evalRes.error);
      if (
        errObj &&
        typeof errObj === "object" &&
        (errObj as { name?: unknown }).name === "SyntaxError"
      ) {
        evalRes.error.dispose();
        evalRes = vm.evalCode(`(async () => {\n${code}\n})()`, "execute.js");
      }
    }
    if (evalRes.error) {
      const error = formatError(vm.dump(evalRes.error));
      evalRes.error.dispose();
      return { error, ...(logs.length ? { logs } : {}) };
    }

    const outer = track(evalRes.value);
    let settledDone = false;
    const settled = vm.resolvePromise(outer).finally(() => {
      settledDone = true;
    });

    while (!settledDone) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { error: "Execution timed out", ...(logs.length ? { logs } : {}) };
      }
      const jobs = runtime.executePendingJobs();
      if (jobs.error) {
        const error = formatError(vm.dump(jobs.error));
        jobs.error.dispose();
        return { error, ...(logs.length ? { logs } : {}) };
      }
      // Yield once so vm.resolvePromise's host microtask can mark settledDone.
      await Promise.resolve();
      if (settledDone) break;
      if (!inflight.size) {
        return {
          error: "Execution returned an unsettled Promise",
          ...(logs.length ? { logs } : {}),
        };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        ...inflight,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
    }

    const outcome = await settled;
    if (outcome.error) {
      const error = formatError(vm.dump(outcome.error));
      outcome.error.dispose();
      return { error, ...(logs.length ? { logs } : {}) };
    }
    const value = vm.dump(outcome.value);
    outcome.value.dispose();
    return { result: value, ...(logs.length ? { logs } : {}) };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      ...(logs.length ? { logs } : {}),
    };
  } finally {
    disposed = true;
    for (const d of deferreds) if (d.alive) d.dispose();
    deferreds.clear();
    for (const h of owned) if (h.alive) h.dispose();
    vm.dispose();
    runtime.dispose();
  }
}

export default class EvalWorker extends WorkerEntrypoint {
  async eval(code: string, host: EvalHost): Promise<EvalOutcome> {
    try {
      return await executeQuickJS(code, (name, args) => host.call(name, args));
    } finally {
      (host as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
    }
  }
}
