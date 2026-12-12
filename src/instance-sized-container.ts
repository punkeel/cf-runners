import { Container } from "@cloudflare/containers";

/**
 * The per-start instance resources accepted by the raw Durable Object
 * `ctx.container.start()` API. The pinned `@cloudflare/containers` SDK does not
 * expose this option, although the platform types already define the resource
 * tuple as `ContainerStartResources`.
 */
export type ContainerInstanceSpec = ContainerStartResources;

type ContainerStartOptions = Parameters<Container["start"]>[0];
type ContainerWaitOptions = Parameters<Container["start"]>[1];

/** SDK start options plus the per-start instance resources. */
export type InstanceSizedStartOptions = ContainerStartOptions & {
  instance: ContainerInstanceSpec;
};

/** The raw start configuration, extended with the optional instance option. */
type InstanceStartConfig = ContainerStartupOptions & {
  image?: string;
  instance?: ContainerInstanceSpec;
};

/**
 * The platform stops a Container shortly after its Durable Object becomes
 * inactive unless `setInactivityTimeout()` pins a longer window
 * (https://developers.cloudflare.com/containers/api/durable-object-container/#setinactivitytimeout).
 *
 * A runner's Durable Object receives no requests for the entire job — the
 * Actions runner talks to the Worker, never to its own Durable Object — so the
 * platform default SIGTERMs mid-job runners after ~90 seconds. GitHub jobs can
 * run for six hours, so pin the maximum job length and keep the SDK's
 * `sleepAfter` as the idle backstop for containers that never exit.
 */
const RUNNER_INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000;

function withInstance(
  config: ContainerStartupOptions,
  instance: ContainerInstanceSpec | undefined,
  image: string,
): InstanceStartConfig {
  // SAFETY: the platform start handle accepts the same startup shape and the
  // resolved image is always present for the configured runner container.
  const next = { ...config, image } as InstanceStartConfig;
  if (instance !== undefined) next.instance = instance;
  return next;
}

/**
 * A `@cloudflare/containers` Container whose instance resources (vCPU,
 * memory, disk) are chosen per `start()` call, instead of being fixed per
 * container application in cloudflare.config.ts.
 *
 * The SDK (0.3.x) only exposes per-instance overrides for `envVars`,
 * `entrypoint`, `enableInternet`, and `labels`, so this base class wraps the
 * underlying platform handle's `start()` and merges the requested instance
 * resources into whatever start configuration the SDK builds. The wrapper is
 * installed lazily on the first `start()` and the handle is a shared object
 * (`this.container === ctx.container`), so every SDK code path — including
 * its internal start retries and concurrent callers joining an in-flight
 * start — passes through it. No other handle behavior changes, and all SDK
 * lifecycle machinery (monitor, hibernation recovery, `sleepAfter`, DO
 * naming, `getState`) is preserved.
 */
export abstract class InstanceSizedContainer<Env = unknown> extends Container<Env> {
  private pendingInstance?: ContainerInstanceSpec;
  private startWrapperInstalled = false;

  constructor(ctx: DurableObjectState, env: Env) {
    // SAFETY: the SDK constructor types its first parameter as the protected
    // DurableObject['ctx']; the runtime passes the same DurableObjectState
    // object that reaches this constructor, so the type views are equivalent.
    super(ctx as ConstructorParameters<typeof Container>[0], env);
    // `setInactivityTimeout` state does not survive a Durable Object restart
    // (for example a deployment while the job is still running), so re-arm it
    // whenever the container is already up when the object is reconstructed.
    this.ctx.blockConcurrencyWhile(async () => {
      const handle = this.ctx.container;
      if (handle !== undefined && handle.running) {
        await handle.setInactivityTimeout(RUNNER_INACTIVITY_TIMEOUT_MS);
      }
    });
  }

  override async start(startOptions: InstanceSizedStartOptions, waitOptions?: ContainerWaitOptions) {
    const { instance, ...sdkOptions } = startOptions;
    this.installStartWrapper();
    this.pendingInstance = instance;
    try {
      const result = await super.start(sdkOptions, waitOptions);
      // The container is up; pin the inactivity timeout before the Durable
      // Object goes quiet for the rest of the job.
      const handle = this.ctx.container;
      if (handle !== undefined) {
        await handle.setInactivityTimeout(RUNNER_INACTIVITY_TIMEOUT_MS);
      }
      return result;
    } finally {
      this.pendingInstance = undefined;
    }
  }

  private installStartWrapper() {
    if (this.startWrapperInstalled) {
      return;
    }
    this.startWrapperInstalled = true;
    const handle = this.ctx.container;
    if (handle === undefined) {
      throw new Error("InstanceSizedContainer requires a Durable Object container context");
    }
    const originalStart = handle.start.bind(handle);
    handle.start = (config?: ContainerStartupOptions): void => {
      const pending = this.pendingInstance;
      // SAFETY: durable_object containers expose the configured image map at runtime.
      const image = (handle as typeof handle & { images: { runner: string } }).images.runner;
      const startupConfig = config ?? { enableInternet: this.enableInternet };
      originalStart(withInstance(startupConfig, pending, image));
    };
  }
}
