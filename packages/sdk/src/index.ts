export type JobStatus = 'running' | 'succeeded' | 'failed' | 'unknown' | 'cancel_requested' | 'cancelled';

export interface JobReceipt {
  id: string;
  owner: string;
  jobType: string;
  title: string;
  status: JobStatus;
  result: string | null;
  progress: number | null;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

/** Public capabilities passed by the host to each mounted React view. */
export interface ViewProps<Config extends object, State extends object = Record<string, unknown>> {
  readonly viewType: string;
  readonly webSession?: {
    open(url: string): Promise<void>;
    clear(): Promise<void>;
  };
  readonly launcher?: {
    views: ReadonlyArray<{ pluginId: string; type: string; title: string; icon?: string }>;
    openView(pluginId: string, type: string, placement?: 'beside'): void;
    choose(kind?: 'app' | 'folder'): Promise<{id: string; kind: 'app' | 'folder'; label: string} | null>;
    icon(id: string): Promise<string | null>;
    open(id: string): Promise<void>;
  };
  navigateView(proceed: () => void): void;
  registerController(controller: ViewController): () => void;
  config: Readonly<Config>;
  updateConfig(config: Config): Promise<void>;
  state: Readonly<State>;
  updateState(state: State): Promise<void>;
  services: {
    selectFile(id: string, version: string, method: string, input: ServiceValue): Promise<ServiceValue | null>;
    watch(id: string, version: string, onInvalidated: () => void): () => void;
    call(id: string, version: string, method: string, input: string | string[]): Promise<string | string[]>;
  };
  jobs: {
    submitFile(type: string, key: string, input: string[]): Promise<JobReceipt | null>;
    submit(type: string, key: string, input: string[]): Promise<JobReceipt>;
  };
}

/** Capabilities supplied to a trusted plugin's backend.mjs call handler. */
export interface BackendContext {
  readonly dataDirectory: string;
  readonly signal: AbortSignal;
  /** Reads the single file delegated to this invocation, at most once. */
  readSelectedFile?(): Promise<Uint8Array>;
  /** Requests text using this plugin's declared page session and URL scope. */
  requestWebSession?(request: WebSessionRequest): Promise<WebSessionResponse>;
  reportProgress(percent: number): void;
  confirmCancelled(): never;
}

export interface WebSessionRequest {
  url: string;
  method?: 'GET' | 'POST';
  body?: string;
  requestedWith?: 'XMLHttpRequest';
  referer?: string;
}

export interface WebSessionResponse {
  status: number;
  contentType: string;
  body: string;
}

export type ServiceValue = string | string[];
export type BackendHandler = (
  service: string,
  method: string,
  input: ServiceValue,
  context: BackendContext
) => ServiceValue | Promise<ServiceValue>;

export interface ViewController {
  prepareClose(reason: 'view-navigation' | 'window-close' | 'workspace-switch' | 'pane-close' | 'replace-view' | 'layout-change' | 'delete-workspace'): {status:'ready'} | {status:'blocked';message:string} | {status:'dirty';message:string;canSave:boolean};
  saveDraft(): Promise<void>;
  discardDraft(): void | Promise<void>;
}

/** Called once per backend process before the host accepts service calls. */
export type BackendDisposer = () => void | Promise<void>;
export type BackendActivate = (context: Pick<BackendContext, 'dataDirectory'>) =>
  void | BackendDisposer | Promise<void | BackendDisposer>;

export type { IndependentPluginManifest, PluginCapability } from './plugin-manifest.ts';
